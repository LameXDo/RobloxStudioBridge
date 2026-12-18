'use strict';
// Figma link mode: URL parsing, the PNG decoder, the REST → layout converter (checked against what the real Figma
// plugin exported for the same design), the API client against a fake Figma server, and the MCP tools end to end.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const FAKE_PORT = 38795;
const BRIDGE_PORT = 38796;
process.env.FIGMA_API_URL = `http://127.0.0.1:${FAKE_PORT}/v1`;
const rest = require('../bridge/figma-rest.js');
const { decodePng, encodePng } = require('../bridge/png.js');
const { createBridge } = require('../bridge/bridge.js');

const KEY = 'TestFileKey1234567890';
const TOKEN = 'test-token';
const pluginExport = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'plugin-export.json'), 'utf8'));
const c255 = (r, g, b) => ({ r: r / 255, g: g / 255, b: b / 255, a: 1 });
const solid = (color, extra = {}) => ({ blendMode: 'NORMAL', type: 'SOLID', color, ...extra });
const at = (x, y, w, h) => ({ absoluteBoundingBox: { x, y, width: w, height: h }, absoluteRenderBounds: { x, y, width: w, height: h }, size: { x: w, y: h }, relativeTransform: [[1, 0, 0], [0, 1, 0]] });
const text = (id, name, chars, x, y, w, h, size, weight, fill) => ({
  id, name, type: 'TEXT', ...at(x, y, w, h), characters: chars, fills: [solid(fill)], strokes: [], strokeWeight: 1,
  style: { fontFamily: 'Inter', fontPostScriptName: 'Inter-Bold', fontWeight: weight, fontSize: size, textAlignHorizontal: 'CENTER', textAlignVertical: 'TOP', textAutoResize: 'HEIGHT', letterSpacing: 0 },
});

// The same design the plugin exported ("Link Mode Compare"), the way Figma's REST API describes it.
function compareFrame() {
  const ox = 1500;
  return {
    id: '3:2', name: 'Link Mode Compare', type: 'FRAME', ...at(ox, 0, 1280, 720), clipsContent: true, cornerRadius: undefined,
    fills: [solid(c255(20, 22, 31))], strokes: [], strokeWeight: 1, background: [],
    children: [
      { id: '3:3', name: 'Panel', type: 'RECTANGLE', ...at(ox + 340, 160, 600, 400), opacity: 0.95, cornerRadius: 28,
        fills: [solid(c255(43, 58, 140))], strokes: [solid(c255(255, 255, 255))], strokeWeight: 3, strokeAlign: 'INSIDE' },
      text('3:4', 'Title', 'SETTINGS', ox + 340, 190, 600, 53, 44, 700, c255(255, 255, 255)),
      text('3:5', 'Subtitle', 'Made in Figma by Claude, sent to Roblox', ox + 340, 260, 600, 24, 20, 400, c255(201, 210, 255)),
      { id: '3:6', name: 'Avatar', type: 'ELLIPSE', ...at(ox + 600, 310, 80, 80), fills: [solid(c255(255, 194, 26))], strokes: [], strokeWeight: 1,
        arcData: { startingAngle: 0, endingAngle: 6.2831854820251465, innerRadius: 0 } },
      { id: '3:7', name: 'PlayButton', type: 'FRAME', ...at(ox + 520, 440, 240, 70), cornerRadius: 35, clipsContent: true,
        fills: [solid(c255(34, 197, 94))], strokes: [], strokeWeight: 1,
        children: [text('3:8', 'Label', 'PLAY', ox + 520, 458, 240, 34, 28, 700, c255(255, 255, 255))] },
    ],
  };
}

function iconFrame() {
  const rotated = { id: '9:6', name: 'Tilted', type: 'RECTANGLE', ...at(150, 1150, 30, 30), fills: [solid(c255(255, 0, 0))], strokes: [], cornerRadius: 0 };
  const a = (30 * Math.PI) / 180;
  rotated.relativeTransform = [[Math.cos(a), Math.sin(a), 0], [-Math.sin(a), Math.cos(a), 0]];
  return {
    id: '9:1', name: 'Icon Frame', type: 'FRAME', ...at(0, 1000, 200, 200), clipsContent: false, fills: [], strokes: [],
    children: [
      { id: '9:2', name: 'Star', type: 'STAR', ...at(10, 1010, 50, 50), fills: [solid(c255(255, 200, 0))], strokes: [] },
      { id: '9:3', name: 'Photo', type: 'RECTANGLE', ...at(70, 1010, 60, 40), fills: [{ type: 'IMAGE', scaleMode: 'FILL', imageRef: 'abc' }], strokes: [] },
      { id: '9:4', name: 'Card', type: 'FRAME', ...at(10, 1100, 100, 80), fills: [{ type: 'IMAGE', scaleMode: 'FILL', imageRef: 'def' }], strokes: [],
        children: [{ id: '9:5', name: 'Caption', type: 'TEXT', ...at(10, 1150, 100, 20), characters: 'hi', fills: [], style: { fontFamily: 'Inter', fontWeight: 500, fontSize: 14, italic: true } }] },
      rotated,
      { id: '9:7', name: 'Hidden', type: 'RECTANGLE', visible: false, ...at(0, 1000, 5, 5), fills: [], strokes: [] },
      { id: '9:8', name: 'Fade', type: 'RECTANGLE', ...at(0, 1190, 200, 10), strokes: [],
        fills: [{ type: 'GRADIENT_LINEAR', gradientHandlePositions: [{ x: 0, y: 0.5 }, { x: 1, y: 0.5 }, { x: 0, y: 1 }],
          gradientStops: [{ position: 0, color: { r: 1, g: 0, b: 0, a: 1 } }, { position: 1, color: { r: 0, g: 0, b: 1, a: 0.5 } }] }] },
    ],
  };
}

const NODES = {};
(function index(list) {
  for (const n of list) {
    NODES[n.id] = n;
    if (n.children) index(n.children);
  }
})([compareFrame(), iconFrame()]);

// ---- fake Figma API ----
let rateLimitOnce = false;
const requests = [];
const fake = http.createServer((req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${FAKE_PORT}`);
  requests.push(u.pathname + u.search);
  const json = (code, body, headers = {}) => {
    res.writeHead(code, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };
  if (u.pathname.startsWith('/img/')) {
    const px = Buffer.alloc(4 * 4 * 4, 200);
    res.writeHead(200, { 'Content-Type': 'image/png' });
    return res.end(encodePng(4, 4, px, 4));
  }
  if (req.headers['x-figma-token'] !== TOKEN) return json(403, { status: 403, err: 'Invalid token' });
  if (rateLimitOnce) {
    const long = rateLimitOnce === 'long';
    rateLimitOnce = false;
    return json(429, { status: 429, err: 'Rate limit exceeded' }, { 'Retry-After': long ? '7200' : '0' });
  }
  let m;
  if ((m = u.pathname.match(/^\/v1\/files\/([^/]+)$/))) {
    if (m[1] !== KEY) return json(404, { status: 404, err: 'Not found' });
    const shallow = (n) => ({ id: n.id, name: n.name, type: n.type, absoluteBoundingBox: n.absoluteBoundingBox });
    return json(200, { name: 'Test File', document: { id: '0:0', type: 'DOCUMENT', children: [
      { id: '0:1', name: 'Page 1', type: 'CANVAS', children: [shallow(compareFrame()), shallow(iconFrame())] },
    ] } });
  }
  if ((m = u.pathname.match(/^\/v1\/files\/([^/]+)\/nodes$/))) {
    assert.strictEqual(u.searchParams.get('geometry'), 'paths');
    const nodes = {};
    for (const id of u.searchParams.get('ids').split(',')) nodes[id] = NODES[id] ? { document: JSON.parse(JSON.stringify(NODES[id])) } : null;
    return json(200, { name: 'Test File', nodes });
  }
  if ((m = u.pathname.match(/^\/v1\/images\/([^/]+)$/))) {
    const images = {};
    for (const id of u.searchParams.get('ids').split(',')) images[id] = `http://127.0.0.1:${FAKE_PORT}/img/${encodeURIComponent(id)}.png?scale=${u.searchParams.get('scale')}`;
    return json(200, { err: null, images });
  }
  json(404, { err: 'no route' });
});

function strip(n) {
  // drop image pixels before comparing structure
  const o = JSON.parse(JSON.stringify(n));
  (function walk(x) {
    if (x.image) x.image = { width: x.image.width, height: x.image.height, baked: x.image.baked };
    (x.children || []).forEach(walk);
  })(o);
  return o;
}

function req(method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const r = http.request({ host: '127.0.0.1', port: BRIDGE_PORT, method, path: p, headers: data ? { 'Content-Type': 'application/json' } : {} }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString() || 'null')));
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

function startMcp(env) {
  const mcp = spawn(process.execPath, [path.join(__dirname, '..', 'bridge', 'mcp-server.js')], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, ...env } });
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
  const call = async (name, args) => {
    const r = await rpc('tools/call', { name, arguments: args });
    return { isError: !!r.result.isError, text: r.result.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n'), content: r.result.content };
  };
  return { rpc, call, close: () => mcp.stdin.end() };
}

async function main() {
  // 1. links
  let p = rest.parseFigmaUrl(`https://www.figma.com/design/${KEY}/My-File?node-id=12-345&t=abc`);
  assert.deepStrictEqual(p, { key: KEY, nodeId: '12:345' });
  assert.deepStrictEqual(rest.parseFigmaUrl(`https://www.figma.com/file/${KEY}/Name`), { key: KEY, nodeId: null });
  assert.deepStrictEqual(rest.parseFigmaUrl(`https://figma.com/design/MAINKEY1234567890/branch/BRANCHKEY12345678/File?node-id=1-2`), { key: 'BRANCHKEY12345678', nodeId: '1:2' });
  assert.deepStrictEqual(rest.parseFigmaUrl(`https://www.figma.com/proto/${KEY}/x?node-id=1%3A2`), { key: KEY, nodeId: '1:2' });
  assert.deepStrictEqual(rest.parseFigmaUrl(KEY), { key: KEY, nodeId: null });
  assert.throws(() => rest.parseFigmaUrl('https://example.com/nope'), /not a Figma link/);
  assert.strictEqual(rest.linkFor(KEY, '3:2'), `https://www.figma.com/design/${KEY}/?node-id=3-2`);
  console.log('Figma link parsing OK');

  // 2. PNG decoder
  const w = 7, h = 5;
  const px = Buffer.alloc(w * h * 4);
  for (let i = 0; i < px.length; i++) px[i] = (i * 37 + (i >> 3) * 11) & 255;
  for (let f = 0; f <= 4; f++) {
    const d = decodePng(encodePng(w, h, px, f));
    assert.strictEqual(d.width, w);
    assert.strictEqual(d.height, h);
    assert.ok(d.rgba.equals(px), `filter ${f} round trip`);
  }
  const real = decodePng(fs.readFileSync(path.join(__dirname, '..', 'docs', 'figma-live-test.png')));
  assert.strictEqual(real.rgba.length, real.width * real.height * 4);
  assert.throws(() => decodePng(Buffer.from('nope')), /not a PNG/);
  console.log(`PNG decoder OK (all 5 filters, and a real Figma export ${real.width}×${real.height})`);

  // 3. converter matches the real plugin's output for the same design
  const ctx = { ox: 1500, oy: 0, includeImages: true, imageScale: 2, maxDepth: 64, warnings: [], jobs: [], count: 0 };
  const converted = rest.convertNode(compareFrame(), ctx, 0);
  assert.deepStrictEqual(converted, pluginExport);
  assert.strictEqual(ctx.jobs.length, 0);
  console.log('REST layout matches the Figma plugin export exactly');

  await new Promise((r) => fake.listen(FAKE_PORT, '127.0.0.1', r));
  try {
    // 4. API client
    let r = await rest.exportFromLink(TOKEN, { url: `https://www.figma.com/design/${KEY}/Test?node-id=3-2` });
    assert.deepStrictEqual(r.frames[0], pluginExport);
    assert.strictEqual(r.file, 'Test File');

    await assert.rejects(rest.exportFromLink(TOKEN, { url: `https://www.figma.com/design/${KEY}/Test` }), /whole file "Test File".*Link Mode Compare, Icon Frame/);
    r = await rest.exportFromLink(TOKEN, { url: `https://www.figma.com/design/${KEY}/Test`, frame: 'icon' });
    const icon = r.frames[0];
    assert.strictEqual(icon.name, 'Icon Frame');
    const byName = Object.fromEntries(icon.children.map((c) => [c.name, c]));
    assert.ok(!byName.Hidden, 'hidden layers are skipped');
    assert.deepStrictEqual(strip(byName.Star).image, { width: 4, height: 4, baked: true });
    assert.strictEqual(byName.Star.bw, 50);
    assert.strictEqual(Buffer.from(byName.Star.image.rgba_b64, 'base64').length, 64);
    assert.ok(byName.Photo.image && byName.Photo.image.baked, 'image-filled rectangle is rendered');
    assert.ok(!byName.Card.image && byName.Card.children.length === 1, 'image-filled frame keeps its children');
    assert.ok(r.warnings.some((x) => /Card: its background image is skipped/.test(x)), r.warnings.join('\n'));
    assert.strictEqual(byName.Card.children[0].text.style, 'Medium Italic');
    assert.strictEqual(byName.Tilted.rotation, 30);
    assert.deepStrictEqual(byName.Fade.fills[0], { type: 'GRADIENT_LINEAR', opacity: 1, angle: 0, stops: [{ pos: 0, color: [1, 0, 0, 1] }, { pos: 1, color: [0, 0, 1, 0.5] }] });
    assert.ok(requests.some((q) => q.includes('scale=2')), 'icons rendered at 2x');

    r = await rest.listFrames(TOKEN, `https://www.figma.com/design/${KEY}/Test`);
    assert.deepStrictEqual(r.frames.map((f) => [f.name, f.width, f.height]), [['Link Mode Compare', 1280, 720], ['Icon Frame', 200, 200]]);
    assert.strictEqual(r.frames[0].link, `https://www.figma.com/design/${KEY}/?node-id=3-2`);

    const shot = await rest.screenshotFromLink(TOKEN, { url: `https://www.figma.com/design/${KEY}/Test?node-id=3-2` });
    assert.strictEqual(shot.width, 4);

    rateLimitOnce = true;
    r = await rest.listFrames(TOKEN, KEY);
    assert.strictEqual(r.frames.length, 2, 'retries after a rate limit');
    rateLimitOnce = 'long';
    const t0 = Date.now();
    await assert.rejects(rest.listFrames(TOKEN, KEY), (e) => e.code === 'RATE_LIMIT' && e.retryAfter === 7200 && /wait 2 hours/.test(e.message));
    assert.ok(Date.now() - t0 < 3000, 'a long rate limit fails at once instead of waiting');
    await assert.rejects(rest.listFrames('wrong', KEY), /did not accept the saved token/);
    await assert.rejects(rest.listFrames('', KEY), /RobloxStudioBridge figma-token/);
    await assert.rejects(rest.listFrames(TOKEN, 'MissingKey12345678901'), /could not find that file/);
    await assert.rejects(rest.exportFromLink(TOKEN, { url: `https://www.figma.com/design/${KEY}/T?node-id=77-1` }), /no layer 77:1/);
    console.log('Figma API client OK (frames, icons, images, rotation, gradients, retries, clear errors)');

    // 5. MCP tools end to end, Roblox played by a fake client
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'robloxstudio-bridge-figma-'));
    const bridge = createBridge({ port: BRIDGE_PORT, log: () => {} });
    await bridge.listen();
    let built = null;
    let polling = true;
    await req('POST', '/hello', { client: 'roblox', sid: 'fake-roblox', info: { place: 'Test' } });
    const robloxLoop = (async () => {
      while (polling) {
        const q = await req('GET', '/poll?client=roblox&wait=1&sid=fake-roblox');
        for (const m of q.messages || []) {
          built = m.args;
          await req('POST', '/result', { id: m.id, ok: true, result: { created: ['StarterGui.Link Mode Compare'], elements: 7, images: 0, warnings: [] } });
        }
      }
    })();
    const env = { ROBLOXSTUDIO_BRIDGE_PORT: String(BRIDGE_PORT), ROBLOXSTUDIO_BRIDGE_HOME: home, FIGMA_API_URL: `http://127.0.0.1:${FAKE_PORT}/v1` };
    const mcp = startMcp({ ...env, FIGMA_TOKEN: TOKEN });
    await mcp.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    try {
      let t = await mcp.call('figma_list_frames', { url: `https://www.figma.com/design/${KEY}/Test` });
      assert.ok(!t.isError && /\[Page 1\] Link Mode Compare \(FRAME, 1280×720\)/.test(t.text), t.text);
      t = await mcp.call('figma_get_selection', { url: `https://www.figma.com/design/${KEY}/Test?node-id=3-2` });
      assert.ok(!t.isError && JSON.parse(t.text).selection[0].children.length === 5, t.text.slice(0, 300));
      t = await mcp.call('figma_screenshot', { url: `https://www.figma.com/design/${KEY}/Test`, frame: 'Link Mode Compare' });
      assert.ok(!t.isError && t.content[0].type === 'image', t.text);
      t = await mcp.call('figma_to_roblox', { url: `https://www.figma.com/design/${KEY}/Test?node-id=3-2`, mode: 'offset' });
      assert.ok(!t.isError && /Built 1 UI root/.test(t.text), t.text);
      assert.deepStrictEqual(built.frames[0], pluginExport);
      assert.strictEqual(built.mode, 'offset');
      t = await mcp.call('bridge_status', {});
      assert.ok(/◐ Figma: ready for Figma links/.test(t.text), t.text);
    } finally {
      mcp.close();
    }
    const noToken = startMcp({ ...env, FIGMA_TOKEN: '' });
    await noToken.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    try {
      const t = await noToken.call('figma_to_roblox', { url: `https://www.figma.com/design/${KEY}/Test?node-id=3-2` });
      assert.ok(t.isError && /RobloxStudioBridge figma-token/.test(t.text), t.text);
    } finally {
      noToken.close();
    }
    polling = false;
    await robloxLoop;
    await bridge.close();
    console.log('MCP figma tools work from a Figma link (list, read, screenshot, build in Roblox; clear message without a token)');
  } finally {
    fake.close();
  }
  console.log('ALL FIGMA LINK MODE TESTS PASSED');
}

main().catch((e) => {
  console.error('FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
