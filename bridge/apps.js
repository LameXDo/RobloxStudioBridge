'use strict';
// Finds Roblox Studio, Blender and Figma on this computer, and installs the ones that are missing from their official
// sources: Blender from download.blender.org (checked against its published SHA-256, installed for this user only, no
// admin needed), Figma and Roblox Studio with their own signed installers (the signature is checked before they run).
// Also installs the bridge's Roblox Studio plugin and Blender add-on.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { download, fetchText, requireSignature } = require('./download');
const { findBlender } = require('./blender-launcher');

const ROOT = path.resolve(__dirname, '..');
const URLS = {
  blenderReleases: (process.env.RSB_BLENDER_RELEASES || 'https://download.blender.org/release/').replace(/\/?$/, '/'),
  figma: process.env.RSB_FIGMA_URL || '',
  studio: process.env.RSB_STUDIO_URL || 'https://www.roblox.com/download/studio',
};

const exists = (p) => {
  try {
    return !!p && fs.existsSync(p);
  } catch {
    return false;
  }
};
const localAppData = () => process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const appData = () => process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');

function isArm64() {
  return [process.env.PROCESSOR_ARCHITEW6432, process.env.PROCESSOR_ARCHITECTURE].some((a) => /ARM64/i.test(a || '')) || process.arch === 'arm64';
}

function processRunning(image) {
  if (process.platform !== 'win32') return false;
  const r = spawnSync('tasklist', ['/FI', `IMAGENAME eq ${image}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  return new RegExp(`"${image.replace('.', '\\.')}"`, 'i').test(r.stdout || '');
}

function tempDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `rsb-${tag}-`));
}

function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
}

// Runs an installer and waits for it to finish (it shows its own window).
function runInstaller(exe, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(exe, args, { stdio: 'ignore', windowsHide: false });
    } catch (e) {
      return reject(new Error(`could not start the installer: ${e.message}`));
    }
    const t = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
    child.on('error', (e) => {
      clearTimeout(t);
      reject(new Error(`could not start the installer: ${e.message}`));
    });
    child.on('exit', (code) => {
      clearTimeout(t);
      resolve({ code });
    });
  });
}

async function waitFor(fn, timeoutMs, everyMs = 2000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = fn();
    if (v || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

function shortcut(lnk, target, { args = '', workdir = '', description = '' } = {}) {
  const script = [
    '$ws = New-Object -ComObject WScript.Shell',
    '$s = $ws.CreateShortcut($env:RSB_LNK)',
    '$s.TargetPath = $env:RSB_TARGET',
    '$s.Arguments = $env:RSB_ARGS',
    '$s.WorkingDirectory = $env:RSB_WD',
    '$s.Description = $env:RSB_DESC',
    '$s.Save()',
  ].join('; ');
  fs.mkdirSync(path.dirname(lnk), { recursive: true });
  spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true,
    timeout: 30000,
    env: { ...process.env, RSB_LNK: lnk, RSB_TARGET: target, RSB_ARGS: args, RSB_WD: workdir, RSB_DESC: description },
  });
  return exists(lnk);
}

// ---------------- Roblox Studio ----------------
function findStudio() {
  const roots = [path.join(localAppData(), 'Roblox', 'Versions'), path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Roblox', 'Versions')];
  const found = [];
  for (const root of roots) {
    let names = [];
    try {
      names = fs.readdirSync(root);
    } catch {
      continue;
    }
    for (const n of names) {
      const exe = path.join(root, n, 'RobloxStudioBeta.exe');
      try {
        found.push({ exe, version: n, t: fs.statSync(exe).mtimeMs });
      } catch {}
    }
  }
  found.sort((a, b) => b.t - a.t);
  return found[0] || null;
}

function studioPluginsDir() {
  return path.join(localAppData(), 'Roblox', 'Plugins');
}

const studioRunning = () => processRunning('RobloxStudioBeta.exe');

// Copies the bridge's plugin into Studio's Plugins folder. { status: already|added|updated, file, removedOld }
function installStudioPlugin({ source = path.join(ROOT, 'roblox', 'RobloxStudioBridge.lua'), dryRun = false, remove = false } = {}) {
  const dir = studioPluginsDir();
  const file = path.join(dir, 'RobloxStudioBridge.lua');
  const old = path.join(dir, 'ClaudeBridge.lua'); // the name before the rename
  if (remove) {
    const had = exists(file);
    if (had && !dryRun) fs.unlinkSync(file);
    return { status: had ? 'removed' : 'absent', file };
  }
  const want = fs.readFileSync(source);
  let have = null;
  try {
    have = fs.readFileSync(file);
  } catch {}
  const removedOld = exists(old);
  if (have && have.equals(want) && !removedOld) return { status: 'already', file };
  if (!dryRun) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file + '.tmp', want);
    fs.renameSync(file + '.tmp', file);
    if (removedOld) fs.unlinkSync(old);
  }
  return { status: have ? 'updated' : 'added', file, removedOld };
}

async function installStudio({ onProgress, log = () => {} } = {}) {
  const dir = tempDir('studio');
  try {
    const file = path.join(dir, 'RobloxStudioInstaller.exe');
    await download(URLS.studio, file, { onProgress });
    requireSignature(file, /Roblox Corporation/i, 'Roblox Corporation');
    log('Running the Roblox Studio installer (it opens its own window; Studio starts when it is done)...');
    const r = await runInstaller(file, [], 20 * 60000);
    const studio = await waitFor(findStudio, 3 * 60000);
    if (!studio) throw new Error(`the Roblox Studio installer ${r.timedOut ? 'did not finish within 20 minutes' : `ended (code ${r.code})`} but Studio was not found in ${path.join(localAppData(), 'Roblox', 'Versions')}`);
    return studio;
  } finally {
    removeDir(dir);
  }
}

// ---------------- Blender ----------------
const BLENDER_MIN = [3, 6]; // the add-on needs Blender 3.6 or newer

function blenderVersion(exe) {
  const m = /Blender\s*(\d+)\.(\d+)/i.exec(path.basename(path.dirname(exe)));
  if (m) return [Number(m[1]), Number(m[2])];
  const r = spawnSync(exe, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  const v = /Blender\s+(\d+)\.(\d+)/.exec(r.stdout || '');
  return v ? [Number(v[1]), Number(v[2])] : null;
}

const versionOk = (v) => !v || v[0] > BLENDER_MIN[0] || (v[0] === BLENDER_MIN[0] && v[1] >= BLENDER_MIN[1]);

function detectBlender(configuredPath) {
  let exe = findBlender(configuredPath);
  if (!exe) {
    const steam = path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Steam', 'steamapps', 'common', 'Blender', 'blender.exe');
    if (exists(steam)) exe = steam;
  }
  if (!exe) return null;
  const v = blenderVersion(exe);
  return { exe, version: v ? v.join('.') : '?', tooOld: !versionOk(v) };
}

const blenderRunning = () => processRunning('blender.exe');

// The newest Blender release for Windows on download.blender.org: { version, url, sha256, folder }
async function latestBlender() {
  const arch = isArm64() ? 'arm64' : 'x64';
  const listing = await fetchText(URLS.blenderReleases);
  const series = [...listing.matchAll(/href="Blender(\d+)\.(\d+)\/"/g)].map((m) => [Number(m[1]), Number(m[2])]).sort((a, b) => b[0] - a[0] || b[1] - a[1]);
  for (const [maj, min] of series.slice(0, 3)) {
    const base = `${URLS.blenderReleases}Blender${maj}.${min}/`;
    const page = await fetchText(base);
    const zips = [...page.matchAll(new RegExp(`href="(blender-${maj}\\.${min}\\.(\\d+)-windows-${arch}\\.zip)"`, 'g'))].map((m) => ({ name: m[1], patch: Number(m[2]) })).sort((a, b) => b.patch - a.patch);
    if (!zips.length) continue;
    const z = zips[0];
    const version = `${maj}.${min}.${z.patch}`;
    const sums = await fetchText(`${base}blender-${version}.sha256`);
    const line = sums.split(/\r?\n/).find((l) => l.trim().endsWith(z.name));
    const sha256 = line && line.trim().split(/\s+/)[0];
    if (!sha256 || !/^[a-f0-9]{64}$/i.test(sha256)) throw new Error(`download.blender.org has no checksum for ${z.name}, so it was not downloaded`);
    return { version, url: base + z.name, sha256, folder: `Blender ${maj}.${min}`, name: z.name };
  }
  throw new Error(`no Blender download for Windows (${arch}) was found on ${URLS.blenderReleases}`);
}

function extractZip(zip, into) {
  fs.mkdirSync(into, { recursive: true });
  const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  if (exists(tar)) {
    const r = spawnSync(tar, ['-xf', zip, '-C', into], { windowsHide: true, timeout: 20 * 60000, encoding: 'utf8' });
    if (r.status === 0) return;
  }
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Expand-Archive -LiteralPath $env:RSB_ZIP -DestinationPath $env:RSB_TO -Force'], {
    windowsHide: true,
    timeout: 30 * 60000,
    encoding: 'utf8',
    env: { ...process.env, RSB_ZIP: zip, RSB_TO: into },
  });
  if (r.status !== 0) throw new Error(`could not unpack ${path.basename(zip)}: ${(r.stderr || '').trim().slice(0, 300)}`);
}

// Installs Blender for this user in %LOCALAPPDATA%\Programs\Blender Foundation\Blender X.Y (where the bridge looks),
// with a Start menu shortcut. { exe, version }
async function installBlender({ onProgress, log = () => {}, release } = {}) {
  const rel = release || (await latestBlender());
  const target = path.join(localAppData(), 'Programs', 'Blender Foundation', rel.folder);
  const exe = path.join(target, 'blender.exe');
  if (exists(exe)) return { exe, version: rel.version };
  const dir = tempDir('blender');
  try {
    const zip = path.join(dir, rel.name);
    log(`Downloading Blender ${rel.version} from download.blender.org...`);
    await download(rel.url, zip, { sha256: rel.sha256, onProgress });
    log('Checksum OK. Unpacking Blender (this takes a minute)...');
    const out = path.join(dir, 'x');
    extractZip(zip, out);
    fs.unlinkSync(zip);
    let top = out;
    if (!exists(path.join(top, 'blender.exe'))) {
      const sub = fs.readdirSync(out).map((n) => path.join(out, n)).find((p) => exists(path.join(p, 'blender.exe')));
      if (!sub) throw new Error('the Blender download did not contain blender.exe');
      top = sub;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try {
      fs.renameSync(top, target);
    } catch {
      fs.cpSync(top, target, { recursive: true });
    }
    shortcut(path.join(appData(), 'Microsoft', 'Windows', 'Start Menu', 'Programs', `${rel.folder}.lnk`), exe, { workdir: target, description: `Blender ${rel.version}` });
    return { exe, version: rel.version };
  } finally {
    removeDir(dir);
  }
}

// Blender keeps add-ons per version in %APPDATA%\Blender Foundation\Blender\<X.Y>\scripts\addons
function addonFile(version) {
  const m = /^(\d+)\.(\d+)/.exec(version || '');
  return m ? path.join(appData(), 'Blender Foundation', 'Blender', `${m[1]}.${m[2]}`, 'scripts', 'addons', 'robloxstudio_bridge.py') : null;
}

function addonState(blender, root = ROOT) {
  const source = path.join(root, 'blender', 'robloxstudio_bridge.py');
  const f = addonFile(blender.version);
  if (!f) return { status: 'unknown' };
  try {
    return { status: fs.readFileSync(f).equals(fs.readFileSync(source)) ? 'current' : 'old', file: f };
  } catch {
    return { status: 'missing', file: f };
  }
}

// Installs and enables the add-on by running Blender without a window. { status, detail }
function installBlenderAddon(blender, { dryRun = false, root = ROOT } = {}) {
  const st = addonState(blender, root);
  const running = blenderRunning();
  if (st.status === 'current' && running) return { status: 'already', detail: 'add-on is up to date' };
  if (dryRun) return { status: st.status === 'current' ? 'already' : st.status === 'missing' ? 'added' : 'updated', detail: st.status === 'current' ? 'add-on is up to date' : `add-on is ${st.status}` };
  const r = spawnSync(
    blender.exe,
    ['-b', '--python', path.join(root, 'blender', 'install_addon.py'), '--', path.join(root, 'blender', 'robloxstudio_bridge.py'), path.join(root, 'bridge', 'bridge.js')],
    { encoding: 'utf8', windowsHide: true, timeout: 5 * 60000, maxBuffer: 20 * 1024 * 1024 }
  );
  const out = `${r.stdout || ''}\n${r.stderr || ''}`;
  if (!/ROBLOXSTUDIO_BRIDGE_ADDON_OK/.test(out)) {
    const err = new Error(`Blender could not install the add-on${r.error ? ` (${r.error.message})` : ''}`);
    err.detail = out.trim().split(/\r?\n/).slice(-25).join('\n');
    throw err;
  }
  return {
    status: st.status === 'current' ? 'already' : st.status === 'missing' ? 'added' : 'updated',
    detail: `add-on installed and turned on${running ? ' (restart your open Blender to load it)' : ''}`,
  };
}

// ---------------- Figma ----------------
function findFigma() {
  const candidates = [
    path.join(localAppData(), 'Figma', 'Figma.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Figma', 'Figma.exe'),
    path.join(localAppData(), 'Programs', 'Figma', 'Figma.exe'),
  ];
  const exe = candidates.find(exists);
  return exe ? { exe } : null;
}

const figmaRunning = () => processRunning('Figma.exe');

async function installFigma({ onProgress, log = () => {} } = {}) {
  const url = URLS.figma || `https://desktop.figma.com/${isArm64() ? 'win-arm' : 'win'}/FigmaSetup.exe`;
  const dir = tempDir('figma');
  try {
    const file = path.join(dir, 'FigmaSetup.exe');
    log('Downloading Figma from desktop.figma.com...');
    await download(url, file, { onProgress });
    requireSignature(file, /Figma/i, 'Figma, Inc.');
    log('Signature OK. Installing Figma (for this user only)...');
    const r = await runInstaller(file, ['--silent'], 10 * 60000);
    const figma = await waitFor(findFigma, 2 * 60000);
    if (!figma) throw new Error(`the Figma installer ${r.timedOut ? 'did not finish within 10 minutes' : `ended (code ${r.code})`} but Figma was not found`);
    return figma;
  } finally {
    removeDir(dir);
  }
}

// Stops Figma: politely first, then for sure. Only used on a Figma the setup just installed, or when the user agreed.
async function stopFigma() {
  spawnSync('taskkill', ['/IM', 'Figma.exe'], { windowsHide: true, timeout: 15000 });
  if (await waitFor(() => !figmaRunning(), 10000, 1000)) return true;
  spawnSync('taskkill', ['/F', '/IM', 'Figma.exe'], { windowsHide: true, timeout: 15000 });
  return waitFor(() => !figmaRunning(), 10000, 1000);
}

function startApp(exe, args = []) {
  const child = spawn(exe, args, { detached: true, stdio: 'ignore' });
  child.unref();
}

module.exports = {
  URLS,
  isArm64,
  findStudio,
  studioRunning,
  studioPluginsDir,
  installStudioPlugin,
  installStudio,
  detectBlender,
  blenderRunning,
  latestBlender,
  installBlender,
  addonState,
  installBlenderAddon,
  findFigma,
  figmaRunning,
  installFigma,
  stopFigma,
  startApp,
  extractZip,
  shortcut,
  BLENDER_MIN,
};
