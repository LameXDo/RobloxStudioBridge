'use strict';
// Small RGBA image helpers (no dependencies) for comparing a Figma design with the game: crop, resize, flatten,
// per-pixel difference with a heat map, and a side-by-side picture.

function crop(img, x, y, w, h) {
  x = Math.max(0, Math.round(x));
  y = Math.max(0, Math.round(y));
  w = Math.max(1, Math.min(img.width - x, Math.round(w)));
  h = Math.max(1, Math.min(img.height - y, Math.round(h)));
  const out = Buffer.alloc(w * h * 4);
  for (let r = 0; r < h; r++) img.rgba.copy(out, r * w * 4, ((y + r) * img.width + x) * 4, ((y + r) * img.width + x + w) * 4);
  return { width: w, height: h, rgba: out };
}

// Bilinear resize.
function resize(img, w, h) {
  w = Math.max(1, Math.round(w));
  h = Math.max(1, Math.round(h));
  if (w === img.width && h === img.height) return img;
  const out = Buffer.alloc(w * h * 4);
  const sx = img.width / w;
  const sy = img.height / h;
  for (let y = 0; y < h; y++) {
    const fy = Math.min(img.height - 1, Math.max(0, (y + 0.5) * sy - 0.5));
    const y0 = Math.floor(fy);
    const y1 = Math.min(img.height - 1, y0 + 1);
    const ty = fy - y0;
    for (let x = 0; x < w; x++) {
      const fx = Math.min(img.width - 1, Math.max(0, (x + 0.5) * sx - 0.5));
      const x0 = Math.floor(fx);
      const x1 = Math.min(img.width - 1, x0 + 1);
      const tx = fx - x0;
      const a = (y0 * img.width + x0) * 4;
      const b = (y0 * img.width + x1) * 4;
      const c = (y1 * img.width + x0) * 4;
      const d = (y1 * img.width + x1) * 4;
      const o = (y * w + x) * 4;
      for (let k = 0; k < 4; k++) {
        const top = img.rgba[a + k] + (img.rgba[b + k] - img.rgba[a + k]) * tx;
        const bot = img.rgba[c + k] + (img.rgba[d + k] - img.rgba[c + k]) * tx;
        out[o + k] = Math.round(top + (bot - top) * ty);
      }
    }
  }
  return { width: w, height: h, rgba: out };
}

// Put transparent pixels on a solid background colour.
function flatten(img, bg = [0, 0, 0]) {
  const out = Buffer.alloc(img.rgba.length);
  for (let i = 0; i < img.rgba.length; i += 4) {
    const a = img.rgba[i + 3] / 255;
    out[i] = Math.round(img.rgba[i] * a + bg[0] * (1 - a));
    out[i + 1] = Math.round(img.rgba[i + 1] * a + bg[1] * (1 - a));
    out[i + 2] = Math.round(img.rgba[i + 2] * a + bg[2] * (1 - a));
    out[i + 3] = 255;
  }
  return { width: img.width, height: img.height, rgba: out };
}

// Difference of two same-size images: mean difference (0-100), share of clearly different pixels, a heat map, and
// a coarse grid of where the differences are.
function diff(a, b, { threshold = 40 } = {}) {
  const w = a.width;
  const h = a.height;
  const heat = Buffer.alloc(w * h * 4);
  let total = 0;
  let changed = 0;
  const G = 8;
  const grid = Array.from({ length: G }, () => new Array(G).fill(0));
  const cell = Array.from({ length: G }, () => new Array(G).fill(0));
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const d = (Math.abs(a.rgba[i] - b.rgba[i]) + Math.abs(a.rgba[i + 1] - b.rgba[i + 1]) + Math.abs(a.rgba[i + 2] - b.rgba[i + 2])) / 3;
      total += d;
      const gy = Math.min(G - 1, Math.floor((y / h) * G));
      const gx = Math.min(G - 1, Math.floor((x / w) * G));
      cell[gy][gx]++;
      if (d > threshold) {
        changed++;
        grid[gy][gx]++;
      }
      // grey copy of the game image, red where it differs
      const g = Math.round((b.rgba[i] + b.rgba[i + 1] + b.rgba[i + 2]) / 3 * 0.35);
      const t = Math.min(1, d / 120);
      heat[i] = Math.round(g + (255 - g) * t);
      heat[i + 1] = Math.round(g * (1 - t));
      heat[i + 2] = Math.round(g * (1 - t));
      heat[i + 3] = 255;
    }
  }
  const n = w * h;
  const hot = [];
  const names = ['top', 'upper', 'upper-middle', 'middle', 'middle', 'lower-middle', 'lower', 'bottom'];
  const cols = ['left', 'left', 'left-center', 'center', 'center', 'right-center', 'right', 'right'];
  for (let gy = 0; gy < G; gy++) for (let gx = 0; gx < G; gx++) if (cell[gy][gx] && grid[gy][gx] / cell[gy][gx] > 0.2) hot.push({ area: `${names[gy]} ${cols[gx]}`, pct: Math.round((grid[gy][gx] / cell[gy][gx]) * 100) });
  return { mean: Math.round((total / n / 255) * 1000) / 10, changed_pct: Math.round((changed / n) * 1000) / 10, heat: { width: w, height: h, rgba: heat }, hot };
}

// Images side by side with a gap, on a dark background, all scaled to the same height.
function sideBySide(images, { height, gap = 12, bg = [24, 24, 28] } = {}) {
  const h = Math.round(height || Math.max(...images.map((i) => i.height)));
  const scaled = images.map((i) => resize(i, (i.width * h) / i.height, h));
  const w = scaled.reduce((s, i) => s + i.width, 0) + gap * (scaled.length + 1);
  const H = h + gap * 2;
  const out = Buffer.alloc(w * H * 4);
  for (let i = 0; i < out.length; i += 4) {
    out[i] = bg[0];
    out[i + 1] = bg[1];
    out[i + 2] = bg[2];
    out[i + 3] = 255;
  }
  let x = gap;
  for (const img of scaled) {
    for (let r = 0; r < img.height; r++) img.rgba.copy(out, ((gap + r) * w + x) * 4, r * img.width * 4, (r + 1) * img.width * 4);
    x += img.width + gap;
  }
  return { width: w, height: H, rgba: out };
}

module.exports = { crop, resize, flatten, diff, sideBySide };
