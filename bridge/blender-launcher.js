'use strict';
// Starts Blender without a window (blender -b + blender/headless_worker.py) so the AI and Roblox can use Blender
// even when you haven't opened it. Runs at below-normal priority and quits by itself when idle.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { HOME_DIR, loadConfig } = require('./config');

const WORKER = path.join(__dirname, '..', 'blender', 'headless_worker.py');

function versionKey(name) {
  return (name.match(/\d+/g) || []).map(Number).reduce((acc, n) => acc * 1000 + n, 0);
}

function findBlender(configured) {
  if (configured && fs.existsSync(configured)) return configured;
  const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs')].filter(Boolean);
  const found = [];
  for (const root of roots) {
    const base = path.join(root, 'Blender Foundation');
    let dirs = [];
    try {
      dirs = fs.readdirSync(base);
    } catch {
      continue;
    }
    for (const d of dirs) {
      const exe = path.join(base, d, process.platform === 'win32' ? 'blender.exe' : 'blender');
      if (fs.existsSync(exe)) found.push({ exe, key: versionKey(d) });
    }
  }
  found.sort((a, b) => b.key - a.key);
  if (found.length) return found[0].exe;
  if (process.platform === 'darwin' && fs.existsSync('/Applications/Blender.app/Contents/MacOS/Blender')) return '/Applications/Blender.app/Contents/MacOS/Blender';
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const out = execFileSync(cmd, ['blender'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split(/\r?\n/)[0].trim();
    if (out && fs.existsSync(out)) return out;
  } catch {}
  return null;
}

// options.config: () => config object (defaults to reading config.json each time, so changes apply without a restart)
function createBlenderLauncher({ port, log = () => {}, config = loadConfig, worker = WORKER, logFile } = {}) {
  let child = null;
  let lastSpawn = 0;
  let quickFails = 0;
  let disabledReason = null;

  const settings = () => (config() || {}).blender || {};

  function running() {
    return !!child && child.exitCode === null && child.signalCode === null;
  }

  function mode() {
    return settings().background || 'on_demand';
  }

  function launch(reason) {
    const s = settings();
    if (s.background === 'off') return { ok: false, reason: 'background Blender is turned off (RobloxStudioBridge blender on)' };
    if (disabledReason) return { ok: false, reason: disabledReason };
    if (running()) return { ok: true, starting: true };
    if (Date.now() - lastSpawn < 15000) return { ok: true, starting: true };
    const exe = findBlender(s.path);
    if (!exe) return { ok: false, reason: 'Blender is not installed (or set its path with: RobloxStudioBridge blender-path "C:\\...\\blender.exe")' };
    if (!fs.existsSync(worker)) return { ok: false, reason: `missing ${worker}` };
    const workspace = s.workspace || path.join(HOME_DIR, 'blender-workspace.blend');
    const idle = Number.isFinite(Number(s.idle_minutes)) ? Number(s.idle_minutes) : 20;
    const args = ['-b'];
    if (fs.existsSync(workspace)) args.push(workspace);
    args.push('--python', worker, '--', '--bridge', `http://127.0.0.1:${port}`, '--idle-minutes', String(s.background === 'always' ? 0 : idle), '--workspace', workspace);
    const outPath = logFile || path.join(fs.existsSync(HOME_DIR) ? HOME_DIR : os.tmpdir(), 'blender-background.log');
    let out = 'ignore';
    try {
      out = fs.openSync(outPath, 'a');
    } catch {}
    lastSpawn = Date.now();
    try {
      child = spawn(exe, args, { detached: true, stdio: ['ignore', out, out], windowsHide: true });
    } catch (e) {
      return { ok: false, reason: `could not start Blender: ${e.message}` };
    } finally {
      if (typeof out === 'number') fs.closeSync(out);
    }
    const started = lastSpawn;
    const me = child;
    try {
      os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
    } catch {}
    child.unref();
    child.on('error', (e) => log(`background Blender error: ${e.message}`));
    child.on('exit', (code) => {
      log(`background Blender exited (code ${code})`);
      if (Date.now() - started < 20000 && code !== 0) {
        quickFails++;
        if (quickFails >= 3) {
          disabledReason = `background Blender keeps failing to start; see ${outPath}`;
          log(disabledReason);
        }
      } else quickFails = 0;
      if (child === me) child = null;
    });
    log(`started background Blender (${reason || 'needed'}): pid ${child.pid}`);
    return { ok: true, started: true, pid: child.pid };
  }

  function stop() {
    if (running()) {
      try {
        child.kill();
      } catch {}
    }
  }

  return {
    launch,
    stop,
    running,
    mode,
    info: () => ({ mode: mode(), running: running(), pid: running() ? child.pid : null, problem: disabledReason }),
  };
}

module.exports = { createBlenderLauncher, findBlender, WORKER };
