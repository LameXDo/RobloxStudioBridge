'use strict';
// Exercises the bridge hub and the MCP server with fake Roblox/Blender/Figma clients.
const assert = require('assert');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const { createBridge } = require('../bridge/bridge.js');

const PORT = 38799;
process.env.ROBLOXSTUDIO_BRIDGE_PORT = String(PORT);
// keep the real settings (and any saved Figma token) out of the test
process.env.ROBLOXSTUDIO_BRIDGE_HOME = require('fs').mkdtempSync(path.join(require('os').tmpdir(), 'robloxstudio-bridge-test-'));
process.env.FIGMA_TOKEN = '';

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

// A fake app: polls for messages and answers commands with handler(op,args).
function fakeClient(name, handler, extraQuery = '') {
  let running = true;
  (async () => {
    await req('POST', '/hello', { client: name, info: { app: 'fake ' + name } });
    while (running) {
      const r = await req('GET', `/poll?client=${name}&wait=2${extraQuery}`);
      for (const m of r.data.messages || []) {
        if (m.kind === 'cmd') {
          try {
            const result = await handler(m.op, m.args);
            await req('POST', '/result', { id: m.id, ok: true, result });
          } catch (e) {
            await req('POST', '/result', { id: m.id, ok: false, error: e.message });
          }
        } else handler(m.op, m.args, true);
      }
    }
  })();
  return () => (running = false);
}

async function main() {
  const logs = [];
  const bridge = createBridge({ port: PORT, log: (m) => logs.push(m) });
  await bridge.listen();

  // status
  let r = await req('GET', '/status');
  assert.strictEqual(r.data.app, 'robloxstudio-bridge');
  assert.strictEqual(r.data.clients.roblox.online, false);

  // reachable as http://localhost:PORT over IPv6 too (Figma dev plugins must use "localhost")
  const v6 = await new Promise((resolve) => {
    http
      .get({ host: '::1', family: 6, port: PORT, path: '/status', headers: { Host: `localhost:${PORT}` } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      })
      .on('error', (e) => resolve(e.code));
  });
  assert.strictEqual(v6, 200, 'bridge answers on [::1]');
  console.log('bridge answers on [::1] (localhost over IPv6)');

  // a client that polls without saying hello (bridge restarted under it) is asked once to say hello again
  let t0 = Date.now();
  r = await req('GET', '/poll?client=latecomer&wait=1&sid=x1');
  assert.strictEqual(r.data.hello, true);
  assert.ok(Date.now() - t0 < 500, 'hello request is immediate');
  t0 = Date.now();
  r = await req('GET', '/poll?client=latecomer&wait=1&sid=x1');
  assert.ok(!r.data.hello && Date.now() - t0 >= 900, 'asked only once, then a normal long poll');
  console.log('re-hello request after a bridge restart');

  // offline target
  r = await req('POST', '/cmd', { target: 'roblox', op: 'ping' });
  assert.strictEqual(r.data.ok, false);
  assert.strictEqual(r.data.offline, true);

  // security: foreign website origin and bad host rejected; Figma iframe restricted
  r = await req('POST', '/cmd', { target: 'roblox', op: 'run_luau' }, { Origin: 'https://evil.example' });
  assert.strictEqual(r.status, 403);
  r = await req('GET', '/status', null, { Host: 'evil.example:38799' });
  assert.strictEqual(r.status, 403);
  r = await req('POST', '/cmd', { target: 'roblox', op: 'run_luau' }, { Origin: 'null' });
  assert.strictEqual(r.status, 403);
  r = await req('POST', '/push', { target: 'roblox', op: 'run_luau' }, { Origin: 'null' });
  assert.strictEqual(r.status, 403);
  r = await req('POST', '/push', { target: 'blender', op: 'build_ui' }, { Origin: 'null' });
  assert.strictEqual(r.status, 403);
  // the control endpoint (shutdown etc.) never answers web pages, not even Figma's
  for (const o of ['null', 'https://www.figma.com', 'https://evil.example']) {
    r = await req('POST', '/control', { action: 'shutdown' }, { Origin: o });
    assert.strictEqual(r.status, 403, `control from ${o}`);
  }
  r = await req('POST', '/control', { action: 'nope' });
  assert.strictEqual(r.status, 400);

  // cmd round trip
  const pushes = [];
  const stopRoblox = fakeClient('roblox', async (op, args, isPush) => {
    if (isPush) return pushes.push({ op, args });
    if (op === 'echo') return { echoed: args.text };
    if (op === 'boom') throw new Error('kaboom');
    return { op };
  }, '&sid=studioA');
  await new Promise((res) => setTimeout(res, 100));
  r = await req('POST', '/cmd', { target: 'roblox', op: 'echo', args: { text: 'hi' } });
  assert.deepStrictEqual(r.data, { ok: true, result: { echoed: 'hi' } });
  r = await req('POST', '/cmd', { target: 'roblox', op: 'boom' });
  assert.strictEqual(r.data.ok, false);
  assert.strictEqual(r.data.error, 'kaboom');

  // push from the Figma iframe (restricted but allowed op)
  r = await req('POST', '/push', { target: 'roblox', op: 'build_ui', args: { frames: [1] } }, { Origin: 'null' });
  assert.strictEqual(r.data.ok, true);
  await new Promise((res) => setTimeout(res, 300));
  assert.strictEqual(pushes.length, 1);
  assert.strictEqual(pushes[0].op, 'build_ui');

  // a second Studio window (different sid) does not steal messages from the active one
  let stolen = 0;
  const stopRoblox2 = fakeClient('roblox', async () => {
    stolen++;
    return {};
  }, '&sid=studioB');
  await new Promise((res) => setTimeout(res, 200));
  for (let i = 0; i < 5; i++) {
    r = await req('POST', '/cmd', { target: 'roblox', op: 'echo', args: { text: String(i) } });
    assert.strictEqual(r.data.result.echoed, String(i));
  }
  assert.strictEqual(stolen, 0);
  stopRoblox2();

  // big payload (simulated 20 MB mesh)
  const big = 'x'.repeat(20 * 1024 * 1024);
  r = await req('POST', '/cmd', { target: 'roblox', op: 'echo', args: { text: big } });
  assert.strictEqual(r.data.result.echoed.length, big.length);

  // MCP server over stdio against this bridge
  const fakeBlender = fakeClient('blender', async (op, args) => {
    if (op === 'export_meshes') return { meshes: [{ object: 'Cube', name: 'Cube', positions: [0, 0, 0], indices: [0, 0, 0], center: [0, 0, 0] }], textures: {}, warnings: [] };
    if (op === 'run_python') return { stdout: 'hello from blender\n', result: 42 };
    return {};
  });
  const stopRoblox3 = stopRoblox; // roblox fake from above still running
  await new Promise((res) => setTimeout(res, 200));

  const mcp = spawn(process.execPath, [path.join(__dirname, '..', 'bridge', 'mcp-server.js')], { env: { ...process.env, ROBLOXSTUDIO_BRIDGE_PORT: String(PORT) } });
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

  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codex-mcp-client', version: '0' } });
  assert.strictEqual(init.result.serverInfo.name, 'RobloxStudioBridge');
  assert.ok(/not tied to Claude/.test(init.result.instructions) && /Roblox_Studio/.test(init.result.instructions), 'instructions explain what this server is');
  mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const tools = await rpc('tools/list', {});
  assert.ok(tools.result.tools.length >= 12);

  const py = await rpc('tools/call', { name: 'blender_run_python', arguments: { code: 'print(1)' } });
  assert.ok(py.result.content[0].text.includes('hello from blender'));
  assert.ok(py.result.content[0].text.includes('result = 42'));

  // blender_to_roblox: roblox fake answers import_meshes with {op}; check graceful handling
  const b2r = await rpc('tools/call', { name: 'blender_to_roblox', arguments: {} });
  assert.ok(!b2r.result.isError, JSON.stringify(b2r));

  const figma = await rpc('tools/call', { name: 'figma_get_selection', arguments: {} });
  assert.strictEqual(figma.result.isError, true);
  assert.ok(figma.result.content[0].text.includes('Figma is not connected'));

  const st = await rpc('tools/call', { name: 'bridge_status', arguments: {} });
  assert.ok(st.result.content[0].text.includes('● Roblox Studio: connected'), st.result.content[0].text);
  assert.ok(st.result.content[0].text.includes('○ Figma: app closed and Figma links are not set up'), st.result.content[0].text);
  const hub = await req('GET', '/status');
  assert.ok(hub.data.clients.ai && hub.data.clients.ai.online && hub.data.clients.ai.info.app === 'Codex', 'the hub shows which AI is connected: ' + JSON.stringify(hub.data.clients.ai));

  mcp.stdin.end();
  stopRoblox3();
  fakeBlender();
  await new Promise((res) => setTimeout(res, 2200));
  await bridge.close();
  console.log('ALL BRIDGE + MCP TESTS PASSED');
  console.log(logs.slice(-6).join('\n'));
  process.exit(0);
}

main().catch((e) => {
  console.error('TEST FAILED:', e);
  process.exit(1);
});
