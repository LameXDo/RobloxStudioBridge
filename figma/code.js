// Roblox Studio Bridge for Figma (main thread). Networking lives in ui.html; this file reads and writes the document.

figma.showUI(__html__, { width: 300, height: 400, themeColors: true, title: 'Roblox Studio Bridge' });

var VECTORISH = { VECTOR: 1, STAR: 1, POLYGON: 1, LINE: 1, BOOLEAN_OPERATION: 1 };
var ICON_PARTS = { VECTOR: 1, STAR: 1, POLYGON: 1, LINE: 1, BOOLEAN_OPERATION: 1, ELLIPSE: 1, RECTANGLE: 1, GROUP: 1, FRAME: 1, INSTANCE: 1, COMPONENT: 1 };
var MAX_IMAGE = 1024;
var MAX_NODES = 4000;

function r2(n) {
  return Math.round(n * 100) / 100;
}

function gradientAngle(t, w, h) {
  if (!t) return 0;
  var a = t[0][0], b = t[0][1], c = t[0][2], d = t[1][0], e = t[1][1], f = t[1][2];
  var det = a * e - b * d;
  if (Math.abs(det) < 1e-9) return 0;
  var ia = e / det, ib = -b / det, id = -d / det, ie = a / det;
  var ic = (b * f - c * e) / det, iff = (c * d - a * f) / det;
  function map(x, y) {
    return [ia * x + ib * y + ic, id * x + ie * y + iff];
  }
  var s = map(0, 0.5), en = map(1, 0.5);
  return r2((Math.atan2((en[1] - s[1]) * h, (en[0] - s[0]) * w) * 180) / Math.PI);
}

function paints(list, w, h) {
  if (!Array.isArray(list)) return [];
  var out = [];
  for (var i = 0; i < list.length; i++) {
    var p = list[i];
    if (p.visible === false) continue;
    var opacity = p.opacity == null ? 1 : p.opacity;
    if (p.type === 'SOLID') {
      out.push({ type: 'SOLID', color: [r2(p.color.r * 100) / 100, r2(p.color.g * 100) / 100, r2(p.color.b * 100) / 100], opacity: r2(opacity) });
    } else if (p.type.indexOf('GRADIENT') === 0) {
      out.push({
        type: p.type,
        opacity: r2(opacity),
        angle: gradientAngle(p.gradientTransform, w, h),
        stops: p.gradientStops.map(function (s) {
          return { pos: r2(s.position), color: [s.color.r, s.color.g, s.color.b, s.color.a] };
        }),
      });
    } else {
      out.push({ type: p.type, opacity: r2(opacity) });
    }
  }
  return out;
}

function hasImageFill(node) {
  return 'fills' in node && Array.isArray(node.fills) && node.fills.some(function (p) {
    return p.type === 'IMAGE' && p.visible !== false;
  });
}

function isPlainEllipse(node) {
  var arc = node.arcData;
  if (arc && (Math.abs(arc.startingAngle) > 1e-3 || Math.abs(arc.endingAngle - 2 * Math.PI) > 1e-3 || arc.innerRadius > 1e-3)) return false;
  return !hasImageFill(node);
}

function isIcon(node) {
  if (!('children' in node) || node.children.length === 0) return false;
  if (node.width > 256 || node.height > 256) return false;
  var sawVector = false;
  var ok = true;
  var all = node.findAll(function () {
    return true;
  });
  for (var i = 0; i < all.length; i++) {
    var n = all[i];
    if (!ICON_PARTS[n.type] || hasImageFill(n)) {
      ok = false;
      break;
    }
    if (VECTORISH[n.type]) sawVector = true;
  }
  return ok && sawVector;
}

function boxOf(node) {
  return node.absoluteBoundingBox || { x: node.x || 0, y: node.y || 0, width: node.width || 0, height: node.height || 0 };
}

async function rasterize(node, out, ctx) {
  if (ctx.images >= ctx.maxImages) {
    ctx.warnings.push(node.name + ': image limit reached, skipped');
    return false;
  }
  var rb = node.absoluteRenderBounds || boxOf(node);
  var longest = Math.max(rb.width, rb.height, 1);
  var scale = Math.max(0.05, Math.min(ctx.imageScale, MAX_IMAGE / longest));
  try {
    var bytes = await node.exportAsync({ format: 'PNG', constraint: { type: 'SCALE', value: scale } });
    ctx.images++;
    out.image = { png: bytes, baked: true };
    out.bw = r2(rb.width);
    out.bh = r2(rb.height);
    out.cx = r2(rb.x + rb.width / 2 - ctx.ox);
    out.cy = r2(rb.y + rb.height / 2 - ctx.oy);
    return true;
  } catch (e) {
    ctx.warnings.push(node.name + ': could not export image (' + (e && e.message ? e.message : e) + ')');
    return false;
  }
}

async function rasterizeFills(node, out, ctx) {
  if (ctx.images >= ctx.maxImages) return false;
  var rect = figma.createRectangle();
  try {
    rect.resize(Math.max(node.width, 0.01), Math.max(node.height, 0.01));
    rect.fills = node.fills;
    if (typeof node.cornerRadius === 'number') rect.cornerRadius = node.cornerRadius;
    else if ('topLeftRadius' in node) {
      rect.topLeftRadius = node.topLeftRadius;
      rect.topRightRadius = node.topRightRadius;
      rect.bottomLeftRadius = node.bottomLeftRadius;
      rect.bottomRightRadius = node.bottomRightRadius;
    }
    var scale = Math.max(0.05, Math.min(ctx.imageScale, MAX_IMAGE / Math.max(node.width, node.height, 1)));
    var bytes = await rect.exportAsync({ format: 'PNG', constraint: { type: 'SCALE', value: scale } });
    ctx.images++;
    out.image = { png: bytes, baked: false };
    return true;
  } catch (e) {
    ctx.warnings.push(node.name + ': could not export image fill');
    return false;
  } finally {
    rect.remove();
  }
}

async function serialize(node, ctx, depth) {
  ctx.count++;
  var box = boxOf(node);
  var out = {
    id: node.id,
    name: node.name,
    type: node.type,
    w: r2(node.width || 0),
    h: r2(node.height || 0),
    cx: r2(box.x + box.width / 2 - ctx.ox),
    cy: r2(box.y + box.height / 2 - ctx.oy),
    rotation: 'rotation' in node ? r2(node.rotation) : 0,
    visible: node.visible !== false,
    opacity: 'opacity' in node ? r2(node.opacity) : 1,
  };

  if (node.type === 'TEXT') {
    var len = node.characters.length;
    var pick = function (value, getter) {
      if (value !== figma.mixed) return value;
      return len > 0 ? getter.call(node, 0, 1) : undefined;
    };
    var fontName = pick(node.fontName, node.getRangeFontName);
    var fills = pick(node.fills, node.getRangeFills);
    out.text = {
      characters: node.characters,
      fontSize: pick(node.fontSize, node.getRangeFontSize),
      family: fontName && fontName.family,
      style: fontName && fontName.style,
      weight: pick(node.fontWeight, node.getRangeFontWeight),
      alignH: node.textAlignHorizontal,
      alignV: node.textAlignVertical,
      autoResize: node.textAutoResize,
      fills: paints(fills, node.width, node.height),
    };
  } else if ('fills' in node) {
    out.fills = paints(node.fills, node.width, node.height);
  }
  if ('strokes' in node && node.strokes.length) {
    out.strokes = paints(node.strokes, node.width, node.height);
    out.strokeWeight = typeof node.strokeWeight === 'number' ? node.strokeWeight : node.strokeTopWeight || 1;
  }
  if ('cornerRadius' in node) out.radius = typeof node.cornerRadius === 'number' ? node.cornerRadius : node.topLeftRadius || 0;
  if ('clipsContent' in node) out.clips = !!node.clipsContent;

  var hasKids = 'children' in node && node.children.length > 0;
  if (ctx.includeImages) {
    var vector = VECTORISH[node.type] || (node.type === 'ELLIPSE' && !isPlainEllipse(node));
    // separate_layers: every vector layer becomes its own image instead of baking small icon groups into one
    if (vector || (hasImageFill(node) && !hasKids) || (depth > 0 && !ctx.separateLayers && isIcon(node))) {
      if (await rasterize(node, out, ctx)) return out;
    } else if (hasImageFill(node)) {
      await rasterizeFills(node, out, ctx);
    }
  } else if (VECTORISH[node.type] || isIconSafe(node)) {
    out.vector = true;
  }

  if (hasKids && depth < ctx.maxDepth) {
    out.children = [];
    for (var i = 0; i < node.children.length; i++) {
      var child = node.children[i];
      if (child.visible === false) continue;
      if (ctx.count >= MAX_NODES) {
        ctx.warnings.push('Stopped at ' + MAX_NODES + ' layers');
        break;
      }
      out.children.push(await serialize(child, ctx, depth + 1));
    }
  } else if (hasKids) {
    out.childCount = node.children.length;
  }
  return out;
}

function isIconSafe(node) {
  try {
    return isIcon(node);
  } catch (e) {
    return false;
  }
}

// The file's key (needs "enablePrivatePluginApi" in manifest.json); lets the bridge reopen this file later.
function fileKey() {
  try {
    return figma.fileKey || null;
  } catch (e) {
    return null;
  }
}

function fileLink(nodeId) {
  var key = fileKey();
  if (!key) return null;
  return 'https://www.figma.com/design/' + key + '/' + (nodeId ? '?node-id=' + encodeURIComponent(String(nodeId).replace(/:/g, '-')) : '');
}

var FRAMEISH = { FRAME: 1, COMPONENT: 1, COMPONENT_SET: 1, INSTANCE: 1, SECTION: 1, GROUP: 1 };

// Top-level frames of every page (the current page first).
async function topFrames() {
  var pages = [figma.currentPage].concat(
    figma.root.children.filter(function (p) {
      return p !== figma.currentPage;
    })
  );
  var out = [];
  for (var i = 0; i < pages.length; i++) {
    var page = pages[i];
    if (page !== figma.currentPage && page.loadAsync) await page.loadAsync();
    for (var j = 0; j < page.children.length; j++) {
      var n = page.children[j];
      if (FRAMEISH[n.type]) out.push({ node: n, page: page });
    }
  }
  return out;
}

// What to read: a frame by name (works when nothing is selected, e.g. when the bridge opened Figma), or the selection.
async function selectionRoots(args) {
  var want = args && args.frame ? String(args.frame).toLowerCase() : '';
  if (want) {
    var all = await topFrames();
    var hit = all.filter(function (f) { return f.node.name.toLowerCase() === want; })[0] ||
      all.filter(function (f) { return f.node.name.toLowerCase().indexOf(want) >= 0; })[0];
    if (!hit) {
      throw new Error('No top-level frame named "' + args.frame + '" in "' + figma.root.name + '". Frames: ' +
        all.slice(0, 40).map(function (f) { return f.node.name; }).join(', '));
    }
    return [hit.node];
  }
  var sel = figma.currentPage.selection;
  if (!sel.length) {
    var frames = await topFrames();
    throw new Error('Nothing is selected in Figma ("' + figma.root.name + '"). Pass a frame name' +
      (frames.length ? ': ' + frames.slice(0, 40).map(function (f) { return f.node.name; }).join(', ') : ' (this file has no frames yet)') + '.');
  }
  return sel;
}

async function exportSelection(args) {
  var frames = [];
  var warnings = [];
  var roots = await selectionRoots(args);
  var images = 0;
  for (var i = 0; i < roots.length; i++) {
    var root = roots[i];
    var box = boxOf(root);
    var ctx = {
      ox: box.x,
      oy: box.y,
      includeImages: args.include_images !== false,
      imageScale: args.image_scale || 2,
      maxImages: 300,
      images: images,
      maxDepth: args.depth || 64,
      separateLayers: !!args.separate_layers,
      warnings: warnings,
      count: 0,
    };
    frames.push(await serialize(root, ctx, 0));
    images = ctx.images;
  }
  return { frames: frames, warnings: warnings, file: figma.root.name, file_key: fileKey() };
}

function parseColor(value) {
  if (Array.isArray(value)) return { color: { r: value[0], g: value[1], b: value[2] }, opacity: value.length > 3 ? value[3] : 1 };
  var hex = String(value || '#000000').replace('#', '');
  if (hex.length === 3) hex = hex.split('').map(function (c) { return c + c; }).join('');
  var n = parseInt(hex.slice(0, 6), 16);
  var alpha = hex.length >= 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
  return { color: { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255 }, opacity: alpha };
}

function solid(value) {
  var c = parseColor(value);
  return { type: 'SOLID', color: c.color, opacity: c.opacity };
}

async function loadFont(family, style) {
  var font = { family: family || 'Inter', style: style || 'Regular' };
  try {
    await figma.loadFontAsync(font);
    return font;
  } catch (e) {
    font = { family: 'Inter', style: 'Regular' };
    await figma.loadFontAsync(font);
    return font;
  }
}

async function createNode(spec, parent) {
  var type = String(spec.type || 'FRAME').toUpperCase();
  var n;
  if (type === 'TEXT') {
    n = figma.createText();
    n.fontName = await loadFont(spec.fontFamily, spec.fontStyle);
    n.characters = String(spec.text == null ? '' : spec.text);
    if (spec.fontSize) n.fontSize = spec.fontSize;
    if (spec.textColor || spec.fill) n.fills = [solid(spec.textColor || spec.fill)];
    if (spec.align) n.textAlignHorizontal = String(spec.align).toUpperCase();
    if (spec.verticalAlign) n.textAlignVertical = String(spec.verticalAlign).toUpperCase();
    if (spec.width && spec.height && spec.fixedSize) {
      n.textAutoResize = 'NONE';
      n.resize(Math.max(0.01, spec.width), Math.max(0.01, spec.height));
    } else if (spec.width) {
      n.textAutoResize = 'HEIGHT';
      n.resize(spec.width, n.height);
    }
  } else if (type === 'RECTANGLE') {
    n = figma.createRectangle();
  } else if (type === 'ELLIPSE') {
    n = figma.createEllipse();
  } else {
    n = figma.createFrame();
    n.fills = [];
    n.clipsContent = !!spec.clips;
  }
  if (spec.name) n.name = String(spec.name);
  if (type !== 'TEXT') {
    if (spec.width || spec.height) n.resize(Math.max(0.01, spec.width || n.width), Math.max(0.01, spec.height || n.height));
    var fills = [];
    if (spec.fill) fills.push(solid(spec.fill));
    if (spec.gradient && Array.isArray(spec.gradient.stops) && spec.gradient.stops.length > 1) {
      // Roblox UIGradient: rotation 0 = left to right, clockwise in degrees
      var a = ((spec.gradient.rotation || 0) * Math.PI) / 180;
      var c = Math.cos(a);
      var s = Math.sin(a);
      fills = [
        {
          type: 'GRADIENT_LINEAR',
          gradientTransform: [
            [c, s, 0.5 - 0.5 * c - 0.5 * s],
            [-s, c, 0.5 + 0.5 * s - 0.5 * c],
          ],
          gradientStops: spec.gradient.stops.map(function (st) {
            var col = parseColor(st.color);
            return { position: Math.max(0, Math.min(1, st.t || 0)), color: { r: col.color.r, g: col.color.g, b: col.color.b, a: col.opacity } };
          }),
        },
      ];
    }
    if (spec.image) {
      var img = figma.createImage(figma.base64Decode(String(spec.image)));
      fills.push({ type: 'IMAGE', imageHash: img.hash, scaleMode: String(spec.imageScale || 'FILL').toUpperCase() });
    }
    if (spec.fill || spec.gradient || spec.image) n.fills = fills;
    if (spec.radius != null && 'cornerRadius' in n) n.cornerRadius = spec.radius;
  }
  if (spec.stroke) {
    n.strokes = [solid(spec.stroke)];
    n.strokeWeight = spec.strokeWeight || 1;
  }
  if (spec.opacity != null) n.opacity = spec.opacity;
  if (spec.visible === false) n.visible = false;
  if (spec.data) {
    try {
      n.setPluginData('roblox', String(spec.data));
    } catch (e) {}
  }
  parent.appendChild(n);
  n.x = spec.x || 0;
  n.y = spec.y || 0;
  if (spec.rotation) n.rotation = -spec.rotation;
  if (type === 'FRAME' && Array.isArray(spec.children)) {
    for (var i = 0; i < spec.children.length; i++) await createNode(spec.children[i], n);
  }
  return n;
}

var OPS = {
  ping: async function () {
    return { pong: true, file: figma.root.name, file_key: fileKey(), page: figma.currentPage.name, selection: figma.currentPage.selection.length };
  },
  list_frames: async function () {
    var all = await topFrames();
    return {
      file: figma.root.name,
      file_key: fileKey(),
      frames: all.map(function (f) {
        var b = boxOf(f.node);
        return { page: f.page.name, id: f.node.id, name: f.node.name, type: f.node.type, width: Math.round(b.width), height: Math.round(b.height), link: fileLink(f.node.id) };
      }),
    };
  },
  get_selection: async function (args) {
    var r = await exportSelection({ include_images: false, depth: args.depth || 6, frame: args.frame });
    return { file: r.file, file_key: r.file_key, page: figma.currentPage.name, selection: r.frames, warnings: r.warnings };
  },
  export_selection: async function (args) {
    return exportSelection(args);
  },
  screenshot: async function (args) {
    var node = (await selectionRoots(args))[0];
    var bytes = await node.exportAsync({ format: 'PNG', constraint: { type: 'SCALE', value: args.scale || 1 } });
    var rb = node.absoluteRenderBounds || boxOf(node);
    return { png_raw: bytes, name: node.name, width: Math.round(rb.width * (args.scale || 1)), height: Math.round(rb.height * (args.scale || 1)) };
  },
  create_nodes: async function (args) {
    var parent = figma.currentPage;
    if (args.parent_id) {
      parent = await figma.getNodeByIdAsync(args.parent_id);
      if (!parent || !('appendChild' in parent)) throw new Error('No container with id ' + args.parent_id);
    }
    var nodes = Array.isArray(args.nodes) ? args.nodes : [];
    if (!nodes.length) throw new Error('nodes is empty');
    var created = [];
    var center = figma.viewport.center;
    for (var i = 0; i < nodes.length; i++) {
      var spec = nodes[i];
      if (parent === figma.currentPage && spec.x == null && spec.y == null) {
        spec = Object.assign({}, spec, { x: Math.round(center.x - (spec.width || 0) / 2), y: Math.round(center.y - (spec.height || 0) / 2) });
      }
      created.push(await createNode(spec, parent));
    }
    figma.currentPage.selection = created;
    figma.viewport.scrollAndZoomIntoView(created);
    return {
      created: created.map(function (n) {
        return { id: n.id, name: n.name, link: fileLink(n.id) };
      }),
      file: figma.root.name,
      file_key: fileKey(),
      page: figma.currentPage.name,
    };
  },
  send_selection_to: async function (args) {
    var r = await exportSelection({ include_images: true });
    var target = args.to || 'roblox';
    figma.notify('Sending ' + r.frames.length + ' frame(s) to Roblox Studio...');
    return { __push: { target: target, op: 'build_ui', args: { frames: r.frames, mode: args.mode || 'scale' } }, warnings: r.warnings, frames: r.frames.length };
  },
};

function postSelection() {
  var sel = figma.currentPage.selection;
  figma.ui.postMessage({
    type: 'selection',
    count: sel.length,
    names: sel.slice(0, 3).map(function (n) {
      return n.name;
    }),
    file: figma.root.name,
    file_key: fileKey(),
  });
}

figma.on('selectionchange', postSelection);
figma.on('currentpagechange', postSelection);

figma.ui.onmessage = async function (msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'cmd') {
    var op = OPS[msg.op];
    try {
      if (!op) throw new Error('unknown op: ' + msg.op);
      var result = await op(msg.args || {});
      figma.ui.postMessage({ type: 'result', id: msg.id, ok: true, result: result });
    } catch (e) {
      figma.ui.postMessage({ type: 'result', id: msg.id, ok: false, error: String(e && e.message ? e.message : e) });
    }
  } else if (msg.type === 'notify') {
    figma.notify(String(msg.text), { error: !!msg.error });
  } else if (msg.type === 'ready') {
    postSelection();
  }
};
