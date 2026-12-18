'use strict';
// Figma "link mode": read designs straight from Figma's servers with a personal access token, so the AI can turn a
// Figma frame into Roblox UI while the Figma app is closed. Produces the same layout data as figma/code.js
// (the Figma plugin), so Roblox builds identical UI either way.
const { decodePng } = require('./png');

const API = (process.env.FIGMA_API_URL || 'https://api.figma.com/v1').replace(/\/+$/, '');
const VECTORISH = new Set(['VECTOR', 'STAR', 'POLYGON', 'REGULAR_POLYGON', 'LINE', 'BOOLEAN_OPERATION']);
const ICON_PARTS = new Set(['VECTOR', 'STAR', 'POLYGON', 'REGULAR_POLYGON', 'LINE', 'BOOLEAN_OPERATION', 'ELLIPSE', 'RECTANGLE', 'GROUP', 'FRAME', 'INSTANCE', 'COMPONENT']);
// layer types that have corner radius in the plugin API (so `radius` matches the plugin's output)
const CORNER_TYPES = new Set(['RECTANGLE', 'FRAME', 'COMPONENT', 'COMPONENT_SET', 'INSTANCE', 'ELLIPSE', 'STAR', 'POLYGON', 'REGULAR_POLYGON', 'VECTOR', 'BOOLEAN_OPERATION']);
const CLIP_TYPES = new Set(['FRAME', 'COMPONENT', 'COMPONENT_SET', 'INSTANCE']);
const MAX_IMAGE = 1024;
const MAX_NODES = 4000;
const MAX_IMAGES = 300;
const WEIGHT_NAMES = { 100: 'Thin', 200: 'ExtraLight', 300: 'Light', 400: 'Regular', 500: 'Medium', 600: 'SemiBold', 700: 'Bold', 800: 'ExtraBold', 900: 'Black' };

let fetchImpl = (...a) => fetch(...a);
function setFetch(fn) {
  fetchImpl = fn;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100 || 0; // `|| 0` turns -0 into 0

const TOKEN_HELP =
  'To use Figma links without the Figma app, create a personal access token in Figma (Settings > Security > Personal access tokens, with "File content: Read" access), then save it on this PC by running: RobloxStudioBridge figma-token';

function parseFigmaUrl(input) {
  const s = String(input || '').trim();
  const m = s.match(/figma\.com\/(?:file|design|proto|board|slides|deck|make)\/([A-Za-z0-9]+)(?:\/[^/?#]*)?(?:\/branch\/([A-Za-z0-9]+))?/);
  let key;
  if (m) key = m[2] || m[1];
  else if (/^[A-Za-z0-9]{15,}$/.test(s)) key = s;
  else throw new Error(`"${s.slice(0, 80)}" is not a Figma link. Copy one from Figma (Share > Copy link, or right-click a frame > Copy link to selection).`);
  const b = s.match(/\/branch\/([A-Za-z0-9]+)/);
  if (b) key = b[1];
  let nodeId = null;
  const q = s.match(/[?&]node-id=([^&#]+)/);
  if (q) nodeId = decodeURIComponent(q[1]).replace(/-/g, ':');
  return { key, nodeId };
}

function linkFor(key, nodeId) {
  return `https://www.figma.com/design/${key}/?node-id=${encodeURIComponent(String(nodeId).replace(/:/g, '-'))}`;
}

async function api(token, path, retries = 3) {
  if (!token) throw new Error(TOKEN_HELP);
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetchImpl(API + path, { headers: { 'X-Figma-Token': token } });
    } catch (e) {
      throw new Error(`Could not reach Figma (${e.message}). Check the internet connection.`);
    }
    const ra = res.headers.get('retry-after');
    const asked = ra != null && ra !== '' && !isNaN(ra) ? Number(ra) : null;
    if (res.status === 429 && asked != null && asked > 20) {
      // a long wait: say so now instead of hanging the tool for minutes
      const when = asked >= 3600 ? `${Math.round(asked / 360) / 10} hours` : asked >= 90 ? `${Math.round(asked / 60)} minutes` : `${asked} seconds`;
      const err = new Error(`Figma is rate-limiting this token (429) and asks to wait ${when}. Figma limits API calls per plan and seat.`);
      err.code = 'RATE_LIMIT';
      err.retryAfter = asked;
      throw err;
    }
    if ((res.status === 429 || res.status >= 500) && attempt < retries) {
      await sleep(Math.min(20, asked != null ? asked : 2 ** attempt * 2) * 1000);
      continue;
    }
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {}
    if (res.ok) return data;
    if (res.status === 403) throw new Error('Figma did not accept the saved token (403). ' + TOKEN_HELP);
    if (res.status === 404) throw new Error('Figma could not find that file (404). Check the link and that your Figma account can open it.');
    if (res.status === 429) {
      const err = new Error('Figma is rate-limiting requests right now (429). Try again in a minute.');
      err.code = 'RATE_LIMIT';
      err.retryAfter = asked != null ? asked : 60;
      throw err;
    }
    throw new Error(`Figma API error ${res.status}: ${(data && (data.err || data.message)) || text.slice(0, 200)}`);
  }
}

async function download(url) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetchImpl(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (e) {
      if (attempt >= 2) throw e;
      await sleep(1000 * (attempt + 1));
    }
  }
}

// --- convert Figma REST nodes into the plugin's layout format ---

function gradientAngle(handles, w, h) {
  if (!Array.isArray(handles) || handles.length < 2) return 0;
  const [s, e] = handles;
  return r2((Math.atan2((e.y - s.y) * h, (e.x - s.x) * w) * 180) / Math.PI);
}

function paints(list, w, h) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const p of list) {
    if (p.visible === false) continue;
    const opacity = p.opacity == null ? 1 : p.opacity;
    if (p.type === 'SOLID') {
      const c = p.color || { r: 0, g: 0, b: 0, a: 1 };
      out.push({ type: 'SOLID', color: [r2(c.r * 100) / 100, r2(c.g * 100) / 100, r2(c.b * 100) / 100], opacity: r2(opacity * (c.a == null ? 1 : c.a)) });
    } else if (String(p.type).startsWith('GRADIENT')) {
      out.push({
        type: p.type,
        opacity: r2(opacity),
        angle: gradientAngle(p.gradientHandlePositions, w, h),
        stops: (p.gradientStops || []).map((s) => ({ pos: r2(s.position), color: [s.color.r, s.color.g, s.color.b, s.color.a == null ? 1 : s.color.a] })),
      });
    } else {
      out.push({ type: p.type, opacity: r2(opacity) });
    }
  }
  return out;
}

function hasImageFill(node) {
  return Array.isArray(node.fills) && node.fills.some((p) => p.type === 'IMAGE' && p.visible !== false);
}

function isPlainEllipse(node) {
  const arc = node.arcData;
  if (arc && (Math.abs(arc.startingAngle) > 1e-3 || Math.abs(arc.endingAngle - 2 * Math.PI) > 1e-3 || arc.innerRadius > 1e-3)) return false;
  return !hasImageFill(node);
}

function sizeOf(node) {
  const box = node.absoluteBoundingBox || { x: 0, y: 0, width: 0, height: 0 };
  return node.size ? { w: node.size.x, h: node.size.y } : { w: box.width, h: box.height };
}

function isIcon(node) {
  if (!Array.isArray(node.children) || node.children.length === 0) return false;
  const { w, h } = sizeOf(node);
  if (w > 256 || h > 256) return false;
  let sawVector = false;
  const stack = [...node.children];
  while (stack.length) {
    const n = stack.pop();
    if (!ICON_PARTS.has(n.type) || hasImageFill(n)) return false;
    if (VECTORISH.has(n.type)) sawVector = true;
    if (Array.isArray(n.children)) stack.push(...n.children);
  }
  return sawVector;
}

// Same convention as the plugin API's `rotation` (degrees, counter-clockwise, relative to the parent).
function rotationOf(node) {
  const m = node.relativeTransform;
  if (Array.isArray(m) && m.length >= 2) return (Math.atan2(-m[1][0], m[0][0]) * 180) / Math.PI;
  if (typeof node.rotation === 'number') return (node.rotation * 180) / Math.PI;
  return 0;
}

function styleName(st) {
  if (st.fontStyle) return st.fontStyle;
  const base = WEIGHT_NAMES[Math.round((st.fontWeight || 400) / 100) * 100] || 'Regular';
  return st.italic ? (base === 'Regular' ? 'Italic' : `${base} Italic`) : base;
}

function convertNode(node, ctx, depth) {
  ctx.count++;
  const box = node.absoluteBoundingBox || { x: 0, y: 0, width: 0, height: 0 };
  const { w, h } = sizeOf(node);
  const out = {
    id: node.id,
    name: node.name,
    type: node.type === 'REGULAR_POLYGON' ? 'POLYGON' : node.type,
    w: r2(w),
    h: r2(h),
    cx: r2(box.x + box.width / 2 - ctx.ox),
    cy: r2(box.y + box.height / 2 - ctx.oy),
    rotation: r2(rotationOf(node)),
    visible: node.visible !== false,
    opacity: node.opacity == null ? 1 : r2(node.opacity),
  };

  if (node.type === 'TEXT') {
    const st = node.style || {};
    out.text = {
      characters: node.characters || '',
      fontSize: st.fontSize,
      family: st.fontFamily,
      style: styleName(st),
      weight: st.fontWeight,
      alignH: st.textAlignHorizontal || 'LEFT',
      alignV: st.textAlignVertical || 'TOP',
      autoResize: st.textAutoResize || 'NONE',
      fills: paints(node.fills, w, h),
    };
  } else if (Array.isArray(node.fills) && node.type !== 'GROUP') {
    out.fills = paints(node.fills, w, h);
  }
  if (Array.isArray(node.strokes) && node.strokes.length) {
    out.strokes = paints(node.strokes, w, h);
    out.strokeWeight = typeof node.strokeWeight === 'number' ? node.strokeWeight : (node.individualStrokeWeights && node.individualStrokeWeights.top) || 1;
  }
  if (CORNER_TYPES.has(node.type)) out.radius = typeof node.cornerRadius === 'number' ? node.cornerRadius : Array.isArray(node.rectangleCornerRadii) ? node.rectangleCornerRadii[0] : 0;
  if (CLIP_TYPES.has(node.type)) out.clips = !!node.clipsContent;

  const kids = Array.isArray(node.children) ? node.children : [];
  const hasKids = kids.length > 0;
  if (ctx.includeImages) {
    const vector = VECTORISH.has(node.type) || (node.type === 'ELLIPSE' && !isPlainEllipse(node));
    // separate_layers: every vector layer becomes its own image instead of baking small icon groups into one
    if (vector || (hasImageFill(node) && !hasKids) || (depth > 0 && !ctx.separateLayers && isIcon(node))) {
      if (ctx.jobs.length >= MAX_IMAGES) ctx.warnings.push(`${node.name}: image limit reached, skipped`);
      else {
        const rb = node.absoluteRenderBounds || box;
        const longest = Math.max(rb.width, rb.height, 1);
        out.bw = r2(rb.width);
        out.bh = r2(rb.height);
        out.cx = r2(rb.x + rb.width / 2 - ctx.ox);
        out.cy = r2(rb.y + rb.height / 2 - ctx.oy);
        ctx.jobs.push({ id: node.id, name: node.name, out, scale: r2(Math.max(0.05, Math.min(ctx.imageScale, MAX_IMAGE / longest))) });
        return out;
      }
    } else if (hasImageFill(node)) {
      ctx.warnings.push(`${node.name}: its background image is skipped in link mode (the Figma plugin brings it over exactly)`);
    }
  } else if (VECTORISH.has(node.type) || isIcon(node)) {
    out.vector = true;
  }

  if (hasKids && depth < ctx.maxDepth) {
    out.children = [];
    for (const child of kids) {
      if (child.visible === false) continue;
      if (ctx.count >= MAX_NODES) {
        ctx.warnings.push(`Stopped at ${MAX_NODES} layers`);
        break;
      }
      out.children.push(convertNode(child, ctx, depth + 1));
    }
  } else if (hasKids) {
    out.childCount = kids.length;
  }
  return out;
}

async function renderJobs(token, key, jobs, warnings) {
  const groups = new Map();
  for (const j of jobs) {
    if (!groups.has(j.scale)) groups.set(j.scale, []);
    groups.get(j.scale).push(j);
  }
  const downloads = [];
  for (const [scale, list] of groups) {
    for (let i = 0; i < list.length; i += 50) {
      const part = list.slice(i, i + 50);
      const d = await api(token, `/images/${key}?ids=${encodeURIComponent(part.map((j) => j.id).join(','))}&format=png&scale=${scale}`);
      for (const j of part) {
        const url = d && d.images && d.images[j.id];
        if (url) downloads.push({ j, url });
        else warnings.push(`${j.name}: Figma could not render this layer as an image`);
      }
    }
  }
  let next = 0;
  const worker = async () => {
    while (next < downloads.length) {
      const { j, url } = downloads[next++];
      try {
        const img = decodePng(await download(url));
        j.out.image = { width: img.width, height: img.height, rgba_b64: img.rgba.toString('base64'), baked: true };
      } catch (e) {
        warnings.push(`${j.name}: could not download its image (${e.message})`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, downloads.length) }, worker));
}

async function listFrames(token, url) {
  const { key } = parseFigmaUrl(url);
  const file = await api(token, `/files/${key}?depth=2`);
  const frames = [];
  for (const page of (file.document && file.document.children) || []) {
    for (const n of page.children || []) {
      if (!['FRAME', 'COMPONENT', 'COMPONENT_SET', 'INSTANCE', 'SECTION', 'GROUP'].includes(n.type)) continue;
      const b = n.absoluteBoundingBox || {};
      frames.push({ page: page.name, id: n.id, name: n.name, type: n.type, width: Math.round(b.width || 0), height: Math.round(b.height || 0), link: linkFor(key, n.id) });
    }
  }
  return { file: file.name, key, frames };
}

async function resolveRoots(token, url, frame) {
  const { key, nodeId } = parseFigmaUrl(url);
  let ids = nodeId ? [nodeId] : [];
  let fileName = null;
  if (!ids.length) {
    const list = await listFrames(token, url);
    fileName = list.file;
    if (frame) {
      const want = String(frame).toLowerCase();
      const hit = list.frames.find((f) => f.name.toLowerCase() === want) || list.frames.find((f) => f.name.toLowerCase().includes(want));
      if (!hit) throw new Error(`No top-level frame named "${frame}" in "${list.file}". Frames: ${list.frames.slice(0, 40).map((f) => f.name).join(', ')}`);
      ids = [hit.id];
    } else {
      throw new Error(
        `That link is for the whole file "${list.file}". Pass a frame name, or copy the link of a frame in Figma (right-click > Copy link to selection). Frames: ${list.frames
          .slice(0, 40)
          .map((f) => f.name)
          .join(', ')}`
      );
    }
  }
  const d = await api(token, `/files/${key}/nodes?ids=${encodeURIComponent(ids.join(','))}&geometry=paths`);
  const roots = [];
  for (const id of ids) {
    const entry = d && d.nodes && d.nodes[id];
    if (!entry || !entry.document) throw new Error(`Figma has no layer ${id} in that file (was it deleted?).`);
    const doc = entry.document;
    // a page link: use the frames on the page
    if (doc.type === 'CANVAS') roots.push(...(doc.children || []).filter((n) => n.visible !== false));
    else roots.push(doc);
  }
  if (!roots.length) throw new Error('That Figma page is empty.');
  return { key, roots, file: (d && d.name) || fileName };
}

// options: { url, frame, include_images (default true), image_scale (default 2), depth }
async function exportFromLink(token, options) {
  const { key, roots, file } = await resolveRoots(token, options.url, options.frame);
  const warnings = [];
  const frames = [];
  const jobs = [];
  for (const root of roots) {
    const box = root.absoluteBoundingBox || { x: 0, y: 0 };
    const ctx = { ox: box.x, oy: box.y, includeImages: options.include_images !== false, imageScale: options.image_scale || 2, maxDepth: options.depth || 64, separateLayers: !!options.separate_layers, warnings, jobs, count: 0 };
    frames.push(convertNode(root, ctx, 0));
  }
  if (jobs.length) await renderJobs(token, key, jobs, warnings);
  return { frames, warnings, file, key };
}

async function screenshotFromLink(token, options) {
  const { key, roots } = await resolveRoots(token, options.url, options.frame);
  const root = roots[0];
  const scale = Math.max(0.01, Math.min(4, Number(options.scale) || 1));
  const d = await api(token, `/images/${key}?ids=${encodeURIComponent(root.id)}&format=png&scale=${scale}`);
  const url = d && d.images && d.images[root.id];
  if (!url) throw new Error(`Figma could not render "${root.name}".`);
  const png = await download(url);
  return { png_b64: png.toString('base64'), name: root.name, width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

module.exports = { parseFigmaUrl, linkFor, convertNode, exportFromLink, screenshotFromLink, listFrames, setFetch, TOKEN_HELP };
