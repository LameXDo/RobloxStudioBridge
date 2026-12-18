'use strict';
// Icons and thumbnails in the sizes Roblox wants: a model rendered by a hidden Blender (blender/job.py, on a
// transparent background) or a picture, placed on a background here.

const fs = require('fs');
const path = require('path');
const { decodePng, encodePng } = require('./png');
const pic = require('./image-compare');

// What Roblox asks for (Creator Hub, 2026): experience icon 512×512, thumbnails 1920×1080 (16:9), game pass and
// badge icons 512×512 shown in a circle, developer product icons 512×512.
const KINDS = {
  game_icon: { w: 512, h: 512, margin: 0.1, label: 'experience icon' },
  thumbnail: { w: 1920, h: 1080, margin: 0.14, label: 'thumbnail' },
  game_pass: { w: 512, h: 512, margin: 0.2, circle: true, label: 'game pass icon (shown in a circle)' },
  badge: { w: 512, h: 512, margin: 0.2, circle: true, label: 'badge icon (shown in a circle)' },
  product: { w: 512, h: 512, margin: 0.12, label: 'developer product icon' },
  ui_icon: { w: 256, h: 256, margin: 0.06, transparent: true, label: 'in-game UI icon (transparent)' },
};
const DEFAULT_KINDS = ['game_icon', 'thumbnail', 'game_pass', 'badge'];
const DEFAULT_BG = ['#7fd3ff', '#2f6fe0'];

function parseColor(c) {
  const m = String(c || '')
    .trim()
    .match(/^#?([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (!m) throw new Error(`not a color: ${c} (use #RRGGBB)`);
  let h = m[1];
  if (h.length === 3) h = h.replace(/./g, (x) => x + x);
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

// background: 'transparent' | '#RRGGBB' | ['#top', '#bottom'] (vertical gradient) -> RGBA image
function makeBackground(w, h, background) {
  const out = Buffer.alloc(w * h * 4);
  if (background === 'transparent') return { width: w, height: h, rgba: out };
  const stops = Array.isArray(background) ? background.map(parseColor) : [parseColor(background), parseColor(background)];
  const [a, b] = [stops[0], stops[stops.length - 1]];
  for (let y = 0; y < h; y++) {
    const t = h > 1 ? y / (h - 1) : 0;
    const r = Math.round(a[0] + (b[0] - a[0]) * t);
    const g = Math.round(a[1] + (b[1] - a[1]) * t);
    const bl = Math.round(a[2] + (b[2] - a[2]) * t);
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      out[o] = r;
      out[o + 1] = g;
      out[o + 2] = bl;
      out[o + 3] = 255;
    }
  }
  return { width: w, height: h, rgba: out };
}

// Box blur of one channel (3 passes ≈ gaussian), for the soft shadow under the model.
function blurAlpha(alpha, w, h, r) {
  let src = Float32Array.from(alpha);
  let tmp = new Float32Array(src.length);
  for (let pass = 0; pass < 3; pass++) {
    for (let y = 0; y < h; y++) {
      let acc = 0;
      for (let x = -r; x <= r; x++) acc += src[y * w + Math.min(w - 1, Math.max(0, x))];
      for (let x = 0; x < w; x++) {
        tmp[y * w + x] = acc / (2 * r + 1);
        acc += src[y * w + Math.min(w - 1, x + r + 1)] - src[y * w + Math.max(0, x - r)];
      }
    }
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let y = -r; y <= r; y++) acc += tmp[Math.min(h - 1, Math.max(0, y)) * w + x];
      for (let y = 0; y < h; y++) {
        src[y * w + x] = acc / (2 * r + 1);
        acc += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x];
      }
    }
  }
  return src;
}

// fg (straight alpha) over bg, with an optional soft shadow of fg below it.
function composite(fg, bg, { shadow = true } = {}) {
  const { width: w, height: h } = bg;
  const out = Buffer.from(bg.rgba);
  if (shadow && bg.rgba[3] > 0) {
    const alpha = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) alpha[i] = fg.rgba[i * 4 + 3] / 255;
    const r = Math.max(2, Math.round(Math.min(w, h) / 70));
    const blurred = blurAlpha(alpha, w, h, r);
    const dy = Math.round(Math.min(w, h) / 60);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const sy = y - dy;
        if (sy < 0) continue;
        const s = blurred[sy * w + x] * 0.35;
        const o = (y * w + x) * 4;
        for (let k = 0; k < 3; k++) out[o + k] = Math.round(out[o + k] * (1 - s));
      }
    }
  }
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    const a = fg.rgba[o + 3] / 255;
    if (a <= 0) continue;
    const ba = out[o + 3] / 255;
    const oa = a + ba * (1 - a);
    for (let k = 0; k < 3; k++) out[o + k] = Math.round((fg.rgba[o + k] * a + out[o + k] * ba * (1 - a)) / (oa || 1));
    out[o + 3] = Math.round(oa * 255);
  }
  return { width: w, height: h, rgba: out };
}

// A picture placed inside w×h (kept whole, centered, with a margin), on a transparent canvas.
function fitImage(img, w, h, margin) {
  const bw = w * (1 - 2 * margin);
  const bh = h * (1 - 2 * margin);
  const s = Math.min(bw / img.width, bh / img.height);
  const tw = Math.max(1, img.width * s);
  const th = Math.max(1, img.height * s);
  let scaled = img;
  // shrink in halves first so a big picture stays smooth (bilinear alone skips pixels)
  while (scaled.width / 2 >= tw && scaled.height / 2 >= th) scaled = pic.resize(scaled, scaled.width / 2, scaled.height / 2);
  scaled = pic.resize(scaled, tw, th);
  const out = Buffer.alloc(w * h * 4);
  const x0 = Math.round((w - scaled.width) / 2);
  const y0 = Math.round((h - scaled.height) / 2);
  for (let r = 0; r < scaled.height; r++) scaled.rgba.copy(out, ((y0 + r) * w + x0) * 4, r * scaled.width * 4, (r + 1) * scaled.width * 4);
  return { width: w, height: h, rgba: out };
}

function kindsFrom(list) {
  const out = [];
  for (const k of list && list.length ? list : DEFAULT_KINDS) {
    if (typeof k === 'string') {
      if (!KINDS[k]) throw new Error(`unknown kind "${k}" (${Object.keys(KINDS).join(', ')}, or {name, width, height})`);
      out.push({ name: k, ...KINDS[k] });
    } else if (k && k.width && k.height) {
      out.push({ name: String(k.name || `custom_${k.width}x${k.height}`).replace(/[^\w-]/g, '_'), w: Math.round(k.width), h: Math.round(k.height), margin: k.margin != null ? Number(k.margin) : 0.1, label: 'custom size' });
    }
  }
  return out;
}

// renders: { kindName: path of the transparent render } or image: decoded picture (2D source)
function finish({ kinds, renders, image, outDir, baseName, background, shadow = true }) {
  fs.mkdirSync(outDir, { recursive: true });
  const files = [];
  const previews = [];
  for (const k of kinds) {
    const fg = image ? fitImage(image, k.w, k.h, k.margin) : decodePng(fs.readFileSync(renders[k.name]));
    const bgSpec = k.transparent && background == null ? 'transparent' : background == null ? DEFAULT_BG : background;
    const final = bgSpec === 'transparent' ? fg : composite(fg, makeBackground(k.w, k.h, bgSpec), { shadow });
    const file = path.join(outDir, `${baseName}-${k.name}.png`);
    fs.writeFileSync(file, encodePng(final.width, final.height, final.rgba));
    files.push({ kind: k.name, file, width: k.w, height: k.h, label: k.label, circle: !!k.circle });
    previews.push(final);
  }
  const sheet = pic.sideBySide(previews.map((p) => pic.flatten(p, [40, 40, 46])), { height: 220 });
  return { files, sheet: encodePng(sheet.width, sheet.height, sheet.rgba) };
}

module.exports = { KINDS, DEFAULT_KINDS, DEFAULT_BG, kindsFrom, finish, makeBackground, composite, fitImage, parseColor };
