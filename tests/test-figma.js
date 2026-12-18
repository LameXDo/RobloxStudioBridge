'use strict';
// Runs figma/code.js in a VM with a mock Figma API and checks what it sends to Roblox.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const mixed = Symbol('mixed');
let created = [];
let removed = 0;

function node(props) {
  const n = Object.assign(
    {
      visible: true,
      opacity: 1,
      rotation: 0,
      async exportAsync(opts) {
        n.exported = opts;
        return new Uint8Array([137, 80, 78, 71]);
      },
      findAll(fn) {
        const out = [];
        const walk = (x) => (x.children || []).forEach((c) => (fn(c) && out.push(c), walk(c)));
        walk(n);
        return out;
      },
      appendChild(c) {
        (n.children = n.children || []).push(c);
        c.parent = n;
      },
      resize(w, h) {
        n.width = w;
        n.height = h;
      },
      remove() {
        removed++;
      },
    },
    props
  );
  if (props.x !== undefined && !props.absoluteBoundingBox) n.absoluteBoundingBox = { x: props.x, y: props.y, width: props.width, height: props.height };
  return n;
}

const solid = (r, g, b, opacity = 1) => ({ type: 'SOLID', color: { r, g, b }, opacity, visible: true });

const vectorA = node({ id: 'v1', name: 'path', type: 'VECTOR', x: 410, y: 610, width: 20, height: 20, fills: [solid(0, 0, 0)], strokes: [] });
const icon = node({ id: 'g1', name: 'Icon/Home', type: 'GROUP', x: 408, y: 608, width: 24, height: 24, children: [vectorA] });
const title = node({
  id: 't1', name: 'Title', type: 'TEXT', x: 200, y: 250, width: 400, height: 60, characters: 'Play Now',
  fontSize: 48, fontName: { family: 'Inter', style: 'Bold Italic' }, fontWeight: 700, fills: [solid(1, 1, 1)],
  textAlignHorizontal: 'CENTER', textAlignVertical: 'CENTER', textAutoResize: 'NONE', strokes: [],
});
const button = node({
  id: 'r1', name: 'PlayButton', type: 'RECTANGLE', x: 200, y: 300, width: 300, height: 80, cornerRadius: 12,
  fills: [{ type: 'GRADIENT_LINEAR', visible: true, opacity: 1, gradientTransform: [[1, 0, 0], [0, 1, 0]],
    gradientStops: [{ position: 0, color: { r: 1, g: 0, b: 0, a: 1 } }, { position: 1, color: { r: 0, g: 0, b: 1, a: 0.5 } }] }],
  strokes: [solid(0, 0, 0)], strokeWeight: 2,
});
const dot = node({ id: 'e1', name: 'Dot', type: 'ELLIPSE', x: 700, y: 300, width: 40, height: 40, fills: [solid(0, 1, 0)], strokes: [], arcData: { startingAngle: 0, endingAngle: 2 * Math.PI, innerRadius: 0 } });
const photo = node({ id: 'i1', name: 'Photo', type: 'RECTANGLE', x: 800, y: 300, width: 100, height: 50, fills: [{ type: 'IMAGE', visible: true, opacity: 1 }], strokes: [], cornerRadius: 0 });
const cardLabel = node({ id: 't2', name: 'Label', type: 'TEXT', x: 1010, y: 410, width: 80, height: 20, characters: '', fontSize: mixed, fontName: mixed, fontWeight: 400, fills: [solid(0, 0, 0)], textAlignHorizontal: 'LEFT', textAlignVertical: 'TOP', textAutoResize: 'WIDTH_AND_HEIGHT', strokes: [],
  getRangeFontSize: () => 12, getRangeFontName: () => ({ family: 'Inter', style: 'Regular' }), getRangeFills: () => [] });
const card = node({ id: 'f2', name: 'Card', type: 'FRAME', x: 1000, y: 400, width: 200, height: 100, cornerRadius: 8, clipsContent: true, fills: [{ type: 'IMAGE', visible: true, opacity: 1 }], strokes: [], children: [cardLabel] });
const hidden = node({ id: 'h1', name: 'Hidden', type: 'RECTANGLE', x: 0, y: 0, width: 1, height: 1, visible: false, fills: [], strokes: [] });
const root = node({ id: 'f1', name: 'Main Menu', type: 'FRAME', x: 100, y: 200, width: 1920, height: 1080, fills: [solid(1, 1, 1)], strokes: [], clipsContent: true, cornerRadius: 0,
  children: [button, title, dot, photo, card, icon, hidden] });

let posted = [];
const page = { name: 'Page 1', selection: [root], children: [root], appendChild(c) { created.push(c); } };
const figma = {
  mixed,
  root: { name: 'Game UI', children: [page] },
  currentPage: page,
  viewport: { center: { x: 500, y: 500 }, scrollAndZoomIntoView() {} },
  showUI() {},
  on() {},
  notify() {},
  ui: { postMessage: (m) => posted.push(m), onmessage: null },
  createRectangle: () => node({ type: 'RECTANGLE', name: 'Rectangle', width: 100, height: 100, fills: [], strokes: [] }),
  createEllipse: () => node({ type: 'ELLIPSE', name: 'Ellipse', width: 100, height: 100, fills: [], strokes: [] }),
  createFrame: () => node({ type: 'FRAME', name: 'Frame', width: 100, height: 100, fills: [], strokes: [] }),
  createText: () => node({ type: 'TEXT', name: 'Text', width: 10, height: 10, fills: [], strokes: [], characters: '' }),
  loadFontAsync: async (f) => {
    if (f.family === 'NoSuchFont') throw new Error('font missing');
  },
  getNodeByIdAsync: async () => null,
};

vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'figma', 'code.js'), 'utf8'), { figma, __html__: '', console });

async function call(op, args) {
  posted = [];
  await figma.ui.onmessage({ type: 'cmd', id: 1, op, args });
  const r = posted.find((m) => m.type === 'result');
  assert.ok(r, 'no result for ' + op);
  return r;
}

(async () => {
  let r = await call('export_selection', {});
  assert.ok(r.ok, r.error);
  const f = r.result.frames[0];
  assert.strictEqual(f.name, 'Main Menu');
  assert.strictEqual(f.cx, 960);
  assert.strictEqual(f.cy, 540);
  assert.strictEqual(f.children.length, 6, 'hidden child skipped');
  const [btn, txt, ell, img, crd, ico] = f.children;
  assert.deepStrictEqual([btn.cx, btn.cy, btn.w, btn.h], [250, 140, 300, 80]);
  assert.strictEqual(btn.radius, 12);
  assert.strictEqual(btn.fills[0].type, 'GRADIENT_LINEAR');
  assert.strictEqual(btn.fills[0].angle, 0);
  assert.strictEqual(btn.strokeWeight, 2);
  assert.strictEqual(txt.text.characters, 'Play Now');
  assert.strictEqual(txt.text.weight, 700);
  assert.strictEqual(txt.text.alignH, 'CENTER');
  assert.ok(!ell.image, 'plain ellipse stays a Frame');
  assert.ok(img.image && img.image.baked && img.image.png instanceof Uint8Array, 'image fill rasterized');
  assert.ok(crd.image && crd.image.baked === false, 'frame with image fill + children uses a temp rect');
  assert.strictEqual(removed, 1, 'temp rect removed');
  assert.strictEqual(crd.children[0].text.fontSize, undefined, 'empty text with mixed size gives undefined, not a Symbol');
  cardLabel.characters = 'Hi';
  r = await call('export_selection', {});
  const label = r.result.frames[0].children[4].children[0];
  assert.strictEqual(label.text.fontSize, 12, 'mixed font size read from first character');
  assert.strictEqual(label.text.family, 'Inter');
  const hasSymbol = (v) => typeof v === 'symbol' || (v && typeof v === 'object' && !(v instanceof Uint8Array) && Object.values(v).some(hasSymbol));
  assert.ok(!hasSymbol(r.result), 'result is structured-clonable');
  assert.ok(ico.image && ico.image.baked, 'vector icon group rasterized as one image');
  assert.ok(!ico.children, 'icon children not exported separately');
  assert.ok(vectorA.exported === undefined, 'inner vector not exported separately');

  // A 90° rotated gradient points down.
  button.fills[0].gradientTransform = [[0, 1, 0], [-1, 0, 1]];
  r = await call('export_selection', {});
  assert.strictEqual(r.result.frames[0].children[0].fills[0].angle, 90);

  r = await call('get_selection', {});
  assert.ok(r.ok);
  assert.ok(!JSON.stringify(r.result).includes('"png"'), 'get_selection has no images');

  r = await call('send_selection_to', { to: 'roblox', mode: 'offset' });
  assert.strictEqual(r.result.__push.op, 'build_ui');
  assert.strictEqual(r.result.__push.args.mode, 'offset');

  r = await call('screenshot', { scale: 2 });
  assert.ok(r.result.png_raw instanceof Uint8Array);

  r = await call('create_nodes', {
    nodes: [{ type: 'FRAME', name: 'Shop', width: 400, height: 300, fill: '#1e1e2eff', radius: 16, children: [
      { type: 'TEXT', text: 'Shop', fontSize: 32, textColor: '#ffffff', x: 20, y: 20, fontFamily: 'NoSuchFont' },
      { type: 'RECTANGLE', name: 'Buy', width: 120, height: 40, x: 20, y: 200, fill: [0, 0.6, 1] },
    ] }],
  });
  assert.ok(r.ok, r.error);
  const shop = created[0];
  assert.strictEqual(shop.name, 'Shop');
  assert.strictEqual(shop.x, 300);
  assert.strictEqual(shop.children.length, 2);
  assert.strictEqual(shop.children[0].fontName.family, 'Inter', 'falls back to Inter');
  assert.strictEqual(Math.round(shop.fills[0].color.r * 255), 0x1e);

  page.selection = [];
  r = await call('export_selection', {});
  assert.strictEqual(r.ok, false);
  assert.ok(/Nothing is selected/.test(r.error));

  r = await call('nope', {});
  assert.strictEqual(r.ok, false);
  console.log('ALL FIGMA PLUGIN TESTS PASSED');
})().catch((e) => {
  console.error('TEST FAILED:', e);
  process.exit(1);
});
