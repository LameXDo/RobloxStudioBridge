'use strict';
// When an AI tool needs the Figma app (creating layers, reading the selection) and the Roblox Studio Bridge plugin is
// not running, this opens Figma hidden in the background and starts the plugin by itself (bridge/figma-autostart.ps1: Windows UI
// Automation, no mouse or keyboard), so nobody has to click Plugins > Development > Roblox Studio Bridge.
// A Figma window it opened is closed again after a while without Figma work, unless you opened it up to use it.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

// Plugin jobs that make Figma draw (rendering a frame, exporting images). A hidden or minimized Figma draws nothing, so these
// never finish there: while they run, the helper keeps Figma's window an invisible, click-through "ghost".
function needsDrawing(op, args) {
  if (op === 'screenshot') return true;
  if (op === 'export_selection') return !(args && args.include_images === false);
  return false;
}
const { loadConfig, readLastFigmaFile, writeLastFigmaFile } = require('./config');

const SCRIPT = path.join(__dirname, 'figma-autostart.ps1');

function defaultRunner(args) {
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return spawn(fs.existsSync(ps) ? ps : 'powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', SCRIPT, ...args], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

// runner(args) -> child process printing "RESULT {json}" as its last line (swappable for tests)
// ensurePlugin(): puts the bridge plugin in Figma's development plugins if it is missing (only possible while Figma is closed,
// which is exactly when the bridge is about to open it). Off when a test runner is passed in.
function createFigmaLauncher({ port, log = () => {}, config = loadConfig, runner = defaultRunner, platform = process.platform, checkEveryMs = 60000, ensurePlugin } = {}) {
  if (ensurePlugin === undefined) ensurePlugin = platform === 'win32' && runner === defaultRunner ? () => require('./figma-plugin').register() : null;
  let starter = null; // helper starting the plugin
  let closer = null; // helper closing an idle Figma window
  let lastFailure = null; // { at, reason }
  let opened = null; // { pid } the Figma window the bridge opened itself
  let lastActivity = Date.now();
  let starterDone = Promise.resolve(); // settles when the helper starting the plugin has finished
  let hold = null; // { users, file, child, ready } the helper keeping Figma drawing for render jobs
  let holdSeq = 0;

  const settings = () => (config() || {}).figma || {};
  const mode = () => (settings().app === 'off' ? 'off' : 'on_demand');
  const alive = (c) => !!c && c.exitCode === null && c.signalCode === null;
  const running = () => alive(starter);

  function runHelper(args, onResult) {
    const child = runner(args);
    let out = '';
    if (child.stdout) child.stdout.on('data', (d) => (out += d));
    if (child.stderr) child.stderr.on('data', (d) => (out += d));
    let done = false;
    const finish = (fallback) => {
      if (done) return;
      done = true;
      let result = null;
      for (const line of out.split(/\r?\n/)) {
        const t = line.trim();
        if (t.startsWith('RESULT ')) {
          try {
            result = JSON.parse(t.slice(7));
          } catch {}
        } else if (t) log(t.startsWith('figma-autostart:') ? t : `figma helper: ${t}`);
      }
      onResult(result || { ok: false, message: fallback });
    };
    child.on('error', (e) => finish(`could not run the Figma helper: ${e.message}`));
    child.on('exit', (code) => finish(`the Figma helper stopped (code ${code})`));
    return child;
  }

  function launch(reason, opts = {}) {
    if (platform !== 'win32') return { ok: false, reason: 'Figma can only be started by itself on Windows; run Plugins > Development > Roblox Studio Bridge in Figma' };
    if (mode() === 'off') return { ok: false, reason: 'starting Figma by itself is turned off (turn it on with: RobloxStudioBridge figma-app on)' };
    if (running()) return { ok: true, starting: true };
    if (lastFailure && !opts.url && Date.now() - lastFailure.at < 30000) return { ok: false, reason: lastFailure.reason };
    const s = settings();
    const last = readLastFigmaFile();
    const args = ['-Port', String(port), '-Plugin', String(s.plugin || 'Roblox Studio Bridge')];
    if (opts.url) args.push('-Url', String(opts.url));
    if (last) {
      args.push('-LastUrl', last.link);
      if (last.name) args.push('-LastName', last.name);
    }
    lastActivity = Date.now();
    if (ensurePlugin) {
      try {
        const r = ensurePlugin();
        if (r && (r.status === 'added' || r.status === 'updated')) log("added the Roblox Studio Bridge plugin to Figma's development plugins (it was missing)");
      } catch (e) {
        log(`could not check Figma's plugin list: ${e.message}`);
      }
    }
    log(`starting the Figma plugin (${reason || 'needed'})${opts.url ? ` in ${opts.url}` : ''}`);
    let settle;
    starterDone = new Promise((resolve) => (settle = resolve));
    try {
      starter = runHelper(args, (r) => {
        if (r.launched && r.pid) opened = { pid: r.pid };
        if (r.ok) {
          lastFailure = null;
          log(`Figma: ${r.message}${r.launched ? ' (Figma kept in the background)' : ''}`);
        } else {
          lastFailure = { at: Date.now(), reason: r.message };
          log(`could not start the Figma plugin: ${r.message}`);
        }
        settle();
      });
    } catch (e) {
      settle();
      return { ok: false, reason: `could not run the Figma helper: ${e.message}` };
    }
    return { ok: true, started: true };
  }

  // Run fn (a plugin job) while Figma draws invisibly, if the job needs drawing; jobs running at the same time share
  // one helper. The helper puts Figma back (hidden, off the taskbar) when the hold file is removed.
  async function whileDrawing(op, args, fn) {
    if (platform !== 'win32' || mode() === 'off' || !needsDrawing(op, args)) return fn();
    await Promise.race([starterDone, new Promise((r) => setTimeout(r, 15000))]); // let a plugin start finish first
    if (!hold) {
      const file = path.join(os.tmpdir(), `robloxstudio-bridge-figma-draw-${process.pid}-${++holdSeq}`);
      try {
        fs.writeFileSync(file, String(Date.now()));
      } catch {
        return fn();
      }
      const h = { users: 0, file, child: null, ready: null };
      h.ready = new Promise((resolve) => {
        const timer = setTimeout(resolve, 8000);
        const done = () => {
          clearTimeout(timer);
          resolve();
        };
        try {
          h.child = runHelper(['-Hold', '-HoldFile', file, '-Port', String(port)], (r) => {
            if (!r.ok) log(`Figma could not draw in the background: ${r.message}`);
            done();
          });
          if (h.child.stdout) h.child.stdout.on('data', (d) => /HOLDING/.test(String(d)) && done());
        } catch (e) {
          log(`could not run the Figma helper: ${e.message}`);
          done();
        }
      });
      hold = h;
    }
    const h = hold;
    h.users++;
    await h.ready;
    try {
      return await fn();
    } finally {
      if (--h.users === 0) {
        if (hold === h) hold = null;
        try {
          fs.unlinkSync(h.file);
        } catch {}
      }
    }
  }

  // Close the Figma window the bridge opened once there has been no Figma work for a while (frees ~1-3 GB),
  // but never one you opened up (restored from the taskbar) to use.
  const timer = setInterval(() => {
    if (!opened || running() || alive(closer)) return;
    const n = Number(settings().idle_minutes);
    const minutes = Number.isFinite(n) ? n : 10;
    if (minutes <= 0 || Date.now() - lastActivity < minutes * 60000) return;
    const pid = opened.pid;
    try {
      closer = runHelper(['-CloseIfIdle', '-FigmaPid', String(pid)], (r) => {
        if (r.closed) log(`closed the Figma window the bridge opened (no Figma work for ${minutes} min)`);
        else if (r.in_use) log('left Figma open: you opened its window to use it');
        else if (!r.ok) log(`could not close Figma: ${r.message}`);
        if (r.closed || r.in_use || r.gone) opened = null;
        else lastActivity = Date.now(); // try again after another idle period
      });
    } catch (e) {
      log(`could not run the Figma helper: ${e.message}`);
    }
  }, checkEveryMs);
  if (timer.unref) timer.unref();

  return {
    launch,
    running,
    mode,
    whileDrawing,
    stop() {
      clearInterval(timer);
      if (hold) {
        try {
          fs.unlinkSync(hold.file); // the helper puts Figma back by itself
        } catch {}
        hold = null;
      }
      for (const c of [starter, closer]) {
        if (alive(c)) {
          try {
            c.kill();
          } catch {}
        }
      }
    },
    // the plugin said hello: remember its file so later tools (and a Figma the bridge opens) use it without a link
    noteHello(info) {
      if (info && info.file_key) writeLastFigmaFile({ key: String(info.file_key), name: info.file ? String(info.file) : '' });
    },
    noteActivity() {
      lastActivity = Date.now();
    },
    info() {
      const last = readLastFigmaFile();
      return {
        mode: mode(),
        running: running(),
        opened_by_bridge: !!opened,
        last_file: last ? last.name || last.key : null,
        problem: lastFailure && Date.now() - lastFailure.at < 120000 ? lastFailure.reason : null,
      };
    },
  };
}

module.exports = { createFigmaLauncher, needsDrawing, SCRIPT };
