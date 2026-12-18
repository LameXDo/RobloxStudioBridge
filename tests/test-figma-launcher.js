'use strict';
// The Figma auto-start: when a tool needs Figma and the plugin is not running, the hub runs the helper
// (figma-autostart.ps1) and waits for the plugin; it remembers the plugin's file, closes a Figma it opened once idle,
// and explains failures. The helper is replaced by a fake here, so the real Figma app is never touched.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { spawn } = require('child_process');

const PORT = 38797;
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'robloxstudio-bridge-figma-launch-'));
process.env.ROBLOXSTUDIO_BRIDGE_HOME = HOME;
process.env.ROBLOXSTUDIO_BRIDGE_PORT = String(PORT);
process.env.FIGMA_TOKEN = '';
const { createBridge } = require('../bridge/bridge.js');
const { createFigmaLauncher } = require('../bridge/figma-launcher.js');
const { readLastFigmaFile } = require('../bridge/config.js');

const KEY = 'FiLeKeY1234567890abc';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function req(method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const r = http.request({ host: '127.0.0.1', port: PORT, method, path: p, headers: data ? { 'Content-Type': 'application/json' } : {} }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(Buffer.concat(chunks).toString() || 'null') }));
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

// What the real plugin does once started: say hello with its file, then answer commands.
function fakePlugin(fileKey) {
  let running = true;
  const sid = 'fake' + Math.random().toString(36).slice(2);
  (async () => {
    await req('POST', '/hello', { client: 'figma', sid, info: { app: 'Figma', file: 'Test File', file_key: fileKey } });
    while (running) {
      const r = await req('GET', `/poll?client=figma&wait=1&sid=${sid}`);
      for (const m of r.data.messages || []) {
        if (m.kind !== 'cmd') continue;
        const result = { created: (m.args.nodes || []).map((n, i) => ({ id: `1:${i + 2}`, name: n.name, link: `https://www.figma.com/design/${fileKey}/?node-id=1-${i + 2}` })), file: 'Test File', file_key: fileKey, page: 'Page 1' };
        await req('POST', '/result', { id: m.id, ok: true, result });
      }
    }
  })();
  return () => (running = false);
}

// A fake helper process: optionally starts the fake plugin, then prints RESULT and exits.
function fakeChild(result, { delay = 50, onStart } = {}) {
  const c = new EventEmitter();
  c.stdout = new EventEmitter();
  c.stderr = new EventEmitter();
  c.exitCode = null;
  c.signalCode = null;
  c.kill = () => {
    c.signalCode = 'SIGTERM';
    c.emit('exit', null);
  };
  setTimeout(async () => {
    if (onStart) await onStart();
    c.stdout.emit('data', `figma-autostart: doing it\nRESULT ${JSON.stringify(result)}\n`);
    c.exitCode = result.ok ? 0 : 2;
    c.emit('exit', c.exitCode);
  }, delay);
  return c;
}

async function main() {
  const logs = [];
  const log = (m) => logs.push(m);
  let cfg = { figma: { app: 'on_demand', idle_minutes: 10, plugin: 'Roblox Studio Bridge' } };
  const calls = [];
  const stops = [];
  let next = null; // how the fake helper behaves on the next call
  const runner = (args) => {
    calls.push(args);
    return next(args);
  };
  const launcher = createFigmaLauncher({ port: PORT, log, config: () => cfg, runner, platform: 'win32', checkEveryMs: 40 });
  const bridge = createBridge({ port: PORT, log, launchers: { figma: launcher }, graceMs: 1500 });
  await bridge.listen();
  try {
    // 1. A tool needs Figma: the hub runs the helper with the wanted file, waits for the plugin, then delivers the work.
    next = () => fakeChild({ ok: true, message: 'the plugin is running and connected', launched: true, pid: 4321 }, { onStart: () => stops.push(fakePlugin(KEY)) });
    const url = `https://www.figma.com/design/${KEY}/Test-File`;
    let r = await req('POST', '/cmd', { target: 'figma', op: 'create_nodes', args: { nodes: [{ name: 'Card' }] }, open_url: url, from: 'codex' });
    assert.strictEqual(r.data.ok, true, JSON.stringify(r.data));
    assert.strictEqual(r.data.result.created[0].name, 'Card');
    assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual(calls[0].slice(0, 4), ['-Port', String(PORT), '-Plugin', 'Roblox Studio Bridge']);
    assert.ok(calls[0].includes('-Url') && calls[0][calls[0].indexOf('-Url') + 1] === url, calls[0].join(' '));
    assert.ok(!calls[0].includes('-LastUrl'), 'no file was known yet');
    // the plugin's file is remembered for later (no link needed next time)
    const last = readLastFigmaFile();
    assert.ok(last && last.key === KEY && last.name === 'Test File', JSON.stringify(last));
    assert.strictEqual(launcher.info().opened_by_bridge, true);
    assert.ok(logs.some((l) => /Figma kept in the background/.test(l)), logs.join('\n'));
    console.log('auto-start: helper run with the file, plugin connects, work delivered, file remembered OK');

    // 2. Already connected: no helper.
    r = await req('POST', '/cmd', { target: 'figma', op: 'create_nodes', args: { nodes: [{ name: 'Two' }] } });
    assert.strictEqual(r.data.ok, true);
    assert.strictEqual(calls.length, 1);
    console.log('connected plugin is used directly OK');

    // 3. Idle: the Figma the bridge opened is closed (if still hidden) after idle_minutes without Figma work.
    next = (args) => fakeChild({ ok: true, message: 'closed the Figma window the bridge opened', closed: true }, { delay: 10 });
    cfg = { figma: { ...cfg.figma, idle_minutes: 0.003 } }; // ~0.2 s
    for (let i = 0; i < 50 && launcher.info().opened_by_bridge; i++) await sleep(50);
    const closeCall = calls.find((a) => a.includes('-CloseIfIdle'));
    assert.ok(closeCall && closeCall[closeCall.indexOf('-FigmaPid') + 1] === '4321', JSON.stringify(calls));
    assert.strictEqual(launcher.info().opened_by_bridge, false);
    assert.ok(logs.some((l) => /closed the Figma window the bridge opened/.test(l)));
    console.log('idle close of a Figma the bridge opened OK');

    // the plugin goes away (Figma closed)
    stops.forEach((s) => s());
    for (let i = 0; i < 60 && (await req('GET', '/status')).data.clients.figma.online; i++) await sleep(100);
    assert.strictEqual((await req('GET', '/status')).data.clients.figma.online, false);

    // 4. Next time, the remembered file is passed for the case Figma has to be started.
    cfg = { figma: { ...cfg.figma, idle_minutes: 10 } };
    next = () => fakeChild({ ok: true, message: 'the plugin is running and connected', launched: false, pid: 999 }, { onStart: () => stops.push(fakePlugin(KEY)) });
    r = await req('POST', '/cmd', { target: 'figma', op: 'create_nodes', args: { nodes: [{ name: 'Three' }] } });
    assert.strictEqual(r.data.ok, true, JSON.stringify(r.data));
    const third = calls[calls.length - 1];
    assert.ok(!third.includes('-Url'));
    assert.strictEqual(third[third.indexOf('-LastUrl') + 1], `https://www.figma.com/design/${KEY}/`);
    assert.strictEqual(launcher.info().opened_by_bridge, false, 'Figma was already open: not ours to close');
    stops.forEach((s) => s());
    for (let i = 0; i < 60 && (await req('GET', '/status')).data.clients.figma.online; i++) await sleep(100);
    console.log('remembered file used when Figma has to be opened OK');

    // 5. The MCP server tells the AI Figma is ready (not "open the app") and figma_create opens it by itself.
    next = () => fakeChild({ ok: true, message: 'the plugin is running and connected', launched: true, pid: 777 }, { onStart: () => stops.push(fakePlugin(KEY)) });
    const mcp = spawn(process.execPath, [path.join(__dirname, '..', 'bridge', 'mcp-server.js')], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env } });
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
    const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codex-mcp-client', version: '1' } });
    assert.ok(/open Figma hidden in the background and start its plugin on their own/.test(init.result.instructions));
    let t = await rpc('tools/call', { name: 'bridge_status', arguments: {} });
    const st = t.result.content[0].text;
    assert.ok(/◐ Figma: ready\. The Figma app is closed to save resources; figma_create and the other Figma tools open it hidden in the background \(not on the taskbar\)/.test(st), st);
    assert.ok(/File used last: "Test File"/.test(st), st);
    t = await rpc('tools/call', { name: 'figma_create', arguments: { nodes: [{ type: 'FRAME', name: 'Shop', width: 100, height: 80 }] } });
    assert.ok(!t.result.isError, t.result.content[0].text);
    assert.ok(t.result.content[0].text.includes(`Created 1 top-level node(s) in "Test File" (page Page 1): https://www.figma.com/design/${KEY}/`), t.result.content[0].text);
    t = await rpc('tools/call', { name: 'figma_create', arguments: { nodes: [{ name: 'x' }], url: 'https://example.com/nope' } });
    assert.ok(t.result.isError && /not a Figma link/.test(t.result.content[0].text));
    mcp.stdin.end();
    stops.forEach((s) => s());
    for (let i = 0; i < 60 && (await req('GET', '/status')).data.clients.figma.online; i++) await sleep(100);
    console.log('MCP: status says ready, figma_create opens Figma by itself and links the result OK');
    // 6. The helper fails: the tool gets the real reason, quickly (not a 90 s wait).
    next = () => fakeChild({ ok: false, message: "the 'Roblox Studio Bridge' plugin is not in Figma's plugin list" });
    const t0 = Date.now();
    r = await req('POST', '/cmd', { target: 'figma', op: 'get_selection', args: {} });
    assert.strictEqual(r.data.ok, false);
    assert.strictEqual(r.data.offline, true);
    assert.ok(/not in Figma's plugin list/.test(r.data.error), r.data.error);
    assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`);
    assert.ok(/not in Figma's plugin list/.test(launcher.info().problem));
    // ...and is not retried in a loop right away
    const before = calls.length;
    r = await req('POST', '/cmd', { target: 'figma', op: 'get_selection', args: {} });
    assert.ok(/not in Figma's plugin list/.test(r.data.error));
    assert.strictEqual(calls.length, before);
    console.log('helper failure reported with its reason, no retry storm OK');

    // 7. Turned off, or not Windows: clear message, no helper.
    cfg = { figma: { ...cfg.figma, app: 'off' } };
    r = await req('POST', '/cmd', { target: 'figma', op: 'get_selection', args: {}, open_url: `https://www.figma.com/design/${KEY}/x` });
    assert.ok(/turned off.*figma-app on/.test(r.data.error), r.data.error);
    assert.strictEqual(calls.length, before);
    const mac = createFigmaLauncher({ port: PORT, config: () => ({ figma: {} }), runner, platform: 'darwin' });
    assert.ok(/only be started by itself on Windows/.test(mac.launch('x').reason));
    mac.stop();
    console.log('off switch and non-Windows OK');

    // 8. Render jobs keep Figma drawing (invisible ghost) only while they run; other jobs never touch the window.
    const holds = [];
    const holdRunner = (args) => {
      holds.push(args);
      const c = new EventEmitter();
      c.stdout = new EventEmitter();
      c.stderr = new EventEmitter();
      c.exitCode = null;
      c.signalCode = null;
      c.kill = () => {};
      const file = args[args.indexOf('-HoldFile') + 1];
      setTimeout(() => c.stdout.emit('data', 'figma-autostart: [0.1 s] HOLDING: Figma draws invisibly for this job\n'), 30);
      const t = setInterval(() => {
        if (fs.existsSync(file)) return;
        clearInterval(t);
        c.stdout.emit('data', `RESULT ${JSON.stringify({ ok: true, message: 'released' })}\n`);
        c.exitCode = 0;
        c.emit('exit', 0);
      }, 20);
      return c;
    };
    const { needsDrawing } = require('../bridge/figma-launcher.js');
    assert.ok(needsDrawing('screenshot', {}) && needsDrawing('export_selection', {}));
    assert.ok(!needsDrawing('export_selection', { include_images: false }) && !needsDrawing('get_selection', {}) && !needsDrawing('create_nodes', {}) && !needsDrawing('list_frames', {}));
    const drawer = createFigmaLauncher({ port: PORT, log, config: () => ({ figma: { app: 'on_demand' } }), runner: holdRunner, platform: 'win32' });
    assert.strictEqual(await drawer.whileDrawing('create_nodes', {}, async () => 'made'), 'made');
    assert.strictEqual(holds.length, 0, 'creating layers needs no drawing');
    let sawHoldFile = null;
    const [a, b] = await Promise.all([
      drawer.whileDrawing('screenshot', {}, async () => {
        sawHoldFile = holds[0][holds[0].indexOf('-HoldFile') + 1];
        assert.ok(fs.existsSync(sawHoldFile), 'Figma is kept drawing while the render runs');
        await sleep(120);
        return 'png';
      }),
      drawer.whileDrawing('export_selection', {}, async () => 'exported'),
    ]);
    assert.deepStrictEqual([a, b], ['png', 'exported']);
    assert.strictEqual(holds.length, 1, 'jobs at the same time share one helper');
    assert.ok(holds[0].includes('-Hold'));
    assert.ok(!fs.existsSync(sawHoldFile), 'Figma is put back once the renders are done');
    await drawer.whileDrawing('screenshot', {}, async () => 'again');
    assert.strictEqual(holds.length, 2, 'a later render holds again');
    drawer.stop();
    console.log('render jobs keep Figma drawing invisibly only while they run OK');

  } finally {
    stops.forEach((s) => s());
    launcher.stop();
    await bridge.close();
  }
  console.log('ALL FIGMA AUTO-START TESTS PASSED');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
