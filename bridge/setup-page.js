'use strict';
// The setup check page of the hub: http://localhost:38741/setup shows every part of the setup with ✅ / ❌ and a
// Fix button for each part that is not right. The check and the fixes run as separate programs (bridge/setup.js),
// so the hub itself stays small. The page has no JavaScript; its buttons are plain forms that only the page itself
// can send (the hub checks the Origin header and a token made when the hub started).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const FIXABLE = { studio: 'Roblox Studio', blender: 'Blender', figma: 'Figma', ai: 'AI tools', background: 'Background' };
const CHECK_MAX_AGE_MS = 5 * 60 * 1000;

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
}

function tailOf(file, lines = 8) {
  try {
    const text = fs.readFileSync(file, 'utf8').replace(/\x1b\[[0-9;]*m/g, '');
    return text.split(/\r?\n/).filter((l) => l.trim()).slice(-lines).join('\n');
  } catch {
    return '';
  }
}

// run: (args, logFile) -> child process; defaults to `node bridge/setup.js ...` (tests pass a fake)
function createSetupPage({ home, log = () => {}, run, cli, getUpdate = () => null, version = '' } = {}) {
  const token = crypto.randomBytes(16).toString('hex');
  const setupJs = path.join(__dirname, 'setup.js');
  const cliJs = cli || path.join(__dirname, 'cli.js');
  const logs = path.join(home || path.join(__dirname, '..'), 'reports');
  const spawnNode = (script, args, logFile) => {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    const fd = fs.openSync(logFile, 'w');
    const child = spawn(process.execPath, [script, ...args], { cwd: path.dirname(path.dirname(script)), windowsHide: true, detached: true, stdio: ['ignore', fd, fd], env: { ...process.env, NO_COLOR: '1' } });
    fs.closeSync(fd);
    return child;
  };
  run = run || ((args, logFile) => spawnNode(setupJs, args, logFile));
  const runCli = (args, logFile) => spawnNode(cliJs, args, logFile);

  let check = null; // { running, time, steps, notes, error }
  const fixes = new Map(); // id -> { running, started, code, log }
  let updating = null; // { running, started, code, log, to }

  function startCheck() {
    if (check && check.running) return;
    const file = path.join(logs, 'setup-check.log');
    check = { running: true, time: Date.now(), steps: check ? check.steps : null, notes: check ? check.notes : [] };
    let child;
    try {
      child = run(['--check', '--json'], file);
    } catch (e) {
      check = { running: false, time: Date.now(), steps: null, notes: [], error: e.message };
      return;
    }
    child.on('error', (e) => {
      check = { running: false, time: Date.now(), steps: null, notes: [], error: e.message };
    });
    child.on('exit', () => {
      const text = (() => {
        try {
          return fs.readFileSync(file, 'utf8');
        } catch {
          return '';
        }
      })();
      const line = text.split(/\r?\n/).find((l) => l.startsWith('SETUP_CHECK '));
      try {
        const r = JSON.parse(line.slice('SETUP_CHECK '.length));
        check = { running: false, time: Date.now(), steps: r.steps, notes: r.notes || [] };
      } catch {
        check = { running: false, time: Date.now(), steps: null, notes: [], error: `the check did not finish: ${tailOf(file, 4) || 'no output'}` };
      }
    });
  }

  function startFix(id) {
    if (!FIXABLE[id]) return 'unknown part';
    const f = fixes.get(id);
    if (f && f.running) return 'already running';
    const file = path.join(logs, `fix-${id}.log`);
    let child;
    try {
      child = run(['--only', id, '--yes', '--no-pause'], file);
    } catch (e) {
      fixes.set(id, { running: false, started: Date.now(), code: -1, log: file, error: e.message });
      return e.message;
    }
    const entry = { running: true, started: Date.now(), code: null, log: file };
    fixes.set(id, entry);
    log(`setup page: fixing ${id}`);
    child.on('error', (e) => Object.assign(entry, { running: false, code: -1, error: e.message }));
    child.on('exit', (code) => {
      Object.assign(entry, { running: false, code });
      log(`setup page: fix ${id} ended (${code})`);
      startCheck();
    });
    return null;
  }

  function startUpdate() {
    if (updating && updating.running) return 'already updating';
    const info = getUpdate();
    if (!info) return 'no update available';
    const file = path.join(logs, 'update.log');
    const child = runCli(['update', '--yes'], file);
    updating = { running: true, started: Date.now(), code: null, log: file, to: info.latest };
    log(`setup page: updating to ${info.latest}`);
    child.on('error', (e) => Object.assign(updating, { running: false, code: -1, error: e.message }));
    child.on('exit', (code) => Object.assign(updating, { running: false, code }));
    child.unref();
    return null;
  }

  function page() {
    if (!check || (!check.running && Date.now() - check.time > CHECK_MAX_AGE_MS)) startCheck();
    const busy = (check && check.running) || [...fixes.values()].some((f) => f.running) || (updating && updating.running);
    const mark = { ok: '✅', done: '✅', fail: '❌', todo: '❌', warn: '⚠️', skip: '➖', info: 'ℹ️' };
    const form = (action, label, extra = '', cls = '') =>
      `<form method="post" action="${action}"><input type="hidden" name="token" value="${token}">${extra}<button${cls ? ` class="${cls}"` : ''}>${escapeHtml(label)}</button></form>`;
    let rows = '';
    if (check && check.steps) {
      for (const s of check.steps) {
        const f = fixes.get(s.id);
        let action = '';
        if (f && f.running) action = `<span class="busy">fixing…</span>`;
        else if (FIXABLE[s.id] && ['fail', 'todo', 'warn'].includes(s.status)) action = form('/setup/fix', 'Fix', `<input type="hidden" name="step" value="${escapeHtml(s.id)}">`);
        let extra = '';
        if (f && (f.running || Date.now() - f.started < 10 * 60000)) {
          const t = tailOf(f.log);
          const end = f.running ? '' : f.code === 0 ? '<div class="ok">Fix finished.</div>' : `<div class="bad">The fix did not finish (code ${escapeHtml(String(f.code))}${f.error ? `: ${escapeHtml(f.error)}` : ''}). Details: ${escapeHtml(f.log)}</div>`;
          if (t || end) extra = `<pre>${escapeHtml(t)}</pre>${end}`;
        }
        rows += `<tr><td class="m">${mark[s.status] || '?'}</td><td>${escapeHtml(s.title)}</td><td class="d">${escapeHtml(s.detail || '')}${extra}</td><td>${action}</td></tr>`;
      }
    }
    const up = getUpdate();
    let update = '';
    if (updating) {
      update = updating.running
        ? `<div class="box">Updating to ${escapeHtml(updating.to)}… the bridge restarts by itself when it is done.<pre>${escapeHtml(tailOf(updating.log))}</pre></div>`
        : updating.code === 0
          ? `<div class="box ok">Updated to ${escapeHtml(updating.to)}. Reopen your place in Roblox Studio to load the new Studio plugin.</div>`
          : `<div class="box bad">The update did not finish (code ${escapeHtml(String(updating.code))}). Details: ${escapeHtml(updating.log)}</div>`;
    } else if (up) {
      update = `<div class="box">A new version is out: <b>${escapeHtml(up.latest)}</b> (you have ${escapeHtml(up.current)}). ${form('/setup/update', `Update to ${up.latest}`, '', 'primary')}</div>`;
    }
    const notes = check && check.notes && check.notes.length ? `<h2>To finish</h2><ul>${check.notes.map((n) => `<li>${escapeHtml(n)}</li>`).join('')}</ul>` : '';
    const state = !check || (check.running && !check.steps) ? '<p>Checking every part of the setup…</p>' : check.error ? `<p class="bad">${escapeHtml(check.error)}</p>` : '';
    const when = check && check.time && !check.running ? `checked ${new Date(check.time).toLocaleTimeString()}` : check && check.running ? 'checking…' : '';
    return `<!DOCTYPE html><html><head><meta charset="utf-8">${busy ? '<meta http-equiv="refresh" content="2">' : ''}<title>Roblox Studio Bridge setup</title>
<style>body{font:15px/1.5 system-ui,sans-serif;margin:40px;background:#16171d;color:#e8e8ee;max-width:980px}h1{font-size:20px;margin:0 0 4px}h2{font-size:16px;margin:24px 0 6px}
p{color:#9a9cab;margin:0 0 16px}table{border-collapse:collapse;width:100%}td{padding:9px 12px;border-bottom:1px solid #2a2c36;vertical-align:top}.m{width:28px}.d{color:#9a9cab;font-size:13px}
form{display:inline;margin:0}button{background:#2b2e3b;color:#e8e8ee;border:1px solid #3d4152;border-radius:6px;padding:5px 14px;font:inherit;cursor:pointer}button:hover{background:#363a4b}
button.primary{background:#2f6fe0;border-color:#2f6fe0;margin-left:8px}pre{background:#0f1015;color:#b8bacb;padding:8px;border-radius:6px;font-size:12px;white-space:pre-wrap;margin:6px 0 0}
.busy{color:#e8b84a}.ok{color:#3ddc84}.bad{color:#ff6b6b}.box{background:#1e2029;border:1px solid #2a2c36;border-radius:8px;padding:12px 14px;margin:0 0 18px}a{color:#7fb2ff}li{margin:4px 0;white-space:pre-wrap}</style></head><body>
<h1>Roblox Studio Bridge ${escapeHtml(version)} · setup check</h1><p><a href="/">← status</a> · ${escapeHtml(when)} · ${form('/setup/check', 'Check again')}</p>
${update}${state}<table>${rows}</table>${notes}
<p style="margin-top:18px">✅ ready · ❌ missing or broken (Fix sets it up; it may download an app) · ⚠️ works, with a warning</p></body></html>`;
  }

  // body: the form fields; returns null (then redirect back to the page) or an error text
  function post(route, fields) {
    if (fields.token !== token) return 'this page is out of date: reload it';
    if (route === '/setup/check') {
      startCheck();
      return null;
    }
    if (route === '/setup/fix') return startFix(String(fields.step || ''));
    if (route === '/setup/update') return startUpdate();
    return 'unknown action';
  }

  return { page, post, token, startCheck, state: () => ({ check, fixes: Object.fromEntries(fixes), updating }) };
}

module.exports = { createSetupPage, FIXABLE };
