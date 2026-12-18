'use strict';
// Adds the Roblox Studio Bridge plugin to the Figma desktop app's development plugins: the same thing as
// "Plugins > Development > Import plugin from manifest", done by writing Figma's settings file
// (%APPDATA%\Figma\settings.json, list "localFileExtensions"). Figma reads that file when it starts and writes it back
// when it quits, so it is only changed while Figma is not running.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const MANIFEST = path.join(__dirname, '..', 'figma', 'manifest.json');

function settingsPath(appData = process.env.APPDATA) {
  return path.join(appData || '', 'Figma', 'settings.json');
}

function figmaRunning() {
  if (process.platform !== 'win32') return false;
  const r = spawnSync('tasklist', ['/FI', 'IMAGENAME eq Figma.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  return /"Figma\.exe"/i.test(r.stdout || '');
}

const norm = (p) => path.resolve(String(p || '')).toLowerCase();

function readManifest(manifestPath) {
  const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const dir = path.dirname(manifestPath);
  const ui = typeof m.ui === 'string' ? [m.ui] : m.ui && typeof m.ui === 'object' ? Object.values(m.ui) : [];
  return { id: m.id, name: m.name, main: path.join(dir, m.main || 'code.js'), ui: ui.map((u) => path.join(dir, u)) };
}

// Is our plugin in Figma's list, pointing at this manifest? { registered, elsewhere: [paths of other copies] }
function state({ manifestPath = MANIFEST, appData } = {}) {
  const file = settingsPath(appData);
  let cfg = null;
  try {
    cfg = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {}
  const list = (cfg && Array.isArray(cfg.localFileExtensions) && cfg.localFileExtensions) || [];
  let man = null;
  try {
    man = readManifest(manifestPath);
  } catch {}
  const manifests = list.filter((e) => e && e.fileMetadata && e.fileMetadata.type === 'manifest');
  const ours = manifests.filter((e) => norm(e.manifestPath) === norm(manifestPath));
  const others = manifests.filter((e) => norm(e.manifestPath) !== norm(manifestPath) && man && e.lastKnownPluginId === man.id);
  const byId = new Map(list.map((e) => [e.id, e]));
  const complete = ours.some((e) => {
    const code = byId.get(e.fileMetadata.codeFileId);
    const ui = (e.fileMetadata.uiFileIds || []).map((id) => byId.get(id));
    return code && man && norm(code.manifestPath) === norm(man.main) && ui.length === man.ui.length && ui.every((u, i) => u && norm(u.manifestPath) === norm(man.ui[i]));
  });
  return { file, exists: !!cfg, registered: complete, elsewhere: others.map((e) => e.manifestPath) };
}

// Adds (or with remove: takes out) the plugin. Returns { status: already|added|updated|removed|absent|figma-open|error, detail }.
// isRunning is swappable for tests.
function register({ manifestPath = MANIFEST, appData, remove = false, dryRun = false, isRunning = figmaRunning } = {}) {
  const file = settingsPath(appData);
  const st = state({ manifestPath, appData });
  if (!remove && st.registered && !st.elsewhere.length) return { status: 'already', detail: file };
  if (remove && !st.registered && !st.elsewhere.length) return { status: 'absent' };
  if (isRunning()) return { status: 'figma-open', detail: 'Figma is open; it can only be added while Figma is closed' };
  let cfg = {};
  let text = null;
  try {
    text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    cfg = JSON.parse(text);
  } catch (e) {
    if (text !== null) return { status: 'error', detail: `could not read Figma's settings (${e.message})` };
  }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return { status: 'error', detail: "Figma's settings file has an unexpected layout" };
  const man = readManifest(manifestPath);
  const list = Array.isArray(cfg.localFileExtensions) ? cfg.localFileExtensions.filter(Boolean) : [];
  // take out every copy of our plugin (this one, older folders such as ClaudeBridge, other clones) and their files
  const drop = new Set();
  for (const e of list) {
    if (!e.fileMetadata || e.fileMetadata.type !== 'manifest') continue;
    if (norm(e.manifestPath) === norm(manifestPath) || e.lastKnownPluginId === man.id) {
      drop.add(e.id);
      if (e.fileMetadata.codeFileId != null) drop.add(e.fileMetadata.codeFileId);
      for (const id of e.fileMetadata.uiFileIds || []) drop.add(id);
    }
  }
  const ids = new Set(list.filter((e) => e.fileMetadata && e.fileMetadata.type === 'manifest').map((e) => e.id));
  const ourFolder = (p) => /[\\/](RobloxStudioBridge|ClaudeBridge)[\\/]figma[\\/](code\.js|ui\.html)$/i.test(String(p || ''));
  for (const e of list) {
    // files left behind by a removed copy of ours (their manifest is gone)
    if (e.fileMetadata && e.fileMetadata.type !== 'manifest' && !ids.has(e.fileMetadata.manifestFileId) && ourFolder(e.manifestPath)) drop.add(e.id);
  }
  const kept = list.filter((e) => !drop.has(e.id));
  if (!remove) {
    let next = Math.max(0, ...list.map((e) => Number(e.id) || 0)) + 1;
    const mid = next++;
    const cid = next++;
    const uids = man.ui.map(() => next++);
    kept.push(
      { id: mid, manifestPath: path.resolve(manifestPath), lastKnownName: man.name, lastKnownPluginId: man.id, fileMetadata: { type: 'manifest', codeFileId: cid, uiFileIds: uids }, cachedContainsWidget: false },
      { id: cid, manifestPath: man.main, fileMetadata: { type: 'code', manifestFileId: mid } },
      ...man.ui.map((u, i) => ({ id: uids[i], manifestPath: u, fileMetadata: { type: 'ui', manifestFileId: mid } }))
    );
  }
  cfg.localFileExtensions = kept;
  if (!dryRun) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (text !== null) fs.copyFileSync(file, file + '.bak-robloxstudio-bridge');
    fs.writeFileSync(file + '.tmp-robloxstudio-bridge', JSON.stringify(cfg));
    fs.renameSync(file + '.tmp-robloxstudio-bridge', file);
  }
  if (remove) return { status: 'removed', detail: file };
  return { status: st.elsewhere.length || drop.size ? 'updated' : 'added', detail: file };
}

module.exports = { register, state, settingsPath, figmaRunning, MANIFEST };
