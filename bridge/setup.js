#!/usr/bin/env node
'use strict';
// Roblox Studio Bridge setup. Run by setup.cmd / setup.ps1 (which first make sure Node.js is there), or later with
// "RobloxStudioBridge setup". Safe to run again: it repairs and updates.
//   1. installs the bridge in %USERPROFILE%\RobloxStudioBridge
//   2. Roblox Studio: finds it (installs it if missing) and installs the bridge's Studio plugin
//   3. Blender: finds it (downloads and installs it if missing) and installs the add-on
//   4. Figma: finds it (installs it if missing) and adds the bridge's Figma plugin
//   5. finds the AI tools on this computer (Claude Code, Codex, Cursor, ...) and adds the MCP server to each
//   6. runs the bridge in the background (hidden, low priority) and starts it when you sign in to Windows
// Anything that fails is reported with a problem report the user can send to the developer.
// Options: --yes (install missing apps without asking), --check (only look, change nothing), --skip studio,blender,figma,ai,autostart,path
//          --restart-figma (allowed to close and reopen an open Figma to add its plugin), --uninstall, --report
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const { spawn, spawnSync } = require('child_process');
const { HOME_DIR, CONFIG_PATH, loadConfig } = require('./config');
const report = require('./report');
const { mb } = require('./download');

const SOURCE = path.resolve(__dirname, '..');
const DEST = HOME_DIR;
const VERSION = require('./bridge').VERSION;
const PORT = Number(process.env.ROBLOXSTUDIO_BRIDGE_PORT || process.env.CLAUDE_BRIDGE_PORT) || require('./bridge').DEFAULT_PORT;
const COPY_DIRS = ['bridge', 'roblox', 'blender', 'figma'];
const COPY_FILES = ['README.md', 'package.json', 'RobloxStudioBridge.cmd', 'start-bridge.cmd', 'setup.cmd', 'setup.ps1', 'install.ps1', 'uninstall.cmd', 'LICENSE'];
const WIN = process.platform === 'win32';
const SKIPPABLE = ['studio', 'blender', 'figma', 'ai', 'autostart', 'path'];
const ONLY_PARTS = ['studio', 'blender', 'figma', 'ai', 'background'];

// ---------------- output ----------------
const color = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code, s) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
const MARKS = { ok: paint('32', '✓'), done: paint('32', '✓'), warn: paint('33', '!'), fail: paint('31', '✗'), skip: paint('90', '-'), todo: paint('36', '○'), info: paint('90', '·') };
let QUIET = false;
const out = (s = '') => {
  if (!QUIET) console.log(s);
};

function progress(label) {
  let last = 0;
  let lastTenth = -1;
  return (got, total) => {
    if (QUIET) return;
    const now = Date.now();
    const text = `    ${label}: ${mb(got)}${total ? ` of ${mb(total)} (${Math.floor((got * 100) / total)}%)` : ''}`;
    if (process.stdout.isTTY) {
      if (now - last < 250 && !(total && got >= total)) return;
      last = now;
      process.stdout.write(`\r${text}    `);
      if (total && got >= total) process.stdout.write('\n');
    } else {
      const tenth = total ? Math.floor((got * 10) / total) : Math.floor(got / 52428800);
      if (tenth !== lastTenth) {
        lastTenth = tenth;
        console.log(text);
      }
    }
  };
}

function ask(question, def = true) {
  if (!process.stdin.isTTY) return Promise.resolve(null); // nobody to ask
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(`  ${paint('36', '?')} ${question} ${def ? '[Y/n]' : '[y/N]'} `, (a) => {
      rl.close();
      a = String(a || '').trim().toLowerCase();
      resolve(a ? /^y(es)?$/.test(a) : def);
    });
  });
}

// ---------------- helpers ----------------
function parseArgs(argv) {
  const o = { yes: false, dryRun: false, skip: new Set(), restartFigma: false, uninstall: false, report: false, problem: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i]).replace(/^\/|^-{1,2}/, '--').toLowerCase();
    if (a === '--yes' || a === '--y') o.yes = true;
    else if (a === '--check' || a === '--dry-run' || a === '--doctor') o.dryRun = true;
    else if (a === '--restart-figma') o.restartFigma = true;
    else if (a === '--uninstall') o.uninstall = true;
    else if (a === '--report') o.report = true;
    else if (a === '--json') o.json = true;
    else if (a === '--no-autostart') o.skip.add('autostart');
    else if (a === '--no-path') o.skip.add('path');
    else if (a === '--no-apps') ['studio', 'blender', 'figma'].forEach((x) => o.skip.add(`install-${x}`));
    else if (a.startsWith('--only')) {
      // one part only (the setup page's Fix buttons): skip the others
      const v = a.includes('=') ? a.split('=')[1] : argv[++i] || '';
      const only = new Set(String(v).toLowerCase().split(/[,\s]+/).filter(Boolean));
      for (const id of ONLY_PARTS) if (!only.has(id)) o.skip.add(id);
      o.only = [...only];
    }
    else if (a.startsWith('--skip')) {
      const v = a.includes('=') ? a.split('=')[1] : argv[++i] || '';
      for (const s of String(v).toLowerCase().split(/[,\s]+/).filter(Boolean)) o.skip.add(s);
    } else if (a === '--no-pause') {
      /* handled by setup.cmd */
    } else if (!a.startsWith('--')) o.problem = [o.problem, argv[i]].filter(Boolean).join(' ');
  }
  return o;
}

const exists = (p) => {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
};

function installedVersion(root) {
  try {
    return /const VERSION = '([^']+)'/.exec(fs.readFileSync(path.join(root, 'bridge', 'bridge.js'), 'utf8'))[1];
  } catch {
    return null;
  }
}

function fingerprint(dir) {
  const h = crypto.createHash('sha1');
  const walk = (d) => {
    let names = [];
    try {
      names = fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    } catch {
      return;
    }
    for (const n of names) {
      if (n.name === '__pycache__') continue;
      const p = path.join(d, n.name);
      if (n.isDirectory()) walk(p);
      else {
        h.update(n.name);
        try {
          h.update(fs.readFileSync(p));
        } catch {}
      }
    }
  };
  walk(dir);
  return h.digest('hex');
}

function samePath(a, b) {
  return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
}

function copyInstall() {
  fs.mkdirSync(DEST, { recursive: true });
  for (const d of COPY_DIRS) {
    if (!exists(path.join(SOURCE, d))) continue;
    fs.cpSync(path.join(SOURCE, d), path.join(DEST, d), { recursive: true, force: true, filter: (src) => !/[\\/]__pycache__([\\/]|$)/.test(src) && !/\.pyc$/.test(src) });
  }
  for (const f of COPY_FILES) if (exists(path.join(SOURCE, f))) fs.copyFileSync(path.join(SOURCE, f), path.join(DEST, f));
}

function userPathHas(dir) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "[Environment]::GetEnvironmentVariable('Path','User')"], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
  const parts = String(r.stdout || '').trim().split(';').filter(Boolean);
  return parts.some((p) => samePath(p, dir));
}

// adds (or with remove: takes out) a folder in the user's PATH; also drops the folder used before the rename
function editUserPath(dir, remove) {
  const script = [
    "$old = Join-Path $env:USERPROFILE 'ClaudeBridge'",
    "$parts = @(([Environment]::GetEnvironmentVariable('Path','User') -split ';') | Where-Object { $_ -and $_ -ne $old -and $_.TrimEnd('\\') -ne $env:RSB_DIR.TrimEnd('\\') })",
    "if ($env:RSB_REMOVE -ne '1') { $parts += $env:RSB_DIR }",
    "[Environment]::SetEnvironmentVariable('Path', ($parts -join ';'), 'User')",
  ].join('; ');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
    env: { ...process.env, RSB_DIR: dir, RSB_REMOVE: remove ? '1' : '0' },
  });
  if (r.status !== 0) throw new Error(`could not change your PATH: ${(r.stderr || '').trim().slice(0, 300)}`);
}

function hubStatus() {
  return new Promise((resolve) => {
    const http = require('http');
    const req = http.get({ host: '127.0.0.1', port: PORT, path: '/status', timeout: 3000 }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        try {
          const j = JSON.parse(body);
          resolve(j && (j.app === 'robloxstudio-bridge' || j.app === 'claude-bridge') ? j : { foreign: true });
        } catch {
          resolve({ foreign: true });
        }
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}

function portUsed() {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port: PORT });
    s.setTimeout(2000);
    s.on('connect', () => {
      s.destroy();
      resolve(true);
    });
    s.on('timeout', () => {
      s.destroy();
      resolve(false);
    });
    s.on('error', () => resolve(false));
  });
}

function openUrl(url) {
  if (WIN) spawn('cmd.exe', ['/c', 'start', '""', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

function osName() {
  try {
    return `${os.version()} (${os.release()})`;
  } catch {
    return `${os.type()} ${os.release()}`;
  }
}

const LABEL = { added: 'added', updated: 'updated', already: 'already set up', removed: 'removed', absent: 'not there', manual: 'needs a manual step', error: 'FAILED' };

// ---------------- the setup ----------------
async function runSetup(opts = {}) {
  const dry = !!opts.dryRun;
  const apps = require('./apps');
  const harnesses = require('./harnesses');
  const figmaPlugin = require('./figma-plugin');
  const steps = [];
  const notes = [];
  const would = (s) => (dry ? `would be ${s}` : s);

  async function step(id, title, fn) {
    const s = { id, title, status: 'ok', detail: '' };
    steps.push(s);
    if (opts.skip && opts.skip.has(id)) {
      s.status = 'skip';
      s.detail = 'skipped (--skip)';
    } else {
      try {
        Object.assign(s, (await fn(s)) || {});
      } catch (e) {
        s.status = 'fail';
        s.detail = e.message;
        s.error = e;
        report.recordError({ source: 'setup', where: id, message: e.message, stack: e.stack, detail: e.detail });
      }
    }
    out(`  ${MARKS[s.status] || '?'} ${s.title.padEnd(15)} ${s.detail}`);
    if (s.status === 'fail' && s.error && s.error.detail) out(paint('90', s.error.detail.replace(/^/gm, '      ')));
    return s;
  }

  // install a missing app? (asks, unless --yes; nobody to ask and no --yes means no)
  async function want(id, question) {
    if (opts.skip && opts.skip.has(`install-${id}`)) return false;
    if (dry) return false;
    if (opts.yes) return true;
    const a = await ask(question, true);
    return a === true;
  }

  out(paint('1', `Roblox Studio Bridge ${VERSION} ${dry ? 'check' : 'setup'}`));

  // 1. system
  await step('system', 'System', () => {
    const major = Number(process.versions.node.split('.')[0]);
    if (major < 18) throw new Error(`Node.js ${process.versions.node} is too old (18 or newer is needed). Run setup.cmd: it installs a private copy of Node.js.`);
    if (!WIN) return { status: 'warn', detail: `${osName()}: the setup is made for Windows; only the AI tool part works here` };
    return { detail: `${osName()}, Node.js ${process.versions.node}` };
  });

  // 2. files
  const from = installedVersion(DEST);
  const sameDir = samePath(SOURCE, DEST);
  let filesChanged = false;
  await step('files', 'Bridge files', () => {
    if (sameDir) return { detail: `${DEST} (${VERSION})` };
    if (dry) return { status: from === VERSION ? 'ok' : 'todo', detail: from ? (from === VERSION ? `${VERSION} installed in ${DEST}` : `${from} installed; ${VERSION} would be installed`) : `${VERSION} would be installed in ${DEST}` };
    const before = fingerprint(path.join(DEST, 'bridge'));
    copyInstall();
    filesChanged = fingerprint(path.join(DEST, 'bridge')) !== before;
    return { status: 'done', detail: `${from ? (from === VERSION ? `${VERSION} refreshed` : `updated ${from} -> ${VERSION}`) : `${VERSION} installed`} in ${DEST}` };
  });
  // the files the steps below install, and the paths written into settings (always the installed copy)
  const R = dry && !sameDir ? SOURCE : DEST;
  const server = { command: process.execPath, args: [path.join(DEST, 'bridge', 'mcp-server.js')] };
  const cfg = loadConfig();

  if (WIN) {
    // 3. Roblox Studio
    await step('studio', 'Roblox Studio', async () => {
      let studio = apps.findStudio();
      let installedNow = false;
      if (!studio && (await want('studio', 'Roblox Studio is not installed. Download and install it now (with its official installer from roblox.com)?'))) {
        studio = await apps.installStudio({ onProgress: progress('Downloading the Roblox Studio installer'), log: (m) => out(`    ${m}`) });
        installedNow = true;
        notes.push('Roblox Studio: sign in to Studio (only once), then open or create a place: the bridge plugin connects by itself.');
      }
      const p = apps.installStudioPlugin({ source: path.join(R, 'roblox', 'RobloxStudioBridge.lua'), dryRun: dry });
      const parts = [studio ? (installedNow ? 'installed now' : 'found') : 'NOT installed', `plugin ${p.status === 'already' ? 'up to date' : would(p.status)}`];
      if (p.status !== 'already' && !dry && apps.studioRunning()) notes.push('Roblox Studio: save your place and open it again (or restart Studio) so it loads the new plugin.');
      const pluginLog = report.studioPluginLines(5) || [];
      const lastLine = pluginLog[pluginLog.length - 1] || '';
      if (/can't reach the bridge/i.test(lastLine) && p.status === 'already') {
        parts.push(`last Studio session said: ${lastLine.replace(/.*\[Roblox Studio Bridge\]\s*/, '').slice(0, 160)}`);
        return { status: 'warn', detail: parts.join(' · ') };
      }
      if (!studio) {
        notes.push('Roblox Studio: install it from https://create.roblox.com (or run the setup again and answer yes), then open a place.');
        return { status: 'todo', detail: parts.join(' · ') };
      }
      return { status: p.status === 'already' && !installedNow ? 'ok' : 'done', detail: parts.join(' · ') };
    });

    // 4. Blender
    await step('blender', 'Blender', async () => {
      let b = apps.detectBlender(cfg.blender.path);
      let installedNow = false;
      const tooOld = b && b.tooOld;
      if (!b || tooOld) {
        let lookupError = null;
        const rel = dry || (opts.skip && opts.skip.has('install-blender')) ? null : await apps.latestBlender().catch((e) => ((lookupError = e), null));
        const v = rel ? ` ${rel.version}` : '';
        const q = tooOld
          ? `Your Blender (${b.version}) is too old for the bridge (needs ${apps.BLENDER_MIN.join('.')}+). Download and install Blender${v} too (about 400 MB, no admin needed)?`
          : `Blender is not installed. Download and install Blender${v} (about 400 MB, for this user only, no admin needed)?`;
        if (await want('blender', q)) {
          if (!rel) throw new Error(`could not look up the latest Blender: ${lookupError ? lookupError.message : 'unknown problem'}`);
          b = { ...(await apps.installBlender({ release: rel, onProgress: progress(`Downloading Blender ${rel.version}`), log: (m) => out(`    ${m}`) })), tooOld: false };
          installedNow = true;
        }
      }
      if (!b) {
        notes.push('Blender: install it from https://www.blender.org (or run the setup again and answer yes). The bridge then uses it hidden in the background.');
        return { status: 'todo', detail: dry ? 'NOT installed (setup would offer to install it)' : 'NOT installed' };
      }
      if (b.tooOld) return { status: 'warn', detail: `Blender ${b.version} is too old (needs ${apps.BLENDER_MIN.join('.')}+)` };
      const a = apps.installBlenderAddon(b, { dryRun: dry, root: R });
      return {
        status: installedNow || (a.status !== 'already' && !dry) ? 'done' : a.status === 'already' ? 'ok' : 'todo',
        detail: `${installedNow ? `installed ${b.version}` : `${b.version} found`} · ${a.status === 'already' ? 'add-on up to date' : dry ? `add-on ${would(a.status)}` : a.detail}`,
      };
    });

    // 5. Figma
    await step('figma', 'Figma', async () => {
      let f = apps.findFigma();
      let installedNow = false;
      if (!f && (await want('figma', 'Figma is not installed. Download and install the Figma desktop app (about 160 MB, for this user only)?'))) {
        f = await apps.installFigma({ onProgress: progress('Downloading Figma'), log: (m) => out(`    ${m}`) });
        installedNow = true;
      }
      if (!f) {
        notes.push('Figma: install the desktop app from https://www.figma.com/downloads (or run the setup again and answer yes). Figma links also work without the app: RobloxStudioBridge figma-token');
        return { status: 'todo', detail: dry ? 'NOT installed (setup would offer to install it)' : 'NOT installed' };
      }
      const manifestPath = path.join(DEST, 'figma', 'manifest.json');
      let r;
      if (dry) {
        const st = exists(manifestPath) ? figmaPlugin.state({ manifestPath }) : { registered: false };
        r = { status: st.registered ? 'already' : 'would-add' };
      } else {
        if (installedNow) {
          await new Promise((res) => setTimeout(res, 4000)); // the new Figma starts by itself; let it settle before closing it
          if (apps.figmaRunning()) await apps.stopFigma();
        }
        r = figmaPlugin.register({ manifestPath });
        if (r.status === 'figma-open') {
          const ok =
            opts.restartFigma ||
            (await ask('Figma is open. To add the bridge plugin, the setup has to close Figma and open it again once (your files are kept in Figma). Do that now?', false)) === true;
          if (ok && (await apps.stopFigma())) {
            r = figmaPlugin.register({ manifestPath });
            apps.startApp(f.exe);
          }
        }
        if (installedNow) {
          apps.startApp(f.exe);
          notes.push('Figma: sign in to Figma in the window that just opened (only once). After that the bridge opens Figma hidden in the background by itself.');
        }
      }
      const links = cfg.figma.token ? 'Figma links ready' : 'Figma links optional (RobloxStudioBridge figma-token)';
      if (r.status === 'figma-open') {
        notes.push('Figma: quit Figma once (right-click its tray icon > Quit, or close all its windows) and run the setup again to add the bridge plugin. The bridge also adds it by itself the next time it starts Figma.');
        return { status: 'todo', detail: `found · plugin not added yet (Figma is open) · ${links}` };
      }
      if (r.status === 'error') throw new Error(`could not add the Figma plugin: ${r.detail}`);
      const added = r.status === 'added' || r.status === 'updated';
      return {
        status: installedNow || added ? 'done' : r.status === 'would-add' ? 'todo' : 'ok',
        detail: `${installedNow ? 'installed now' : 'found'} · plugin ${r.status === 'already' ? 'added' : r.status === 'would-add' ? 'would be added' : r.status} · ${links}`,
      };
    });
  }

  // 6. AI tools
  await step('ai', 'AI tools', () => {
    const results = harnesses.register({ server, dryRun: dry });
    const found = results.filter((r) => r.found);
    if (!found.length) {
      notes.push('AI tools: none found. Install Claude Code, Codex, Cursor, VS Code, Windsurf, Gemini CLI, ... and run "RobloxStudioBridge setup" again to connect them.');
      return { status: 'todo', detail: 'no AI tools found on this computer' };
    }
    const changed = found.filter((r) => r.status === 'added' || r.status === 'updated');
    for (const r of changed) if (!dry) notes.push(`${r.name}: ${r.after} to load the RobloxStudioBridge tools.`);
    for (const r of found.filter((x) => x.status === 'manual')) notes.push(`${r.name}: ${r.detail}. Add this to ${r.file} yourself:\n${String(r.snippet || '').replace(/^/gm, '      ')}`);
    const failed = found.filter((r) => r.status === 'error');
    const names = [...new Set(found.map((r) => r.name))].map((n) => {
      const rs = found.filter((r) => r.name === n);
      const st = rs.find((r) => r.status === 'error') || rs.find((r) => r.status !== 'already') || rs[0];
      return `${n} (${dry && ['added', 'updated'].includes(st.status) ? `would be ${st.status}` : LABEL[st.status] || st.status})`;
    });
    if (failed.length) {
      const e = new Error(`${names.join(', ')}`);
      e.detail = failed.map((r) => `${r.name}: ${r.file}: ${r.detail}`).join('\n');
      throw e;
    }
    return { status: changed.length && !dry ? 'done' : dry && changed.length ? 'todo' : found.some((r) => r.status === 'manual') ? 'warn' : 'ok', detail: names.join(', ') };
  });

  // 7. background: start with Windows, PATH, the hub itself
  await step('background', 'Background', async () => {
    const parts = [];
    let status = 'ok';
    if (WIN && !(opts.skip && opts.skip.has('path'))) {
      const has = userPathHas(DEST);
      if (!has && !dry) {
        editUserPath(DEST, false);
        parts.push('RobloxStudioBridge command added (new terminals)');
        status = 'done';
      } else if (!has) parts.push('RobloxStudioBridge command would be added to PATH');
    }
    if (dry) {
      const lnk = process.env.APPDATA && path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'Roblox Studio Bridge.lnk');
      const s = await hubStatus();
      parts.unshift(lnk && exists(lnk) ? 'starts with Windows' : 'does NOT start with Windows yet');
      if (s && s.foreign) return { status: 'fail', detail: `another program is using port ${PORT}, so the bridge cannot run` };
      if (s) parts.push(`bridge ${s.version} running${s.version !== VERSION ? ` (${VERSION} would replace it)` : ''}`);
      else parts.push((await portUsed()) ? `port ${PORT} is used by another program` : 'bridge not running (starts when needed)');
      if (!(lnk && exists(lnk)) || (s && s.version !== VERSION)) status = 'todo';
      return { status, detail: parts.join(' · ') };
    }
    const args = [path.join(DEST, 'bridge', 'cli.js'), 'hub-setup'];
    if (opts.skip && opts.skip.has('autostart')) args.push('--no-autostart');
    if (filesChanged) args.push('--restart');
    const r = spawnSync(process.execPath, args, { encoding: 'utf8', windowsHide: true, timeout: 120000, cwd: DEST });
    const line = String(r.stdout || '').split(/\r?\n/).find((l) => l.startsWith('HUB_SETUP '));
    let info = null;
    try {
      info = JSON.parse(line.slice(10));
    } catch {}
    if (!info) {
      const e = new Error('could not start the bridge');
      e.detail = `${r.stdout || ''}\n${r.stderr || ''}`.trim().split(/\r?\n/).slice(-20).join('\n');
      throw e;
    }
    parts.unshift(info.autostart ? 'starts with Windows (hidden, low priority)' : 'does not start with Windows');
    if (!info.version) {
      const e = new Error(`${parts.join(' · ')} · the bridge did not start (port ${PORT}${info.port_used ? ' is used by another program' : ''})`);
      e.detail = info.log_tail || '';
      throw e;
    }
    parts.push(`bridge ${info.version} running`);
    if (info.restarted) parts.push('restarted');
    return { status: status === 'done' || info.restarted || info.autostart_changed ? 'done' : 'ok', detail: parts.join(' · ') };
  });

  const failed = steps.filter((s) => s.status === 'fail');
  return { steps, notes, failed, version: VERSION, dry };
}

// A check without any output (the status page's setup check).
async function quietCheck() {
  const was = QUIET;
  QUIET = true;
  try {
    return await runSetup({ dryRun: true, skip: new Set() });
  } finally {
    QUIET = was;
  }
}

// ---------------- reports ----------------
async function makeReport({ problem, checks, copy = false } = {}) {
  if (!checks) {
    const wasQuiet = QUIET;
    QUIET = true;
    try {
      checks = (await runSetup({ dryRun: true, skip: new Set() })).steps;
    } catch (e) {
      checks = [{ title: 'Check', status: 'fail', detail: e.message }];
    } finally {
      QUIET = wasQuiet;
    }
  }
  const failing = checks.filter((c) => c.status === 'fail');
  const title = problem ? `Problem: ${String(problem).split('\n')[0].slice(0, 90)}` : failing.length ? `Setup problem: ${failing.map((f) => f.title).join(', ')}` : 'Roblox Studio Bridge report';
  const text = report.buildReport({
    title,
    problem: problem || (failing.length ? failing.map((f) => `${f.title}: ${f.detail}${f.error && f.error.detail ? `\n${f.error.detail}` : ''}`).join('\n') : null),
    checks,
  });
  const file = report.saveReport(text, failing.length || problem ? 'problem' : 'report');
  const copied = copy ? report.copyToClipboard(text) : false;
  return { file, text, copied, title, issue: report.issueLink(title) };
}

async function finish(result, { interactive = process.stdin.isTTY } = {}) {
  const { notes, failed, dry } = result;
  if (notes.length) {
    out('');
    out(paint('1', dry ? 'To finish:' : 'What to do now:'));
    for (const n of notes) out(`  - ${n}`);
  }
  out('');
  if (!failed.length) {
    const todo = result.steps.filter((s) => s.status === 'todo');
    if (dry && todo.length) out(`Run setup.cmd (or: RobloxStudioBridge setup) to do the ${MARKS.todo} parts: ${todo.map((s) => s.title).join(', ')}.`);
    out(paint('32', dry ? 'Check done.' : 'Setup done.') + ` Status any time: RobloxStudioBridge  (or http://localhost:${PORT})`);
    return 0;
  }
  out(paint('31', `${failed.length === 1 ? 'One part' : `${failed.length} parts`} did not work: ${failed.map((f) => f.title).join(', ')}.`));
  const r = await makeReport({ checks: result.steps, copy: true });
  out(report.howToReport(r.file, r.copied));
  if (interactive && (await ask('Open the page to report it now?', false)) === true) openUrl(r.issue);
  return 1;
}

// ---------------- uninstall ----------------
async function uninstall(opts = {}) {
  const dry = !!opts.dryRun;
  const harnesses = require('./harnesses');
  const apps = require('./apps');
  const figmaPlugin = require('./figma-plugin');
  out(paint('1', 'Removing Roblox Studio Bridge'));
  const line = (status, title, detail) => out(`  ${MARKS[status]} ${title.padEnd(15)} ${detail}`);
  const cli = path.join(DEST, 'bridge', 'cli.js');
  if (!dry && exists(cli)) {
    spawnSync(process.execPath, [cli, 'autostart', 'off'], { windowsHide: true, timeout: 30000 });
    spawnSync(process.execPath, [cli, 'stop'], { windowsHide: true, timeout: 30000 });
  }
  line('done', 'Background', dry ? 'would stop the bridge and its start-with-Windows shortcut' : 'stopped; no longer starts with Windows');
  const ai = harnesses.register({ remove: true, dryRun: dry }).filter((r) => r.found && r.status !== 'absent');
  line(ai.some((r) => r.status === 'error') ? 'warn' : 'done', 'AI tools', ai.length ? ai.map((r) => `${r.name} (${r.status})`).join(', ') : 'nothing to remove');
  if (WIN) {
    const p = apps.installStudioPlugin({ remove: true, dryRun: dry });
    line('done', 'Roblox Studio', `plugin ${p.status}`);
    const f = figmaPlugin.register({ manifestPath: path.join(DEST, 'figma', 'manifest.json'), remove: true, dryRun: dry });
    line(f.status === 'figma-open' ? 'todo' : 'done', 'Figma', f.status === 'figma-open' ? 'close Figma and run this again to remove its plugin (or remove it in Figma: Plugins > Development)' : `plugin ${f.status}`);
    line('info', 'Blender', 'add-on left in place (turn it off in Blender: Edit > Preferences > Add-ons)');
    if (!dry) {
      try {
        editUserPath(DEST, true);
        line('done', 'PATH', 'RobloxStudioBridge command removed');
      } catch (e) {
        line('warn', 'PATH', e.message);
      }
    }
  }
  out('');
  out(`Your settings, checkpoints and Blender scene are still in ${DEST}. Delete that folder to remove everything.`);
  return 0;
}

// ---------------- entry ----------------
async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  try {
    if (opts.uninstall) return await uninstall(opts);
    if (opts.json) {
      // for the setup check page: one line of JSON, nothing else
      const r = await quietCheck();
      console.log('SETUP_CHECK ' + JSON.stringify({ version: r.version, steps: r.steps.map(({ id, title, status, detail }) => ({ id, title, status, detail })), notes: r.notes }));
      return 0;
    }
    if (opts.report) {
      out('Checking the setup and collecting recent errors and logs...');
      const r = await makeReport({ problem: opts.problem, copy: true });
      out(report.howToReport(r.file, r.copied));
      if ((await ask('Open the page to report it now?', false)) === true) openUrl(r.issue);
      return 0;
    }
    const result = await runSetup(opts);
    return await finish(result);
  } catch (e) {
    report.recordError({ source: 'setup', where: 'main', message: e.message, stack: e.stack });
    out(paint('31', `The setup stopped: ${e.message}`));
    try {
      const text = report.buildReport({ title: `Setup crashed: ${e.message.slice(0, 80)}`, problem: e });
      const file = report.saveReport(text, 'problem');
      out(report.howToReport(file, report.copyToClipboard(text)));
    } catch {}
    return 1;
  }
}

module.exports = { runSetup, quietCheck, makeReport, finish, uninstall, main, parseArgs, SKIPPABLE, ONLY_PARTS };

if (require.main === module) main().then((code) => process.exit(code));
