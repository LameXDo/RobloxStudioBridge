'use strict';
// Place check: is the copy of the place that is open in Studio the right one, and is it ready to publish?
//
// - Older copy: the bridge remembers every place it saw (script list, each script's recent texts, place version).
//   When a place opens with scripts missing, scripts back to an older text, or a lower version, Studio probably has
//   an old save open; publishing it would replace newer work.
// - Files on disk: with a project folder (given, or the one last used with roblox_sync), scripts that are in the
//   folder but not in Studio, or different.
// - Settings: things the published game needs that Studio tests do not show (Allow Mesh / Image APIs, HTTP
//   requests, loadstring, unpublished bridge assets and animations).
//
// Used by the hub (Studio's plugin checks each place when it opens) and by the roblox_place_check MCP tool.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SCRIPT_ROOTS = ['Workspace', 'ReplicatedFirst', 'ReplicatedStorage', 'ServerScriptService', 'ServerStorage', 'StarterGui', 'StarterPack', 'StarterPlayer', 'Lighting', 'SoundService', 'Teams', 'TextChatService', 'Chat'];
const MAX_HASHES = 8; // texts remembered per script
const MAX_LIST = 8; // names shown per problem

const norm = (src) => String(src == null ? '' : src).replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/[ \t]+$/gm, '').replace(/\n+$/, '');
const textHash = (src) => crypto.createHash('sha1').update(norm(src)).digest('hex').slice(0, 16);
const pathKey = (p) => (Array.isArray(p) ? p.join('.') : String(p || ''));
const safeKey = (k) => String(k || 'place').replace(/[^\w.-]+/g, '_').slice(0, 80) || 'place';

function dirFor(home) {
  return path.join(home || require('./config').HOME_DIR, 'cache', 'places');
}

function load(key, home) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dirFor(home), safeKey(key) + '.json'), 'utf8'));
  } catch {
    return null;
  }
}

function save(key, data, home) {
  const dir = dirFor(home);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, safeKey(key) + '.json');
  const tmp = file + '.tmp-robloxstudio-bridge';
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}

// roblox_sync remembers which folder a place's scripts come from, so later checks can compare with it.
function rememberFolder(key, folder, home) {
  if (!key || !folder) return;
  const h = load(key, home) || {};
  h.folder = path.resolve(folder);
  save(key, h, home);
}

const fmtTime = (ms) => {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const some = (arr) => arr.slice(0, MAX_LIST).join(', ') + (arr.length > MAX_LIST ? ` and ${arr.length - MAX_LIST} more` : '');

// What scripts use, found in their text.
const USES = {
  editable: { re: /\b(CreateEditable(Image|Mesh)(Async)?|Editable(Image|Mesh))\b/, label: 'EditableImage / EditableMesh' },
  http: { re: /HttpService[\s\S]{0,4000}?:\s*(GetAsync|PostAsync|RequestAsync)\s*\(|\bHttpService\s*:\s*(GetAsync|PostAsync|RequestAsync)\s*\(/, label: 'web requests (HttpService)' },
  loadstring: { re: /\bloadstring\s*\(/, label: 'loadstring' },
  datastore: { re: /\b(DataStoreService|MemoryStoreService)\b/, label: 'data stores' },
};

// scan: what Studio's plugin reports (place_scan): { key, place, place_id, game_id, place_version,
//   scripts: [{ path: [segments], class, source }], settings: { http_enabled, loadstring_enabled }, live: { total, cached },
//   temp_animations: [paths] }
// Returns { problems: [{ level: 'error'|'warn'|'info', code, text }], text, summary }.
function analyze(scan, { folder, accept = false, now = Date.now(), store = true, home } = {}) {
  const problems = [];
  const add = (level, code, text) => problems.push({ level, code, text });
  const key = scan.key || (scan.place_id ? `place-${scan.place_id}` : scan.place || 'place');
  const scripts = (scan.scripts || []).filter((s) => s && s.path && s.class);
  const current = new Map();
  for (const s of scripts) current.set(`${pathKey(s.path)}|${s.class}`, textHash(s.source));
  const version = Number(scan.place_version) || 0;

  // 1. an older copy than one the bridge saw before?
  const hist = load(key, home) || {};
  const known = hist.scripts || {};
  const ref = hist.reference;
  let older = false;
  // Later checks in the same Studio session see the edits made in it (an undo can bring back an older text):
  // only the first check after the place opened decides whether this is an older copy.
  const sameSession = !!(scan.session && hist.session && hist.session.sid === scan.session);
  if (sameSession && hist.session.older && !accept) older = true;
  if (sameSession && hist.session.older && !accept && hist.session.text) add('error', 'older_copy', hist.session.text);
  if (!sameSession && ref && Array.isArray(ref.keys)) {
    const missing = ref.keys.filter((k) => !current.has(k)).map((k) => k.split('|')[0]);
    const reverted = [];
    for (const [k, h] of current) {
      const e = known[k];
      if (!e || !Array.isArray(e.hashes) || e.hashes.length < 2) continue;
      const latest = e.hashes[e.hashes.length - 1];
      if (latest.h !== h && e.hashes.some((x) => x.h === h)) reverted.push(k.split('|')[0]);
    }
    const lowerVersion = version > 0 && Number(ref.place_version) > version;
    older = missing.length > 0 || reverted.length > 0 || lowerVersion;
    if (older && !accept) {
      const why = [];
      if (missing.length) why.push(`${missing.length} script(s) missing (${some(missing)})`);
      if (reverted.length) why.push(`${reverted.length} script(s) back to an older text (${some(reverted)})`);
      if (lowerVersion) why.push(`place version ${version}, older than version ${ref.place_version}`);
      add(
        'error',
        'older_copy',
        `This looks like an OLDER copy of the place than the one open here on ${fmtTime(ref.time)}: ${why.join('; ')}. ` +
          'Publishing it would replace the newer work. Open the newest copy first (File > Open from Roblox, or your newest .rbxl file). ' +
          'If you removed or changed these on purpose, run roblox_place_check with accept: true.'
      );
    }
  }
  if (!ref) add('info', 'first_check', 'First check of this place: from now on the bridge notices when an older copy of it is opened.');

  // 2. the project folder on disk
  const dir = folder ? path.resolve(folder) : hist.folder;
  let disk = null;
  if (dir) {
    try {
      const sync = require('./sync');
      const c = sync.collect(dir);
      const studioByPath = new Map(scripts.map((s) => [pathKey(s.path), s]));
      const files = c.items.filter((i) => i.class !== 'Folder');
      const missing = [];
      const differ = [];
      const wrongClass = [];
      for (const f of files) {
        const p = pathKey(f.path);
        const s = studioByPath.get(p);
        if (!s) missing.push(p);
        else if (s.class !== f.class) wrongClass.push(`${p} (${s.class} in Studio, ${f.class} on disk)`);
        else if (norm(s.source) !== norm(f.source)) differ.push(p);
      }
      const onDisk = new Set(files.map((f) => pathKey(f.path)));
      const extra = scripts.map((s) => pathKey(s.path)).filter((p) => c.roots.some((r) => p === r || p.startsWith(r + '.')) && !onDisk.has(p));
      disk = { folder: dir, files: files.length, missing, differ, wrongClass, extra };
      if (missing.length) add('error', 'missing_scripts', `Your place is missing ${missing.length} script(s) that are in ${dir}: ${some(missing)}. Put them in Studio with roblox_sync before you publish.`);
      if (wrongClass.length) add('warn', 'script_class', `${wrongClass.length} script(s) have another type in Studio than on disk: ${some(wrongClass)}.`);
      if (differ.length) add('warn', 'scripts_differ', `${differ.length} script(s) in Studio differ from the files in ${dir}: ${some(differ)}. roblox_sync puts the files into Studio (direction from_studio does the opposite).`);
      if (extra.length) add('info', 'studio_only_scripts', `${extra.length} script(s) in Studio are not in the folder: ${some(extra)}.`);
      if (!missing.length && !differ.length && !wrongClass.length) add('info', 'disk_ok', `All ${files.length} script(s) in ${dir} match Studio.`);
    } catch (e) {
      add('warn', 'folder', `Could not compare with the folder ${dir}: ${e.message}`);
    }
  }

  // 3. what the published game needs
  const using = {};
  for (const [name, u] of Object.entries(USES)) using[name] = scripts.filter((s) => u.re.test(String(s.source || ''))).map((s) => pathKey(s.path));
  const st = scan.settings || {};
  if (!scan.place_id) add('warn', 'not_published', 'This place is not published to Roblox yet (File > Publish to Roblox), so it has no game settings yet.');
  if (using.editable.length)
    add(
      'warn',
      'mesh_image_apis',
      `${using.editable.length} script(s) use EditableImage / EditableMesh (${some(using.editable)}). In the PUBLISHED game these only work when "Allow Mesh / Image APIs" is on: ` +
        'in Studio File > Game Settings > Security, or Creator Dashboard > Configure > Settings > "Enable Mesh / Image APIs". Studio tests work without it, and the bridge cannot read this setting: check it before you publish.'
    );
  if (using.http.length && st.http_enabled === false)
    add('error', 'http_off', `${using.http.length} script(s) make web requests (${some(using.http)}), but "Allow HTTP Requests" is off (Game Settings > Security), so they fail.`);
  if (using.loadstring.length && st.loadstring_enabled === false)
    add('warn', 'loadstring_off', `${using.loadstring.length} script(s) call loadstring (${some(using.loadstring)}), but ServerScriptService.LoadStringEnabled is off, so it fails on the server.`);
  if (using.datastore.length) add('info', 'datastores', `${using.datastore.length} script(s) use data stores: to test them in Studio, Game Settings > Security > "Enable Studio Access to API Services" must be on.`);
  const live = scan.live || {};
  if (live.total > 0)
    add('error', 'live_assets', `${live.total} Blender mesh(es) / Figma image(s) are live previews, not published assets: in the published game they are grey blocks or blank images. Publish them with roblox_publish_assets.`);
  const anims = scan.temp_animations || [];
  if (anims.length)
    add('error', 'temp_animations', `${anims.length} animation(s) from Blender are only registered for Studio (${some(anims)}): in the published game they do not play. Publish them with roblox_publish_assets.`);

  // remember this copy (not when it looks older, so the warning stays until it is fixed or accepted)
  const olderText = (problems.find((p) => p.code === 'older_copy') || {}).text;
  if (store && older && !accept) {
    try {
      save(key, { ...hist, session: { sid: scan.session || null, older: true, text: olderText } }, home);
    } catch {}
  }
  if (store && (!older || accept)) {
    const scriptsOut = {};
    for (const [k, h] of current) {
      const e = known[k] && Array.isArray(known[k].hashes) ? { hashes: known[k].hashes.slice() } : { hashes: [] };
      const last = e.hashes[e.hashes.length - 1];
      if (last && last.h === h) last.last = now;
      else {
        e.hashes = e.hashes.filter((x) => x.h !== h);
        e.hashes.push({ h, first: now, last: now });
      }
      e.hashes = e.hashes.slice(-MAX_HASHES);
      scriptsOut[k] = e;
    }
    // scripts that are gone stay known a while, so restoring an old copy with them shows as "back to an older text"
    for (const [k, e] of Object.entries(known)) if (!scriptsOut[k] && e && e.hashes && now - (e.hashes[e.hashes.length - 1] || {}).last < 30 * 86400000) scriptsOut[k] = e;
    const next = {
      ...hist,
      place: scan.place,
      place_id: scan.place_id || 0,
      scripts: scriptsOut,
      session: { sid: scan.session || null, older: false },
      reference: { time: now, place_version: Math.max(version, accept ? 0 : Number(ref && ref.place_version) || 0), keys: [...current.keys()] },
    };
    if (accept) next.reference.place_version = version;
    if (folder) next.folder = path.resolve(folder);
    try {
      save(key, next, home);
    } catch {}
  }

  const order = { error: 0, warn: 1, info: 2 };
  problems.sort((a, b) => order[a.level] - order[b.level]);
  const mark = { error: '✗', warn: '!', info: '·' };
  const head = `Place check: ${scan.place || key}${scan.place_id ? ` (place ${scan.place_id}${version ? `, version ${version}` : ''})` : ''} · ${scripts.length} script(s)`;
  const bad = problems.filter((p) => p.level !== 'info');
  const text = [head, ...(bad.length ? [] : ['✓ Nothing found that would break the published game.']), ...problems.map((p) => `${mark[p.level]} ${p.text}`)].join('\n');
  return { key, problems, text, errors: problems.filter((p) => p.level === 'error').length, warnings: problems.filter((p) => p.level === 'warn').length, disk, using, older: older && !accept };
}

module.exports = { analyze, rememberFolder, load, textHash, SCRIPT_ROOTS, USES };
