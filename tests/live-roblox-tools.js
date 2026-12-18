'use strict';
// Live test of the Studio tools against a real Roblox Studio with the Roblox Studio Bridge plugin connected.
// Uses a test place (it adds and removes a script and a part). Usage: node tests/live-roblox-tools.js [mcp-server.js]
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const server = process.argv[2] || path.join(__dirname, '..', 'bridge', 'mcp-server.js');
const mcp = spawn(process.execPath, [server], { stdio: ['pipe', 'pipe', 'inherit'] });
let buf = '';
const waiting = new Map();
mcp.stdout.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (waiting.has(msg.id)) waiting.get(msg.id)(msg);
  }
});
let id = 0;
const rpc = (method, params) =>
  new Promise((resolve) => {
    waiting.set(++id, resolve);
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
async function call(name, args = {}) {
  const r = await rpc('tools/call', { name, arguments: args });
  const text = r.result.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  return { isError: !!r.result.isError, text, content: r.result.content };
}
async function ok(name, args) {
  const r = await call(name, args);
  assert.ok(!r.isError, `${name} failed: ${r.text}`);
  return r;
}
const step = (s) => console.log('✓ ' + s);
const SCRIPT = 'ServerScriptService.BridgeLiveTest';

(async () => {
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'live', version: '1' } });
  const tools = (await rpc('tools/list', {})).result.tools.map((t) => t.name);
  for (const t of ['roblox_screenshot', 'roblox_inspect', 'roblox_search', 'roblox_script_read', 'roblox_script_search', 'roblox_script_grep', 'roblox_script_edit', 'roblox_console', 'roblox_play', 'roblox_search_assets', 'roblox_insert_asset', 'roblox_select', 'roblox_undo', 'roblox_studio_state']) {
    assert.ok(tools.includes(t), 'missing tool ' + t);
  }
  step(`${tools.length} tools listed`);

  let r = await ok('roblox_studio_state');
  const state = JSON.parse(r.text);
  assert.strictEqual(state.mode, 'edit');
  step(`state: ${state.place}, Studio ${state.studio_version}`);

  // inspect + search
  r = await ok('roblox_inspect', { path: 'Workspace.Baseplate' });
  const insp = JSON.parse(r.text);
  assert.strictEqual(insp.class, 'Part');
  assert.ok(insp.properties.Anchored === true && Array.isArray(insp.properties.Size) && insp.properties.Material, 'Baseplate properties');
  assert.ok(Object.keys(insp.properties).length > 30, 'full property list');
  assert.ok(!('brickColor' in insp.properties) && !('Velocity' in insp.properties), 'deprecated properties hidden');
  step(`inspect: ${Object.keys(insp.properties).length} properties of Baseplate`);
  r = await ok('roblox_search', { class: 'BasePart', root: 'Workspace', limit: 5 });
  assert.ok(/Workspace\.Baseplate \[Part\]/.test(r.text), r.text);
  r = await ok('roblox_search', { name: 'baseplate' });
  assert.ok(/Baseplate/.test(r.text), r.text);
  r = await ok('roblox_search', { name: 'definitely-not-here-xyz' });
  assert.ok(/No matches/.test(r.text));
  step('search by class and name');

  // scripts: create, read, search, grep, edit, error cases
  await call('roblox_run_luau', { code: `local s = game:GetService("ServerScriptService"):FindFirstChild("BridgeLiveTest") if s then s:Destroy() end` });
  r = await ok('roblox_script_edit', { path: SCRIPT, create_class: 'Script', source: 'local greeting = "Hello from Claude"\nprint(greeting)\nprint("second line")\n' });
  assert.ok(/Created .*BridgeLiveTest \[Script\]/.test(r.text), r.text);
  r = await ok('roblox_script_read', { path: SCRIPT });
  assert.ok(/1→local greeting = "Hello from Claude"/.test(r.text) && /3→print\("second line"\)/.test(r.text), r.text);
  r = await ok('roblox_script_read', { path: SCRIPT, start_line: 2, end_line: 2 });
  assert.ok(/lines 2-2/.test(r.text) && !/1→/.test(r.text), r.text);
  r = await ok('roblox_script_search', { query: 'brlvtest' });
  assert.ok(/BridgeLiveTest/.test(r.text), 'fuzzy script search: ' + r.text);
  r = await ok('roblox_script_grep', { pattern: 'hello from claude' });
  assert.ok(/BridgeLiveTest:1:/.test(r.text), r.text);
  r = await ok('roblox_script_grep', { pattern: 'print%(%a+%)', regex: true });
  assert.ok(/BridgeLiveTest:2:/.test(r.text), r.text);
  r = await ok('roblox_script_edit', { path: SCRIPT, edits: [{ old: 'Hello from Claude', new: 'Hello from Roblox Studio Bridge' }] });
  assert.ok(/Edited/.test(r.text), r.text);
  r = await call('roblox_script_edit', { path: SCRIPT, edits: [{ old: 'print', new: 'warn' }] });
  assert.ok(r.isError && /found 2 times/.test(r.text), 'ambiguous edit refused: ' + r.text);
  r = await call('roblox_script_edit', { path: SCRIPT, edits: [{ old: 'not in the script', new: 'x' }] });
  assert.ok(r.isError && /not found/.test(r.text), r.text);
  r = await ok('roblox_script_read', { path: SCRIPT, start_line: 1, end_line: 1 });
  assert.ok(/Hello from Roblox Studio Bridge/.test(r.text), r.text);
  step('script create, read, fuzzy search, grep, edit (and refusing unclear edits)');

  // console + run/stop
  r = await ok('roblox_console', { limit: 1 });
  const since = Number(r.text.match(/latest = ([\d.]+)/)[1]);
  r = await ok('roblox_play', { action: 'run' });
  assert.ok(/running/.test(r.text), r.text);
  await new Promise((res) => setTimeout(res, 2500));
  r = await ok('roblox_console', { since, contains: 'hello from roblox studio bridge' });
  assert.ok(/\[output\] Hello from Roblox Studio Bridge/.test(r.text), 'script output while running: ' + r.text);
  r = await ok('roblox_studio_state');
  assert.strictEqual(JSON.parse(r.text).mode, 'running');
  r = await ok('roblox_play', { action: 'stop' });
  assert.ok(/edit mode/.test(r.text), r.text);
  await new Promise((res) => setTimeout(res, 1500));
  r = await ok('roblox_studio_state');
  assert.strictEqual(JSON.parse(r.text).mode, 'edit');
  step('run the game, read its output, stop');

  // select + undo
  r = await ok('roblox_run_luau', { code: 'local p = Instance.new("Part") p.Name = "BridgeUndoProbe" p.Anchored = true p.Position = Vector3.new(0, 30, 0) p.Parent = workspace' });
  r = await ok('roblox_select', { paths: ['Workspace.BridgeUndoProbe', 'Workspace.Baseplate'] });
  assert.ok(/BridgeUndoProbe/.test(r.text) && /Baseplate/.test(r.text), r.text);
  r = await ok('roblox_undo', {});
  r = await ok('roblox_search', { name: 'BridgeUndoProbe', root: 'Workspace' });
  assert.ok(/No matches/.test(r.text), 'undo removed the part: ' + r.text);
  r = await ok('roblox_undo', { redo: true });
  r = await ok('roblox_search', { name: 'BridgeUndoProbe', root: 'Workspace' });
  assert.ok(/BridgeUndoProbe/.test(r.text), 'redo brought it back');
  await ok('roblox_run_luau', { code: 'workspace.BridgeUndoProbe:Destroy()' });
  step('select, undo, redo');

  // screenshot with UI hidden, camera restored
  const before = JSON.parse((await ok('roblox_studio_state')).text).camera.position;
  r = await ok('roblox_screenshot', { focus: 'Workspace.Baseplate', direction: [0, 1, 0.3], hide_ui: true });
  assert.strictEqual(r.content[0].type, 'image');
  const png = Buffer.from(r.content[0].data, 'base64');
  assert.strictEqual(png.slice(1, 4).toString(), 'PNG');
  const out = path.join(os.tmpdir(), 'robloxstudio-bridge-live-studio.png');
  fs.writeFileSync(out, png);
  const after = JSON.parse((await ok('roblox_studio_state')).text).camera.position;
  assert.deepStrictEqual(after, before, 'camera put back');
  step(`screenshot (${png.readUInt32BE(16)}×${png.readUInt32BE(20)}) with the camera put back: ${out}`);

  // clean up the test script
  await ok('roblox_run_luau', { code: 'game:GetService("ServerScriptService").BridgeLiveTest:Destroy()' });
  console.log('ALL LIVE ROBLOX TOOL TESTS PASSED');
  mcp.stdin.end();
  process.exit(0);
})().catch((e) => {
  console.error('FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
