'use strict';
// Updates from GitHub. The hub checks once a day (setting "updates": "notify", the default; "off" never checks)
// and says when a newer version is out: on the status page, in bridge_status, and with `RobloxStudioBridge update`.
// Nothing is installed without you: `RobloxStudioBridge update`, the Update button on the status page, or the
// bridge_update tool when you tell your AI to. The check sends nothing about you (a plain request for the latest
// release, like opening the GitHub page).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const download = require('./download');
const { HOME_DIR, loadConfig } = require('./config');

const CACHE = path.join(HOME_DIR, 'cache', 'update.json');
const DAY = 24 * 3600 * 1000;

function repoSlug() {
  const url = require('./report').repoUrl();
  const m = String(url).match(/github\.com\/([^/]+\/[^/#?]+)/i);
  return m ? m[1].replace(/\.git$/, '') : 'LameXDo/RobloxStudioBridge';
}

function current() {
  return require('./bridge').VERSION;
}

// -1, 0, 1 for dotted numeric versions ("1.10.0" > "1.9.2"); anything after a "-" is ignored
function compare(a, b) {
  const pa = String(a || '0').replace(/^v/i, '').split('-')[0].split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0').replace(/^v/i, '').split('-')[0].split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

function lastCheck() {
  try {
    return JSON.parse(fs.readFileSync(CACHE, 'utf8'));
  } catch {
    return null;
  }
}

function saveCheck(info) {
  try {
    fs.mkdirSync(path.dirname(CACHE), { recursive: true });
    fs.writeFileSync(CACHE, JSON.stringify(info));
  } catch {}
}

// The newest version on GitHub: the latest release, or (no releases yet) the version on the main branch.
async function check({ fetchJson = download.fetchJson, slug = repoSlug(), now = Date.now() } = {}) {
  const cur = current();
  let info = null;
  try {
    const r = await fetchJson(`https://api.github.com/repos/${slug}/releases/latest`, { timeoutMs: 15000 });
    if (r && r.tag_name) {
      info = {
        latest: String(r.tag_name).replace(/^v/i, ''),
        zip: `https://github.com/${slug}/archive/refs/tags/${encodeURIComponent(r.tag_name)}.zip`,
        page: r.html_url || `https://github.com/${slug}/releases`,
        notes: String(r.body || '').slice(0, 2000),
        published: r.published_at || null,
      };
    }
  } catch {}
  if (!info) {
    const pkg = await fetchJson(`https://raw.githubusercontent.com/${slug}/main/package.json`, { timeoutMs: 15000 });
    info = { latest: String(pkg.version || '0'), zip: `https://github.com/${slug}/archive/refs/heads/main.zip`, page: `https://github.com/${slug}`, notes: '', published: null };
  }
  const out = { current: cur, ...info, available: compare(info.latest, cur) > 0, checked: now };
  saveCheck(out);
  return out;
}

function enabled() {
  try {
    return (loadConfig().updates || 'notify') !== 'off';
  } catch {
    return true;
  }
}

// For the hub: check now and then (first a few minutes after it starts, then daily), calling onInfo with the result.
function schedule(onInfo, { log = () => {}, firstDelayMs = 3 * 60 * 1000 } = {}) {
  const prev = lastCheck();
  if (prev && prev.current === current()) onInfo(prev.available ? prev : null);
  const run = async () => {
    if (!enabled()) return;
    const last = lastCheck();
    if (last && last.current === current() && Date.now() - last.checked < DAY - 60000) {
      onInfo(last.available ? last : null);
      return;
    }
    try {
      const info = await check();
      onInfo(info.available ? info : null);
      if (info.available) log(`update available: ${info.current} -> ${info.latest}`);
    } catch (e) {
      log(`update check failed: ${e.message}`);
    }
  };
  const t1 = setTimeout(run, firstDelayMs);
  const t2 = setInterval(run, 6 * 3600 * 1000);
  t1.unref();
  t2.unref();
  return () => {
    clearTimeout(t1);
    clearInterval(t2);
  };
}

// Download the new version and run its setup (which copies the files, updates the Studio plugin, Blender add-on,
// Figma plugin and AI tool settings, and restarts the bridge). Installs no new apps.
async function install({ info, onProgress, log = () => {}, wait = true } = {}) {
  info = info || (await check());
  if (!info.available) return { updated: false, current: info.current, latest: info.latest };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsb-update-'));
  const zip = path.join(dir, 'update.zip');
  log(`Downloading Roblox Studio Bridge ${info.latest}...`);
  await download.download(info.zip, zip, { onProgress });
  const into = path.join(dir, 'files');
  require('./apps').extractZip(zip, into);
  const top = fs.readdirSync(into).map((d) => path.join(into, d)).find((d) => fs.existsSync(path.join(d, 'bridge', 'setup.js')));
  if (!top) throw new Error('the download has no bridge/setup.js: not a Roblox Studio Bridge release');
  const setup = path.join(top, 'bridge', 'setup.js');
  log(`Installing ${info.latest}...`);
  const logFile = path.join(HOME_DIR, 'update.log');
  const fd = fs.openSync(logFile, 'w');
  const child = spawn(process.execPath, [setup, '--no-apps', '--no-pause'], { cwd: top, windowsHide: true, detached: !wait, stdio: ['ignore', fd, fd] });
  if (!wait) {
    child.unref();
    return { updated: 'started', latest: info.latest, log: logFile };
  }
  const code = await new Promise((resolve) => child.on('exit', resolve));
  fs.closeSync(fd);
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
  const text = fs.readFileSync(logFile, 'utf8');
  if (code !== 0) {
    const e = new Error(`the setup of ${info.latest} did not finish (exit code ${code})`);
    e.detail = text.split(/\r?\n/).slice(-25).join('\n');
    throw e;
  }
  saveCheck({ ...info, current: info.latest, available: false, checked: Date.now() });
  return { updated: true, from: info.current, latest: info.latest, output: text };
}

module.exports = { check, install, schedule, compare, lastCheck, current, repoSlug, enabled };
