'use strict';
// Playtest targets, checkpoints, file sync, perf, Roblox UI -> Figma, the asset cache, the hub's /files and /bye,
// and the pure helpers (sync mapping, image compare, Studio's device list), with fake apps.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const PORT = 38797;
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'robloxstudio-bridge-play-'));
process.env.ROBLOXSTUDIO_BRIDGE_PORT = String(PORT);
process.env.ROBLOXSTUDIO_BRIDGE_HOME = HOME;
process.env.FIGMA_TOKEN = '';

const { createBridge } = require('../bridge/bridge.js');
const sync = require('../bridge/sync.js');
const pic = require('../bridge/image-compare.js');
const { parseDeviceList, findDevice } = require('../bridge/studio-view.js');

function req(method, p, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const r = http.request({ host: '127.0.0.1', port: PORT, method, path: p, headers: { ...(data ? { 'Content-Type': 'application/json' } : {}), ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(Buffer.concat(chunks).toString() || 'null') }));
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

function fakeClient(name, handler) {
  let running = true;
  (async () => {
    await req('POST', '/hello', { client: name, info: { app: 'fake ' + name, place: 'Test Place', player: name.startsWith('roblox-client-') ? 'Player1' : undefined } });
    while (running) {
      const r = await req('GET', `/poll?client=${name}&wait=1`).catch(() => ({ data: {} }));
      for (const m of (r.data && r.data.messages) || []) {
        if (m.kind !== 'cmd') continue;
        try {
          const result = await handler(m.op, m.args);
          await req('POST', '/result', { id: m.id, ok: true, result });
        } catch (e) {
          await req('POST', '/result', { id: m.id, ok: false, error: e.message });
        }
      }
    }
  })();
  return () => (running = false);
}

const write = (root, rel, text) => {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
};

function testSync() {
  // a Rojo project
  const a = fs.mkdtempSync(path.join(os.tmpdir(), 'rsb-sync-a-'));
  write(a, 'default.project.json', JSON.stringify({ name: 'x', tree: { $className: 'DataModel', ReplicatedStorage: { Shared: { $path: 'src/shared' } }, ServerScriptService: { Server: { $path: 'src/server' } } } }));
  write(a, 'src/server/Main.server.luau', 'print("main")\r\n');
  write(a, 'src/shared/Util.luau', 'return {}');
  write(a, 'src/shared/Mod/init.luau', 'return 1');
  write(a, 'src/shared/Mod/Child.client.lua', 'print(2)');
  write(a, 'src/shared/notes.txt', 'hi');
  let c = sync.collect(a);
  assert.ok(/Rojo project/.test(c.how));
  const by = new Map(c.items.map((i) => [i.path.join('.'), i]));
  assert.strictEqual(by.get('ServerScriptService.Server.Main').class, 'Script');
  assert.strictEqual(by.get('ServerScriptService.Server.Main').source, 'print("main")\n', 'line endings normalized');
  assert.strictEqual(by.get('ReplicatedStorage.Shared.Util').class, 'ModuleScript');
  assert.strictEqual(by.get('ReplicatedStorage.Shared.Mod').class, 'ModuleScript', 'init.luau makes the folder a script');
  assert.strictEqual(by.get('ReplicatedStorage.Shared.Mod.Child').class, 'LocalScript');
  assert.strictEqual(by.get('ReplicatedStorage.Shared').class, 'Folder');
  assert.strictEqual(by.get('ServerScriptService.Server.Main').file, 'src/server/Main.server.luau');
  assert.ok(c.skipped.some((s) => s.includes('notes.txt')));
  assert.deepStrictEqual(c.roots.sort(), ['ReplicatedStorage.Shared', 'ServerScriptService.Server']);

  // Studio -> files
  const { mappings } = sync.findMappings(a);
  const r = sync.writeBack(a, mappings, [
    { path: ['ServerScriptService', 'Server', 'Main'], class: 'Script', source: 'print("changed")', file: 'src/server/Main.server.luau' },
    { path: ['ReplicatedStorage', 'Shared', 'Util'], class: 'ModuleScript', source: 'return {}' },
    { path: ['ReplicatedStorage', 'Shared', 'Fresh'], class: 'ModuleScript', source: 'return 3' },
    { path: ['Workspace', 'Thing'], class: 'Script', source: '' },
  ]);
  assert.strictEqual(fs.readFileSync(path.join(a, 'src/server/Main.server.luau'), 'utf8'), 'print("changed")');
  assert.strictEqual(fs.readFileSync(path.join(a, 'src/shared/Fresh.luau'), 'utf8'), 'return 3');
  assert.strictEqual(r.unchanged.length, 1);
  assert.ok(r.skipped[0].includes('Workspace.Thing'));

  // folders named after services
  const b = fs.mkdtempSync(path.join(os.tmpdir(), 'rsb-sync-b-'));
  write(b, 'ServerScriptService/GameLoop.server.luau', 'x');
  write(b, 'StarterPlayer/StarterPlayerScripts/Input.client.lua', 'y');
  c = sync.collect(b);
  const paths = c.items.map((i) => `${i.path.join('.')}:${i.class}`);
  assert.ok(paths.includes('ServerScriptService.GameLoop:Script'), paths.join(' '));
  assert.ok(paths.includes('StarterPlayer.StarterPlayerScripts.Input:LocalScript'), paths.join(' '));
  assert.ok(!paths.some((p) => p.startsWith('ServerScriptService:')), 'no Folder made for a service itself');

  // nothing to go by
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'rsb-sync-c-'));
  assert.throws(() => sync.collect(empty), /not clear where its files go/);

  // batches
  const parts = sync.batches([{ source: 'a'.repeat(900) }, { source: 'b'.repeat(900) }, { source: 'c' }], 1500);
  assert.strictEqual(parts.length, 2);
  console.log('file sync mapping OK (Rojo project, service folders, init scripts, back to files, batches)');
  return a;
}

function testImages() {
  const img = (w, h, f) => {
    const rgba = Buffer.alloc(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) rgba.set(f(x, y), (y * w + x) * 4);
    return { width: w, height: h, rgba };
  };
  const a = img(40, 20, (x) => [x * 6, 100, 50, 255]);
  const same = pic.diff(a, a);
  assert.strictEqual(same.mean, 0);
  assert.strictEqual(same.changed_pct, 0);
  const b = img(40, 20, (x, y) => (x >= 20 ? [255, 255, 255, 255] : [x * 6, 100, 50, 255]));
  const d = pic.diff(a, b);
  assert.ok(d.changed_pct > 40 && d.changed_pct <= 50, String(d.changed_pct));
  assert.ok(d.hot.every((h) => /right|center/.test(h.area)), JSON.stringify(d.hot));
  const r = pic.resize(a, 20, 10);
  assert.deepStrictEqual([r.width, r.height, r.rgba.length], [20, 10, 800]);
  const c = pic.crop(a, 5, 5, 10, 10);
  assert.deepStrictEqual([c.width, c.height, c.rgba[0]], [10, 10, 30]);
  const s = pic.sideBySide([a, b], { height: 20, gap: 4 });
  assert.deepStrictEqual([s.width, s.height], [40 + 40 + 12, 28]);
  const flat = pic.flatten(img(1, 1, () => [200, 0, 0, 0]), [10, 20, 30]);
  assert.deepStrictEqual([...flat.rgba], [10, 20, 30, 255]);
  console.log('image compare OK (diff score, hot areas, resize, crop, side by side, flatten)');
}

function testDeviceList() {
  const lines = [
    { text: 'Flagship', x: 10, y: 5, w: 60, h: 14 },
    { text: 'IPhone 14', x: 30, y: 40, w: 80, h: 14 },
    { text: '844 x 390', x: 220, y: 41, w: 60, h: 14 },
    { text: 'Samsung Galaxy S22…', x: 30, y: 70, w: 120, h: 14 },
    { text: '772×360', x: 220, y: 70, w: 60, h: 14 },
    { text: 'iPad Pro M4 1210 x 834', x: 30, y: 100, w: 200, h: 14 },
    { text: '1366 x 768', x: 220, y: 130, w: 60, h: 14 },
  ];
  const items = parseDeviceList(lines, 300);
  assert.deepStrictEqual(items.map((i) => i.name), ['iPhone 14', 'Samsung Galaxy S22', 'iPad Pro M4', '']);
  assert.deepStrictEqual(items[0].size, [844, 390]);
  assert.deepStrictEqual(items[2].size, [1210, 834]);
  assert.strictEqual(findDevice(items, '390x844').name, 'iPhone 14', 'size works in either orientation');
  assert.strictEqual(findDevice(items, 'galaxy s22').name, 'Samsung Galaxy S22');
  assert.strictEqual(findDevice(items, 'iPad Pro').name, 'iPad Pro M4');
  assert.strictEqual(findDevice(items, 'Nokia'), null);
  console.log("Studio device list reading OK (OCR rows, headings, sizes, names, either orientation)");
}

async function main() {
  const project = testSync();
  testImages();
  testDeviceList();

  const logs = [];
  const bridge = createBridge({ port: PORT, log: (m) => logs.push(m), filesDir: HOME });
  await bridge.listen();

  // ---- /files ----
  let r = await req('POST', '/files/put?area=checkpoints&path=p1/a.bin', { b64: Buffer.from('hello ').toString('base64') });
  assert.strictEqual(r.data.size, 6);
  r = await req('POST', '/files/put?area=checkpoints&path=p1/a.bin&offset=6', { b64: Buffer.from('world').toString('base64') });
  assert.strictEqual(r.data.size, 11);
  r = await req('POST', '/files/put?area=checkpoints&path=p1/a.bin&offset=3', { b64: 'AA==' });
  assert.strictEqual(r.status, 409, 'appending at the wrong offset is refused');
  r = await req('GET', '/files/get?area=checkpoints&path=p1/a.bin&offset=6&length=5');
  assert.strictEqual(Buffer.from(r.data.b64, 'base64').toString(), 'world');
  r = await req('GET', '/files/list?area=checkpoints&path=p1');
  assert.deepStrictEqual(r.data.entries.map((e) => e.name), ['a.bin']);
  r = await req('GET', '/files/get?area=checkpoints&path=../../secret');
  assert.strictEqual(r.status, 400, 'no way out of the files folder');
  r = await req('GET', '/files/get?area=nope&path=x');
  assert.strictEqual(r.status, 400);
  r = await req('GET', '/files/list?area=checkpoints&path=p1', null, { Origin: 'https://evil.example' });
  assert.strictEqual(r.status, 403, 'web pages cannot read the files');
  r = await req('POST', '/files/delete?area=checkpoints&path=p1');
  assert.ok(r.data.ok && !fs.existsSync(path.join(HOME, 'checkpoints', 'p1')));
  console.log('hub files OK (put/append/get/list/delete, offsets, no path escape, no web pages)');

  // ---- fake apps ----
  const calls = [];
  const rec = (who) => (op, args) => {
    calls.push({ who, op, args });
    return handlers[who](op, args);
  };
  const exportUi = {
    root: {
      name: 'Shop', class: 'Frame', path: 'StarterGui.Shop.Window', x: 100, y: 50, w: 400, h: 300, visible: true, bg: [30, 30, 46, 1], radius: 16,
      gradient: { rotation: 90, stops: [{ t: 0, color: [255, 0, 0, 1] }, { t: 1, color: [0, 0, 255, 1] }] },
      children: [
        { name: 'Title', class: 'TextLabel', path: 'StarterGui.Shop.Window.Title', x: 120, y: 60, w: 200, h: 40, bg: [0, 0, 0, 0], text: { value: 'SHOP', size: 32, color: [255, 255, 255, 1], family: 'BuilderSans', weight: 'Bold', x_align: 'Left', y_align: 'Center' } },
        { name: 'Icon', class: 'ImageLabel', path: 'StarterGui.Shop.Window.Icon', figma_id: '1:23', x: 110, y: 200, w: 32, h: 32, bg: [0, 0, 0, 0], image: { id: 'rbxassetid://1', scale_type: 'Fit', pixels: { width: 1, height: 1, rgba_b64: Buffer.from([255, 0, 0, 255]).toString('base64') } } },
      ],
    },
    nodes: 3,
  };
  const handlers = {
    roblox: (op, args) => {
      if (op === 'place_key') return { key: 'test-place' };
      if (op === 'playtest_status') return { edit_mode: stopped, session: { mode: 'play', done: stopped } };
      if (op === 'playtest_start') {
        const next = startAnswers.shift();
        if (!next || next === 'THROW') throw new Error('test: the second start was reached');
        return next;
      }
      if (op === 'playtest_reset') return resetAnswer;
      if (op === 'checkpoint_save') return { id: 'test-place/20261216-000000-before-sync', name: args.name, scope: args.paths ? 'paths' : 'place', bytes: 2048, entries: 1, seconds: 0.1 };
      if (op === 'checkpoint_restore') return { restored: ['Workspace (3)'], missing: [], backup: 'test-place/backup', name: 'one' };
      if (op === 'sync_scripts') return { created: args.items.filter((i) => i.class !== 'Folder').map((i) => i.path.join('.')), updated: [], unchanged_count: 0, converted: [], folders: [], deleted: [], mismatched: [], skipped: [] };
      if (op === 'export_ui') return exportUi;
      if (op === 'import_meshes') return { created: ['Workspace.Blender Imports.Cube'] };
      if (op === 'run_luau') return { success: true, output: [], returns: ['"edit"'] };
      if (op === 'console') return { entries: [], total: 0, latest: 0 };
      throw new Error('unexpected op ' + op);
    },
    'roblox-server': (op) => {
      if (op === 'run_luau') return { success: true, output: ['hi from server'], returns: ['12'] };
      if (op === 'perf_sample') return { role: 'server', seconds: 2, frames: { fps: 60, avg_ms: 16.6, p95_ms: 17, worst_ms: 20, over_33ms: 0 }, stats: { HeartbeatTime: 1.2 }, memory: { total_mb: 500, grew_mb: 1, by_tag: { Script: 20 } }, workspace: { instances: 100, parts: 10, top_classes: { Part: 10 } }, enabled_scripts: 3, physics_fps: 60, profile: { functions: [{ name: 'tick', source: 'ServerScriptService.Loop', line: 4, ms: 12.5 }], session_ms: 2000 } };
      if (op === 'end_test') {
        stopped = true;
        return { ending: true };
      }
      throw new Error('unexpected op ' + op);
    },
    'roblox-client-player1': (op) => {
      if (op === 'run_luau') return { success: true, output: [], returns: ['"Player1"'] };
      throw new Error('unexpected op ' + op);
    },
    blender: (op) => {
      if (op === 'export_meshes') return { meshes: [{ name: 'Cube', positions: [0, 0, 0], texture: 'tex1' }], textures: { tex1: { width: 1, height: 1, rgba_b64: 'AAAA/w==' } }, warnings: [] };
      throw new Error('unexpected op ' + op);
    },
    figma: (op, args) => {
      if (op === 'create_nodes') return { created: args.nodes.map((n, i) => ({ name: n.name, id: `9:${i}` })), file: 'Game UI', file_key: 'KEY123' };
      throw new Error('unexpected op ' + op);
    },
  };
  let stopped = false;
  let startAnswers = [];
  let resetAnswer = { edit_mode: true };
  const stops = ['roblox', 'roblox-server', 'roblox-client-player1', 'blender', 'figma'].map((n) => fakeClient(n, rec(n)));
  await new Promise((res) => setTimeout(res, 300));

  // ---- MCP ----
  const mcp = spawn(process.execPath, [path.join(__dirname, '..', 'bridge', 'mcp-server.js')], { env: { ...process.env } });
  let buf = '';
  const waiting = new Map();
  mcp.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      const msg = JSON.parse(line);
      if (waiting.has(msg.id)) waiting.get(msg.id)(msg);
    }
  });
  let nextId = 1;
  const rpc = (method, params) =>
    new Promise((resolve) => {
      const id = nextId++;
      waiting.set(id, resolve);
      mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  const tool = async (name, args) => {
    const out = await rpc('tools/call', { name, arguments: args || {} });
    return { text: out.result.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n'), error: !!out.result.isError, content: out.result.content };
  };
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '0' } });
  assert.strictEqual(init.result.serverInfo.version, '1.6.0');
  const names = (await rpc('tools/list', {})).result.tools.map((t) => t.name);
  for (const n of ['roblox_play', 'roblox_device', 'roblox_play_screenshot', 'roblox_ui_click', 'roblox_ui_check', 'roblox_playtest', 'roblox_perf', 'roblox_checkpoint', 'roblox_sync', 'roblox_compare_ui', 'roblox_ui_to_figma']) assert.ok(names.includes(n), n);
  assert.strictEqual(names.filter((n) => n === 'roblox_play').length, 1);

  // targets
  let t = await tool('roblox_run_luau', { code: 'return 12', target: 'server' });
  assert.ok(!t.error && t.text.includes('hi from server') && t.text.includes('12'), t.text);
  t = await tool('roblox_run_luau', { code: 'return 1', target: 'Player1' });
  assert.ok(t.text.includes('"Player1"'), t.text);
  t = await tool('roblox_run_luau', { code: 'return 1', target: 'client' });
  assert.ok(t.text.includes('"Player1"'), t.text);
  t = await tool('roblox_run_luau', { code: 'return 1' });
  assert.ok(t.text.includes('"edit"'), t.text);
  t = await tool('roblox_run_luau', { code: 'return 1', target: 'Bob' });
  assert.ok(t.error && t.text.includes('No playtest player called "Bob"') && t.text.includes('Player1'), t.text);
  console.log('run code in the editor, the playtest server and a player client OK');

  // perf
  t = await tool('roblox_perf', { target: 'server', seconds: 2, profile: true });
  assert.ok(t.text.includes('60 fps') && t.text.includes('tick') && t.text.includes('ServerScriptService.Loop:4'), t.text);
  console.log('performance report OK');

  // checkpoints
  const cdir = path.join(HOME, 'checkpoints', 'test-place', '20261215-120000-one');
  fs.mkdirSync(cdir, { recursive: true });
  fs.writeFileSync(path.join(cdir, 'manifest.json'), JSON.stringify({ name: 'one', created: 1765800000, scope: 'place', bytes: 1048576, entries: [] }));
  t = await tool('roblox_checkpoint', { action: 'list' });
  assert.ok(t.text.includes('"one"') && t.text.includes('test-place/20261215-120000-one'), t.text);
  t = await tool('roblox_checkpoint', { action: 'restore', id: 'one', paths: ['Workspace.Castle'] });
  const restoreCall = calls.find((c) => c.op === 'checkpoint_restore');
  assert.strictEqual(restoreCall.args.id, 'test-place/20261215-120000-one', 'found by name');
  assert.deepStrictEqual(restoreCall.args.paths, ['Workspace.Castle']);
  assert.ok(t.text.includes('Backup'), t.text);
  t = await tool('roblox_checkpoint', { action: 'delete', id: 'one' });
  assert.ok(!fs.existsSync(cdir));
  console.log('checkpoints OK (list, restore by name with backup, delete)');

  // sync
  t = await tool('roblox_sync', { folder: project, dry_run: true });
  assert.ok(!t.error, t.text);
  let syncCall = calls.filter((c) => c.op === 'sync_scripts').pop();
  assert.strictEqual(syncCall.args.dry_run, true);
  assert.strictEqual(syncCall.args.sync_root, path.resolve(project));
  assert.ok(!calls.some((c) => c.op === 'checkpoint_save'), 'no checkpoint for a dry run');
  t = await tool('roblox_sync', { folder: project, delete_missing: true });
  const save = calls.find((c) => c.op === 'checkpoint_save');
  assert.ok(save && save.args.name === 'before sync' && save.args.paths.includes('ServerScriptService') && save.args.paths.includes('ReplicatedStorage'), JSON.stringify(save && save.args));
  syncCall = calls.filter((c) => c.op === 'sync_scripts').pop();
  assert.deepStrictEqual(syncCall.args.delete_missing.sort(), ['ReplicatedStorage.Shared', 'ServerScriptService.Server']);
  assert.ok(syncCall.args.keep_files.includes('src/server/Main.server.luau'));
  assert.ok(t.text.includes('Checkpoint before the sync') && t.text.includes('ServerScriptService.Server.Main'), t.text);
  t = await tool('roblox_sync', { folder: 'relative/path' });
  assert.ok(t.error && t.text.includes('absolute'));
  console.log('file sync tool OK (dry run, checkpoint first, delete only what came from this folder)');

  // Blender meshes are cached for Play
  t = await tool('blender_to_roblox', {});
  assert.ok(!t.error, t.text);
  const imp = calls.find((c) => c.op === 'import_meshes');
  assert.ok(/^mesh-[0-9a-f]{24}$/.test(imp.args.meshes[0].cache_id), JSON.stringify(imp.args.meshes[0]));
  assert.ok(/^tex-[0-9a-f]{24}$/.test(imp.args.texture_cache.tex1));
  assert.ok(fs.existsSync(path.join(HOME, 'cache', imp.args.meshes[0].cache_id + '.json')));
  assert.ok(fs.existsSync(path.join(HOME, 'cache', imp.args.texture_cache.tex1 + '.json')));
  console.log('Blender imports cached so they work in Play without publishing OK');

  // Roblox UI -> Figma
  t = await tool('roblox_ui_to_figma', { path: 'StarterGui.Shop.Window' });
  assert.ok(!t.error, t.text);
  const fig = calls.find((c) => c.op === 'create_nodes').args.nodes[0];
  assert.strictEqual(fig.type, 'FRAME');
  assert.deepStrictEqual([fig.x, fig.y, fig.width, fig.height, fig.radius], [0, 0, 400, 300, 16]);
  assert.strictEqual(fig.gradient.stops.length, 2);
  const title = fig.children.find((c) => c.name === 'Title');
  assert.deepStrictEqual([title.type, title.text, title.fontSize, title.fontFamily, title.fontStyle, title.x, title.y], ['TEXT', 'SHOP', 32, 'Builder Sans', 'Bold', 20, 10]);
  const icon = fig.children.find((c) => c.name === 'Icon');
  assert.ok(icon.image && icon.imageScale === 'FIT' && icon.data === 'StarterGui.Shop.Window.Icon', JSON.stringify(icon).slice(0, 200));
  assert.ok(t.text.includes('1 with image pixels'), t.text);
  console.log('Roblox UI to Figma OK (frames, text, fonts, gradients, image pixels, positions)');

  // stop: ends the test on the server and drops the playtest agents
  t = await tool('roblox_play', { action: 'stop' });
  assert.ok(t.text.includes('back in edit mode'), t.text);
  const st = await req('GET', '/status');
  assert.ok(!st.data.clients['roblox-server'].online && !st.data.clients['roblox-client-player1'].online, 'playtest agents gone after stop');
  assert.ok(st.data.clients.roblox.online, 'the editor stays connected');
  t = await tool('roblox_run_luau', { code: 'return 1', target: 'server' });
  assert.ok(t.error && t.text.includes('No playtest is running'), t.text);
  console.log('stopping a playtest OK (server ends it, agents said goodbye)');

  // Studio says "already running" although no test is connected (a test stopped with Studio's own Stop button):
  // the bridge clears the record and starts again
  startAnswers = [{ already: true, reason: 'session', session_age: 300 }, 'THROW'];
  resetAnswer = { edit_mode: true, session_running: false };
  t = await tool('roblox_play', { action: 'play' });
  assert.ok(t.text.includes('the second start was reached'), t.text);
  let resets = calls.filter((c) => c.op === 'playtest_reset');
  assert.strictEqual(resets.length, 1);
  assert.strictEqual(resets[0].args.stop, false);
  assert.strictEqual(calls.filter((c) => c.op === 'playtest_start').length, 2, 'started again after clearing');
  // Studio itself is still in a test and it cannot be stopped: say what to do, do not start again
  startAnswers = [{ already: true, reason: 'studio_testing' }];
  resetAnswer = { edit_mode: false, session_running: false };
  t = await tool('roblox_play', { action: 'play' });
  assert.ok(/press Stop \(Shift\+F5\)/.test(t.text), t.text);
  resets = calls.filter((c) => c.op === 'playtest_reset');
  assert.strictEqual(resets.length, 2);
  assert.strictEqual(resets[1].args.stop, true, 'asks Studio to stop its own test');
  assert.strictEqual(calls.filter((c) => c.op === 'playtest_start').length, 3);
  console.log('stuck "playtest already running" record cleared OK');

  // /bye fails commands that wait for a client that went away
  const waitCmd = req('POST', '/cmd', { target: 'roblox-client-ghost', op: 'x', args: {}, timeout_ms: 20000 });
  await req('POST', '/hello', { client: 'roblox-client-ghost' });
  await new Promise((res) => setTimeout(res, 100));
  await req('POST', '/bye', { client: 'roblox-client-ghost' });
  const gone = await waitCmd;
  assert.ok(gone.data.ok === false && /went away|not connected/.test(gone.data.error), JSON.stringify(gone.data));
  r = await req('POST', '/bye', { client: 'roblox' }, { Origin: 'https://www.figma.com' });
  assert.strictEqual(r.status, 403, 'web pages cannot disconnect apps');
  console.log('hub goodbye OK');

  stops.forEach((s) => s());
  mcp.kill();
  await bridge.close();
  console.log('ALL PLAY TOOLS TESTS PASSED');
  process.exit(0);
}

main().catch((e) => {
  console.error('TEST FAILED:', e);
  process.exit(1);
});
