#!/usr/bin/env node
'use strict';
// RobloxStudioBridge control script. Run "RobloxStudioBridge help" for the commands.
const fs = require('fs');
const http = require('http');
const path = require('path');
const readline = require('readline');
const { spawn, spawnSync } = require('child_process');
const { HOME_DIR, CONFIG_PATH, loadConfig, saveConfig, updateConfig } = require('./config');
const { VERSION, DEFAULT_PORT } = require('./bridge');

const PORT = Number(process.env.ROBLOXSTUDIO_BRIDGE_PORT || process.env.CLAUDE_BRIDGE_PORT) || DEFAULT_PORT;
const ROOT = path.resolve(__dirname, '..');
const BRIDGE_JS = path.join(__dirname, 'bridge.js');
const VBS = path.join(__dirname, 'start-hidden.vbs');
const LOG = path.join(HOME_DIR, 'bridge.log');
const BLENDER_LOG = path.join(HOME_DIR, 'blender-background.log');
const STATUS_URL = `http://localhost:${PORT}`;
const STARTUP_DIR = process.env.APPDATA ? path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup') : null;
const STARTUP_LNK = STARTUP_DIR ? path.join(STARTUP_DIR, 'Roblox Studio Bridge.lnk') : null;
// names used before the rename to Roblox Studio Bridge (cleaned up by setup)
const LEGACY = {
  hubIds: ['claude-bridge'],
  home: process.env.ROBLOXSTUDIO_BRIDGE_LEGACY_HOME || path.join(require('os').homedir(), 'ClaudeBridge'),
  startupLnk: STARTUP_DIR ? path.join(STARTUP_DIR, 'Claude Bridge.lnk') : null,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function openUrl(url) {
  const opener = process.platform === 'win32' ? ['cmd.exe', ['/c', 'start', '""', url]] : [process.platform === 'darwin' ? 'open' : 'xdg-open', [url]];
  spawn(opener[0], opener[1], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}
const say = (...a) => console.log(...a);

function request(method, p, body, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = http.request(
      { host: '127.0.0.1', port: PORT, method, path: p, timeout: timeoutMs, headers: data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {} },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          let json = null;
          try {
            json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {}
          resolve({ code: res.statusCode, json });
        });
      }
    );
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
    if (data) req.write(data);
    req.end();
  });
}

async function hubStatus() {
  const r = await request('GET', '/status');
  return r && r.json && (r.json.app === 'robloxstudio-bridge' || LEGACY.hubIds.includes(r.json.app)) ? r.json : null;
}

async function startHub() {
  const s = await hubStatus();
  if (s) return s;
  fs.mkdirSync(HOME_DIR, { recursive: true });
  const child = spawn(process.execPath, [BRIDGE_JS, '--port', String(PORT), '--log', LOG], { detached: true, stdio: 'ignore', windowsHide: true, cwd: ROOT });
  child.unref();
  for (let i = 0; i < 40; i++) {
    await sleep(150);
    const st = await hubStatus();
    if (st) return st;
  }
  return null;
}

// Node processes running this install's bridge.js (used only when an old hub has no /control endpoint).
function hubProcesses() {
  if (process.platform !== 'win32') return [];
  const ps = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | ForEach-Object { \"$($_.ProcessId)`t$($_.CommandLine)\" }"],
    { encoding: 'utf8', windowsHide: true }
  );
  const target = BRIDGE_JS.toLowerCase();
  return (ps.stdout || '')
    .split(/\r?\n/)
    .map((l) => l.split('\t'))
    .filter(([pid, cmd]) => pid && cmd && cmd.toLowerCase().includes(target) && Number(pid) !== process.pid)
    .map(([pid]) => Number(pid));
}

async function stopHub() {
  if (!(await hubStatus())) return true;
  const r = await request('POST', '/control', { action: 'shutdown' });
  if (!r || r.code !== 200) {
    for (const pid of hubProcesses()) {
      try {
        process.kill(pid);
      } catch {}
    }
  }
  for (let i = 0; i < 30; i++) {
    await sleep(150);
    if (!(await hubStatus())) return true;
  }
  return false;
}

// ---- start with Windows ----
function autostartEnabled() {
  return !!STARTUP_LNK && fs.existsSync(STARTUP_LNK);
}

function setAutostart(on) {
  if (process.platform !== 'win32' || !STARTUP_LNK) throw new Error('Starting with the computer is only set up automatically on Windows.');
  if (!on) {
    if (fs.existsSync(STARTUP_LNK)) fs.unlinkSync(STARTUP_LNK);
    return;
  }
  const wscript = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wscript.exe');
  const useVbs = fs.existsSync(wscript) && fs.existsSync(VBS);
  const script = [
    '$ws = New-Object -ComObject WScript.Shell',
    '$s = $ws.CreateShortcut($env:CB_LNK)',
    '$s.TargetPath = $env:CB_TARGET',
    '$s.Arguments = $env:CB_ARGS',
    '$s.WorkingDirectory = $env:CB_ROOT',
    "$s.Description = 'Starts the Roblox Studio Bridge in the background'",
    '$s.WindowStyle = 7',
    '$s.Save()',
  ].join('; ');
  fs.mkdirSync(path.dirname(STARTUP_LNK), { recursive: true });
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      CB_LNK: STARTUP_LNK,
      CB_TARGET: useVbs ? wscript : process.execPath,
      CB_ARGS: useVbs ? `"${VBS}" "${process.execPath}"` : `"${BRIDGE_JS}" --log "${LOG}"`,
      CB_ROOT: ROOT,
    },
  });
  if (r.status !== 0 || !fs.existsSync(STARTUP_LNK)) throw new Error(`could not create the startup shortcut: ${(r.stderr || '').trim()}`);
}

// ---- moving over from the old name (Claude Bridge) ----
// Copies the old settings and the hidden Blender's scene into the new folder (never overwriting) and removes the old
// start-with-Windows shortcut. The old folder itself is removed by install.ps1.
function migrateLegacy() {
  if (path.resolve(LEGACY.home) !== path.resolve(HOME_DIR) && fs.existsSync(LEGACY.home)) {
    fs.mkdirSync(HOME_DIR, { recursive: true });
    for (const name of ['config.json', 'blender-workspace.blend']) {
      const from = path.join(LEGACY.home, name);
      const to = path.join(HOME_DIR, name);
      if (fs.existsSync(from) && !fs.existsSync(to)) {
        fs.copyFileSync(from, to);
        say(`Moved over ${name} from ${LEGACY.home}`);
      }
    }
  }
  if (LEGACY.startupLnk && fs.existsSync(LEGACY.startupLnk)) {
    fs.unlinkSync(LEGACY.startupLnk);
    say('Removed the old "Claude Bridge" startup shortcut.');
  }
}

// ---- Figma token ----
function askHidden(question) {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) {
      // piped in (e.g. from a password manager): read one line
      let data = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (d) => (data += d));
      process.stdin.on('end', () => resolve(data.split(/\r?\n/)[0].trim()));
      return;
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    let muted = false;
    rl._writeToOutput = (s) => {
      if (!muted) rl.output.write(s);
    };
    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write('(hidden)\n');
      resolve(answer.trim());
    });
    muted = true;
  });
}

async function checkFigmaToken(token) {
  try {
    const res = await fetch(`${(process.env.FIGMA_API_URL || 'https://api.figma.com/v1').replace(/\/+$/, '')}/me`, { headers: { 'X-Figma-Token': token }, signal: AbortSignal.timeout(15000) });
    const body = await res.json().catch(() => ({}));
    if (res.ok) return { ok: true, who: body.handle || body.email || 'your account' };
    return { ok: false, invalid: /invalid token/i.test(String(body.err || body.message || '')), detail: `${res.status} ${body.err || body.message || ''}`.trim() };
  } catch (e) {
    return { ok: false, offline: true, detail: e.message };
  }
}

// ---- output ----
const NAMES = { ai: 'AI agent', roblox: 'Roblox Studio', blender: 'Blender', figma: 'Figma' };
const MODES = { on_demand: 'on (starts when needed)', always: 'always running', off: 'off' };

function describe(s, cfg) {
  const lines = [];
  if (!s) lines.push(`Roblox Studio Bridge ${VERSION}: NOT running  (start it with: RobloxStudioBridge start)`);
  else lines.push(`Roblox Studio Bridge ${s.version}: running on port ${s.port}, up ${Math.round(s.uptime_s / 60)} min${s.version !== VERSION ? `  (installed ${VERSION}: run RobloxStudioBridge restart)` : ''}`);
  if (s) {
    for (const n of ['ai', 'roblox', 'blender', 'figma']) {
      const c = s.clients[n] || {};
      let detail = c.info ? Object.entries(c.info).filter(([k]) => k !== 'pid' && k !== 'background').map(([k, v]) => `${k}: ${v}`).join(', ') : '';
      let dot = c.online ? '●' : '○';
      let state = c.online ? 'connected' : 'not connected';
      if (c.online && c.info && c.info.background) detail = 'hidden background Blender (no window)';
      if (!c.online && n === 'blender') {
        const bg = s.background && s.background.blender;
        if (!bg || bg.mode === 'off') detail = 'open Blender to connect (background Blender is off)';
        else if (bg.problem) detail = `problem: ${bg.problem}`;
        else [dot, state, detail] = ['◐', 'ready', 'closed to save resources; a hidden Blender starts by itself when needed'];
      }
      if (!c.online && n === 'figma') {
        const fbg = s.background && s.background.figma;
        const links = !!(cfg.figma.token || process.env.FIGMA_TOKEN);
        if (fbg && fbg.mode !== 'off' && !fbg.problem) [dot, state, detail] = ['◐', 'ready', `app closed; runs hidden in the background (not on your taskbar) with the plugin when needed${links ? ', and Figma links work' : ''}`];
        else if (links) [dot, state, detail] = ['◐', 'ready', `app closed; Figma links still work${fbg && fbg.problem ? ` (could not start the plugin: ${fbg.problem})` : ''}`];
        else detail = fbg && fbg.problem ? `could not start the plugin: ${fbg.problem}` : 'open the Roblox Studio Bridge plugin in Figma, or set up links: RobloxStudioBridge figma-token';
      }
      if (!c.online && n === 'roblox') detail = 'open Studio with a place (the plugin connects by itself)';
      if (!c.online && n === 'ai') detail = 'connects when Claude Code, Codex or another AI uses a bridge tool';
      lines.push(`  ${dot} ${NAMES[n].padEnd(14)} ${state.padEnd(13)}  ${detail}`);
    }
    lines.push('  (● connected now  ◐ ready, starts or works when needed  ○ needs you)');
  }
  const b = cfg.blender;
  lines.push('');
  lines.push(`Starts with Windows:  ${autostartEnabled() ? 'yes' : 'no  (turn on: RobloxStudioBridge autostart on)'}`);
  lines.push(`Background Blender:   ${MODES[b.background] || b.background}${b.background === 'on_demand' && Number(b.idle_minutes) > 0 ? `, quits after ${b.idle_minutes} min idle` : ''}`);
  const fm = Number(cfg.figma.idle_minutes);
  lines.push(
    `Figma app:            ${cfg.figma.app === 'off' ? 'off (start the plugin yourself)' : `runs hidden in the background (not on your taskbar) with the plugin when needed${Number.isFinite(fm) && fm > 0 ? `, closes after ${fm} min idle if you never opened it` : ''}`}`
  );
  lines.push(`Figma links:          ${cfg.figma.token ? 'ready' : 'not set up  (RobloxStudioBridge figma-token)'}`);
  lines.push(`Status page:          ${STATUS_URL}`);
  lines.push(`Settings:             ${CONFIG_PATH}`);
  return lines.join('\n');
}

const HELP = `Roblox Studio Bridge ${VERSION}

  RobloxStudioBridge                     show what is connected
  RobloxStudioBridge start | stop | restart
  RobloxStudioBridge open                open the status page in your browser
  RobloxStudioBridge autostart on|off    start the bridge (hidden) when you sign in to Windows
  RobloxStudioBridge blender on          hidden Blender starts when needed, quits when idle (default)
  RobloxStudioBridge blender always      keep a hidden Blender running
  RobloxStudioBridge blender off         only use a Blender window you opened
  RobloxStudioBridge blender idle <min>  minutes before the hidden Blender quits (0 = never)
  RobloxStudioBridge blender start|stop  start or stop the hidden Blender now
  RobloxStudioBridge blender path <exe>|auto
  RobloxStudioBridge figma-app on        open Figma hidden in the background and start its plugin when a tool needs it (default)
  RobloxStudioBridge figma-app off       only use the plugin when you started it yourself
  RobloxStudioBridge figma-app idle <min> close a Figma the bridge opened after this long idle (0 = never)
  RobloxStudioBridge figma-app start     start the Figma plugin now (opens Figma hidden in the background if needed)
  RobloxStudioBridge figma-token         save a Figma token so Figma links work with the Figma app closed
  RobloxStudioBridge figma-token clear   forget the saved token
  RobloxStudioBridge logs                show the latest log lines

  RobloxStudioBridge setup               install or repair everything (apps, plugins, AI tools, background)
  RobloxStudioBridge doctor              check everything and say what is missing (changes nothing)
  RobloxStudioBridge report [problem]    make a problem report to send to the developer (copied to the clipboard)
  RobloxStudioBridge ai                  add the MCP server to every AI tool found  (ai remove | ai check)
  RobloxStudioBridge figma-plugin        add the bridge plugin to Figma (figma-plugin restart: closes and reopens Figma)
  RobloxStudioBridge uninstall           remove the bridge from Studio, Figma, the AI tools and Windows startup
  RobloxStudioBridge update              get the newest version from GitHub (update check: only look; --yes: no question)
  RobloxStudioBridge updates on|off      the daily check for a new version (default on; it only tells you)
  RobloxStudioBridge setup-page          open the setup check page (every part with ✅/❌ and a Fix button)`;

async function main(argv) {
  const [cmd = 'status', sub, extra] = argv;
  switch (cmd) {
    case 'status':
      say(describe(await hubStatus(), loadConfig()));
      return 0;
    case 'start': {
      const s = await startHub();
      say(s ? `Roblox Studio Bridge ${s.version} is running. Status page: ${STATUS_URL}` : `Could not start the bridge. See ${LOG}`);
      return s ? 0 : 1;
    }
    case 'stop': {
      const ok = await stopHub();
      say(ok ? 'Roblox Studio Bridge stopped (and the hidden Blender with it). Your AI (through MCP) or an open Blender will start it again when needed.' : 'Could not stop the bridge.');
      return ok ? 0 : 1;
    }
    case 'restart': {
      if (!(await stopHub())) {
        say('Could not stop the running bridge.');
        return 1;
      }
      const s = await startHub();
      say(s ? `Roblox Studio Bridge ${s.version} restarted.` : `Could not start the bridge. See ${LOG}`);
      return s ? 0 : 1;
    }
    case 'open': {
      await startHub();
      openUrl(STATUS_URL);
      say(`Opened ${STATUS_URL}`);
      return 0;
    }
    case 'autostart': {
      if (sub !== 'on' && sub !== 'off') {
        say(`Starts with Windows: ${autostartEnabled() ? 'yes' : 'no'}   (RobloxStudioBridge autostart on|off)`);
        return 0;
      }
      setAutostart(sub === 'on');
      say(sub === 'on' ? 'The bridge will start hidden every time you sign in to Windows.' : 'The bridge will no longer start with Windows.');
      return 0;
    }
    case 'blender': {
      const modes = { on: 'on_demand', on_demand: 'on_demand', 'on-demand': 'on_demand', always: 'always', off: 'off' };
      if (modes[sub]) {
        updateConfig((c) => (c.blender.background = modes[sub]));
        if (modes[sub] === 'off') await request('POST', '/control', { action: 'background_stop', name: 'blender' });
        if (modes[sub] === 'always') await request('POST', '/control', { action: 'background_start', name: 'blender' });
        say(`Background Blender: ${MODES[modes[sub]]}.`);
        return 0;
      }
      if (sub === 'idle') {
        const n = Number(extra);
        if (!Number.isFinite(n) || n < 0) {
          say('Usage: RobloxStudioBridge blender idle <minutes>   (0 = never quit)');
          return 1;
        }
        updateConfig((c) => (c.blender.idle_minutes = n));
        say(n ? `The hidden Blender quits after ${n} min without work (applies the next time it starts).` : 'The hidden Blender keeps running until the bridge stops.');
        return 0;
      }
      if (sub === 'path') {
        if (!extra || extra === 'auto') updateConfig((c) => (c.blender.path = ''));
        else if (!fs.existsSync(extra)) {
          say(`No file at ${extra}`);
          return 1;
        } else updateConfig((c) => (c.blender.path = path.resolve(extra)));
        say(`Blender path: ${loadConfig().blender.path || 'found automatically'}`);
        return 0;
      }
      if (sub === 'start' || sub === 'stop') {
        if (!(await hubStatus())) {
          say('The bridge is not running (RobloxStudioBridge start).');
          return 1;
        }
        const r = await request('POST', '/control', { action: `background_${sub}`, name: 'blender' });
        const j = (r && r.json) || {};
        if (sub === 'stop') say(j.stopped ? 'Stopped the hidden Blender.' : 'No hidden Blender was running.');
        else say(j.already ? 'Blender is already connected.' : j.ok ? 'Starting the hidden Blender…' : `Could not start it: ${j.reason || j.error || 'unknown problem'}`);
        return j.ok === false ? 1 : 0;
      }
      say(describe(await hubStatus(), loadConfig()).split('\n').filter((l) => /Blender/.test(l)).join('\n'));
      say('\nChange it with: RobloxStudioBridge blender on|always|off|idle <min>|start|stop');
      return 0;
    }
    case 'figma-app': {
      if (sub === 'on' || sub === 'off') {
        updateConfig((c) => (c.figma.app = sub === 'on' ? 'on_demand' : 'off'));
        say(sub === 'on' ? 'Figma: tools open Figma hidden in the background and start the plugin by themselves when needed.' : 'Figma: the plugin is only used when you start it yourself in Figma.');
        return 0;
      }
      if (sub === 'idle') {
        const n = Number(extra);
        if (!Number.isFinite(n) || n < 0) {
          say('Usage: RobloxStudioBridge figma-app idle <minutes>   (0 = never close it)');
          return 1;
        }
        updateConfig((c) => (c.figma.idle_minutes = n));
        say(n ? `A Figma window the bridge opened closes after ${n} min without Figma work (unless you opened it up to use it).` : 'A Figma window the bridge opened stays open.');
        return 0;
      }
      if (sub === 'start') {
        if (!(await startHub())) {
          say(`Could not start the bridge. See ${LOG}`);
          return 1;
        }
        const r = await request('POST', '/control', { action: 'background_start', name: 'figma', ...(extra ? { url: extra } : {}) });
        const j = (r && r.json) || {};
        say(j.already ? 'The Figma plugin is already connected.' : j.ok ? 'Starting the Figma plugin (Figma opens hidden in the background if it is closed)…' : `Could not start it: ${j.reason || j.error || 'unknown problem'}`);
        return j.ok === false ? 1 : 0;
      }
      say(describe(await hubStatus(), loadConfig()).split('\n').filter((l) => /Figma/.test(l)).join('\n'));
      say('\nChange it with: RobloxStudioBridge figma-app on|off|idle <min>|start [figma link]');
      return 0;
    }
    case 'figma-token': {
      if (sub === 'clear') {
        updateConfig((c) => (c.figma.token = ''));
        say('Removed the saved Figma token.');
        return 0;
      }
      say('This lets your AI (Claude Code, Codex, ...) read Figma links while the Figma app is closed.');
      say('  1. In Figma, open the account menu > Settings > Security > Personal access tokens.');
      say('  2. Click "Generate new token" and give it "File content: Read" access.');
      say('  3. Copy the token and paste it below (it stays hidden), then press Enter.');
      say('');
      const token = await askHidden('Figma token: ');
      if (!token) {
        say('Nothing entered; no changes.');
        return 1;
      }
      const check = await checkFigmaToken(token);
      if (check.invalid) {
        say(`Figma says this token is not valid (${check.detail}). Nothing was saved.`);
        return 1;
      }
      updateConfig((c) => (c.figma.token = token));
      if (check.ok) say(`Saved. Figma accepted it (${check.who}).`);
      else if (check.offline) say(`Saved. (Could not reach Figma to check it: ${check.detail})`);
      else say(`Saved. (Figma could not confirm it from here: ${check.detail}. It will be checked the first time you use a link.)`);
      say(`It is stored only on this computer, in ${CONFIG_PATH}. Remove it any time with: RobloxStudioBridge figma-token clear`);
      return 0;
    }
    case 'logs': {
      for (const [label, file] of [['Bridge', LOG], ['Background Blender', BLENDER_LOG]]) {
        say(`--- ${label}: ${file}`);
        try {
          say(fs.readFileSync(file, 'utf8').trimEnd().split(/\r?\n/).slice(-Number(sub || 25)).join('\n'));
        } catch {
          say('(no log yet)');
        }
      }
      return 0;
    }
    case 'hub-setup': {
      // used by the setup (bridge/setup.js): default settings, start with Windows, run the newly installed version.
      // Prints one "HUB_SETUP {json}" line for the setup to read.
      const flags = argv.slice(1);
      migrateLegacy();
      if (!fs.existsSync(CONFIG_PATH)) saveConfig(loadConfig());
      const hadAutostart = autostartEnabled();
      if (process.platform === 'win32' && !flags.includes('--no-autostart')) setAutostart(true);
      const s = await hubStatus();
      let restarted = false;
      if (s && (s.version !== VERSION || flags.includes('--restart'))) {
        await stopHub();
        restarted = true;
      }
      const now = await startHub();
      let logTail = '';
      if (!now) {
        try {
          logTail = fs.readFileSync(LOG, 'utf8').trimEnd().split(/\r?\n/).slice(-15).join('\n');
        } catch {}
      }
      const info = { autostart: autostartEnabled(), autostart_changed: autostartEnabled() !== hadAutostart, version: now ? now.version : null, restarted: restarted && !!now, port: PORT, port_used: !now && !!(await request('GET', '/')), log_tail: logTail };
      say('HUB_SETUP ' + JSON.stringify(info));
      return now ? 0 : 1;
    }
    case 'setup':
    case 'install':
      return require('./setup').main(argv.slice(1));
    case 'doctor':
    case 'check':
      return require('./setup').main(['--check', ...argv.slice(1)]);
    case 'report':
      return require('./setup').main(['--report', ...argv.slice(1)]);
    case 'uninstall':
      return require('./setup').main(['--uninstall', ...argv.slice(1)]);
    case 'ai':
    case 'register': {
      const remove = sub === 'remove' || sub === 'off' || sub === '--remove';
      const results = require('./harnesses').register({ remove, dryRun: sub === 'check' || sub === '--dry-run' });
      const found = results.filter((r) => r.found);
      if (!found.length) say('No AI tools found on this computer.');
      for (const r of found) {
        say(`${r.name.padEnd(28)} ${r.status.padEnd(9)} ${r.file || ''}${r.detail ? `  (${r.detail})` : ''}`);
        if (r.snippet) say(r.snippet.replace(/^/gm, '    '));
      }
      if (!remove && found.some((r) => r.status === 'added' || r.status === 'updated')) say('\nRestart those apps (or start a new chat) to load the RobloxStudioBridge tools.');
      return found.some((r) => r.status === 'error') ? 1 : 0;
    }
    case 'figma-plugin': {
      const fp = require('./figma-plugin');
      let r = fp.register();
      if (r.status === 'figma-open' && (sub === '--restart-figma' || sub === 'restart')) {
        const apps = require('./apps');
        const f = apps.findFigma();
        if (await apps.stopFigma()) {
          r = fp.register();
          if (f) apps.startApp(f.exe);
        }
      }
      const msg = {
        already: 'The Roblox Studio Bridge plugin is already in Figma (Plugins > Development).',
        added: 'Added the Roblox Studio Bridge plugin to Figma.',
        updated: 'Updated the Roblox Studio Bridge plugin in Figma.',
        'figma-open': 'Figma is open: close it first, or run: RobloxStudioBridge figma-plugin restart  (closes and reopens Figma)',
      };
      say(msg[r.status] || `Could not add the plugin: ${r.detail || r.status}`);
      return r.status === 'error' || r.status === 'figma-open' ? 1 : 0;
    }
    case 'update': {
      const up = require('./update');
      say('Looking for a new version on GitHub...');
      const info = await up.check();
      if (!info.available) {
        say(`You have the newest version (${info.current}${up.compare(info.current, info.latest) > 0 ? `; GitHub has ${info.latest}` : ''}).`);
        return 0;
      }
      say(`Roblox Studio Bridge ${info.latest} is out (you have ${info.current}). ${info.page}`);
      if (info.notes) say(info.notes.split(/\r?\n/).slice(0, 15).map((l) => '  ' + l).join('\n'));
      if (sub === 'check') return 0;
      if (!argv.includes('--yes') && !argv.includes('-y')) {
        if (!process.stdin.isTTY) {
          say('Run "RobloxStudioBridge update --yes" to install it.');
          return 0;
        }
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        const a = await new Promise((r) => rl.question(`Update to ${info.latest} now? [Y/n] `, r));
        rl.close();
        if (/^n/i.test(String(a).trim())) return 0;
      }
      let last = -1;
      const r = await up.install({
        info,
        log: say,
        onProgress: (got, total) => {
          const pct = total ? Math.floor((got / total) * 10) * 10 : -1;
          if (pct >= 0 && pct !== last) {
            last = pct;
            say(`  ${pct}%`);
          }
        },
      });
      say(r.output ? r.output.trim().split(/\r?\n/).slice(-20).join('\n') : '');
      say(`Updated to ${r.latest}. Reopen your place in Roblox Studio (and restart your AI app) to load the new version.`);
      return 0;
    }
    case 'updates': {
      if (sub !== 'on' && sub !== 'off') {
        say(`The daily update check is ${(loadConfig().updates || 'notify') === 'off' ? 'off' : 'on'}. Change it: RobloxStudioBridge updates on|off`);
        return 0;
      }
      updateConfig((c) => {
        c.updates = sub === 'off' ? 'off' : 'notify';
      });
      say(sub === 'off' ? 'The bridge no longer looks for new versions. Look yourself any time: RobloxStudioBridge update check' : 'The bridge looks for a new version once a day and tells you (it never installs by itself).');
      return 0;
    }
    case 'setup-page': {
      await startHub();
      openUrl(`${STATUS_URL}/setup`);
      say(`Opened ${STATUS_URL}/setup`);
      return 0;
    }
    case 'help':
    case '--help':
    case '-h':
    case '/?':
      say(HELP);
      return 0;
    default:
      say(`Unknown command "${cmd}".\n\n${HELP}`);
      return 1;
  }
}

module.exports = { hubStatus, startHub, stopHub, setAutostart, autostartEnabled, migrateLegacy, describe, STARTUP_LNK, LOG, STATUS_URL };

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(`Error: ${e.message}`);
      try {
        const r = require('./report');
        r.recordError({ source: 'cli', where: process.argv[2] || 'status', message: e.message, stack: e.stack });
        console.error('If this keeps happening, run "RobloxStudioBridge report" and send the report to the developer.');
      } catch {}
      process.exit(1);
    }
  );
}
