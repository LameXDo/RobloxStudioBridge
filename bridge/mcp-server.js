#!/usr/bin/env node
'use strict';
// Roblox Studio Bridge MCP server (stdio, no dependencies). Gives any MCP client (Claude Code, Codex, ...) tools for
// Roblox Studio, Blender and Figma,
// routed through the local bridge hub (bridge.js), which it starts on demand.

const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const readline = require('readline');
const { spawn, execFile } = require('child_process');
const figmaRest = require('./figma-rest');
const { captureWindow } = require('./window-capture');
const { loadConfig, HOME_DIR, readLastFigmaFile, writeLastFigmaFile } = require('./config');
const report = require('./report');
const jobs = require('./blender-jobs');
const icons = require('./icons');
const { decodePng } = require('./png');

// Errors that come from the bridge's own code (the Studio plugin, the Blender add-on, the Figma plugin) rather than from
// the user's request. Code the AI wrote itself (run_luau, run_python) is left out: its errors are the AI's to fix.
const USER_CODE_OPS = new Set(['run_luau', 'run_python']);
function looksLikeBridgeBug(op, error) {
  if (USER_CODE_OPS.has(op)) return false;
  return /(\b[\w-]+\.(?:lua|py|js):\d+|\bScript:\d+:|Traceback \(most recent call last\)|\b(?:TypeError|ReferenceError|AttributeError|KeyError|NameError|IndexError)\b|attempt to (?:index|call|perform arithmetic|compare|concatenate))/i.test(String(error || ''));
}

const PORT = Number(process.env.ROBLOXSTUDIO_BRIDGE_PORT || process.env.CLAUDE_BRIDGE_PORT) || 38741;
const BRIDGE_JS = path.join(__dirname, 'bridge.js');
const SERVER_INFO = { name: 'RobloxStudioBridge', version: '1.6.0' };
// hub ids: the current one, and the one used before the rename (so an older hub that is still running is recognised)
const HUB_IDS = ['robloxstudio-bridge', 'claude-bridge'];
const SUPPORTED_PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_TEXT = 40000;

const HINTS = {
  roblox: 'Open Roblox Studio with a place: the Roblox Studio Bridge plugin connects by itself (its button is in the Plugins tab). If Studio asked whether the plugin may access localhost, the user must click Allow.',
  blender: 'Open Blender (the add-on connects automatically), or turn on the hidden background Blender with: RobloxStudioBridge blender on',
  figma:
    'The bridge normally opens Figma (hidden in the background) and starts its plugin by itself. If that did not work: run Plugins > Development > Roblox Studio Bridge in the Figma desktop app, or pass a Figma link as `url` to work without the app (needs a token saved once with: RobloxStudioBridge figma-token).',
};

// Creator Store search (public Roblox endpoints, no sign-in needed).
const ASSET_CATEGORIES = { model: 10, decal: 13, audio: 3, mesh: 40 };
async function searchAssets(query, type, limit) {
  const cat = ASSET_CATEGORIES[type] || 10;
  const get = async (url) => {
    const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new ToolError(`Creator Store search failed (HTTP ${res.status}).`);
    return res.json();
  };
  try {
    const found = await get(`https://apis.roblox.com/toolbox-service/v1/marketplace/${cat}?limit=${limit}&keyword=${encodeURIComponent(query)}`);
    const ids = list(found.data).map((d) => d.id).slice(0, limit);
    if (!ids.length) return [];
    const details = await get(`https://apis.roblox.com/toolbox-service/v1/items/details?assetIds=${ids.join(',')}`);
    return list(details.data).map((d) => {
      const a = d.asset || {};
      const c = d.creator || {};
      const v = d.voting || {};
      const counts = (a.modelTechnicalDetails && a.modelTechnicalDetails.instanceCounts) || {};
      const tris = a.modelTechnicalDetails && a.modelTechnicalDetails.objectMeshSummary && a.modelTechnicalDetails.objectMeshSummary.triangles;
      const bits = [
        `by ${c.name || '?'}${c.isVerifiedCreator ? ' (verified)' : ''}`,
        v.voteCount ? `${v.upVotePercent}% of ${v.voteCount} votes` : 'no votes',
        a.hasScripts ? `HAS ${counts.script || ''} SCRIPT(S)`.replace('  ', ' ') : 'no scripts',
      ];
      if (tris) bits.push(`${tris} triangles`);
      if (d.fiatProduct && d.fiatProduct.isFree === false) bits.push('not free');
      return `- ${a.id} "${a.name}" ${bits.join(', ')}`;
    });
  } catch (e) {
    if (e instanceof ToolError) throw e;
    throw new ToolError(`Could not reach the Creator Store: ${e.message}`);
  }
}

function figmaToken() {
  return process.env.FIGMA_TOKEN || loadConfig().figma.token || '';
}

// Figma link mode (no Figma app needed). Errors become tool errors with the message as-is.
// While Figma's web API rate-limits the token, reads without a link go through the Figma app (opened hidden) instead.
let figmaRestLimitedUntil = 0;

async function viaLink(fn) {
  try {
    return await fn(figmaToken());
  } catch (e) {
    if (e.code === 'RATE_LIMIT') {
      figmaRestLimitedUntil = Date.now() + Math.max(30, Number(e.retryAfter) || 60) * 1000;
      const s = await bridgeStatus().catch(() => null);
      if (figmaAutoStart(s)) throw new ToolError(`${e.message} Call the tool again without \`url\`: until then the bridge reads Figma through the Figma app (opened hidden in the background) instead.`);
    }
    throw new ToolError(e.message);
  }
}

class ToolError extends Error {}

// Remember a Figma link given to a tool, so later tools can use that file without a link.
function rememberLink(url) {
  try {
    writeLastFigmaFile({ key: figmaRest.parseFigmaUrl(url).key });
  } catch {}
}

// Is a Figma window open on this PC? (tasklist shows "N/A" as the title of processes without a window)
function figmaWindowOpen() {
  if (process.platform !== 'win32') return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile('tasklist', ['/V', '/FI', 'IMAGENAME eq Figma.exe', '/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 10000 }, (err, out) => {
      if (err) return resolve(false);
      resolve(String(out).split(/\r?\n/).some((l) => /^"Figma\.exe"/i.test(l.trim()) && !/"N\/A"$/.test(l.trim())));
    });
  });
}

const figmaAutoStart = (s) => {
  const bg = s && s.background && s.background.figma;
  return !!bg && bg.mode !== 'off';
};

// Where a Figma read without a link comes from: the running plugin; the open Figma app (the hub starts the plugin in
// it); or, with the app closed, the file used last read over Figma's web API (no app needed); else the hub opens
// Figma hidden in the background with the plugin.
async function figmaReadSource(a) {
  if (a.url) {
    rememberLink(a.url);
    return { link: a.url };
  }
  await ensureBridge();
  const s = await bridgeStatus();
  const f = s && s.clients && s.clients.figma;
  if (f && f.online) return { plugin: true };
  const last = readLastFigmaFile();
  const limited = Date.now() < figmaRestLimitedUntil && figmaAutoStart(s);
  if (last && figmaToken() && !limited && (!figmaAutoStart(s) || !(await figmaWindowOpen()))) return { link: last.link, remembered: last };
  return { plugin: true };
}

// With the app closed and no link, "the selection" does not exist: ask for a frame of the file used last.
async function needFrame(src, a) {
  if (!src.remembered || a.frame) return;
  const r = await viaLink((t) => figmaRest.listFrames(t, src.link));
  throw new ToolError(
    `Figma is closed, so nothing is selected. Pass \`frame\` with one of the frames of "${r.file}" (the Figma file used last), or a Figma link as \`url\`: ${r.frames
      .slice(0, 40)
      .map((f) => f.name)
      .join(', ') || '(it has no frames yet)'}`
  );
}

// Make the plugin run in a given file (opens it in Figma, hidden in the background if Figma was closed).
async function switchFigmaFile(url, key) {
  const r = await httpJson('POST', '/control', { action: 'background_start', name: 'figma', url, reason: `${AGENT.app} wants that file` }, 5000);
  if (!r.data || !r.data.ok) throw new ToolError(`Could not open that file in Figma: ${(r.data && (r.data.reason || r.data.error)) || `HTTP ${r.status}`}. ${HINTS.figma}`);
  const end = Date.now() + 95000;
  let helperDoneAt = 0;
  while (Date.now() < end) {
    const s = await bridgeStatus();
    const f = s && s.clients.figma;
    const bg = s && s.background && s.background.figma;
    const fileKey = f && f.info && f.info.file_key;
    if (f && f.online && fileKey === key) return;
    if (bg && !bg.running) {
      if (bg.problem) throw new ToolError(`Could not open that file in Figma: ${bg.problem}`);
      if (f && f.online && !fileKey) return; // a plugin that cannot tell its file: trust the helper
      if (!helperDoneAt) helperDoneAt = Date.now();
      else if (Date.now() - helperDoneAt > 6000) break;
    }
    await sleep(700);
  }
  throw new ToolError('Figma did not open that file in time. Open it in Figma and run the Roblox Studio Bridge plugin there.');
}

// Which AI is using this server (from the MCP initialize request), shown in the other apps and the hub log.
let AGENT = { id: 'ai', app: 'AI agent (MCP)' };
function setAgent(info) {
  const n = String((info && info.name) || '').trim();
  if (/codex/i.test(n)) AGENT = { id: 'codex', app: 'Codex' };
  else if (/claude/i.test(n)) AGENT = { id: 'claude-code', app: 'Claude Code' };
  else if (n) AGENT = { id: n.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 24) || 'ai', app: n.slice(0, 40) };
}

function logErr(...a) {
  process.stderr.write('[robloxstudio-bridge-mcp] ' + a.join(' ') + '\n');
}

function httpJson(method, urlPath, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const data = body === undefined || body === null ? null : Buffer.from(JSON.stringify(body));
    const req = http.request(
      {
        host: '127.0.0.1',
        port: PORT,
        method,
        path: urlPath,
        headers: data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {},
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed = null;
          try {
            parsed = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode, data: parsed, text });
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('bridge request timed out')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function bridgeStatus() {
  try {
    const r = await httpJson('GET', '/status', null, 2000);
    return r.status === 200 && r.data && HUB_IDS.includes(r.data.app) ? r.data : null;
  } catch {
    return null;
  }
}

let starting = null;
async function ensureBridge() {
  if (await bridgeStatus()) return;
  if (!starting) {
    starting = (async () => {
      const dir = HOME_DIR;
      const logFile = path.join(fs.existsSync(dir) ? dir : os.tmpdir(), 'bridge.log');
      const out = fs.openSync(logFile, 'a');
      const child = spawn(process.execPath, [BRIDGE_JS, '--port', String(PORT), '--log', logFile], {
        detached: true,
        stdio: ['ignore', out, out],
        windowsHide: true,
      });
      child.unref();
      fs.closeSync(out);
      for (let i = 0; i < 50; i++) {
        await sleep(150);
        if (await bridgeStatus()) return;
      }
      throw new ToolError(`Could not start the Roblox Studio Bridge on port ${PORT}. See ${logFile}.`);
    })().finally(() => {
      starting = null;
    });
  }
  await starting;
}

async function hello() {
  try {
    await httpJson('POST', '/hello', { client: 'ai', info: { app: AGENT.app, pid: process.pid } }, 2000);
  } catch {}
}

// Titles of open Roblox Studio windows (the place names), to tell "Studio is closed" from "its plugin did not connect".
function studioPlaces() {
  if (process.platform !== 'win32') return Promise.resolve([]);
  return new Promise((resolve) => {
    execFile('tasklist', ['/V', '/FI', 'IMAGENAME eq RobloxStudioBeta.exe', '/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 10000 }, (err, out) => {
      if (err) return resolve([]);
      const titles = [];
      for (const line of String(out).split(/\r?\n/)) {
        const cols = line.match(/"([^"]*)"/g);
        if (!cols || !/^"RobloxStudioBeta\.exe"$/i.test(cols[0])) continue;
        const title = cols[cols.length - 1].slice(1, -1);
        if (title && title !== 'N/A') titles.push(title.replace(/ - Roblox Studio$/, '').replace(/^.*[\\/]/, ''));
      }
      resolve(titles);
    });
  });
}

async function cmd(target, op, args, timeoutMs = 60000, extra = {}) {
  await ensureBridge();
  await hello();
  let r;
  try {
    // extra time: the hub may first start the hidden background Blender, or open Figma and its plugin
    r = await httpJson('POST', '/cmd', { ...extra, target, op, args: args || {}, timeout_ms: timeoutMs, from: AGENT.id }, timeoutMs + 130000);
  } catch (e) {
    const err = new ToolError(`Bridge request failed: ${e.message}`);
    err.report = 'maybe';
    throw err;
  }
  const d = r.data;
  if (!d) throw new ToolError(`Bridge answered HTTP ${r.status}: ${String(r.text).slice(0, 300)}`);
  if (!d.ok) {
    const name = { roblox: 'Roblox Studio', blender: 'Blender', figma: 'Figma' }[target] || target;
    if (d.offline) {
      const why = d.error && !/is not connected$/.test(d.error) ? ` (${d.error})` : '';
      if (target === 'roblox') {
        const places = await studioPlaces();
        if (places.length)
          throw new ToolError(
            `Roblox Studio is open (${places.join('; ')}) but the Roblox Studio Bridge plugin in it has not connected${why}. ` +
              'Studio loads the plugin when a place opens, so the user should save and close the place, then open it again (or restart Studio). ' +
              'If it still does not connect, the plugin writes the reason to Studio\'s Output ("[Roblox Studio Bridge] can\'t reach the bridge ..."), and its button in the Plugins tab opens its panel. ' +
              'Studio\'s own MCP server ("MCP off" at the bottom right of Studio) is separate and is not needed for this bridge.'
          );
      }
      throw new ToolError(`${name} is not connected to the Roblox Studio Bridge${why}. ${HINTS[target] || ''}`);
    }
    const err = new ToolError(`${name}: ${d.error || 'unknown error'}`);
    if (looksLikeBridgeBug(op, d.error)) err.report = 'bug';
    throw err;
  }
  return d.result;
}

function clip(text) {
  text = String(text);
  return text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) + `\n… (${text.length - MAX_TEXT} more characters cut)` : text;
}

function fmtTree(node, indent = '') {
  if (!node) return '';
  let line = `${indent}${node.name} [${node.class}]`;
  if (node.count && !node.children) line += ` (${node.count} children)`;
  let s = line + '\n';
  for (const c of node.children || []) s += fmtTree(c, indent + '  ');
  if (node.more) s += `${indent}  … ${node.more} more\n`;
  return s;
}

function list(v) {
  return Array.isArray(v) ? v : [];
}

// Playtests (server/client), devices, checkpoints, sync, perf, Figma compare: bridge/play-tools.js
const play = require('./play-tools').makePlayTools({
  cmd,
  ToolError,
  bridgeStatus,
  ensureBridge,
  httpJson,
  HOME_DIR,
  runTool: async (name, args) => TOOL_MAP.get(name).run(args),
  log: (m) => logErr(m),
});
const TARGET = { type: 'string', description: play.TARGET_DESCRIPTION };

const TOOLS = [
  {
    name: 'bridge_status',
    description:
      'Show whether Roblox Studio, Blender and Figma can be used through the Roblox Studio Bridge. Blender and Figma do NOT need to be open: Blender tools start a hidden Blender by themselves, and Figma tools open Figma hidden in the background with its plugin by themselves (or read a Figma link when a token is saved). Report "ready" apps as working, not as problems.',
    inputSchema: { type: 'object', properties: {} },
    run: async () => {
      await ensureBridge();
      await hello();
      const s = await bridgeStatus();
      const lines = [`Roblox Studio Bridge ${s.version} is running (up ${Math.round(s.uptime_s / 60)} min).`];
      const infoText = (info) => (info ? Object.entries(info).filter(([k]) => k !== 'background').map(([k, v]) => `${k}: ${v}`).join(', ') : '');

      const r = s.clients.roblox || {};
      if (r.online) lines.push(`● Roblox Studio: connected (${infoText(r.info)})`);
      else {
        const places = await studioPlaces();
        lines.push(
          places.length
            ? `○ Roblox Studio: open (${places.join('; ')}) but its Roblox Studio Bridge plugin has not connected. The user should save and close the place, then open it again (or restart Studio); if it still fails, Studio's Output shows "[Roblox Studio Bridge] can't reach the bridge ..." with the reason.`
            : `○ Roblox Studio: not open. ${HINTS.roblox}`
        );
      }

      const b = s.clients.blender || {};
      const bg = (s.background && s.background.blender) || null;
      if (b.online && b.info && b.info.background) lines.push('● Blender: connected (hidden background Blender, no window)');
      else if (b.online) lines.push(`● Blender: connected (${infoText(b.info)})`);
      else if (bg && bg.mode !== 'off' && !bg.problem) lines.push('◐ Blender: ready. Blender is closed to save resources; any Blender tool starts a hidden Blender by itself in a few seconds. Nothing to fix.');
      else lines.push(`○ Blender: not available${bg && bg.problem ? ` (${bg.problem})` : ''}. ${HINTS.blender}`);

      const f = s.clients.figma || {};
      const fbg = (s.background && s.background.figma) || null;
      const last = readLastFigmaFile();
      const lastText = last ? ` File used last: "${last.name || last.key}".` : '';
      if (f.online) lines.push(`● Figma: connected (the Roblox Studio Bridge plugin is running in Figma${f.info && f.info.file ? ` on "${f.info.file}"` : ''}: selection and figma_create work)`);
      else if (fbg && fbg.mode !== 'off' && !fbg.problem)
        lines.push(
          `◐ Figma: ready. The Figma app is closed to save resources; figma_create and the other Figma tools open it hidden in the background (not on the taskbar) and start the plugin by themselves (up to about a minute when Figma has to be opened; instant after that)${figmaToken() ? ', and Figma links work with the app closed' : ''}.${lastText} Nothing to fix.`
        );
      else if (figmaToken()) lines.push(`◐ Figma: ready for Figma links. The app is closed; pass a Figma link as \`url\` to the figma tools.${lastText}${fbg && fbg.problem ? ` (Could not start the plugin by itself: ${fbg.problem})` : ' (figma_create needs the plugin running in the Figma app.)'}`);
      else if (fbg && fbg.problem) lines.push(`○ Figma: could not start the plugin by itself (${fbg.problem}). ${HINTS.figma}`);
      else lines.push('○ Figma: app closed and Figma links are not set up. Open the Roblox Studio Bridge plugin in the Figma app, or have the user run `RobloxStudioBridge figma-token` once so Figma links work with the app closed.');

      lines.push('(● connected now · ◐ ready, starts or works when needed · ○ needs the user)');
      if (s.version && s.version !== SERVER_INFO.version) lines.push(`Note: the bridge running is ${s.version} and these tools are ${SERVER_INFO.version}: restart the AI app (or start a new chat) to use the same version.`);
      if (s.update && s.update.latest) lines.push(`Update available: Roblox Studio Bridge ${s.update.latest} (installed ${s.version}). Tell the user; install it with bridge_update only if they say so.`);
      const pc = s.place_check;
      if (pc && (pc.errors || pc.warnings)) {
        lines.push(`Place check of "${pc.place || 'the open place'}": ${pc.errors} problem(s), ${pc.warnings} warning(s):`);
        for (const p of list(pc.problems).slice(0, 6)) lines.push(`  ${p.level === 'error' ? '✗' : '!'} ${p.text}`);
        lines.push('  (roblox_place_check for the full check)');
      }
      lines.push(`Setup check page with a Fix button for each part: http://localhost:${PORT}/setup`);
      const errs = report.recentErrors({ sinceMs: 24 * 3600 * 1000 });
      if (errs.length) {
        const e = errs[errs.length - 1];
        lines.push(`Problems logged in the last 24 h: ${errs.length} (latest, ${e.at.slice(11, 16)} UTC in ${e.where || e.source}: ${e.message.replace(/\s+/g, ' ').slice(0, 200)}). If they look like bugs in the bridge, call bridge_report and tell the user how to send the report.`);
      }
      return lines.join('\n');
    },
  },
  {
    name: 'bridge_update',
    description:
      'Look for a newer Roblox Studio Bridge on GitHub (action "check", the default), or install it (action "install"). ' +
      'Install ONLY when the user said to update: it downloads the new version from GitHub, runs its setup (Studio plugin, Blender add-on, Figma plugin, AI tool settings) and restarts the bridge, which ends tool calls that are running. Afterwards the user reopens their place in Studio and restarts the AI app.',
    inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['check', 'install'] } } },
    run: async (a) => {
      const up = require('./update');
      const info = await up.check().catch((e) => {
        throw new ToolError(`Could not reach GitHub: ${e.message}`);
      });
      if (!info.available) return `Roblox Studio Bridge ${info.current} is the newest version${up.compare(info.current, info.latest) > 0 ? ` (GitHub has ${info.latest})` : ''}.`;
      const head = `Roblox Studio Bridge ${info.latest} is out (installed: ${info.current}). ${info.page}${info.notes ? `\nWhat is new:\n${info.notes.split(/\r?\n/).slice(0, 20).join('\n')}` : ''}`;
      if (a.action !== 'install') return `${head}\nAsk the user before installing it (bridge_update with action "install"), or they can run: RobloxStudioBridge update`;
      // a separate program, since the setup restarts the bridge (and the MCP server may be restarted by the AI app)
      const logFile = path.join(HOME_DIR, 'reports', 'update.log');
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      const fd = fs.openSync(logFile, 'w');
      const child = spawn(process.execPath, [path.join(__dirname, 'cli.js'), 'update', '--yes'], { detached: true, windowsHide: true, stdio: ['ignore', fd, fd], env: { ...process.env, NO_COLOR: '1' } });
      fs.closeSync(fd);
      child.unref();
      return `${head}\nUpdating now in the background (a few minutes; progress in ${logFile} and on http://localhost:${PORT}/setup). The bridge restarts when it is done. Then the user reopens their place in Roblox Studio and restarts this AI app (or starts a new chat) to load the new tools.`;
    },
  },
  {
    name: 'bridge_report',
    description:
      'Make a problem report for the Roblox Studio Bridge developer when the bridge itself misbehaves (a bridge tool keeps failing with an internal error, an app will not connect, setup trouble). It checks the whole setup (Studio, Blender, Figma, their plugins, the AI tools, the background hub), adds recent bridge errors and log lines, removes personal details (user name, e-mail addresses, tokens) and saves it as a file. Afterwards tell the user where the report is and how to send it. Not for errors in code you wrote yourself (run_luau / blender_run_python).',
    inputSchema: {
      type: 'object',
      properties: {
        problem: { type: 'string', description: 'What went wrong, in one or two sentences: the tool, what you asked it to do and the error it gave.' },
        copy_to_clipboard: { type: 'boolean', description: 'Also copy the report to the clipboard. Default false: only when the user wants it.' },
      },
    },
    run: async (a) => {
      const r = await require('./setup').makeReport({ problem: a.problem || '', copy: !!a.copy_to_clipboard });
      return [
        `Saved a problem report to ${r.file}${r.copied ? ' (also copied to the clipboard)' : ''}. Personal details (user name, e-mail addresses, tokens) are already taken out.`,
        `To send it to the developer, the user can open ${report.repoUrl()}/issues/new and paste it or attach the file, or run "RobloxStudioBridge report" to copy it to the clipboard.`,
        '',
        r.text,
      ].join('\n');
    },
  },
  {
    name: 'roblox_run_luau',
    description:
      'Run Luau code inside Roblox Studio (plugin security). print()/warn() output and returned values come back. In the editor (default) changes are one undo step: use it to build, inspect or edit the place, e.g. `local p = Instance.new("Part"); p.Parent = workspace; return p`. During a playtest (roblox_play) target "server" runs it in the game server (real server state: leaderstats, DataStores in Studio, server scripts\' objects) and "client" or a player name runs it in that player\'s client (LocalPlayer, PlayerGui, camera, the real character), so you read the real game, not the editor copy.',
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'Luau source to run.' },
        target: TARGET,
        timeout_seconds: { type: 'number', description: 'Max seconds to wait (default 60).' },
      },
      required: ['code'],
    },
    run: async (a) => {
      const r = await cmd(await play.resolveTarget(a.target), 'run_luau', { code: a.code }, (a.timeout_seconds || 60) * 1000);
      const parts = [];
      if (list(r.output).length) parts.push('Output:\n' + r.output.join('\n'));
      if (r.success === false) {
        parts.push('Error: ' + r.error);
        throw new ToolError(parts.join('\n\n'));
      }
      if (list(r.returns).length) parts.push('Returned: ' + r.returns.join(', '));
      return parts.join('\n\n') || 'Done (no output).';
    },
  },
  {
    name: 'roblox_get_tree',
    description: 'List the instance tree in Roblox Studio under a path (e.g. "Workspace", "StarterGui.MainMenu", "game").',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Dot path from game. Default "Workspace".' },
        depth: { type: 'number', description: 'Levels to expand (0-6, default 2).' },
        max_children: { type: 'number', description: 'Children listed per instance (default 40).' },
        target: TARGET,
      },
    },
    run: async (a) => {
      const r = await cmd(await play.resolveTarget(a.target), 'get_tree', { path: a.path || 'Workspace', depth: a.depth ?? 2, max_children: a.max_children ?? 40 });
      return fmtTree(r.tree);
    },
  },
  {
    name: 'roblox_get_selection',
    description: 'Get what is currently selected in Roblox Studio.',
    inputSchema: { type: 'object', properties: {} },
    run: async () => {
      const r = await cmd('roblox', 'get_selection', {});
      const sel = list(r.selection);
      return sel.length ? sel.map((s) => `${s.path} [${s.class}]`).join('\n') : 'Nothing is selected in Studio.';
    },
  },
  {
    name: 'roblox_publish_assets',
    description:
      'Make imported Blender meshes and Figma images permanent: uploads them as Roblox assets from Studio (the user confirms each upload in Studio) and swaps the live previews for the asset versions so they save with the place and show in published games. Not needed for Studio playtests: the bridge rebuilds cached previews inside Play by itself. Lists each asset id (and its Figma layer id for UI images).',
    inputSchema: {
      type: 'object',
      properties: { paths: { type: 'array', items: { type: 'string' }, description: 'Only publish under these paths (e.g. one imported model or ScreenGui). Default: everything not published yet.' } },
    },
    run: async (a) => {
      const r = await cmd('roblox', 'publish_assets', { paths: a.paths }, 15 * 60 * 1000);
      const lines = [`Published ${r.published} asset(s); ${r.skipped} skipped.`];
      for (const x of list(r.assets)) {
        const ids = [x.mesh_id && `mesh ${x.mesh_id}`, x.image_id && `image ${x.image_id}`].filter(Boolean).join(', ');
        lines.push(`  ${x.path}: ${ids}${x.figma_id ? ` (Figma layer ${x.figma_id})` : ''}`);
      }
      for (const f of list(r.failed)) lines.push(`Failed: ${f}`);
      return lines.join('\n');
    },
  },
  {
    name: 'roblox_screenshot',
    description:
      'See Roblox Studio: a screenshot of the Studio window (3D view, Explorer, Properties, Output), taken in the background even when other windows cover Studio. Optionally point the camera first: focus on a model/part, or give camera_position + look_at. The camera goes back afterwards unless keep_camera is true.',
    inputSchema: {
      type: 'object',
      properties: {
        focus: { type: 'string', description: 'Path of a Model or part to frame, e.g. "Workspace.Castle".' },
        direction: { type: 'array', items: { type: 'number' }, description: 'With focus: view direction from the object, e.g. [0,0,1] = from the front (default [1,0.75,1]).' },
        camera_position: { type: 'array', items: { type: 'number' }, description: '[x, y, z] camera position.' },
        look_at: { type: 'array', items: { type: 'number' }, description: '[x, y, z] point to look at (with camera_position).' },
        hide_ui: { type: 'boolean', description: 'Hide ScreenGuis in the view for this shot (to see the 3D scene).' },
        keep_camera: { type: 'boolean', description: 'Leave the camera where it was moved (default false).' },
        max_width: { type: 'number', description: 'Max image width in pixels (default 1600).' },
      },
    },
    run: async (a) => {
      await ensureBridge();
      const s = await bridgeStatus();
      const studio = s && s.clients.roblox && s.clients.roblox.online ? s.clients.roblox.info || {} : null;
      const moving = !!(a.focus || a.camera_position || a.hide_ui);
      let before = null;
      if (moving) {
        if (!studio) throw new ToolError(`Moving the camera needs the Roblox Studio Bridge plugin connected. ${HINTS.roblox}`);
        const r = await cmd('roblox', 'camera', { focus: a.focus, direction: a.direction, position: a.camera_position, look_at: a.look_at, show_ui: a.hide_ui ? false : undefined });
        before = r.before;
      }
      let shot;
      try {
        shot = await captureWindow({ process: 'RobloxStudioBeta', title: studio && studio.place, label: 'Roblox Studio', maxWidth: a.max_width || 1600 });
      } catch (e) {
        throw new ToolError(e.message);
      } finally {
        if (before && !a.keep_camera) await cmd('roblox', 'camera', { restore: before.cframe, show_ui: before.show_ui }).catch(() => {});
        else if (before && a.hide_ui) await cmd('roblox', 'camera', { show_ui: before.show_ui }).catch(() => {});
      }
      const note = shot.black ? ' (the image is black: Studio may be drawing nothing, e.g. while its window is resizing)' : '';
      return [{ type: 'image', data: shot.png_b64, mimeType: 'image/png' }, { type: 'text', text: `${shot.title} ${shot.width}×${shot.height}${note}` }];
    },
  },
  {
    name: 'roblox_studio_state',
    description: 'Roblox Studio state: place name/id, edit or running, selection, camera position, Studio version and how many instances Workspace has.',
    inputSchema: { type: 'object', properties: {} },
    run: async () => JSON.stringify(await cmd('roblox', 'state', {}), null, 1),
  },
  {
    name: 'roblox_inspect',
    description: 'All properties, attributes, tags and a children summary of one instance (like the Properties window), e.g. path "Workspace.Baseplate".',
    inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'Dot path from game.' }, target: TARGET }, required: ['path'] },
    run: async (a) => clip(JSON.stringify(await cmd(await play.resolveTarget(a.target), 'inspect', { path: a.path }), null, 1)),
  },
  {
    name: 'roblox_search',
    description: 'Find instances in the place by name (case-insensitive substring), class (IsA, e.g. "BasePart", "Script") and/or CollectionService tag. Returns full paths.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Part of the name.' },
        class: { type: 'string', description: 'Class name, matched with IsA.' },
        tag: { type: 'string', description: 'CollectionService tag.' },
        root: { type: 'string', description: 'Where to look (default: the whole game).' },
        limit: { type: 'number', description: 'Max results (default 50).' },
        target: TARGET,
      },
    },
    run: async (a) => {
      const r = await cmd(await play.resolveTarget(a.target), 'search', { name: a.name, class: a.class, tag: a.tag, root: a.root, limit: a.limit });
      if (!list(r.matches).length) return `No matches under ${r.root}.`;
      const lines = r.matches.map((m) => `${m.path} [${m.class}]`);
      if (r.truncated) lines.push(`… ${r.total - r.matches.length} more (raise limit or narrow the search)`);
      return lines.join('\n');
    },
  },
  {
    name: 'roblox_script_read',
    description: 'Read a script\'s source with line numbers (the text open in Studio\'s editor, including unsaved edits).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Script path, e.g. "ServerScriptService.GameLoop".' },
        start_line: { type: 'number' },
        end_line: { type: 'number' },
      },
      required: ['path'],
    },
    run: async (a) => {
      const r = await cmd('roblox', 'script_read', { path: a.path, start_line: a.start_line, end_line: a.end_line });
      return clip(`${r.path} [${r.class}] lines ${r.from}-${r.to} of ${r.total_lines}\n${r.text}`);
    },
  },
  {
    name: 'roblox_script_search',
    description: 'Find scripts by name (fuzzy: "plrctl" finds "PlayerController"). Empty query lists all scripts.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number', description: 'Default 20.' } } },
    run: async (a) => {
      const r = await cmd('roblox', 'script_search', { query: a.query || '', limit: a.limit });
      if (!list(r.matches).length) return 'No scripts found.';
      return [...r.matches.map((m) => `${m.path} [${m.class}]`), ...(r.total > r.matches.length ? [`… ${r.total - r.matches.length} more`] : [])].join('\n');
    },
  },
  {
    name: 'roblox_script_grep',
    description: 'Search the text of every script in the place. Plain text by default; set regex for Lua patterns.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string' },
        regex: { type: 'boolean', description: 'Treat pattern as a Lua pattern.' },
        case_sensitive: { type: 'boolean' },
        limit: { type: 'number', description: 'Max matching lines (default 50).' },
      },
      required: ['pattern'],
    },
    run: async (a) => {
      const r = await cmd('roblox', 'script_grep', { pattern: a.pattern, regex: a.regex, case_sensitive: a.case_sensitive, limit: a.limit }, 120000);
      if (!list(r.matches).length) return 'No matches.';
      const lines = r.matches.map((m) => `${m.path}:${m.line}: ${m.text}`);
      lines.push(`${r.total} match(es) in ${r.files} script(s)${r.truncated ? ' (list cut; raise limit)' : ''}`);
      return clip(lines.join('\n'));
    },
  },
  {
    name: 'roblox_script_edit',
    description:
      'Edit a script in one undo step: exact text replacements (each "old" must match exactly once unless replace_all), or a full new `source`. Creates the script when create_class is given and it does not exist. Works with the script open in Studio\'s editor.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Script path, e.g. "ServerScriptService.GameLoop".' },
        edits: {
          type: 'array',
          items: { type: 'object', properties: { old: { type: 'string' }, new: { type: 'string' }, replace_all: { type: 'boolean' } }, required: ['old', 'new'] },
        },
        source: { type: 'string', description: 'Replace the whole source.' },
        create_class: { type: 'string', enum: ['Script', 'LocalScript', 'ModuleScript'], description: 'Create the script at path if missing.' },
      },
      required: ['path'],
    },
    run: async (a) => {
      if (!a.source && !list(a.edits).length && !a.create_class) throw new ToolError('Give edits, source or create_class.');
      const r = await cmd('roblox', 'script_edit', { path: a.path, edits: a.edits, source: a.source, create_class: a.create_class });
      return `${r.created ? 'Created' : r.changed ? 'Edited' : 'No change to'} ${r.path} [${r.class}] (${r.lines} lines).`;
    },
  },
  {
    name: 'roblox_console',
    description: 'Read Studio\'s Output window: prints, warnings and errors (including from Run/Play). Pass `since` (the `latest` value from a previous call) to get only new lines.',
    inputSchema: {
      type: 'object',
      properties: {
        types: { type: 'array', items: { type: 'string', enum: ['output', 'info', 'warning', 'error'] } },
        contains: { type: 'string', description: 'Only lines containing this text.' },
        since: { type: 'number', description: 'Only lines after this timestamp.' },
        limit: { type: 'number', description: 'Last N lines (default 100).' },
        target: { type: 'string', description: 'During a playtest: "server" or "client"/a player name for that side\'s output only (default: the editor\'s Output window, which shows both).' },
      },
    },
    run: async (a) => {
      const r = await cmd(await play.resolveTarget(a.target), 'console', { types: a.types, contains: a.contains, since: a.since, limit: a.limit });
      const lines = list(r.entries).map((e) => `[${e.type}] ${e.message}`);
      lines.push(`(${r.total} line(s); latest = ${r.latest})`);
      return clip(lines.join('\n'));
    },
  },
  ...play.tools,
  {
    name: 'roblox_search_assets',
    description: 'Search the Roblox Creator Store (free models, decals, audio, meshes). Shows creator, votes and whether the asset has scripts. Insert one with roblox_insert_asset.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        type: { type: 'string', enum: ['model', 'decal', 'audio', 'mesh'], description: 'Default model.' },
        limit: { type: 'number', description: 'Default 10, max 30.' },
      },
      required: ['query'],
    },
    run: async (a) => {
      const r = await searchAssets(a.query, a.type || 'model', Math.max(1, Math.min(30, a.limit || 10)));
      if (!r.length) return 'Nothing found.';
      return r.join('\n');
    },
  },
  {
    name: 'roblox_insert_asset',
    description:
      'Insert a Creator Store asset (by id) into the place, in front of the camera or at a position. Lists any scripts inside and warns about risky ones (free models can hide harmful scripts). One undo step.',
    inputSchema: {
      type: 'object',
      properties: {
        asset_id: { type: 'number' },
        parent_path: { type: 'string', description: 'Default Workspace.' },
        position: { type: 'array', items: { type: 'number' }, description: '[x, y, z]' },
      },
      required: ['asset_id'],
    },
    run: async (a) => {
      const r = await cmd('roblox', 'insert_asset', { asset_id: a.asset_id, parent_path: a.parent_path, position: a.position }, 120000);
      const lines = [`Inserted: ${list(r.inserted).join(', ') || 'nothing'}`];
      if (list(r.scripts).length) lines.push('Scripts inside:', ...r.scripts.map((s) => `  ${s.path} [${s.class}, ${s.lines} lines]`));
      if (list(r.warnings).length) lines.push('Warnings:', ...r.warnings.map((w) => '  ' + w));
      return lines.join('\n');
    },
  },
  {
    name: 'roblox_select',
    description: 'Select instances in Studio (shows the user what you mean, and other tools like publish use the selection).',
    inputSchema: { type: 'object', properties: { paths: { type: 'array', items: { type: 'string' } } }, required: ['paths'] },
    run: async (a) => {
      const r = await cmd('roblox', 'select', { paths: a.paths });
      return 'Selected: ' + (list(r.selection).map((s) => s.path).join(', ') || 'nothing');
    },
  },
  {
    name: 'roblox_undo',
    description: 'Undo (or redo) the last changes in Studio, like Ctrl+Z / Ctrl+Y.',
    inputSchema: { type: 'object', properties: { steps: { type: 'number', description: 'Default 1.' }, redo: { type: 'boolean' } } },
    run: async (a) => {
      const r = await cmd('roblox', 'undo', { steps: a.steps || 1, redo: !!a.redo });
      return `${r.redo ? 'Redid' : 'Undid'} ${r.done} step(s).`;
    },
  },
  {
    name: 'blender_run_python',
    description:
      'Run Python inside Blender (bpy available): the open Blender window, or — when none is open — a hidden background Blender that keeps its scene between sessions. stdout comes back; assign to `result` to return a value. Use it to model, edit materials, query the scene, etc.',
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'Python source.' },
        timeout_seconds: { type: 'number', description: 'Max seconds to wait (default 120).' },
      },
      required: ['code'],
    },
    run: async (a) => {
      const r = await cmd('blender', 'run_python', { code: a.code }, (a.timeout_seconds || 120) * 1000);
      const parts = [];
      if (r.stdout) parts.push('Output:\n' + r.stdout);
      if (r.error) {
        parts.push('Error:\n' + r.error);
        throw new ToolError(parts.join('\n\n'));
      }
      if (r.result !== undefined && r.result !== null) parts.push('result = ' + (typeof r.result === 'string' ? r.result : JSON.stringify(r.result, null, 2)));
      return parts.join('\n\n') || 'Done (no output).';
    },
  },
  {
    name: 'blender_get_scene',
    description: 'Summarize the open Blender scene: objects, types, transforms, materials and selection.',
    inputSchema: { type: 'object', properties: {} },
    run: async () => {
      const r = await cmd('blender', 'get_scene', {});
      const lines = [`File: ${r.file || '(unsaved)'} · Scene: ${r.scene} · ${r.object_count} objects · Blender ${r.version}`];
      for (const o of list(r.objects)) {
        const flags = [o.selected ? 'selected' : '', o.active ? 'active' : '', o.hidden ? 'hidden' : ''].filter(Boolean).join(', ');
        lines.push(
          `- ${o.name} [${o.type}] loc ${o.location.join(', ')} · dims ${o.dimensions.join(' × ')}` +
            (o.materials && o.materials.length ? ` · mats ${o.materials.join(', ')}` : '') +
            (o.parent ? ` · parent ${o.parent}` : '') +
            (o.faces ? ` · ${o.faces} faces` : '') +
            (flags ? ` (${flags})` : '')
        );
      }
      if (r.truncated) lines.push(`… ${r.truncated} more objects`);
      return lines.join('\n');
    },
  },
  {
    name: 'blender_screenshot',
    description: 'See the Blender scene as an image: the 3D viewport of the open Blender window, or a quick rendered preview from the hidden background Blender.',
    inputSchema: { type: 'object', properties: {} },
    run: async () => {
      const r = await cmd('blender', 'screenshot', {}, 120000);
      return [{ type: 'image', data: r.png_b64, mimeType: 'image/png' }, { type: 'text', text: `${r.background ? 'Background Blender preview' : 'Blender viewport'} ${r.width}×${r.height}` }];
    },
  },
  {
    name: 'blender_to_roblox',
    description:
      'Send meshes from Blender into Roblox Studio as MeshParts (geometry, UVs, vertex colors, material colors and base-color textures). ' +
      'Plain: objects (or the Blender selection) become MeshParts in Workspace."Blender Imports"; sending one again replaces it. ' +
      'model: put the import into one Model with that name (an animal, a prop). A model with an armature or animated objects becomes a rig: Motor6D joints (a mesh deformed by bones is split into one rigid piece per bone), an AnimationController with an Animator, and each Blender action (walk, jump, idle...) as a Roblox animation in Model.Animations: play it with model.AnimationController.Animator:LoadAnimation(model.Animations.Walk):Play(). ' +
      'MANY AT ONCE: models [{name, objects | collection | file, height}], or folder (every .fbx .glb .gltf .obj .stl .ply .blend file in it becomes one model), or all_collections (each collection of the open Blender file becomes one model). Models of a batch are placed side by side on the ground; one that fails does not stop the others. Files are read by a separate hidden Blender, never your open scene. ' +
      'Meshes and animations are live previews until roblox_publish_assets is run; they also work in Studio playtests without publishing. Only a published game needs roblox_publish_assets.',
    inputSchema: {
      type: 'object',
      properties: {
        objects: { type: 'array', items: { type: 'string' }, description: 'Blender object names. Default: the current Blender selection.' },
        collection: { type: 'string', description: 'A Blender collection to send (instead of objects).' },
        model: { type: 'string', description: 'Put everything into one Model with this name (and rig it when it has an armature or animation).' },
        models: {
          type: 'array',
          description: 'Many models at once: each item becomes one Model.',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              objects: { type: 'array', items: { type: 'string' } },
              collection: { type: 'string' },
              file: { type: 'string', description: 'Absolute path of a model file (.fbx .glb .gltf .obj .stl .ply .blend).' },
              height: { type: 'number', description: 'Scale it to this height in studs.' },
            },
          },
        },
        folder: { type: 'string', description: 'Absolute path of a folder: every model file in it becomes one Model (named after the file).' },
        all_collections: { type: 'boolean', description: 'Each collection of the open Blender file becomes one Model.' },
        height: { type: 'number', description: 'Scale each model to this height in studs (e.g. 4). Default: keep Blender units (studs per unit from scale).' },
        animations: { type: 'boolean', description: 'Bring the rig and animations (default true).' },
        clips: {
          type: 'array',
          description: 'Pick or name animations instead of taking every action: [{name, action, start, end, loop}]. start/end are frames.',
          items: { type: 'object', properties: { name: { type: 'string' }, action: { type: 'string' }, start: { type: 'number' }, end: { type: 'number' }, loop: { type: 'boolean' } } },
        },
        layout: { type: 'string', enum: ['row', 'none'], description: 'Many models: place them side by side (row, default) or where they are in Blender (none).' },
        parent_path: { type: 'string', description: 'Roblox parent path. Default Workspace."Blender Imports".' },
        texture_size: { type: 'number', description: 'Max texture size in pixels (64-1024, default 512).' },
        scale: { type: 'number', description: 'Studs per Blender unit (default from the add-on settings, normally 1).' },
      },
    },
    run: async (a) => {
      const many = a.models || a.folder || a.all_collections;
      if (!many && !a.model && !a.collection) {
        // plain import, as before: each object becomes a MeshPart (or a Model of its pieces)
        const exp = await cmd('blender', 'export_meshes', { objects: a.objects, texture_size: a.texture_size, scale: a.scale }, 180000);
        if (!list(exp.meshes).length) throw new ToolError('Blender exported no meshes. ' + list(exp.warnings).join(' '));
        // cached on disk so Studio can rebuild the previews inside playtests and after reopening the place
        const textureCache = play.cacheMeshes(exp);
        const imp = await cmd('roblox', 'import_meshes', { meshes: exp.meshes, textures: exp.textures, texture_cache: textureCache, parent_path: a.parent_path, source: 'blender' }, 300000);
        const lines = [`Imported ${list(imp.created).length} MeshPart(s) into Roblox:`, ...list(imp.created).map((p) => '  ' + p)];
        const warnings = [...list(exp.warnings), ...list(imp.warnings)];
        if (warnings.length) lines.push('Warnings:', ...warnings.map((w) => '  ' + w));
        return lines.join('\n');
      }

      // the models to make
      let items = [];
      if (Array.isArray(a.models) && a.models.length) {
        items = a.models.map((m, i) => ({ ...m, name: String(m.name || (m.file ? path.basename(m.file).replace(/\.[^.]+$/, '') : m.collection || `Model${i + 1}`)) }));
        for (const it of items) if (it.file && !path.isAbsolute(String(it.file))) throw new ToolError(`file must be an absolute path: ${it.file}`);
      } else if (a.folder) {
        if (!path.isAbsolute(String(a.folder)) || !fs.existsSync(a.folder)) throw new ToolError('folder must be the absolute path of an existing folder.');
        items = jobs.modelFiles(a.folder).map((f) => ({ name: path.basename(f).replace(/\.[^.]+$/, ''), file: f }));
        if (!items.length) throw new ToolError(`No model files (${jobs.MODEL_EXTS.join(' ')}) in ${a.folder}.`);
      } else if (a.all_collections) {
        const cols = await cmd('blender', 'list_collections', {}, 60000);
        items = list(cols.collections).map((c) => ({ name: c.name, collection: c.name }));
        if (!items.length) throw new ToolError('The open Blender file has no collections with meshes.');
      } else {
        items = [{ name: String(a.model || a.collection), objects: a.objects, collection: a.collection }];
      }
      const names = new Set();
      for (const it of items) {
        let n = it.name.replace(/[^\w .-]/g, '_').slice(0, 60) || 'Model';
        for (let k = 2; names.has(n); k++) n = `${it.name.slice(0, 55)}_${k}`;
        names.add(n);
        it.name = n;
      }
      const common = { height: a.height, scale: a.scale, texture_size: a.texture_size, animations: a.animations, clips: a.clips };
      const pick = (it) => {
        const o = {};
        for (const [k, v] of Object.entries({ ...common, height: it.height != null ? it.height : common.height })) if (v != null) o[k] = v;
        return o;
      };

      // files: one hidden Blender reads them all
      const fromFiles = new Map();
      const fileItems = items.filter((it) => it.file);
      if (fileItems.length) {
        const r = await jobs.runJob({ task: 'models', items: fileItems.map((it) => ({ name: it.name, file: it.file, collection: it.collection, ...pick(it) })) }, { timeoutMs: Math.max(10, fileItems.length * 3) * 60000 });
        for (const x of list(r.items)) fromFiles.set(x.name, x);
      }

      const rows = [];
      let cursor = 0;
      const row = items.length > 1 && a.layout !== 'none';
      for (const it of items) {
        try {
          let exp;
          if (it.file) {
            const x = fromFiles.get(it.name);
            if (!x) throw new Error('the hidden Blender gave no result for it');
            if (!x.ok) throw new Error(x.error);
            exp = x.data;
          } else {
            exp = await cmd('blender', 'export_model', { objects: it.objects, collection: it.collection, ...pick(it) }, 300000);
          }
          if (!list(exp.meshes).length) throw new Error('no meshes. ' + list(exp.warnings).join(' '));
          const textureCache = play.cacheMeshes(exp);
          const clips = list(exp.clips);
          const rig = a.animations !== false && clips.length ? { joints: exp.joints, clips } : null;
          const imp = await cmd(
            'roblox',
            'import_meshes',
            { meshes: exp.meshes, textures: exp.textures, texture_cache: textureCache, parent_path: a.parent_path, source: 'blender', model: it.name, rig, layout: row ? { x: cursor, z: 0, ground: 0, gap: 4 } : undefined },
            300000
          );
          if (imp.layout) cursor = imp.layout.next_x;
          const size = list(imp.size).map((v) => Math.round(v * 10) / 10).join('×');
          const what = imp.rig ? `rigged: ${imp.rig.joints} joint(s), animations ${list(imp.rig.clips).join(', ') || 'none'}` : `${list(exp.meshes).length} mesh piece(s)`;
          rows.push({ ok: true, text: `✓ ${it.name}: ${list(imp.created)[0] || ''} (${size} studs, ${what})`, warnings: [...list(exp.warnings), ...list(imp.warnings)] });
        } catch (e) {
          rows.push({ ok: false, text: `✗ ${it.name}: ${e.message}` });
        }
      }
      const ok = rows.filter((r) => r.ok).length;
      const lines = [`Made ${ok} of ${items.length} model(s) in Roblox${row ? ', side by side' : ''}:`, ...rows.map((r) => '  ' + r.text)];
      const warns = rows.flatMap((r) => (r.warnings || []).map((w) => `  ${r.text.split(':')[0].slice(2)}: ${w}`));
      if (warns.length) lines.push('Warnings:', ...warns.slice(0, 30));
      if (rows.some((r) => /animations [^n]/.test(r.text)))
        lines.push('Play one: model.AnimationController.Animator:LoadAnimation(model.Animations.Walk):Play(). They play in Studio and playtests now; publish them (roblox_publish_assets) for the published game.');
      if (!ok) throw new ToolError(lines.join('\n'));
      return lines.join('\n');
    },
  },
  {
    name: 'roblox_to_blender',
    description: 'Send parts from Roblox Studio into Blender (blocks, wedges, balls, cylinders and readable meshes, with colors and transforms).',
    inputSchema: {
      type: 'object',
      properties: {
        paths: { type: 'array', items: { type: 'string' }, description: 'Roblox instance paths. Default: the Studio selection.' },
      },
    },
    run: async (a) => {
      const exp = await cmd('roblox', 'export_parts', { paths: a.paths }, 120000);
      const imp = await cmd('blender', 'import_parts', { parts: exp.parts }, 180000);
      const lines = [`Sent ${list(exp.parts).length} part(s) to Blender; created ${imp.created} object(s), updated ${imp.updated}.`];
      if (list(imp.warnings).length) lines.push(...imp.warnings);
      return lines.join('\n');
    },
  },
  {
    name: 'make_icons',
    description:
      'Make a game\'s icons and thumbnails in the sizes Roblox wants, from a 3D model or a picture: experience icon 512×512, thumbnail 1920×1080, game pass and badge icons 512×512 (kept inside the circle Roblox shows), developer product icon 512×512, in-game UI icon 256×256 (transparent). ' +
      'A model (from Roblox Studio, from Blender, or a model file) is rendered in a hidden Blender with studio lighting from a 3/4 view, then put on a background with a soft shadow. A picture (a file, or a Figma frame) is fitted into each size. ' +
      'Saves PNG files (default in RobloxStudioBridge\\icons\\<name>) and shows them. Uploading them is up to the user (Creator Dashboard), nothing is published.',
    inputSchema: {
      type: 'object',
      properties: {
        roblox_path: { type: 'string', description: 'A model or part in Studio, e.g. Workspace.Animals.Chicken.' },
        blender_objects: { type: 'array', items: { type: 'string' }, description: 'Objects in Blender (default with no other source: the Blender selection).' },
        blender_collection: { type: 'string', description: 'A Blender collection.' },
        frame: { type: 'number', description: 'Blender: the animation frame to pose the model at.' },
        file: { type: 'string', description: 'Absolute path of a model file (.fbx .glb .gltf .obj .blend ...) or a picture (.png .jpg .webp ...).' },
        figma_url: { type: 'string', description: 'A Figma link to a frame to use as the picture.' },
        figma_frame: { type: 'string', description: 'A top-level Figma frame by name (in the file open in Figma or used last).' },
        kinds: {
          type: 'array',
          description: 'What to make (default game_icon, thumbnail, game_pass, badge): game_icon, thumbnail, game_pass, badge, product, ui_icon, or {name, width, height, margin}.',
          items: {},
        },
        background: { description: '"transparent", a color "#RRGGBB", or two colors ["#top", "#bottom"] for a gradient. Default a blue gradient (UI icons: transparent).' },
        angle: { description: 'Model view: three_quarter (default), front, side, top, back, or {yaw, pitch} in degrees.' },
        shadow: { type: 'boolean', description: 'Soft shadow under the model (default true).' },
        name: { type: 'string', description: 'File name start and folder name (default from the source).' },
        out_folder: { type: 'string', description: 'Absolute folder for the files (default RobloxStudioBridge\\icons\\<name>).' },
      },
    },
    run: async (a) => {
      const kinds = (() => {
        try {
          return icons.kindsFrom(a.kinds);
        } catch (e) {
          throw new ToolError(e.message);
        }
      })();
      if (a.background != null && a.background !== 'transparent') {
        try {
          (Array.isArray(a.background) ? a.background : [a.background]).forEach(icons.parseColor);
        } catch (e) {
          throw new ToolError(e.message);
        }
      }
      if (a.file && !path.isAbsolute(String(a.file))) throw new ToolError('file must be an absolute path.');
      if (a.out_folder && !path.isAbsolute(String(a.out_folder))) throw new ToolError('out_folder must be an absolute path.');
      const isPicture = a.file && /\.(png|jpe?g|webp|bmp|tga|tiff?|exr|hdr)$/i.test(a.file);
      let baseName = a.name || (a.roblox_path && String(a.roblox_path).split('.').pop().replace(/"/g, '')) || (a.file && path.basename(a.file).replace(/\.[^.]+$/, '')) || a.blender_collection || (a.blender_objects && a.blender_objects[0]) || a.figma_frame || 'icon';
      baseName = String(baseName).replace(/[^\w .-]/g, '_').trim().slice(0, 60) || 'icon';
      const outDir = a.out_folder || path.join(HOME_DIR, 'icons', baseName);
      const notes = [];

      let image = null;
      let renders = null;
      let tempBlend = null;
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rsb-icons-'));
      try {
        if (a.figma_url || a.figma_frame) {
          const content = await runTool('figma_screenshot', { url: a.figma_url, frame: a.figma_frame, scale: 2 });
          const imgPart = list(content).find((c) => c.type === 'image');
          if (!imgPart) throw new ToolError('Figma gave no picture.');
          image = decodePng(Buffer.from(imgPart.data, 'base64'));
        } else if (isPicture) {
          if (!fs.existsSync(a.file)) throw new ToolError(`No file ${a.file}`);
          let png = a.file;
          if (!/\.png$/i.test(a.file)) {
            png = path.join(tmp, 'picture.png');
            await jobs.runJob({ task: 'convert', file: a.file, out: png }, { timeoutMs: 120000 });
          }
          image = decodePng(fs.readFileSync(png));
        } else {
          // a 3D model: render each size on a transparent background
          let source;
          if (a.roblox_path) {
            const exp = await cmd('roblox', 'export_parts', { paths: [a.roblox_path] }, 120000);
            if (!list(exp.parts).length) throw new ToolError(`Nothing to render at ${a.roblox_path}.`);
            source = { parts: exp.parts };
            if (list(exp.notes).length) notes.push(...exp.notes);
          } else if (a.file) {
            if (!fs.existsSync(a.file)) throw new ToolError(`No file ${a.file}`);
            source = { file: a.file };
          } else {
            const copy = await cmd('blender', 'save_objects_copy', { objects: a.blender_objects, collection: a.blender_collection }, 120000);
            tempBlend = copy.file;
            source = { blend: copy.file, objects: copy.objects, frame: a.frame != null ? a.frame : copy.frame };
          }
          const outputs = kinds.map((k) => ({ file: path.join(tmp, `${k.name}.png`), width: k.w, height: k.h, margin: k.margin }));
          const r = await jobs.runJob({ task: 'render', source, angle: a.angle, outputs }, { timeoutMs: 10 * 60000 });
          renders = Object.fromEntries(kinds.map((k, i) => [k.name, outputs[i].file]));
          notes.push(...list(r.warnings));
        }
        const done = icons.finish({ kinds, renders, image, outDir, baseName, background: a.background, shadow: a.shadow !== false });
        const lines = [`Made ${done.files.length} picture(s) in ${outDir}:`];
        for (const f of done.files) lines.push(`  ${path.basename(f.file)}  ${f.width}×${f.height}  ${f.label}`);
        if (done.files.some((f) => f.circle)) lines.push('Game pass and badge icons are shown in a circle on Roblox: the subject is kept inside it.');
        lines.push('Upload them on the Creator Dashboard (experience > Places > Icon / Thumbnails, Monetization > Passes, Badges).');
        if (notes.length) lines.push('Notes:', ...notes.map((n) => '  ' + n));
        return [
          { type: 'image', data: done.sheet.toString('base64'), mimeType: 'image/png' },
          { type: 'text', text: lines.join('\n') },
        ];
      } finally {
        try {
          fs.rmSync(tmp, { recursive: true, force: true });
        } catch {}
        if (tempBlend) {
          try {
            fs.rmSync(tempBlend, { force: true });
          } catch {}
        }
      }
    },
  },
  {
    name: 'figma_list_frames',
    description:
      'List the pages and top-level frames of a Figma file, each with its own link. Works with the Figma app closed. Without `url` it uses the file open in the Figma plugin, or the Figma file used last.',
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string', description: 'Optional link to the Figma file. Default: the file open in the plugin / used last.' } },
    },
    run: async (a) => {
      const src = await figmaReadSource(a);
      const r = src.link ? await viaLink((t) => figmaRest.listFrames(t, src.link)) : await cmd('figma', 'list_frames', {}, 60000);
      if (r.file_key) writeLastFigmaFile({ key: r.file_key, name: r.file });
      const head = `${r.file}${src.remembered ? ' (the Figma file used last)' : ''}`;
      if (!list(r.frames).length) return `"${head}" has no top-level frames.`;
      return [`${head}:`, ...r.frames.map((f) => `- [${f.page}] ${f.name} (${f.type}, ${f.width}×${f.height})${f.link ? ' ' + f.link : ''}`)].join('\n');
    },
  },
  {
    name: 'figma_get_selection',
    description:
      'Read the structure of a Figma design (frames, layers, text, colors, sizes) without images: what is selected in Figma, a top-level frame by name (`frame`), or a frame from a Figma link (`url`). Works with the Figma app closed (it opens hidden in the background with its plugin, or the link is read directly).',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Optional Figma link to a frame (right-click > Copy link to selection). Omit to use Figma (the selection, or `frame`).' },
        frame: { type: 'string', description: 'Name of a top-level frame (in the link\'s file, or in the file open in Figma / used last).' },
        depth: { type: 'number', description: 'Levels to include (default 6).' },
      },
    },
    run: async (a) => {
      const src = await figmaReadSource(a);
      if (src.link) {
        await needFrame(src, a);
        const r = await viaLink((t) => figmaRest.exportFromLink(t, { url: src.link, frame: a.frame, include_images: false, depth: a.depth ?? 6 }));
        return clip(JSON.stringify({ file: r.file, selection: r.frames, warnings: r.warnings }, null, 1));
      }
      const r = await cmd('figma', 'get_selection', { depth: a.depth ?? 6, frame: a.frame });
      return clip(JSON.stringify(r, null, 1));
    },
  },
  {
    name: 'figma_screenshot',
    description:
      'Render a Figma design to an image so you can see it: the selection in Figma, a top-level frame by name (`frame`), or a frame from a Figma link (`url`). Works with the Figma app closed.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Optional Figma link to a frame. Omit to use Figma (the selection, or `frame`).' },
        frame: { type: 'string', description: 'Name of a top-level frame (in the link\'s file, or in the file open in Figma / used last).' },
        scale: { type: 'number', description: 'Export scale (default 1).' },
      },
    },
    run: async (a) => {
      const src = await figmaReadSource(a);
      if (src.link) await needFrame(src, a);
      const r = src.link
        ? await viaLink((t) => figmaRest.screenshotFromLink(t, { url: src.link, frame: a.frame, scale: a.scale || 1 }))
        : await cmd('figma', 'screenshot', { scale: a.scale || 1, frame: a.frame }, 60000);
      return [{ type: 'image', data: r.png_b64, mimeType: 'image/png' }, { type: 'text', text: `${r.name} ${r.width}×${r.height}` }];
    },
  },
  {
    name: 'figma_to_roblox',
    description:
      'Turn Figma frames into Roblox UI (ScreenGui with Frames, TextLabels, buttons, corners, strokes, gradients and images): the frames selected in Figma, a top-level frame by name (`frame`), or a frame from a Figma link (`url`). Works with the Figma app closed. Re-importing a frame replaces its previous import. Every element keeps its Figma layer id (attribute FigmaLayerId). separate_layers: true keeps each artwork layer and icon as its own image instead of merging small icon groups into one. publish: true uploads the images as Roblox assets right away (the user confirms in Studio) and lists each layer\'s asset id. Roblox UI goes back to Figma with roblox_ui_to_figma; compare the two with roblox_compare_ui.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Optional Figma link to a frame (right-click > Copy link to selection). Omit to use Figma (the selection, or `frame`).' },
        frame: { type: 'string', description: 'Name of a top-level frame (in the link\'s file, or in the file open in Figma / used last).' },
        mode: { type: 'string', enum: ['scale', 'offset'], description: '"scale" = responsive (default), "offset" = exact pixels.' },
        parent_path: { type: 'string', description: 'Roblox parent. Default StarterGui.' },
        keep_root_background: { type: 'boolean', description: 'Keep the background of full-screen frames (default false, so HUDs do not cover the game).' },
        separate_layers: { type: 'boolean', description: 'Each Figma layer becomes its own Roblox element/image with its own id (default false: small vector icons are merged into one image).' },
        publish: { type: 'boolean', description: 'Upload the images as Roblox assets now and list their ids (default false).' },
      },
    },
    run: async (a) => {
      const src = await figmaReadSource(a);
      if (src.link) await needFrame(src, a);
      const exp = src.link
        ? await viaLink((t) => figmaRest.exportFromLink(t, { url: src.link, frame: a.frame, include_images: true, separate_layers: !!a.separate_layers }))
        : await cmd('figma', 'export_selection', { include_images: true, frame: a.frame, separate_layers: !!a.separate_layers }, 180000);
      if (!list(exp.frames).length) throw new ToolError('Nothing is selected in Figma.');
      play.cacheImages(exp.frames);
      const imp = await cmd(
        'roblox',
        'build_ui',
        { frames: exp.frames, mode: a.mode || 'scale', parent_path: a.parent_path, keep_root_background: !!a.keep_root_background },
        300000
      );
      const lines = [`Built ${list(imp.created).length} UI root(s) with ${imp.elements} elements and ${imp.images} image(s):`, ...list(imp.created).map((p) => '  ' + p)];
      const layers = list(imp.layers);
      if (a.publish && list(imp.created).length) {
        const pub = await cmd('roblox', 'publish_assets', { paths: imp.created }, 15 * 60 * 1000);
        lines.push(`Published ${pub.published} image(s)${pub.skipped ? `, ${pub.skipped} skipped` : ''}${list(pub.failed).length ? `, failed: ${pub.failed.join('; ')}` : ''}.`);
        const byPath = new Map(list(pub.assets).map((x) => [x.path, x]));
        for (const l of layers) if (byPath.has(l.path)) l.asset = byPath.get(l.path).image_id;
      }
      const imageLayers = layers.filter((l) => /Image/.test(l.class));
      if (imageLayers.length) {
        lines.push('Image layers (Figma layer id → Roblox element' + (a.publish ? ' → asset id' : '') + '):');
        for (const l of imageLayers.slice(0, 80)) lines.push(`  ${l.figma_id} "${l.name}" → ${l.path}${l.asset ? ` → ${l.asset}` : ''}`);
        if (imageLayers.length > 80) lines.push(`  … ${imageLayers.length - 80} more`);
      }
      const warnings = [...list(exp.warnings), ...list(imp.warnings)];
      if (warnings.length) lines.push('Warnings:', ...warnings.map((w) => '  ' + w));
      return lines.join('\n');
    },
  },
  {
    name: 'figma_create',
    description:
      'Create layers in Figma from a JSON spec. Works with the Figma app closed: the bridge opens Figma hidden in the background and starts its plugin by itself (up to about a minute when Figma has to be opened; instant after that). Each node: {type: "FRAME"|"RECTANGLE"|"ELLIPSE"|"TEXT", name, x, y, width, height, fill: "#RRGGBB" or "#RRGGBBAA", gradient: {rotation, stops: [{t, color}]}, image: base64 PNG (image fill), imageScale: "FILL"|"FIT"|"TILE", radius, stroke: "#RRGGBB", strokeWeight, opacity, rotation, visible, clips, text, fontSize, fontFamily, fontStyle, textColor, align: "LEFT"|"CENTER"|"RIGHT", verticalAlign: "TOP"|"CENTER"|"BOTTOM", fixedSize, children: [...]}. Children are positioned relative to their parent frame. To copy existing Roblox UI into Figma use roblox_ui_to_figma.',
    inputSchema: {
      type: 'object',
      properties: {
        nodes: { type: 'array', items: { type: 'object' }, description: 'Top-level nodes to create.' },
        parent_id: { type: 'string', description: 'Optional Figma node id to create inside (default: current page).' },
        url: { type: 'string', description: 'Optional Figma link of the file to create in. Default: the file open in Figma, else the file used last, else a new draft.' },
      },
      required: ['nodes'],
    },
    run: async (a) => {
      let openUrl;
      if (a.url) {
        let key;
        try {
          key = figmaRest.parseFigmaUrl(a.url).key;
        } catch (e) {
          throw new ToolError(e.message);
        }
        rememberLink(a.url);
        await ensureBridge();
        const s = await bridgeStatus();
        const f = s && s.clients.figma;
        if (f && f.online && !(f.info && f.info.file_key === key)) await switchFigmaFile(a.url, key);
        openUrl = a.url;
      }
      const r = await cmd('figma', 'create_nodes', { nodes: a.nodes, parent_id: a.parent_id }, 60000, { open_url: openUrl });
      if (r.file_key) writeLastFigmaFile({ key: r.file_key, name: r.file });
      const where = r.file ? ` in "${r.file}"${r.page ? ` (page ${r.page})` : ''}${r.file_key ? `: https://www.figma.com/design/${r.file_key}/` : ''}` : '';
      return `Created ${list(r.created).length} top-level node(s)${where}\n${list(r.created).map((c) => `- ${c.name} (${c.id})${c.link ? ' ' + c.link : ''}`).join('\n')}`;
    },
  },
];

const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));
// one tool using another (make_icons uses figma_screenshot)
function runTool(name, args) {
  return TOOL_MAP.get(name).run(args);
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

async function onMessage(msg) {
  const { id, method, params } = msg;
  const isRequest = id !== undefined && id !== null;
  try {
    if (method === 'initialize') {
      setAgent(params && params.clientInfo);
      hello();
      const requested = params && params.protocolVersion;
      return send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions:
            'RobloxStudioBridge is a local bridge on this computer that links Roblox Studio, Blender and Figma for any AI agent (it is not tied to Claude). It is separate from Roblox_Studio (the official Roblox MCP): use this one for Blender, Figma, Studio screenshots and moving content between the apps. Call bridge_status to see what is available. Use blender_to_roblox / figma_to_roblox / roblox_to_blender / roblox_ui_to_figma to move content between apps, and roblox_run_luau / blender_run_python for anything else. To test the game: roblox_play starts a solo or multiplayer playtest; then roblox_run_luau (and get_tree / inspect / search / console) take target "server", "client" or a player name to work with the real running game; roblox_device switches Studio\'s device emulator (phone, tablet, desktop, console, portrait); roblox_play_screenshot shows what a player sees; roblox_ui_click clicks the game UI; roblox_playtest runs scripted steps (walk, click, expect) with a pass/fail report; roblox_perf measures performance. Before risky changes save a roblox_checkpoint (restore the place or single models/scripts later); roblox_sync syncs script files on disk into Studio. Blender tools work even when Blender is closed (a hidden background Blender starts on its own). Figma tools also work with the Figma app closed: they open Figma hidden in the background and start its plugin on their own when needed (figma_create, the selection), or read a Figma link (`url`) or the Figma file used last directly; there is no need to ask the user to open Figma or run the plugin. If a bridge tool fails with what looks like a bug in the bridge itself, call bridge_report and tell the user how to send the report to the developer.',
        },
      });
    }
    if (method === 'ping') return isRequest && send({ jsonrpc: '2.0', id, result: {} });
    if (method === 'tools/list') {
      return send({ jsonrpc: '2.0', id, result: { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) } });
    }
    if (method === 'tools/call') {
      const tool = TOOL_MAP.get(params && params.name);
      if (!tool) return send({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${params && params.name}` } });
      try {
        const out = await tool.run((params && params.arguments) || {});
        const content = Array.isArray(out) ? out : [{ type: 'text', text: clip(out) }];
        return send({ jsonrpc: '2.0', id, result: { content } });
      } catch (e) {
        let text = e instanceof ToolError ? e.message : `${e && e.message ? e.message : e}`;
        const kind = e instanceof ToolError ? e.report : 'bug';
        if (kind) {
          report.recordError({ source: 'mcp', where: params.name, message: text, stack: kind === 'bug' && !(e instanceof ToolError) && e && e.stack ? e.stack : undefined });
          text +=
            kind === 'bug'
              ? '\n\n(This looks like a bug in the Roblox Studio Bridge itself, not in the request. It was logged. Call bridge_report to make a problem report, then tell the user where it is so they can send it to the developer.)'
              : '\n\n(If this keeps happening, call bridge_report to make a problem report the user can send to the developer.)';
        }
        return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: clip(text) }], isError: true } });
      }
    }
    if (method === 'resources/list') return send({ jsonrpc: '2.0', id, result: { resources: [] } });
    if (method === 'prompts/list') return send({ jsonrpc: '2.0', id, result: { prompts: [] } });
    if (!isRequest) return; // notifications (initialized, cancelled, ...)
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  } catch (e) {
    logErr(e && e.stack ? e.stack : e);
    if (isRequest) send({ jsonrpc: '2.0', id, error: { code: -32603, message: String(e && e.message ? e.message : e) } });
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  line = line.trim();
  if (!line) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  }
  if (Array.isArray(msg)) msg.forEach((m) => onMessage(m));
  else onMessage(msg);
});
rl.on('close', () => process.exit(0));

// Keep the bridge up and show the AI as connected in the other apps.
ensureBridge()
  .then(hello)
  .catch((e) => logErr(e.message));
setInterval(() => {
  bridgeStatus().then((s) => (s ? hello() : ensureBridge().then(hello).catch(() => {})));
}, 15000).unref();
