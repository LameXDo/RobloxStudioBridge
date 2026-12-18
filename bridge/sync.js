'use strict';
// Script files on disk <-> Roblox Studio, with Rojo's file conventions (no Rojo needed):
//   Name.server.luau -> Script, Name.client.luau -> LocalScript, Name.luau -> ModuleScript (.lua works too),
//   a folder with init.server.luau / init.client.luau / init.luau -> that script with the folder's files inside,
//   any other folder -> Folder.
// Where files go in Studio comes from a Rojo project file (default.project.json, its "$path" entries), else from
// folders named after services (ServerScriptService/, ReplicatedStorage/, StarterPlayer/StarterPlayerScripts/ ...),
// else from Rojo's template layout (src/server, src/client, src/shared).

const fs = require('fs');
const path = require('path');

const SERVICES = new Set([
  'Workspace', 'Lighting', 'ReplicatedFirst', 'ReplicatedStorage', 'ServerScriptService', 'ServerStorage', 'StarterGui',
  'StarterPack', 'StarterPlayer', 'SoundService', 'Teams', 'Chat', 'TextChatService', 'MaterialService', 'LocalizationService', 'TestService',
]);
const SCRIPT_RE = /^(.*?)(\.server|\.client)?\.(luau|lua)$/i;
const MAX_FILE = 4 * 1024 * 1024;

function scriptKind(file) {
  const m = path.basename(file).match(SCRIPT_RE);
  if (!m) return null;
  const cls = m[2] ? (m[2].toLowerCase() === '.server' ? 'Script' : 'LocalScript') : 'ModuleScript';
  return { name: m[1], class: cls };
}

function readSource(file) {
  const st = fs.statSync(file);
  if (st.size > MAX_FILE) throw new Error(`${file} is larger than 4 MB`);
  return fs.readFileSync(file, 'utf8').replace(/^﻿/, '').replace(/\r\n/g, '\n');
}

// Where the files go: [{ fsPath, robloxPath: [segments], kind: 'dir'|'file' }]
function findMappings(root, projectFile) {
  const proj = projectFile ? path.resolve(root, projectFile) : path.join(root, 'default.project.json');
  if (fs.existsSync(proj)) {
    let tree;
    try {
      tree = JSON.parse(fs.readFileSync(proj, 'utf8').replace(/^﻿/, '')).tree;
    } catch (e) {
      throw new Error(`Could not read ${proj}: ${e.message}`);
    }
    if (!tree) throw new Error(`${proj} has no "tree".`);
    const out = [];
    const base = path.dirname(proj);
    const walk = (node, segs) => {
      if (!node || typeof node !== 'object') return;
      if (typeof node.$path === 'string' || (node.$path && typeof node.$path.optional === 'string')) {
        const rel = typeof node.$path === 'string' ? node.$path : node.$path.optional;
        const fsPath = path.resolve(base, rel);
        if (fs.existsSync(fsPath) && segs.length) out.push({ fsPath, robloxPath: segs, kind: fs.statSync(fsPath).isDirectory() ? 'dir' : 'file' });
      }
      for (const [k, v] of Object.entries(node)) if (!k.startsWith('$')) walk(v, [...segs, k]);
    };
    walk(tree, []);
    if (!out.length) throw new Error(`${path.basename(proj)} maps no folders that exist.`);
    return { how: `Rojo project ${path.basename(proj)}`, mappings: out };
  }
  const out = [];
  for (const name of fs.readdirSync(root)) {
    const p = path.join(root, name);
    if (!fs.statSync(p).isDirectory() || !SERVICES.has(name)) continue;
    if (name === 'StarterPlayer') {
      for (const sub of ['StarterPlayerScripts', 'StarterCharacterScripts']) {
        const sp = path.join(p, sub);
        if (fs.existsSync(sp)) out.push({ fsPath: sp, robloxPath: ['StarterPlayer', sub], kind: 'dir' });
      }
    } else out.push({ fsPath: p, robloxPath: [name], kind: 'dir' });
  }
  if (out.length) return { how: 'folders named after Roblox services', mappings: out };
  const src = fs.existsSync(path.join(root, 'src')) ? path.join(root, 'src') : root;
  const template = [
    ['shared', ['ReplicatedStorage', 'Shared']],
    ['server', ['ServerScriptService', 'Server']],
    ['client', ['StarterPlayer', 'StarterPlayerScripts', 'Client']],
  ];
  for (const [dir, segs] of template) {
    const p = path.join(src, dir);
    if (fs.existsSync(p) && fs.statSync(p).isDirectory()) out.push({ fsPath: p, robloxPath: segs, kind: 'dir' });
  }
  if (out.length) return { how: "Rojo's template layout (src/server, src/client, src/shared)", mappings: out };
  throw new Error(
    `${root} has no default.project.json, no folders named after services (e.g. ServerScriptService/), and no src/server, src/client or src/shared folders, so it is not clear where its files go in Studio.`
  );
}

// Files -> sync items for the Studio plugin.
function collect(root, projectFile) {
  root = path.resolve(root);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Error(`${root} is not a folder.`);
  const { how, mappings } = findMappings(root, projectFile);
  const items = [];
  const skipped = [];
  const rel = (p) => path.relative(root, p).split(path.sep).join('/');
  const addFile = (file, segs, cls) => items.push({ path: segs, class: cls, source: readSource(file), file: rel(file) });

  const walkDir = (dir, segs, isRoot) => {
    const entries = fs.readdirSync(dir).sort();
    const init = entries.find((e) => /^init(\.server|\.client)?\.(luau|lua)$/i.test(e));
    if (init) {
      const k = scriptKind(init);
      addFile(path.join(dir, init), segs, k.class);
    } else if (!isRoot || segs.length > 1 || !SERVICES.has(segs[0])) {
      items.push({ path: segs, class: 'Folder' });
    }
    for (const e of entries) {
      if (e === init || e.startsWith('.')) continue;
      const p = path.join(dir, e);
      const st = fs.statSync(p);
      if (st.isDirectory()) {
        if (e === 'node_modules') continue;
        walkDir(p, [...segs, e], false);
        continue;
      }
      const k = scriptKind(e);
      if (k) addFile(p, [...segs, k.name], k.class);
      else if (!/\.(meta|project)\.json$/i.test(e) && !/^(readme|license)/i.test(e)) skipped.push(`${rel(p)} (only .luau/.lua scripts are synced)`);
    }
  };
  for (const m of mappings) {
    if (m.kind === 'dir') walkDir(m.fsPath, m.robloxPath, true);
    else {
      const k = scriptKind(m.fsPath);
      if (k) addFile(m.fsPath, m.robloxPath, k.class);
      else skipped.push(`${rel(m.fsPath)} (not a .luau/.lua script)`);
    }
  }
  // Folders were listed before their contents; the plugin creates missing parents anyway.
  return { root, how, mappings: mappings.map((m) => ({ folder: rel(m.fsPath) || '.', roblox: m.robloxPath.join('.') })), roots: mappings.map((m) => m.robloxPath.join('.')), items, skipped };
}

// Split items into batches of about maxBytes of source each.
function batches(items, maxBytes = 1.5 * 1024 * 1024) {
  const out = [];
  let cur = [];
  let size = 0;
  for (const it of items) {
    const n = (it.source || '').length + 200;
    if (cur.length && size + n > maxBytes) {
      out.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(it);
    size += n;
  }
  if (cur.length) out.push(cur);
  return out;
}

const EXT = { Script: '.server.luau', LocalScript: '.client.luau', ModuleScript: '.luau' };

// Scripts exported from Studio -> files under root (same conventions). Returns what changed.
function writeBack(root, mappings, scripts, { dryRun = false } = {}) {
  root = path.resolve(root);
  const written = [];
  const unchanged = [];
  const skipped = [];
  for (const s of scripts) {
    let file;
    if (s.file) file = path.resolve(root, s.file);
    else {
      const segs = s.path;
      const m = mappings.find((mm) => mm.kind === 'dir' && segs.length > mm.robloxPath.length && mm.robloxPath.every((p, i) => p === segs[i]));
      const exact = mappings.find((mm) => mm.robloxPath.join('.') === segs.join('.'));
      if (exact && exact.kind === 'file') file = exact.fsPath;
      else if (exact && exact.kind === 'dir') file = path.join(exact.fsPath, 'init' + EXT[s.class]);
      else if (m) {
        const rest = segs.slice(m.robloxPath.length);
        // a script inside another script lives in that script's folder
        let dir = m.fsPath;
        for (let i = 0; i < rest.length - 1; i++) dir = path.join(dir, rest[i]);
        file = s.has_children ? path.join(dir, rest[rest.length - 1], 'init' + EXT[s.class]) : path.join(dir, rest[rest.length - 1] + EXT[s.class]);
      } else {
        skipped.push(`${segs.join('.')} (outside the synced folders)`);
        continue;
      }
    }
    if (!file.startsWith(root + path.sep)) {
      skipped.push(`${s.path.join('.')} (file outside the folder)`);
      continue;
    }
    const text = s.source;
    let old = null;
    try {
      old = fs.readFileSync(file, 'utf8').replace(/^﻿/, '').replace(/\r\n/g, '\n');
    } catch {}
    if (old === text) {
      unchanged.push(path.relative(root, file));
      continue;
    }
    if (!dryRun) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text, 'utf8');
    }
    written.push(path.relative(root, file) + (old === null ? ' (new)' : ''));
  }
  return { written, unchanged, skipped };
}

module.exports = { collect, batches, writeBack, findMappings, scriptKind };
