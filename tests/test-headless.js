'use strict';
// Background Blender: started on demand by the hub, keeps its scene in a workspace file, steps aside for a Blender
// window (higher priority), takes over again when the window goes away, quits when idle, and resumes its scene.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { createBridge } = require('../bridge/bridge.js');
const { createBlenderLauncher } = require('../bridge/blender-launcher.js');

const PORT = 38797;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'robloxstudio-bridge-headless-'));
const workspace = path.join(tmp, 'workspace.blend');
let mode = 'on_demand';
const config = () => ({ blender: { background: mode, idle_minutes: 0.5, workspace } });

function req(method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const r = http.request({ host: '127.0.0.1', port: PORT, method, path: p, headers: data ? { 'Content-Type': 'application/json' } : {} }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString() || 'null')));
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}
const cmd = (op, args = {}, timeout_ms = 120000) => req('POST', '/cmd', { target: 'blender', op, args, timeout_ms, from: 'test' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const logs = [];
  const log = (m) => logs.push(m);
  const launcher = createBlenderLauncher({ port: PORT, log, config, logFile: path.join(tmp, 'blender.log') });
  const bridge = createBridge({ port: PORT, log, launchers: { blender: launcher }, graceMs: 3000 });
  await bridge.listen();
  try {
    // 1. nothing open: the first command starts a hidden Blender
    let t = Date.now();
    let r = await cmd('ping');
    assert.ok(r.ok, 'ping through background Blender: ' + JSON.stringify(r));
    console.log(`background Blender started on demand and answered in ${Date.now() - t} ms`);
    let s = await req('GET', '/status');
    assert.strictEqual(s.clients.blender.info.background, true);
    assert.strictEqual(s.background.blender.running, true);

    // 2. it works like the normal add-on, and saves its scene
    r = await cmd('run_python', { code: 'import bpy\nbpy.ops.mesh.primitive_cube_add(size=2, location=(1, 2, 3))\nbpy.context.active_object.name = "HeadlessCube"\nresult = len(bpy.data.objects)' });
    assert.ok(r.ok && !r.result.error, JSON.stringify(r));
    r = await cmd('export_meshes', { objects: ['HeadlessCube'] });
    assert.ok(r.ok && r.result.meshes.length === 1, 'export_meshes works headless');
    assert.ok(fs.existsSync(workspace), 'workspace .blend was saved after the change');
    r = await cmd('screenshot');
    assert.ok(r.ok, 'screenshot: ' + JSON.stringify(r).slice(0, 400));
    const png = Buffer.from(r.result.png_b64, 'base64');
    assert.strictEqual(png.slice(1, 4).toString(), 'PNG');
    assert.strictEqual(png.readUInt32BE(16), 1280);
    fs.writeFileSync(path.join(tmp, 'render.png'), png);
    console.log(`headless commands, export, workspace save and rendered preview OK (${path.join(tmp, 'render.png')})`);

    // 3. a Blender window (priority 1) connects: it gets the work, the hidden one waits
    let guiRunning = true;
    const guiSid = 'gui-test';
    await req('POST', '/hello', { client: 'blender', sid: guiSid, priority: 1, info: { app: 'Blender window' } });
    (async () => {
      while (guiRunning) {
        const p = await req('GET', `/poll?client=blender&wait=1&sid=${guiSid}`);
        for (const m of p.messages || []) await req('POST', '/result', { id: m.id, ok: true, result: { gui: true } });
      }
    })();
    await sleep(300);
    r = await cmd('ping');
    assert.ok(r.ok && r.result.gui === true, 'the open Blender window gets commands: ' + JSON.stringify(r));
    s = await req('GET', '/status');
    assert.strictEqual(s.clients.blender.info.app, 'Blender window');
    console.log('an open Blender window takes priority over the hidden one');

    // 4. the window closes: the hidden one takes over again
    guiRunning = false;
    await sleep(3500);
    t = Date.now();
    r = await cmd('ping');
    assert.ok(r.ok && !r.result.gui, 'back to the hidden Blender: ' + JSON.stringify(r));
    console.log(`hidden Blender took over again ${Date.now() - t} ms after the window went away`);

    // 5. idle: it quits by itself
    t = Date.now();
    while (launcher.running() && Date.now() - t < 60000) await sleep(500);
    assert.ok(!launcher.running(), 'hidden Blender quit after being idle');
    console.log(`hidden Blender quit after ${Math.round((Date.now() - t) / 1000)} s idle`);

    // 6. next time it is needed it starts again with the saved scene
    r = await cmd('get_scene');
    assert.ok(r.ok && r.result.objects.some((o) => o.name === 'HeadlessCube'), 'scene restored from the workspace');
    console.log('restarted on demand and the saved scene was still there');

    // 7. turned off: a clear message instead of starting Blender
    mode = 'off';
    launcher.stop();
    t = Date.now();
    while (launcher.running() && Date.now() - t < 15000) await sleep(250);
    await sleep(3500);
    r = await cmd('ping');
    assert.ok(!r.ok && r.offline && /turned off/.test(r.error), JSON.stringify(r));
    console.log('background mode "off" is respected');
  } finally {
    launcher.stop();
    await bridge.close();
  }
  console.log('ALL BACKGROUND BLENDER TESTS PASSED');
}

main().catch((e) => {
  console.error('FAILED:', e && e.stack ? e.stack : e);
  try {
    console.error('--- blender log ---\n' + fs.readFileSync(path.join(tmp, 'blender.log'), 'utf8').slice(-3000));
  } catch {}
  process.exit(1);
});
