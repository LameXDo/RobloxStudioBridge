'use strict';
// MCP tools for Studio playtests and place safety: run code on the playtest server or a player's client, real device
// emulation, screenshots of what a player sees, clicking the game's UI, automated multiplayer playtests, performance,
// checkpoints of the place, file sync, Figma-vs-game comparison and Roblox UI back to Figma.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createStudioView } = require('./studio-view');
const { decodePng, encodePng } = require('./png');
const pic = require('./image-compare');
const sync = require('./sync');
const placeCheck = require('./place-check');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const list = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]);

const TARGET_DESCRIPTION =
  'Where to run: "edit" (default: the place in the editor), or inside a running playtest (roblox_play): "server", "client" (the first player) or a player\'s name (e.g. "Player2" in a multiplayer test). Play-mode changes are thrown away when the test stops.';

// Device presets for Studio's device emulator.
const DEVICE_PRESETS = {
  phone: { type: 'phone', name: 'iPhone 14' },
  mobile: { type: 'phone', name: 'iPhone 14' },
  iphone: { type: 'phone', name: 'iPhone 14' },
  tablet: { type: 'phone', name: 'iPad' },
  ipad: { type: 'phone', name: 'iPad' },
  desktop: { type: 'desktop', name: 'Current device' },
  computer: { type: 'desktop', name: 'Current device' },
  pc: { type: 'desktop', name: 'Current device' },
  reset: { type: 'desktop', name: 'Current device' },
  off: { type: 'desktop', name: 'Current device' },
  current: { type: 'desktop', name: 'Current device' },
  console: { type: 'console', name: 'Xbox One' },
  controller: { type: 'console', name: 'Xbox One' },
  gamepad: { type: 'console', name: 'Xbox One' },
  xbox: { type: 'console', name: 'Xbox One' },
  tv: { type: 'console', name: 'Xbox One' },
  playstation: { type: 'console', name: 'PS5' },
  ps5: { type: 'console', name: 'PS5' },
  vr: { type: 'vr', name: null },
};

function makePlayTools({ cmd, ToolError, bridgeStatus, ensureBridge, httpJson, HOME_DIR, runTool, log = () => {} }) {
  const view = createStudioView({ log });
  const fail = (msg) => {
    throw new ToolError(msg);
  };

  // ---- playtest agents ------------------------------------------------------------------------------------------
  async function agents() {
    await ensureBridge();
    const s = await bridgeStatus();
    if (!s) return [];
    return Object.entries(s.clients)
      .filter(([n, c]) => c.online && /^roblox-(server|client-)/.test(n))
      .map(([n, c]) => ({ name: n, info: c.info || {}, player: (c.info && c.info.player) || null }));
  }

  async function resolveTarget(target, { client = false } = {}) {
    const t = String(target == null ? (client ? 'client' : 'edit') : target).trim();
    if (!client && (!t || /^(edit|editor|studio)$/i.test(t))) return 'roblox';
    const all = await agents();
    const clients = all.filter((a) => a.name.startsWith('roblox-client-'));
    if (/^server$/i.test(t)) {
      if (client) fail('This needs a player (a client), not the server.');
      if (all.some((a) => a.name === 'roblox-server')) return 'roblox-server';
      fail('No playtest is running. Start one with roblox_play (action "play").');
    }
    if (/^(client|player|clients)$/i.test(t)) {
      if (clients.length) return clients[0].name;
      fail(all.length ? 'The playtest has no player connected yet (wait a moment, or it is a server-only "run").' : 'No playtest is running. Start one with roblox_play (action "play").');
    }
    const bare = t.replace(/^client[:\s-]*/i, '');
    const want = bare.toLowerCase().replace(/[^a-z0-9_]/g, '');
    const hit = clients.find((c) => c.name === `roblox-client-${want}`) || clients.find((c) => c.player && c.player.toLowerCase() === bare.toLowerCase());
    if (hit) return hit.name;
    fail(`No playtest player called "${t}". ${clients.length ? `Players: ${clients.map((c) => c.player || c.name).join(', ')}.` : 'No playtest is running.'}`);
  }

  const targetLabel = (name) => (name === 'roblox' ? 'the editor' : name === 'roblox-server' ? 'the playtest server' : `player ${name.replace(/^roblox-client-/, '')}`);

  async function studioHint() {
    const s = await bridgeStatus();
    const r = s && s.clients.roblox;
    return r && r.online && r.info && r.info.place ? String(r.info.place) : '';
  }

  async function bye(names) {
    if (!names.length) return;
    await httpJson('POST', '/bye', { clients: names }, 3000).catch(() => {});
  }

  // Studio said "a playtest is already running". If no playtest is connected to the bridge, that record is stale
  // (a test stopped with Studio's Stop button, or one that crashed): clear it so the next start works.
  // Returns null when it was cleared, else the reason the test really seems to run.
  async function clearStuckPlaytest(r) {
    const wait = r.reason === 'studio_testing' ? 8000 : 2500; // a test that is just starting connects within seconds
    const ag = await waitAgents({ server: true, clients: 0, timeoutMs: wait });
    if (ag.some((x) => x.name === 'roblox-server')) return 'A playtest is already running. Stop it first (action "stop"), or work with it (target "server"/"client").';
    const st = await cmd('roblox', 'playtest_reset', { stop: r.reason === 'studio_testing' }).catch(() => null);
    if (st && st.edit_mode !== false) {
      await bye(ag.map((x) => x.name)); // clients left over from the old test
      views.clear();
      log(`cleared a stuck playtest record (${r.reason || 'unknown'})`);
      return null;
    }
    return 'Studio reports a playtest is running, but no playtest is connected to the bridge. If Studio is really idle, press Stop (Shift+F5) in Studio, then try again. If Studio shows no test at all, reopen the place.';
  }

  async function waitAgents({ server = true, clients = 0, timeoutMs = 60000 }) {
    const end = Date.now() + timeoutMs;
    let a = [];
    while (Date.now() < end) {
      a = await agents();
      const hasServer = a.some((x) => x.name === 'roblox-server');
      const nClients = a.filter((x) => x.name.startsWith('roblox-client-')).length;
      if ((!server || hasServer) && nClients >= clients) return a;
      await sleep(700);
    }
    return a;
  }

  // ---- where a player's game view is in Studio's windows ---------------------------------------------------------
  const views = new Map();

  async function markView(client) {
    const mk = await cmd(client, 'viewport_marker', { show: true }, 20000);
    try {
      const hint = await studioHint();
      const procs = await view.processes();
      procs.sort((a, b) => (b.title && hint && b.title.includes(hint) ? 1 : 0) - (a.title && hint && a.title.includes(hint) ? 1 : 0));
      for (const p of procs) {
        let win;
        try {
          win = await view.locate({ pid: p.pid });
        } catch {
          continue;
        }
        if (!win.view) continue;
        const vis = win.view.visible || win.view.rect;
        const shot = await view.capture(win.main, vis, 0);
        const found = view.colorBox(decodePng(shot.png), [255, 0, 255], 60);
        if (found && found.count > 400) {
          const seen = [shot.rect[0] + found.x, shot.rect[1] + found.y, found.w, found.h];
          let box = seen;
          let clipped = false;
          const aspect = mk.screen[0] / mk.screen[1];
          if (Math.abs(seen[2] / seen[3] / aspect - 1) > 0.03) {
            // The device screen is bigger than Studio's panel, which scrolls it: the view window holds the whole screen.
            const full = win.view.rect;
            if (Math.abs(full[2] / full[3] / aspect - 1) > 0.03) fail(`${targetLabel(client)}'s screen is only partly visible in Studio's game panel and could not be lined up. Pick a smaller device (roblox_device) or make the panel bigger.`);
            box = full;
            clipped = true;
          }
          const m = { pid: p.pid, win, box, seen, clipped, screen: mk.screen, at: Date.now(), info: mk };
          views.set(client, m);
          return m;
        }
      }
      fail(`Couldn't find ${targetLabel(client)}'s game view in Studio's windows. Is the playtest window minimized, or its Client view tab not shown?`);
    } finally {
      await cmd(client, 'viewport_marker', { show: false }, 20000).catch(() => {});
    }
  }

  async function viewFor(client, screen) {
    const m = views.get(client);
    if (m && Date.now() - m.at < 120000 && (!screen || (screen[0] === m.screen[0] && screen[1] === m.screen[1]))) {
      const win = await view.locate({ pid: m.pid }).catch(() => null);
      if (win && win.view && win.view.rect.join() === m.win.view.rect.join()) return m;
    }
    return markView(client);
  }

  // screen pixels of the game (0,0 = top-left of the device screen) -> pixels in Studio's game view window
  function toWindow(m, x, y) {
    const sx = m.box[0] + (x / m.screen[0]) * m.box[2];
    const sy = m.box[1] + (y / m.screen[1]) * m.box[3];
    return { x: sx - m.win.view.rect[0], y: sy - m.win.view.rect[1] };
  }

  async function clickUi(client, a) {
    let target;
    if (a.text || a.path) target = await cmd(client, 'gui_target', { text: a.text, path: a.path, exact: !!a.exact });
    else if (a.x != null && a.y != null) target = { x: Number(a.x), y: Number(a.y), path: null };
    else fail('Say what to click: text (a button\'s text or name), path, or x and y.');
    if (target.visible === false) fail(`${target.path} is not visible on screen right now.`);
    const m = await viewFor(client, target.screen);
    const at = toWindow(m, target.x, target.y);
    await view.click(m.win.view.hwnd, at.x, at.y, a.button === 'right' ? 2 : 1, a.double ? 2 : 1);
    await sleep(150);
    return target;
  }

  // Picture of what the player sees. region = the part of the game screen (in its own pixels) the picture covers.
  async function shotOf(client, { frame = false, maxWidth = 1400 } = {}) {
    const m = await markView(client);
    let rect = m.seen;
    if (frame && !m.clipped) {
      const pad = Math.round(Math.max(m.box[2], m.box[3]) * 0.07);
      const v = m.win.view.visible || m.win.view.rect;
      const x1 = Math.max(v[0], m.box[0] - pad);
      const y1 = Math.max(v[1], m.box[1] - pad);
      const x2 = Math.min(v[0] + v[2], m.box[0] + m.box[2] + pad);
      const y2 = Math.min(v[1] + v[3], m.box[1] + m.box[3] + pad);
      rect = [x1, y1, x2 - x1, y2 - y1];
    }
    const shot = await view.capture(m.win.main, rect, maxWidth);
    const k = m.screen[0] / m.box[2];
    const region = [(m.seen[0] - m.box[0]) * k, (m.seen[1] - m.box[1]) * k, m.seen[2] * k, m.seen[3] * k].map(Math.round);
    const note = m.clipped
      ? `Only part of the ${m.screen.join('×')} screen fits in Studio's game panel (it is scrolled), so the picture shows screen pixels ${region[0]},${region[1]} to ${region[0] + region[2]},${region[1] + region[3]}. A smaller device or a bigger panel shows all of it.`
      : null;
    return { shot, m, region, note };
  }

  // ---- devices ---------------------------------------------------------------------------------------------------
  async function windowHintFor(client) {
    if (client && client !== 'roblox') {
      const procs = await view.processes();
      if (procs.length > 1) return { pid: (await viewFor(client)).pid };
    }
    return studioHint();
  }

  async function applyDevice(device, client) {
    const hint = await windowHintFor(client);
    const key = String(device).trim().toLowerCase();
    if (DEVICE_PRESETS[key]) return view.setDevice(hint, DEVICE_PRESETS[key]);
    const original = (await view.deviceBar(hint)).selected;
    const offered = [];
    for (const type of ['phone', 'desktop', 'console']) {
      try {
        return await view.setDevice(hint, { type, name: device });
      } catch (e) {
        if (!e.available) throw e;
        offered.push(`${type}: ${e.available.join(', ')}`);
      }
    }
    await view.selectType(hint, original).catch(() => {});
    fail(`Studio has no device called "${device}". It offers ${offered.join(' | ')}`);
  }

  async function deviceState(client) {
    if (!client || client === 'roblox') return null;
    const info = await cmd(client, 'play_info', {}, 20000).catch(() => null);
    if (!info) return null;
    return `game screen ${info.viewport ? info.viewport.join('×') : '?'} (camera viewport), touch ${info.touch_enabled ? 'on' : 'off'}, gamepad ${info.gamepad_enabled ? 'on' : 'off'}`;
  }

  async function setDeviceAndOrientation({ device, orientation }, client) {
    const notes = [];
    if (device) {
      const r = await applyDevice(device, client);
      views.delete(client);
      notes.push(r.device ? `Device: ${r.device}${r.size ? ` (${r.size[0]}×${r.size[1]})` : ''}` : `Device type: ${r.type}`);
      await sleep(500);
    }
    if (orientation) {
      if (!client || client === 'roblox') fail('orientation needs a running playtest (it is the player\'s screen orientation).');
      const o = await cmd(client, 'set_orientation', { orientation }, 20000);
      views.delete(client);
      notes.push(`Orientation: ${o.orientation}`);
    }
    return notes;
  }

  // "Players.Bob.PlayerGui.HUD.Shop" -> "HUD.Shop"
  // (a ScreenGui and its main frame often share a name: "Shop.Shop.Window" -> "Shop.Window")
  const shortPath = (p) =>
    String(p)
      .replace(/^Players\.[^.]+\.PlayerGui\./, '')
      .replace(/^StarterGui\./, '')
      .replace(/^([^.]+)\.\1(\.|$)/, '$1$2');
  // Roblox's own UI (touch controls etc.) is not the game's
  const isRobloxUi = (p) => /PlayerGui\.(TouchGui|BubbleChat|Freecam)\b/.test(p) || /^CoreGui\./.test(p);

  function uiSummary(ui) {
    if (!ui) return [];
    const lines = [`Screen ${ui.screen.join('×')} px, safe area ${ui.safe_area.join(',')} (x,y,w,h), ${ui.touch ? 'touch' : 'no touch'}${ui.gamepad ? ', gamepad' : ''}${ui.orientation ? `, ${ui.orientation}` : ''}.`];
    const overlaps = list(ui.overlaps).filter((o) => !isRobloxUi(o.path));
    if (overlaps.length) {
      // per Roblox zone: what is really drawn there (the deepest elements), buttons first; big backgrounds counted apart
      const zones = new Map();
      for (const o of overlaps) {
        if (!zones.has(o.zone)) zones.set(o.zone, []);
        zones.get(o.zone).push(o);
      }
      lines.push("Game UI over Roblox's own buttons:");
      for (const [zone, items] of zones) {
        const backgrounds = items.filter((o) => o.full_screen);
        const rest = items.filter((o) => !o.full_screen);
        const leaves = rest.filter((o) => !rest.some((x) => x !== o && x.path.startsWith(o.path + '.')));
        leaves.sort((a, b) => (b.button ? 1 : 0) - (a.button ? 1 : 0) || b.overlap_px[0] * b.overlap_px[1] - a.overlap_px[0] * a.overlap_px[1]);
        const shown = leaves.slice(0, 6).map((o) => `${shortPath(o.path)}${o.button ? ' (button)' : ''} by ${o.overlap_px.join('×')} px`);
        lines.push(`  ${zone}: ${shown.join('; ') || 'only full-screen backgrounds'}${leaves.length > 6 ? `; +${leaves.length - 6} more` : ''}${backgrounds.length ? ` (also ${backgrounds.length} full-screen background/overlay layer(s))` : ''}`);
      }
    } else lines.push("No game UI overlaps Roblox's top bar" + (ui.touch ? ' or touch controls.' : '.'));
    const off = list(ui.offscreen).filter((o) => !isRobloxUi(o.path));
    if (off.length) {
      lines.push(`Partly off screen (${off.length}):`);
      for (const o of off.slice(0, 8)) lines.push(`  ${shortPath(o.path)} at ${o.rect.join(',')}`);
    }
    const unsafe = list(ui.outside_safe_area).filter((o) => !isRobloxUi(o.path));
    if (unsafe.length) {
      lines.push(`Under the notch / rounded corners / home bar (outside the safe area) (${unsafe.length}):`);
      for (const o of unsafe.slice(0, 8)) lines.push(`  ${shortPath(o.path)} at ${o.rect.join(',')}`);
    }
    return lines;
  }

  // ---- perf ------------------------------------------------------------------------------------------------------
  function perfText(r, label) {
    const f = r.frames || {};
    const s = r.stats || {};
    const lines = [`Performance of ${label} over ${r.seconds} s:`];
    lines.push(`Frames: ${f.fps ?? '?'} fps, average ${f.avg_ms ?? '?'} ms, 95% under ${f.p95_ms ?? '?'} ms, worst ${f.worst_ms ?? '?'} ms, ${f.over_33ms ?? 0} frame(s) slower than 33 ms.`);
    if (r.role === 'client' && f.fps && f.fps < 20 && (s.RenderCPUFrameTime ?? 99) < 10 && (s.HeartbeatTime ?? 99) < 10)
      lines.push('Note: the frame rate is capped, not slow: Studio draws a window that is not in front at about 15 fps. The render and script times below show the real cost; for true FPS, bring Studio to the front while measuring.');
    const ms = (k) => (s[k] != null ? `${s[k]} ms` : '?');
    if (r.role === 'client') lines.push(`Render: CPU ${ms('RenderCPUFrameTime')}, GPU ${ms('RenderGPUFrameTime')}, ${s.SceneDrawcallCount ?? '?'} draw calls (+${s.ShadowsDrawcallCount ?? 0} shadow, ${s.UI2DDrawcallCount ?? 0} UI), ${s.SceneTriangleCount ?? '?'} triangles.`);
    lines.push(`Simulation: heartbeat ${ms('HeartbeatTime')}, physics step ${ms('PhysicsStepTime')}, physics ${r.physics_fps} fps, ${s.PrimitivesCount ?? '?'} parts (${s.MovingPrimitivesCount ?? '?'} moving), ${s.ContactsCount ?? '?'} contacts.`);
    if (s.DataReceiveKbps != null) lines.push(`Network: receive ${s.DataReceiveKbps} kB/s, send ${s.DataSendKbps} kB/s.`);
    const mem = r.memory || {};
    const tags = Object.entries(mem.by_tag || {}).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => `${k} ${v}`);
    lines.push(`Memory: ${mem.total_mb} MB (${mem.grew_mb >= 0 ? '+' : ''}${mem.grew_mb} MB during the sample). Largest: ${tags.join(', ')} (MB).`);
    const w = r.workspace || {};
    lines.push(`Workspace: ${w.instances ?? '?'} instances, ${w.parts} parts; most common: ${Object.entries(w.top_classes || {}).map(([k, v]) => `${k} ${v}`).join(', ')}. Enabled scripts: ${r.enabled_scripts}.`);
    if (r.profile && list(r.profile.functions).length) {
      lines.push(`Slowest script functions (script profiler${r.profile.session_ms ? `, ${r.profile.session_ms} ms profiled` : ''}):`);
      for (const p of r.profile.functions.slice(0, 15)) lines.push(`  ${p.ms} ms  ${p.name}  (${p.source}${p.line ? `:${p.line}` : ''})`);
    } else if (r.profile) lines.push('Script profiler: no script time recorded (the scripts were idle).');
    else if (r.profile_error) lines.push(`Script profiler: ${r.profile_error}`);
    return lines.join('\n');
  }

  // ---- checkpoints -----------------------------------------------------------------------------------------------
  const CHECKPOINT_DIR = path.join(HOME_DIR, 'checkpoints');

  async function checkpointList(all) {
    let dirs = [];
    if (all) {
      for (const place of fs.existsSync(CHECKPOINT_DIR) ? fs.readdirSync(CHECKPOINT_DIR) : []) dirs.push(place);
    } else {
      dirs = [(await cmd('roblox', 'place_key', {})).key];
    }
    const out = [];
    for (const place of dirs) {
      const pdir = path.join(CHECKPOINT_DIR, place);
      if (!fs.existsSync(pdir)) continue;
      for (const id of fs.readdirSync(pdir)) {
        const mf = path.join(pdir, id, 'manifest.json');
        if (!fs.existsSync(mf)) continue;
        try {
          const m = JSON.parse(fs.readFileSync(mf, 'utf8'));
          out.push({ id: `${place}/${id}`, name: m.name, note: m.note, created: m.created, scope: m.scope, bytes: m.bytes, entries: list(m.entries) });
        } catch {}
      }
    }
    return out.sort((a, b) => b.id.split('/')[1].localeCompare(a.id.split('/')[1]));
  }

  async function findCheckpoint(id) {
    if (id && /\//.test(id)) return id;
    const all = await checkpointList(false);
    if (!all.length) fail('This place has no checkpoints yet.');
    if (!id || id === 'latest') return all[0].id;
    const want = String(id).toLowerCase();
    const hit = all.find((c) => c.id.split('/')[1] === id) || all.find((c) => String(c.name).toLowerCase() === want) || all.find((c) => String(c.name).toLowerCase().includes(want));
    if (!hit) fail(`No checkpoint "${id}". Checkpoints: ${all.slice(0, 15).map((c) => `${c.name} (${c.id})`).join(', ')}`);
    return hit.id;
  }

  // ---- live mesh / image cache -----------------------------------------------------------------------------------
  const CACHE_DIR = path.join(HOME_DIR, 'cache');
  function writeCache(prefix, obj) {
    const text = JSON.stringify(obj);
    const id = `${prefix}-${crypto.createHash('sha1').update(text).digest('hex').slice(0, 24)}`;
    const file = path.join(CACHE_DIR, `${id}.json`);
    try {
      if (!fs.existsSync(file)) {
        fs.mkdirSync(CACHE_DIR, { recursive: true });
        fs.writeFileSync(file, text);
      } else fs.utimesSync(file, new Date(), new Date());
    } catch (e) {
      log(`could not cache ${id}: ${e.message}`);
      return null;
    }
    return id;
  }
  let pruned = false;
  function pruneCache() {
    if (pruned) return;
    pruned = true;
    try {
      const old = Date.now() - 120 * 24 * 3600 * 1000;
      for (const f of fs.readdirSync(CACHE_DIR)) {
        const p = path.join(CACHE_DIR, f);
        if (fs.statSync(p).mtimeMs < old) fs.rmSync(p, { force: true });
      }
    } catch {}
  }
  // Blender export -> cache ids on each mesh and its texture
  function cacheMeshes(exp) {
    pruneCache();
    const textureCache = {};
    for (const [name, tex] of Object.entries(exp.textures || {})) {
      const id = writeCache('tex', tex);
      if (id) textureCache[name] = id;
    }
    for (const m of list(exp.meshes)) {
      const id = writeCache('mesh', m);
      if (id) m.cache_id = id;
    }
    return textureCache;
  }
  // Figma export -> cache ids on every image
  function cacheImages(frames) {
    pruneCache();
    const walk = (n) => {
      if (n.image && n.image.rgba_b64) {
        const id = writeCache('img', { width: n.image.width, height: n.image.height, rgba_b64: n.image.rgba_b64 });
        if (id) n.image.cache_id = id;
      }
      for (const c of list(n.children)) walk(c);
    };
    for (const f of list(frames)) walk(f);
  }

  // ---- Roblox UI -> Figma ----------------------------------------------------------------------------------------
  const hex = (c) => (c ? '#' + [c[0], c[1], c[2]].map((v) => Math.max(0, Math.min(255, v)).toString(16).padStart(2, '0')).join('') + Math.round(Math.max(0, Math.min(1, c[3] == null ? 1 : c[3])) * 255).toString(16).padStart(2, '0') : null);
  const WEIGHTS = { Thin: 'Thin', ExtraLight: 'Extra Light', Light: 'Light', Regular: 'Regular', Medium: 'Medium', SemiBold: 'Semi Bold', Bold: 'Bold', ExtraBold: 'Extra Bold', Heavy: 'Black' };
  const FAMILIES = { GothamSSm: 'Gotham', BuilderSans: 'Builder Sans', SourceSansPro: 'Source Sans Pro', FredokaOne: 'Fredoka One', LuckiestGuy: 'Luckiest Guy', Montserrat: 'Montserrat', Roboto: 'Roboto', Inter: 'Inter', Arial: 'Arial', Nunito: 'Nunito', Ubuntu: 'Ubuntu', Oswald: 'Oswald', Merriweather: 'Merriweather', PressStart2P: 'Press Start 2P', Bangers: 'Bangers', Michroma: 'Michroma', Arimo: 'Arimo', Jura: 'Jura', TitilliumWeb: 'Titillium Web', Kalam: 'Kalam', AmaticSC: 'Amatic SC' };

  function uiToFigma(n, px = 0, py = 0, stats = { nodes: 0, images: 0 }) {
    stats.nodes++;
    const x = (n.x || 0) - px;
    const y = (n.y || 0) - py;
    const base = { name: n.name, x: Math.round(x), y: Math.round(y), width: Math.max(1, Math.round(n.w || 1)), height: Math.max(1, Math.round(n.h || 1)), data: n.path };
    if (n.visible === false) base.visible = false;
    if (n.rotation) base.rotation = n.rotation;
    const kids = list(n.children).map((c) => uiToFigma(c, n.x || 0, n.y || 0, stats));
    const text = n.text
      ? {
          type: 'TEXT',
          name: n.text.value ? `${n.name}` : n.name,
          text: n.text.value || '',
          fontSize: Math.max(1, Math.round(n.text.size || 14)),
          fontFamily: FAMILIES[n.text.family] || n.text.family || 'Inter',
          fontStyle: (n.text.italic ? (WEIGHTS[n.text.weight] || 'Regular') + ' Italic' : WEIGHTS[n.text.weight] || 'Regular').replace('Regular Italic', 'Italic'),
          textColor: hex(n.text.color),
          align: n.text.x_align === 'Center' ? 'CENTER' : n.text.x_align === 'Right' ? 'RIGHT' : 'LEFT',
          verticalAlign: n.text.y_align === 'Top' ? 'TOP' : n.text.y_align === 'Bottom' ? 'BOTTOM' : 'CENTER',
          width: base.width,
          height: base.height,
          fixedSize: true,
        }
      : null;
    const frame = { ...base, type: 'FRAME', clips: !!n.clips, children: [] };
    if (n.bg && n.bg[3] > 0.01 && n.class !== 'ScreenGui') frame.fill = hex(n.bg);
    if (n.gradient) frame.gradient = { rotation: n.gradient.rotation, stops: n.gradient.stops.map((s) => ({ t: s.t, color: hex([s.color[0], s.color[1], s.color[2], n.bg ? n.bg[3] : 1]) })) };
    if (n.radius) frame.radius = n.radius;
    if (n.stroke && n.stroke.color[3] > 0.01) {
      frame.stroke = hex(n.stroke.color).slice(0, 7);
      frame.strokeWeight = n.stroke.thickness || 1;
    }
    if (n.image && n.image.pixels) {
      try {
        const p = n.image.pixels;
        frame.image = encodePng(p.width, p.height, Buffer.from(p.rgba_b64, 'base64')).toString('base64');
        frame.imageScale = n.image.scale_type === 'Fit' ? 'FIT' : n.image.scale_type === 'Tile' ? 'TILE' : 'FILL';
        stats.images++;
      } catch {}
    } else if (n.image && n.image.id) {
      frame.name = `${n.name} (${n.image.id})`;
      if (!frame.fill) frame.fill = '#8080803a';
    }
    if (text && !kids.length && !frame.fill && !frame.image && !frame.stroke && !frame.gradient) return { ...text, name: n.name, x: base.x, y: base.y, data: n.path, visible: base.visible };
    if (text) frame.children.push({ ...text, x: 0, y: 0 });
    frame.children.push(...kids);
    return frame;
  }

  // ---- tools -----------------------------------------------------------------------------------------------------
  const tools = [
    {
      name: 'roblox_play',
      description:
        'Playtest the game in Studio. play = solo test with your character (server + client, like the Play button); run = server only, no character; multiplayer = a local server with 1-8 players (each in its own window); stop = end the test and go back to editing; add_players = more players in a running multiplayer test; status; pause = pause/resume a "run". While a test runs, roblox_run_luau, roblox_get_tree, roblox_inspect, roblox_search and roblox_console take target "server", "client" or a player name, and roblox_play_screenshot / roblox_ui_click / roblox_device / roblox_playtest work with the players. Starting warns about unpublished Blender meshes / Figma images (the bridge rebuilds cached ones inside the test).',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['play', 'run', 'multiplayer', 'stop', 'add_players', 'status', 'pause'] },
          players: { type: 'number', description: 'multiplayer: number of players (1-8, default 2). add_players: how many to add.' },
        },
        required: ['action'],
      },
      run: async (a) => {
        const action = a.action;
        if (action === 'pause') {
          const r = await cmd('roblox', 'play', { action: 'pause' });
          return `Studio is now ${r.mode}${r.note ? ` (${r.note})` : ''}.`;
        }
        if (action === 'status') {
          let st = await cmd('roblox', 'playtest_status', {});
          const ag = await agents();
          // "running" with nothing connected: a stale record (e.g. stopped with Studio's Stop button)
          if (st.session_running && !ag.some((x) => x.name === 'roblox-server')) {
            const why = await clearStuckPlaytest({ reason: 'session' });
            if (!why) st = { ...(await cmd('roblox', 'playtest_status', {})), stale_cleared: true };
          }
          const lines = [st.edit_mode ? 'Studio is in edit mode (no playtest running).' : 'A playtest is running.'];
          if (st.stale_cleared) lines.push('(Cleared a playtest record that had ended without telling the bridge.)');
          if (ag.length) lines.push(`Connected: ${ag.map((x) => (x.name === 'roblox-server' ? 'server' : `client ${x.player || x.name.slice(14)}`)).join(', ')}.`);
          if (st.session) lines.push(`Last test started by the bridge: ${st.session.mode}${st.session.done ? `, ended (${st.session.result})` : ', running'}.`);
          return lines.join('\n');
        }
        if (action === 'add_players') {
          const r = await cmd(await resolveTarget('server'), 'add_players', { count: a.players || 1 });
          const before = (await agents()).filter((x) => x.name.startsWith('roblox-client-')).length;
          const ag = await waitAgents({ clients: before + r.added, timeoutMs: 90000 });
          return `Added ${r.added} player(s). Players now: ${ag.filter((x) => x.name.startsWith('roblox-client-')).map((x) => x.player || x.name).join(', ')}.`;
        }
        if (action === 'stop') {
          const ag = await agents();
          let how = 'editor';
          if (ag.some((x) => x.name === 'roblox-server')) {
            try {
              await cmd('roblox-server', 'end_test', {}, 15000);
              how = 'server';
            } catch {}
          }
          if (how === 'editor') await cmd('roblox', 'playtest_stop', {});
          let back = false;
          for (let i = 0; i < 40 && !back; i++) {
            await sleep(500);
            const st = await cmd('roblox', 'playtest_status', {}).catch(() => null);
            back = !!(st && st.edit_mode);
          }
          await bye(ag.map((x) => x.name));
          views.clear();
          return back ? 'Stopped the playtest; Studio is back in edit mode.' : 'Asked the playtest to stop, but Studio has not reported edit mode yet.';
        }
        const mode = action === 'multiplayer' ? 'multiplayer' : action === 'run' ? 'run' : 'play';
        const players = mode === 'multiplayer' ? Math.max(1, Math.min(8, a.players || 2)) : 1;
        // agents left over from an earlier test (they count as connected for a few seconds after it ended)
        const before = await cmd('roblox', 'playtest_status', {}).catch(() => null);
        if (before && before.edit_mode && !before.session_running) {
          await bye((await agents()).map((x) => x.name));
          views.clear();
        }
        let r = await cmd('roblox', 'playtest_start', { mode, players }, 60000);
        let cleared = false;
        if (r.already) {
          const why = await clearStuckPlaytest(r);
          if (why) return why;
          cleared = true;
          r = await cmd('roblox', 'playtest_start', { mode, players }, 60000);
          if (r.already) return 'Studio still reports a playtest as running. Press Stop (Shift+F5) in Studio, or reopen the place, then try again.';
        }
        const ag = await waitAgents({ server: true, clients: mode === 'run' ? 0 : players, timeoutMs: mode === 'multiplayer' ? 150000 : 75000 });
        const clients = ag.filter((x) => x.name.startsWith('roblox-client-'));
        const lines = [`Started a ${mode === 'multiplayer' ? `${players}-player multiplayer` : mode} playtest.`];
        if (cleared) lines.push('(Studio had a stuck "playtest running" record from an earlier test; the bridge cleared it.)');
        lines.push(
          ag.length
            ? `Connected: ${ag.some((x) => x.name === 'roblox-server') ? 'server' : '(no server yet)'}${clients.length ? `, players ${clients.map((x) => x.player || x.name.slice(14)).join(', ')}` : ''}. Use target "server", "client" or a player name with the other tools.`
            : 'The playtest agents have not connected yet (Studio may still be loading): check with action "status".'
        );
        if (mode !== 'run' && clients.length < players) lines.push(`Only ${clients.length} of ${players} player(s) connected so far.`);
        if (r.warning) lines.push(`Note: ${r.warning}`);
        return lines.join('\n');
      },
    },
    {
      name: 'roblox_device',
      description:
        "Studio's device emulator (set in Studio's device bar in the background): test as a phone, tablet, desktop or console player with real emulation (touch controls, notches/safe areas, Roblox's mobile top bar, gamepad/10-foot UI). device: phone (iPhone 14, 844×390), tablet (iPad), desktop (Studio's own size), console (Xbox One), ps5, vr, a name from Studio's list (e.g. \"iPhone 16 Pro\", \"Samsung Galaxy S22\", \"HD 720\"), a size like \"844x390\", or \"list\" to see them all. orientation (during a playtest): portrait or landscape. Works in edit mode and during playtests.",
      inputSchema: {
        type: 'object',
        properties: {
          device: { type: 'string' },
          orientation: { type: 'string', enum: ['portrait', 'landscape', 'landscape_left', 'landscape_right', 'game'] },
          player: { type: 'string', description: 'Which playtest player (default: the first).' },
        },
      },
      run: async (a) => {
        if (!a.device && !a.orientation) fail('Give device and/or orientation.');
        const ag = await agents();
        const client = ag.some((x) => x.name.startsWith('roblox-client-')) ? await resolveTarget(a.player || 'client', { client: true }) : null;
        if (a.device && /^list$/i.test(a.device)) {
          const hint = await windowHintFor(client);
          const original = (await view.deviceBar(hint)).selected;
          const out = [];
          for (const type of ['phone', 'desktop', 'console']) {
            const bar = await view.selectType(hint, type);
            const { popup, items } = await view.readDeviceList(hint, bar);
            const w = await view.locate(hint);
            if (w.popups.length) await view.key(popup.hwnd, 0x1b).catch(() => {});
            await sleep(200);
            out.push(`${type === 'phone' ? 'phone & tablet' : type}: ${items.filter((i) => i.name).map((i) => (i.size ? `${i.name} (${i.size[0]}×${i.size[1]})` : i.name)).join(', ')}`);
          }
          await view.selectType(hint, original).catch(() => {});
          return out.join('\n');
        }
        const notes = await setDeviceAndOrientation(a, client);
        const st = await deviceState(client);
        if (st) notes.push(`Player ${client.slice(14)}: ${st}.`);
        else notes.push('(No playtest running: the emulation applies to the editor view and to the next playtest.)');
        return notes.join('\n');
      },
    },
    {
      name: 'roblox_play_screenshot',
      description:
        "Screenshot of a running playtest exactly as the player sees it (only the game screen, cropped from Studio in the background; no window has to be in front). Optionally switch device first (phone/tablet/desktop/console or a device name, plus orientation): e.g. device \"iPhone 14\" + orientation \"portrait\" = a 390×844 phone with the real character and HUD. Also reports UI that overlaps Roblox's own buttons (top bar, touch jump/thumbstick), sits under a notch, or is off screen.",
      inputSchema: {
        type: 'object',
        properties: {
          player: { type: 'string', description: 'Which player (default: the first).' },
          device: { type: 'string', description: 'Optional device to switch to first (see roblox_device).' },
          orientation: { type: 'string', enum: ['portrait', 'landscape', 'landscape_left', 'landscape_right', 'game'] },
          frame: { type: 'boolean', description: 'Include the emulated phone frame around the screen (default false).' },
          ui_check: { type: 'boolean', description: 'Check the HUD layout (default true).' },
          max_width: { type: 'number', description: 'Max image width (default 1400).' },
        },
      },
      run: async (a) => {
        const client = await resolveTarget(a.player || 'client', { client: true });
        const notes = await setDeviceAndOrientation(a, client);
        if (a.device || a.orientation) await sleep(700);
        const { shot, m, note } = await shotOf(client, { frame: !!a.frame, maxWidth: a.max_width || 1400 });
        const lines = [...notes, `${targetLabel(client)}: game screen ${m.screen.join('×')} px, shown at ${m.box[2]}×${m.box[3]} in Studio; image ${shot.w}×${shot.h}.`];
        if (note) lines.push(note);
        if (a.ui_check !== false) lines.push(...uiSummary(await cmd(client, 'ui_layout', { limit: 40 }, 30000).catch(() => null)));
        return [{ type: 'image', data: shot.png.toString('base64'), mimeType: 'image/png' }, { type: 'text', text: lines.join('\n') }];
      },
    },
    {
      name: 'roblox_ui_click',
      description:
        "Click or tap the game's UI in a running playtest like a player: a button by its text or name (e.g. \"Play\", \"Shop\"), a path, or x/y in screen pixels (as roblox_ui_check reports them). The click goes to Studio's game view in the background (the real mouse is not used) and fires the game's real input events (Activated, MouseButton1Click, InputBegan).",
      inputSchema: {
        type: 'object',
        properties: {
          player: { type: 'string', description: 'Which player (default: the first).' },
          text: { type: 'string', description: "Button text or name (case-insensitive, partial match; buttons win over labels)." },
          path: { type: 'string', description: 'Path, e.g. "Players.Player1.PlayerGui.HUD.ShopButton".' },
          x: { type: 'number' },
          y: { type: 'number' },
          button: { type: 'string', enum: ['left', 'right'] },
          double: { type: 'boolean' },
          exact: { type: 'boolean', description: 'Click the exact middle even when other UI covers it (default: a free part of the button, and the covering UI is reported).' },
        },
      },
      run: async (a) => {
        const client = await resolveTarget(a.player || 'client', { client: true });
        const t = await clickUi(client, a);
        const lines = [`Clicked ${t.path ? `${shortPath(t.path)} [${t.class}]` : 'the screen'} at ${Math.round(t.x)},${Math.round(t.y)} (screen px) for ${targetLabel(client)}.`];
        if (t.via) lines.push(`The tap went to ${shortPath(t.via)}, an invisible button laid over it (its hit area).`);
        if (t.covered_by) {
          const share = Math.round((t.free_share || 0) * 100);
          const word = (p) => String(p).split('.').pop().split(/\s+/)[0].toLowerCase();
          const own = word(t.covered_by) === word(t.path);
          lines.push(
            `UI problem: ${100 - share}% of this button (its ${t.covered_where || 'middle'} part) is covered by ${shortPath(t.covered_by)}${own ? ' (looks like its own hit area, shifted off it)' : ''}, so a player tapping there hits that instead.${share ? '' : ' No part of it can be tapped.'}`
          );
        }
        return lines.join('\n');
      },
    },
    {
      name: 'roblox_ui_check',
      description:
        "Check a player's HUD layout in a running playtest (or StarterGui in the editor): every visible UI element's position in screen pixels, UI overlapping Roblox's own buttons (top bar; touch jump button and thumbstick on touch devices), UI under a notch / outside the safe area, and UI off screen. assume_touch checks against touch controls even on desktop.",
      inputSchema: {
        type: 'object',
        properties: {
          player: { type: 'string', description: 'Player (default: the first; "edit" = StarterGui in the editor).' },
          assume_touch: { type: 'boolean' },
          limit: { type: 'number', description: 'Max elements listed (default 80).' },
        },
      },
      run: async (a) => {
        const ag = await agents();
        const target = a.player === 'edit' || !ag.some((x) => x.name.startsWith('roblox-client-')) ? 'roblox' : await resolveTarget(a.player || 'client', { client: true });
        const ui = await cmd(target, 'ui_layout', { assume_touch: !!a.assume_touch, limit: a.limit || 80 }, 30000);
        const lines = [`UI of ${targetLabel(target)}:`, ...uiSummary(ui), 'Elements (x,y,w,h):'];
        for (const e of list(ui.elements)) lines.push(`  ${e.rect.join(',')}  ${shortPath(e.path)} [${e.class}]${e.text ? ` "${e.text}"` : ''}`);
        return lines.join('\n');
      },
    },
    {
      name: 'roblox_playtest',
      description:
        'Automated playtest: run a list of steps in order and get a pass/fail report (with screenshots you ask for). Each step is one object: {start:"play"|"multiplayer", players} · {device:"phone", orientation} · {wait:seconds} · {walk_to:"Workspace.Coin" or [x,y,z], player, timeout} (walks with pathfinding) · {teleport:path or [x,y,z], player} · {click:"Shop", player} (or click:{path} / click:{x,y}) · {luau:"code", target} · {expect:"Luau expression or code that returns true", target, message} · {screenshot:true, player, label} · {ui_check:true, player} · {stop:true}. Players are "client", "server" or a player name. Use it to test progression: e.g. walk to a coin, expect leaderstats.Coins to go up, click the shop, screenshot.',
      inputSchema: {
        type: 'object',
        properties: {
          steps: { type: 'array', items: { type: 'object' } },
          stop_on_failure: { type: 'boolean', description: 'Stop at the first failed step (default true).' },
          keep_running: { type: 'boolean', description: 'Leave the playtest running at the end (default: it is stopped if this run started it).' },
        },
        required: ['steps'],
      },
      run: async (a) => {
        const steps = list(a.steps);
        if (!steps.length) fail('Give at least one step.');
        const report = [];
        const images = [];
        let startedHere = false;
        let failed = 0;
        const playTool = tools.find((t) => t.name === 'roblox_play');
        for (let i = 0; i < steps.length; i++) {
          const s = steps[i] || {};
          const label = `${i + 1}.`;
          const t0 = Date.now();
          try {
            let note = '';
            if (s.start) {
              note = await playTool.run({ action: s.start === true ? 'play' : s.start, players: s.players });
              startedHere = true;
            } else if (s.stop) {
              note = await playTool.run({ action: 'stop' });
            } else if (s.wait != null) {
              await sleep(Math.max(0, Math.min(120, Number(s.wait))) * 1000);
              note = `waited ${s.wait} s`;
            } else if (s.device || s.orientation) {
              const client = await resolveTarget(s.player || 'client', { client: true });
              note = (await setDeviceAndOrientation(s, client)).join('; ');
            } else if (s.walk_to || s.teleport) {
              const client = await resolveTarget(s.player || 'client', { client: true });
              const dest = s.walk_to || s.teleport;
              const args = Array.isArray(dest) ? { position: dest } : { path: dest };
              const r = await cmd(client, 'move_to', { ...args, teleport: !!s.teleport, timeout: s.timeout, tolerance: s.tolerance }, ((s.timeout || 20) + 20) * 1000);
              if (!r.reached) throw new Error(`did not get there: ${r.distance} studs away after ${r.seconds} s${r.alive === false ? ' (the character died)' : ''}`);
              note = `${s.teleport ? 'teleported' : 'walked'} to ${Array.isArray(dest) ? dest.join(',') : dest} in ${r.seconds} s`;
            } else if (s.click) {
              const client = await resolveTarget(s.player || 'client', { client: true });
              const what = typeof s.click === 'string' ? { text: s.click } : s.click;
              const t = await clickUi(client, what);
              note = `clicked ${t.path ? shortPath(t.path) : `${t.x},${t.y}`}${t.via ? ` (via its hit area ${shortPath(t.via)})` : ''}${t.covered_by ? ` (UI problem: ${100 - Math.round((t.free_share || 0) * 100)}% of it, the ${t.covered_where || 'middle'} part, is covered by ${shortPath(t.covered_by)})` : ''}`;
            } else if (s.luau || s.expect) {
              const target = await resolveTarget(s.target || (s.expect ? 'server' : 'edit'));
              let code = String(s.luau || s.expect);
              if (s.expect && !/\breturn\b/.test(code)) code = `return (${code})`;
              const r = await cmd(target, 'run_luau', { code }, (s.timeout || 30) * 1000);
              if (r.success === false) throw new Error(r.error);
              const ret = list(r.returns).join(', ');
              if (s.expect && list(r.returns)[0] !== 'true') throw new Error(`${s.message || 'expectation failed'} (got ${ret || 'nothing'})`);
              note = s.expect ? `ok${s.message ? `: ${s.message}` : ''}` : `${ret ? `returned ${ret}` : 'ran'}${list(r.output).length ? ` · output: ${r.output.slice(-3).join(' | ')}` : ''}`;
            } else if (s.screenshot) {
              const client = await resolveTarget(s.player || 'client', { client: true });
              const { shot } = await shotOf(client, { maxWidth: s.max_width || 1000 });
              if (images.length < 6) images.push({ type: 'image', data: shot.png.toString('base64'), mimeType: 'image/png' });
              note = `screenshot${s.label ? ` "${s.label}"` : ''} (image ${images.length})`;
            } else if (s.ui_check) {
              const client = await resolveTarget(s.player || 'client', { client: true });
              const ui = await cmd(client, 'ui_layout', { limit: 1 }, 30000);
              const problems = list(ui.overlaps).length + list(ui.offscreen).length + list(ui.outside_safe_area).length;
              note = uiSummary(ui).join(' ');
              if (problems && s.fail_on_problems) throw new Error(note);
            } else throw new Error(`unknown step: ${JSON.stringify(s).slice(0, 120)}`);
            report.push(`✓ ${label} ${note} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
          } catch (e) {
            failed++;
            report.push(`✗ ${label} ${JSON.stringify(s).slice(0, 100)} — ${e.message}`);
            if (a.stop_on_failure !== false) {
              report.push(`Stopped after step ${i + 1}.`);
              break;
            }
          }
        }
        if (startedHere && !a.keep_running && !steps.some((s) => s && s.stop)) {
          await playTool.run({ action: 'stop' }).catch(() => {});
          report.push('(Stopped the playtest this run started.)');
        }
        report.unshift(failed ? `FAILED: ${failed} step(s) failed.` : `PASSED: all ${steps.length} step(s).`);
        return [{ type: 'text', text: report.join('\n') }, ...images];
      },
    },
    {
      name: 'roblox_perf',
      description:
        'Measure performance for a few seconds: FPS and frame times (average, 95th percentile, worst, frames over 33 ms), render CPU/GPU time, draw calls and triangles (client), heartbeat and physics time, memory by category and growth, part/instance/script counts, network. profile: true adds the script profiler\'s slowest functions. Target "client" during a playtest for what players get; "server" for server scripts; "edit" for the editor.',
      inputSchema: {
        type: 'object',
        properties: {
          target: { type: 'string', description: TARGET_DESCRIPTION },
          seconds: { type: 'number', description: '1-30 (default 5).' },
          profile: { type: 'boolean', description: 'Also run the script profiler (default false).' },
        },
      },
      run: async (a) => {
        const target = await resolveTarget(a.target);
        const seconds = Math.max(1, Math.min(30, a.seconds || 5));
        const r = await cmd(target, 'perf_sample', { seconds, profile: !!a.profile }, (seconds + 40) * 1000);
        return perfText(r, targetLabel(target));
      },
    },
    {
      name: 'roblox_checkpoint',
      description:
        'Undo points for the place that survive across many steps: save the whole place (or just some models/scripts/folders) to disk before risky work, list them, and restore the whole place or individual models/scripts later (restoring first saves a backup checkpoint, and is one Ctrl+Z in Studio). Saves Workspace, Lighting, ReplicatedStorage, ServerScriptService, ServerStorage, StarterGui/Pack/Player, SoundService, Teams, Terrain and lighting/workspace settings. Stored in the bridge folder per place.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['save', 'list', 'restore', 'delete'] },
          name: { type: 'string', description: 'save: a label, e.g. "before sync".' },
          note: { type: 'string' },
          paths: { type: 'array', items: { type: 'string' }, description: 'save: only these (e.g. "Workspace.Castle", "ServerScriptService.GameLoop"). restore: only restore these from the checkpoint.' },
          id: { type: 'string', description: 'restore/delete: checkpoint id or name from list ("latest" = newest).' },
          backup: { type: 'boolean', description: 'restore: save a backup checkpoint first (default true).' },
          all_places: { type: 'boolean', description: 'list: every place, not just the open one.' },
        },
        required: ['action'],
      },
      run: async (a) => {
        if (a.action === 'save') {
          const r = await cmd('roblox', 'checkpoint_save', { name: a.name || 'checkpoint', note: a.note, paths: a.paths }, 600000);
          return `Saved checkpoint "${r.name}" (${r.scope === 'place' ? 'whole place' : `${r.entries} item(s)`}, ${(r.bytes / 1048576).toFixed(1)} MB, ${r.seconds} s). id: ${r.id}`;
        }
        if (a.action === 'list') {
          const all = await checkpointList(!!a.all_places);
          if (!all.length) return 'No checkpoints yet.';
          return all
            .slice(0, 60)
            .map((c) => `${c.id}  "${c.name}"  ${new Date(c.created * 1000).toLocaleString()}  ${c.scope === 'place' ? 'whole place' : c.entries.map((e) => e.path || e.container).join(', ')}  ${(c.bytes / 1048576).toFixed(1)} MB${c.note ? `  — ${c.note}` : ''}`)
            .join('\n');
        }
        if (a.action === 'restore') {
          const id = await findCheckpoint(a.id);
          const r = await cmd('roblox', 'checkpoint_restore', { id, paths: a.paths, backup: a.backup !== false }, 600000);
          const lines = [`Restored "${r.name}": ${list(r.restored).join(', ') || 'nothing'}.`];
          if (list(r.missing).length) lines.push(`Not in the checkpoint: ${r.missing.join(', ')}`);
          if (r.backup) lines.push(`Backup of what was there before: ${r.backup}`);
          lines.push('Undo in Studio (Ctrl+Z) also reverses the restore.');
          return lines.join('\n');
        }
        if (a.action === 'delete') {
          const id = await findCheckpoint(a.id);
          const dir = path.resolve(CHECKPOINT_DIR, id);
          if (!dir.startsWith(CHECKPOINT_DIR + path.sep) || id.split('/').length !== 2) fail('Bad checkpoint id.');
          fs.rmSync(dir, { recursive: true, force: true });
          return `Deleted checkpoint ${id}.`;
        }
        fail('action must be save, list, restore or delete');
      },
    },
    {
      name: 'roblox_sync',
      description:
        'Sync script files on disk into Studio (or Studio back to files) without Rojo, reliably: writes through Studio\'s script editor so open script tabs get the new text, then checks Studio really holds it. Uses Rojo\'s conventions (Name.server.luau = Script, Name.client.luau = LocalScript, Name.luau = ModuleScript, folders with init.* = scripts with children) and default.project.json when present (else folders named after services, else src/server|client|shared). Saves a checkpoint first so the sync can be undone with roblox_checkpoint. dry_run shows what would change.',
      inputSchema: {
        type: 'object',
        properties: {
          folder: { type: 'string', description: 'Absolute path of the project folder.' },
          direction: { type: 'string', enum: ['to_studio', 'from_studio'], description: 'Default to_studio.' },
          project: { type: 'string', description: 'Rojo project file (default default.project.json).' },
          delete_missing: { type: 'boolean', description: 'to_studio: delete scripts that were synced from this folder before but whose files are gone (default false).' },
          dry_run: { type: 'boolean' },
          checkpoint: { type: 'boolean', description: 'Save a checkpoint before changing Studio (default true).' },
        },
        required: ['folder'],
      },
      run: async (a) => {
        if (!path.isAbsolute(String(a.folder || ''))) fail('folder must be an absolute path.');
        const root = path.resolve(a.folder);
        // the place check compares this place with the folder from now on
        cmd('roblox', 'place_key', {})
          .then((pk) => pk && pk.key && placeCheck.rememberFolder(pk.key, root, HOME_DIR))
          .catch(() => {});
        if (a.direction === 'from_studio') {
          const { how, mappings } = sync.findMappings(root, a.project);
          const roots = mappings.map((m) => m.robloxPath.join('.'));
          const exp = await cmd('roblox', 'export_scripts', { roots }, 300000);
          const scripts = list(exp.scripts).map((s) => (s.sync_root && path.resolve(s.sync_root) !== root ? { ...s, file: null } : s));
          const r = sync.writeBack(root, mappings, scripts, { dryRun: !!a.dry_run });
          const lines = [`${a.dry_run ? 'Would write' : 'Wrote'} ${r.written.length} file(s) from Studio into ${root} (${how}); ${r.unchanged.length} unchanged.`];
          for (const w of r.written.slice(0, 60)) lines.push(`  ${w}`);
          for (const s of r.skipped.slice(0, 20)) lines.push(`  skipped ${s}`);
          return lines.join('\n');
        }
        const c = sync.collect(root, a.project);
        const lines = [`Folder: ${root} (${c.how}): ${c.mappings.map((m) => `${m.folder} → ${m.roblox}`).join(', ')}`];
        let checkpointId = null;
        if (!a.dry_run && a.checkpoint !== false) {
          const services = [...new Set(c.roots.map((r) => (r.startsWith('StarterPlayer.') ? r.split('.').slice(0, 2).join('.') : r.split('.')[0])))];
          try {
            checkpointId = (await cmd('roblox', 'checkpoint_save', { name: 'before sync', note: root, paths: services }, 600000)).id;
          } catch (e) {
            fail(`Could not save a checkpoint before syncing (${e.message}). Run again with checkpoint: false to sync anyway.`);
          }
        }
        const total = { created: [], updated: [], unchanged: 0, converted: [], folders: [], deleted: [], mismatched: [], skipped: [...c.skipped] };
        const parts = sync.batches(c.items);
        const keepFiles = c.items.filter((i) => i.file).map((i) => i.file);
        for (let i = 0; i < parts.length; i++) {
          const last = i === parts.length - 1;
          const r = await cmd(
            'roblox',
            'sync_scripts',
            { items: parts[i], dry_run: !!a.dry_run, sync_root: root, keep_files: last ? keepFiles : undefined, delete_missing: last && a.delete_missing ? c.roots : [] },
            300000
          );
          for (const k of ['created', 'updated', 'converted', 'folders', 'deleted', 'mismatched', 'skipped']) total[k].push(...list(r[k]));
          total.unchanged += r.unchanged_count || r.unchanged || 0;
        }
        lines.push(
          `${a.dry_run ? 'Dry run: ' : ''}${total.created.length} created, ${total.updated.length} updated, ${total.unchanged} unchanged, ${total.converted.length} changed class, ${total.deleted.length} deleted, ${total.folders.length} folder(s) made.`
        );
        const show = (title, arr) => {
          if (!arr.length) return;
          lines.push(`${title}:`);
          for (const x of arr.slice(0, 40)) lines.push(`  ${x}`);
          if (arr.length > 40) lines.push(`  … ${arr.length - 40} more`);
        };
        show('Created', total.created);
        show('Updated', total.updated);
        show('Changed class', total.converted);
        show('Deleted', total.deleted);
        show('NOT applied (Studio still holds other text)', total.mismatched);
        show('Skipped', total.skipped);
        if (checkpointId) lines.push(`Checkpoint before the sync: ${checkpointId} (undo with roblox_checkpoint restore, or Ctrl+Z in Studio).`);
        return lines.join('\n');
      },
    },
    {
      name: 'roblox_compare_ui',
      description:
        'Compare a Figma design with how its Roblox UI really looks: renders the Figma frame, captures the same UI from Studio (the running playtest as the player sees it, or the editor), lines them up and returns a side-by-side picture (Figma | Roblox | differences in red) with a difference score and where the differences are.',
      inputSchema: {
        type: 'object',
        properties: {
          frame: { type: 'string', description: 'Figma top-level frame name (in the file open in Figma / used last).' },
          url: { type: 'string', description: 'Or a Figma link to the frame.' },
          roblox_path: { type: 'string', description: 'The Roblox UI to compare (default: the import of that frame, found by name).' },
          player: { type: 'string', description: 'Compare in a running playtest as this player (default: the first player if a test runs, else the editor; "edit" = the editor).' },
        },
      },
      run: async (a) => {
        if (!a.frame && !a.url) fail('Give the Figma frame name (frame) or link (url).');
        const fig = await runTool('figma_screenshot', { frame: a.frame, url: a.url, scale: 1 });
        const figImg = Array.isArray(fig) && fig.find((c) => c.type === 'image');
        if (!figImg) fail('Could not render the Figma frame.');
        const figName = String((fig.find((c) => c.type === 'text') || {}).text || a.frame || '').replace(/\s+\d+×\d+$/, '');
        const ag = await agents();
        const target = a.player === 'edit' || !ag.some((x) => x.name.startsWith('roblox-client-')) ? 'roblox' : await resolveTarget(a.player || 'client', { client: true });
        let rpath = a.roblox_path;
        if (!rpath) {
          const found = await cmd(target, 'search', { name: figName, class: 'GuiObject', root: target === 'roblox' ? 'StarterGui' : undefined, limit: 20 });
          const exact = list(found.matches).filter((m) => m.path.split('.').pop() === figName);
          const pick = exact.find((m) => !/^Players\./.test(m.path) || target !== 'roblox') || list(found.matches)[0];
          if (!pick) fail(`No Roblox UI named "${figName}" found in ${targetLabel(target)}. Pass roblox_path.`);
          rpath = pick.path;
        }
        const tgt = await cmd(target, 'gui_target', { path: rpath });
        if (!tgt.visible) fail(`${rpath} is not visible in ${targetLabel(target)} (is its ScreenGui enabled${target === 'roblox' ? ' and StarterGui shown in the editor' : ''}?).`);
        const { shot, region, m } = await shotOf(target, { maxWidth: 0 });
        const game = decodePng(shot.png);
        const k = game.width / region[2];
        const rect = [(tgt.x - tgt.size[0] / 2 - region[0]) * k, (tgt.y - tgt.size[1] / 2 - region[1]) * k, tgt.size[0] * k, tgt.size[1] * k];
        if (rect[0] < -2 || rect[1] < -2 || rect[0] + rect[2] > game.width + 2 || rect[1] + rect[3] > game.height + 2) fail(`${rpath} is partly outside what Studio shows of the game screen (it does not fit in Studio's panel). Pick a smaller device with roblox_device.`);
        const gameCrop = pic.crop(game, ...rect);
        let figma = decodePng(Buffer.from(figImg.data, 'base64'));
        // same size, Figma drawn over the game so see-through parts match
        const W = Math.min(900, gameCrop.width);
        const H = Math.round((gameCrop.height * W) / gameCrop.width);
        const g = pic.resize(gameCrop, W, H);
        figma = pic.resize(figma, W, H);
        const over = Buffer.from(g.rgba);
        for (let i = 0; i < over.length; i += 4) {
          const al = figma.rgba[i + 3] / 255;
          for (let c = 0; c < 3; c++) over[i + c] = Math.round(figma.rgba[i + c] * al + g.rgba[i + c] * (1 - al));
          over[i + 3] = 255;
        }
        const f2 = { width: W, height: H, rgba: over };
        const d = pic.diff(f2, pic.flatten(g));
        const side = pic.sideBySide([f2, pic.flatten(g), d.heat], { height: Math.min(H, 520) });
        const figAspect = (decodePng(Buffer.from(figImg.data, 'base64')).width / decodePng(Buffer.from(figImg.data, 'base64')).height).toFixed(3);
        const lines = [
          `Figma "${figName}" vs ${rpath} in ${targetLabel(target)} (left: Figma, middle: Roblox, right: differences in red).`,
          `Difference: ${d.mean}% average, ${d.changed_pct}% of pixels clearly different.${d.hot.length ? ` Most different: ${d.hot.slice(0, 8).map((h) => `${h.area} ${h.pct}%`).join(', ')}.` : ''}`,
          `Sizes: Figma aspect ${figAspect}, Roblox ${Math.round(tgt.size[0])}×${Math.round(tgt.size[1])} px (aspect ${(tgt.size[0] / tgt.size[1]).toFixed(3)}) on a ${m.screen.join('×')} screen.`,
        ];
        return [{ type: 'image', data: encodePng(side.width, side.height, side.rgba).toString('base64'), mimeType: 'image/png' }, { type: 'text', text: lines.join('\n') }];
      },
    },
    {
      name: 'roblox_place_check',
      description:
        'Check the place open in Studio before you publish it. (1) Older copy: is this an older save than one opened here before (scripts missing, scripts back to an older text, lower place version)? Publishing it would replace newer work. (2) Files: do the scripts match the project folder on disk (missing in Studio, different, other type)? (3) Published-game settings: scripts using EditableImage/EditableMesh need "Allow Mesh / Image APIs" on (the bridge cannot read that setting, so it reminds you), web requests need "Allow HTTP Requests", loadstring needs LoadStringEnabled, and Blender/Figma live previews and Blender animations must be published. Studio runs this by itself when a place opens and shows problems in its Output. accept: true makes the open copy the new reference (after removing scripts on purpose).',
      inputSchema: {
        type: 'object',
        properties: {
          folder: { type: 'string', description: 'Absolute path of the project folder with the script files (default: the folder last used with roblox_sync for this place).' },
          accept: { type: 'boolean', description: 'This copy is the right one: remember it as the reference.' },
        },
      },
      run: async (a) => {
        if (a.folder && !path.isAbsolute(String(a.folder))) fail('folder must be an absolute path.');
        const scan = await cmd('roblox', 'place_scan', {}, 120000);
        const r = placeCheck.analyze(scan, { folder: a.folder || undefined, accept: !!a.accept, home: HOME_DIR });
        const lines = [r.text];
        if (a.accept) lines.push('(This copy is now the reference for later checks.)');
        if (!r.disk && !a.folder) lines.push('(No project folder known for this place: pass folder, or sync it once with roblox_sync, to compare with your files.)');
        return lines.join('\n');
      },
    },
    {
      name: 'roblox_ui_to_figma',
      description:
        'Send Roblox UI to Figma as editable layers (the other direction of figma_to_roblox): a ScreenGui or Frame becomes a Figma frame with one layer per Roblox element (frames, text, images as image fills with their real pixels when Studio can read them, colors, gradients, corners, strokes), positioned as on screen. Layers keep the Roblox path; UI that came from Figma keeps its Figma layer id attribute (FigmaLayerId) in Roblox.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Roblox UI, e.g. "StarterGui.Shop" or "StarterGui.Shop.Window".' },
          target: { type: 'string', description: '"edit" (default) or a playtest player to export the live UI as that player sees it.' },
          url: { type: 'string', description: 'Figma file link to create in (default: the file open in Figma / used last).' },
          include_images: { type: 'boolean', description: 'Copy image pixels (default true).' },
        },
        required: ['path'],
      },
      run: async (a) => {
        const target = await resolveTarget(a.target);
        const exp = await cmd(target, 'export_ui', { path: a.path, include_images: a.include_images !== false }, 180000);
        const stats = { nodes: 0, images: 0 };
        const root = uiToFigma(exp.root, exp.root.x || 0, exp.root.y || 0, stats);
        root.x = 0;
        root.y = 0;
        if (root.type !== 'FRAME') fail('That is not a UI container.');
        const out = await runTool('figma_create', { nodes: [root], url: a.url });
        return `${typeof out === 'string' ? out : JSON.stringify(out)}\nSent ${stats.nodes} Roblox element(s) (${stats.images} with image pixels)${exp.truncated ? ', list cut at the limit' : ''}.`;
      },
    },
  ];

  return { tools, resolveTarget, TARGET_DESCRIPTION, cacheMeshes, cacheImages, agents, view };
}

module.exports = { makePlayTools, DEVICE_PRESETS };
