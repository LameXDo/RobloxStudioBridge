#!/usr/bin/env node
'use strict';
// Roblox Studio Bridge hub: a tiny local message router between AI agents (Claude Code, Codex... over MCP), Roblox Studio, Blender and Figma.
// Clients long-poll GET /poll for work, answer with POST /result, and talk to each other with /cmd and /push.

const http = require('http');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

const path = require('path');

const VERSION = '1.6.0';
// Client names: "roblox", "blender", "figma", "ai", and in a Studio playtest "roblox-server" / "roblox-client-<player>".
const CLIENT_NAME_RE = /^[a-z0-9_-]{1,64}$/i;
const NO_SID = '(none)'; // a client that said goodbye without a session id
// Files the bridge keeps for Studio (checkpoints of a place, cached live meshes/images), under the bridge's folder.
const FILE_AREAS = { checkpoints: 'checkpoints', cache: 'cache' };
const MAX_FILE_CHUNK = 16 * 1024 * 1024;
const DEFAULT_PORT = Number(process.env.ROBLOXSTUDIO_BRIDGE_PORT || process.env.CLAUDE_BRIDGE_PORT) || 38741;
const DEFAULT_GRACE_MS = 40000;
const LAUNCH_WAIT_MS = 120000; // opening Figma from closed takes about 45 s, Blender a few s
const MAX_BODY_BYTES = 512 * 1024 * 1024;
const MAX_QUEUE = 64;
const MAX_FLUSH_BYTES = 6 * 1024 * 1024;
const MAX_WAIT_S = 25;
// Browser-origin callers (the Figma plugin iframe) may only reach the Figma side and send UI layouts to Roblox.
const BROWSER_PUSH_OPS = new Set(['build_ui']);
const BROWSER_CLIENT = 'figma';

// launchers: { name: { launch(reason) -> {ok, reason}, running(), mode(), info() } } for apps the hub can start
// by itself (the hidden Blender). graceMs: how long a client counts as connected after its last poll.
// "area" + a relative path made only of plain names (no "..", no drive letters) -> an absolute path inside filesDir.
function areaPath(filesDir, area, rel) {
  const dir = FILE_AREAS[area];
  if (!dir || !filesDir) return null;
  const parts = String(rel || '').split(/[\\/]+/).filter(Boolean);
  if (!parts.every((p) => /^[\w .()-]{1,100}$/.test(p) && p !== '.' && p !== '..' && !/^\.+$/.test(p))) return null;
  const base = path.join(filesDir, dir);
  const full = path.join(base, ...parts);
  return full === base || full.startsWith(base + path.sep) ? full : null;
}

function createBridge({ port = DEFAULT_PORT, host = '127.0.0.1', log = () => {}, launchers = {}, graceMs = DEFAULT_GRACE_MS, onShutdown = () => {}, filesDir = null, setupRun = null } = {}) {
  const clients = new Map();
  const pending = new Map();
  const startedAt = Date.now();
  let lastPlaceCheck = null; // the newest place check from Studio's plugin (bridge/place-check.js)
  let updateInfo = null; // a newer version on GitHub (bridge/update.js), set by the hub's daily check
  let setupPage = null; // the setup check page (bridge/setup-page.js), made the first time it is opened
  const getSetupPage = () =>
    setupPage || (setupPage = require('./setup-page').createSetupPage({ home: filesDir, log, run: setupRun || undefined, getUpdate: () => updateInfo, version: VERSION }));
  const ONLINE_GRACE_MS = graceMs;

  function client(name) {
    let c = clients.get(name);
    if (!c) {
      c = { lastSeen: 0, info: null, waiter: null, queue: [], sid: null, online: false, priority: 0 };
      clients.set(name, c);
    }
    return c;
  }

  function isOnline(name) {
    const c = clients.get(name);
    return !!c && (!!c.waiter || Date.now() - c.lastSeen < ONLINE_GRACE_MS);
  }

  // Another copy of an app took over (e.g. you opened Blender while the hidden one was running):
  // release the old copy's pending poll so it stops receiving work meant for the new one.
  function releaseWaiter(c) {
    if (!c.waiter) return;
    const w = c.waiter;
    c.waiter = null;
    clearTimeout(w.timer);
    sendJson(w.res, 200, { messages: [], inactive: true });
  }

  // The active copy of an app went away: let a copy waiting on standby poll again right now and take over.
  function wakeStandby(name) {
    const c = clients.get(name);
    if (!c || !c.standby || !c.standby.length || isOnline(name)) return false;
    for (const e of [...c.standby]) e.wake();
    return true;
  }

  function launch(name, reason, opts) {
    const l = launchers[name];
    if (!l) return null;
    const r = l.launch(reason, opts || {});
    if (!r.ok) log(`could not start ${name}: ${r.reason}`);
    return r;
  }

  async function waitOnline(name, ms) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (isOnline(name)) return true;
      const l = launchers[name];
      if (l && !l.running()) {
        // the process died before connecting
        await new Promise((r) => setTimeout(r, 500));
        return isOnline(name);
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    return isOnline(name);
  }

  function flush(name) {
    const c = clients.get(name);
    if (!c || !c.waiter || c.queue.length === 0) return;
    const parts = [];
    let bytes = 0;
    while (c.queue.length && (parts.length === 0 || bytes + c.queue[0].json.length <= MAX_FLUSH_BYTES)) {
      const item = c.queue.shift();
      bytes += item.json.length;
      parts.push(item.json);
    }
    const w = c.waiter;
    c.waiter = null;
    clearTimeout(w.timer);
    c.lastSeen = Date.now();
    sendRaw(w.res, 200, '{"messages":[' + parts.join(',') + ']}');
  }

  function failPending(id, error) {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    clearTimeout(p.timer);
    p.resolve({ ok: false, error });
  }

  function enqueue(target, msg) {
    const c = client(target);
    c.queue.push({ id: msg.id, json: JSON.stringify(msg) });
    while (c.queue.length > MAX_QUEUE) {
      const dropped = c.queue.shift();
      failPending(dropped.id, `${target} has too many queued messages; dropped "${msg.op}"`);
    }
    flush(target);
  }

  function command(target, op, args, from, timeoutMs) {
    const l = launchers[target];
    if (l && l.noteActivity) l.noteActivity();
    return new Promise((resolve) => {
      const id = crypto.randomUUID();
      const started = Date.now();
      const timer = setTimeout(() => {
        pending.delete(id);
        const c = clients.get(target);
        if (c) c.queue = c.queue.filter((q) => q.id !== id);
        log(`cmd ${target}.${op} timed out after ${timeoutMs} ms`);
        resolve({ ok: false, error: `${target} did not answer "${op}" within ${Math.round(timeoutMs / 1000)} s` });
      }, timeoutMs);
      pending.set(id, {
        target,
        timer,
        resolve: (r) => {
          log(`cmd ${from || '?'} -> ${target}.${op} ${r.ok ? 'ok' : 'failed'} (${Date.now() - started} ms)`);
          resolve(r);
        },
      });
      enqueue(target, { id, kind: 'cmd', op, args: args || {}, from: from || null });
    });
  }

  function status() {
    const out = {};
    for (const name of new Set(['ai', 'roblox', 'blender', 'figma', ...clients.keys()])) {
      const c = clients.get(name);
      out[name] = {
        online: isOnline(name),
        last_seen_ms_ago: c && c.lastSeen ? Date.now() - c.lastSeen : null,
        info: c ? c.info : null,
        queued: c ? c.queue.length : 0,
      };
    }
    const background = {};
    for (const [name, l] of Object.entries(launchers)) background[name] = l.info();
    return {
      ok: true,
      app: 'robloxstudio-bridge',
      version: VERSION,
      port,
      uptime_s: Math.round((Date.now() - startedAt) / 1000),
      clients: out,
      background,
      place_check: lastPlaceCheck,
      update: updateInfo,
    };
  }

  // Report connect/disconnect transitions, and start hidden apps when they are wanted.
  const watch = setInterval(() => {
    for (const [name, c] of clients) {
      const on = isOnline(name);
      if (on !== c.online) {
        c.online = on;
        log(`${name} ${on ? 'connected' : 'disconnected'}`);
      }
      if (!on) wakeStandby(name);
    }
    for (const [name, l] of Object.entries(launchers)) {
      if (isOnline(name) || l.running()) continue;
      const c = clients.get(name);
      if (l.mode() === 'always') launch(name, 'always on');
      else if (c && c.queue.length) launch(name, 'work is waiting');
    }
  }, 2000);
  watch.unref();

  async function handle(req, res) {
    const origin = req.headers.origin;
    let restricted = false;
    // the setup page's own buttons (plain forms on http://localhost:PORT/setup)
    const selfForm = origin !== undefined && origin === `http://${String(req.headers.host || '').toLowerCase()}` && req.method === 'POST' && /^\/setup\/[a-z]+$/.test(String(req.url).split('?')[0]);
    if (origin !== undefined && !selfForm) {
      if (origin === 'null' || /^https:\/\/([a-z0-9-]+\.)*figma\.com$/i.test(origin)) restricted = true;
      else {
        log(`rejected request from origin ${origin}`);
        return sendJson(res, 403, { ok: false, error: 'origin not allowed' });
      }
    }
    if (!selfForm) setCors(res, origin);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }
    const hostHeader = String(req.headers.host || '').toLowerCase();
    if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(hostHeader)) {
      return sendJson(res, 403, { ok: false, error: 'bad host header' });
    }

    const url = new URL(req.url, 'http://127.0.0.1');
    const route = `${req.method} ${url.pathname}`;

    if (route === 'GET /' && !origin && /text\/html/.test(String(req.headers.accept || ''))) return sendHtml(res, statusPage(status()));
    if (route === 'GET /setup' && !origin) return sendHtml(res, getSetupPage().page());
    if (selfForm) {
      let fields;
      try {
        fields = Object.fromEntries(new URLSearchParams((await readRaw(req, 64 * 1024)).toString('utf8')));
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e.message });
      }
      const err = getSetupPage().post(url.pathname, fields);
      if (err) return sendHtml(res, `<!DOCTYPE html><meta charset="utf-8"><title>Roblox Studio Bridge</title><body style="font:15px system-ui;margin:40px;background:#16171d;color:#e8e8ee">${escapeHtml(err)}. <a style="color:#7fb2ff" href="/setup">Back to the setup check</a></body>`);
      res.writeHead(303, { Location: '/setup', 'Cache-Control': 'no-store' });
      return res.end();
    }
    if (route === 'GET /status' || route === 'GET /') return sendJson(res, 200, status());

    if (route === 'GET /poll') {
      const name = url.searchParams.get('client') || '';
      const sid = url.searchParams.get('sid') || '';
      if (!CLIENT_NAME_RE.test(name)) return sendJson(res, 400, { ok: false, error: 'bad client name' });
      if (restricted && name !== BROWSER_CLIENT) return sendJson(res, 403, { ok: false, error: 'not allowed' });
      const waitMs = Math.max(0, Math.min(MAX_WAIT_S, Number(url.searchParams.get('wait') || 20))) * 1000;
      const c = client(name);
      // A playtest agent that said goodbye (its test ended) stays gone, even if a last poll arrives late.
      if (c.goneSid && (sid || NO_SID) === c.goneSid) {
        setTimeout(() => sendJson(res, 200, { messages: [], gone: true }), Math.max(1000, waitMs)).unref();
        return;
      }
      // Two copies of the same app (e.g. two Studio windows): only the most recent one receives work.
      if (c.sid && sid && sid !== c.sid) {
        const activeAlive = !!c.waiter || Date.now() - c.lastSeen < ONLINE_GRACE_MS;
        if (activeAlive) {
          // on standby; woken early (wakeStandby) as soon as the active copy goes away
          const entry = { res, timer: null };
          const done = () => {
            clearTimeout(entry.timer);
            c.standby = (c.standby || []).filter((e) => e !== entry);
          };
          entry.timer = setTimeout(() => {
            done();
            sendJson(res, 200, { messages: [], inactive: true });
          }, waitMs);
          entry.wake = () => {
            done();
            sendJson(res, 200, { messages: [] });
          };
          res.on('close', done);
          c.standby = [...(c.standby || []), entry];
          return;
        }
        // the active copy went away: this one takes over and is asked to introduce itself
        c.sid = sid;
        c.info = null;
        c.priority = 0;
        c.helloAsked = false;
      }
      if (!c.sid && sid) c.sid = sid;
      c.lastSeen = Date.now();
      // A client polling without having said hello to THIS bridge (e.g. the bridge restarted): ask it once to
      // say hello again so its name/place shows up. Clients that ignore the flag simply poll again.
      if (!c.info && !c.helloAsked && c.queue.length === 0) {
        c.helloAsked = true;
        return sendJson(res, 200, { messages: [], hello: true });
      }
      if (c.waiter) {
        const old = c.waiter;
        c.waiter = null;
        clearTimeout(old.timer);
        sendJson(old.res, 200, { messages: [] });
      }
      const timer = setTimeout(() => {
        if (c.waiter && c.waiter.res === res) {
          c.waiter = null;
          c.lastSeen = Date.now();
          sendJson(res, 200, { messages: [] });
        }
      }, waitMs);
      c.waiter = { res, timer };
      res.on('close', () => {
        if (c.waiter && c.waiter.res === res) {
          clearTimeout(timer);
          c.waiter = null;
        }
      });
      flush(name);
      return;
    }

    // Files for Studio (checkpoints, cached live meshes/images). Only for Studio's plugin and local tools, never
    // for a browser page (those always send an Origin header).
    if (url.pathname.startsWith('/files/')) {
      if (origin !== undefined) return sendJson(res, 403, { ok: false, error: 'not allowed' });
      const area = url.searchParams.get('area') || '';
      const full = areaPath(filesDir, area, url.searchParams.get('path') || '');
      if (!full) return sendJson(res, 400, { ok: false, error: 'bad area or path' });
      const isRoot = full === path.join(filesDir, FILE_AREAS[area]);
      try {
        if (route === 'GET /files/list') {
          const entries = fs.readdirSync(full, { withFileTypes: true }).map((d) => {
            const st = fs.statSync(path.join(full, d.name));
            return { name: d.name, dir: d.isDirectory(), size: st.size, mtime: st.mtimeMs };
          });
          return sendJson(res, 200, { ok: true, entries });
        }
        if (isRoot) return sendJson(res, 400, { ok: false, error: 'path is required' });
        if (route === 'GET /files/get') {
          const st = fs.statSync(full);
          const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
          const want = Math.max(0, Math.min(MAX_FILE_CHUNK, Number(url.searchParams.get('length')) || MAX_FILE_CHUNK));
          const n = Math.max(0, Math.min(want, st.size - offset));
          const buf = Buffer.alloc(n);
          if (n > 0) {
            const fd = fs.openSync(full, 'r');
            try {
              fs.readSync(fd, buf, 0, n, offset);
            } finally {
              fs.closeSync(fd);
            }
          }
          return sendJson(res, 200, { ok: true, size: st.size, offset, length: n, b64: buf.toString('base64') });
        }
        if (route === 'POST /files/put') {
          const body = await readJson(req);
          const data = Buffer.from(String(body.b64 || ''), 'base64');
          const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
          fs.mkdirSync(path.dirname(full), { recursive: true });
          if (offset === 0) fs.writeFileSync(full, data);
          else {
            const size = fs.statSync(full).size;
            if (size !== offset) return sendJson(res, 409, { ok: false, error: `file has ${size} bytes, not ${offset}` });
            fs.appendFileSync(full, data);
          }
          return sendJson(res, 200, { ok: true, size: offset + data.length });
        }
        if (route === 'POST /files/delete') {
          fs.rmSync(full, { recursive: true, force: true });
          return sendJson(res, 200, { ok: true });
        }
      } catch (e) {
        if (e.code === 'ENOENT') return sendJson(res, 404, { ok: false, error: 'no such file' });
        return sendJson(res, e.status || 500, { ok: false, error: e.message });
      }
      return sendJson(res, 404, { ok: false, error: `no route ${route}` });
    }

    // A client is gone for good (a Studio playtest ended): stop counting it as connected and fail its open commands.
    if (route === 'POST /bye') {
      if (restricted) return sendJson(res, 403, { ok: false, error: 'not allowed' });
      const body = await readJson(req);
      const names = (Array.isArray(body.clients) ? body.clients : [body.client]).map(String).filter((n) => CLIENT_NAME_RE.test(n));
      const gone = [];
      for (const name of names) {
        const c = clients.get(name);
        if (!c || (body.sid && c.sid && body.sid !== c.sid)) continue;
        releaseWaiter(c);
        c.goneSid = c.sid || NO_SID;
        c.lastSeen = 0;
        c.queue = [];
        for (const [id, p] of pending) if (p.target === name) failPending(id, `${name} went away`);
        if (c.online) {
          c.online = false;
          log(`${name} disconnected (said goodbye)`);
        }
        gone.push(name);
      }
      return sendJson(res, 200, { ok: true, gone });
    }

    if (req.method !== 'POST') return sendJson(res, 404, { ok: false, error: `no route ${route}` });

    let body;
    try {
      body = await readJson(req);
    } catch (e) {
      return sendJson(res, e.status || 400, { ok: false, error: e.message });
    }

    if (url.pathname === '/hello') {
      const name = String(body.client || '');
      if (!CLIENT_NAME_RE.test(name)) return sendJson(res, 400, { ok: false, error: 'bad client name' });
      if (restricted && name !== BROWSER_CLIENT) return sendJson(res, 403, { ok: false, error: 'not allowed' });
      const c = client(name);
      const sid = body.sid ? String(body.sid) : '';
      const priority = Number(body.priority) || 0;
      if (c.goneSid) {
        if ((sid || NO_SID) === c.goneSid) return sendJson(res, 200, { ...status(), gone: true });
        c.goneSid = null; // a new copy (the next playtest)
      }
      if (c.sid && sid && sid !== c.sid) {
        const activeAlive = !!c.waiter || Date.now() - c.lastSeen < ONLINE_GRACE_MS;
        // A lower-priority copy (the hidden Blender) never pushes aside an open window; it waits on standby.
        if (activeAlive && priority < (c.priority || 0)) return sendJson(res, 200, { ...status(), standby: true });
        releaseWaiter(c);
        log(`${name}: a new copy took over${c.info && c.info.app ? ` from ${c.info.app}` : ''}`);
      }
      c.info = body.info || null;
      c.priority = priority;
      c.lastSeen = Date.now();
      if (sid) c.sid = sid;
      const l = launchers[name];
      if (l && l.noteHello) l.noteHello(c.info);
      return sendJson(res, 200, status());
    }

    if (url.pathname === '/result') {
      const p = pending.get(body.id);
      if (!p) return sendJson(res, 404, { ok: false, error: 'unknown or expired command id' });
      if (restricted && p.target !== BROWSER_CLIENT) return sendJson(res, 403, { ok: false, error: 'not allowed' });
      pending.delete(body.id);
      clearTimeout(p.timer);
      p.resolve({ ok: body.ok !== false, result: body.result, error: body.error });
      return sendJson(res, 200, { ok: true });
    }

    if (url.pathname === '/cmd') {
      if (restricted) return sendJson(res, 403, { ok: false, error: 'not allowed' });
      const target = String(body.target || '');
      const op = String(body.op || '');
      if (!target || !op) return sendJson(res, 400, { ok: false, error: 'target and op are required' });
      if (!isOnline(target) && wakeStandby(target)) await waitOnline(target, 3000);
      if (!isOnline(target)) {
        const l = launch(target, `${body.from || 'someone'} asked for ${op}`, { url: body.open_url });
        if (!l) return sendJson(res, 200, { ok: false, error: `${target} is not connected`, offline: true });
        if (!l.ok) return sendJson(res, 200, { ok: false, error: `${target} is not open and ${l.reason}`, offline: true });
        if (!(await waitOnline(target, LAUNCH_WAIT_MS))) {
          const problem = launchers[target] && launchers[target].info().problem;
          return sendJson(res, 200, { ok: false, error: `${target} is not open and ${problem || 'the background copy did not start in time'}`, offline: true });
        }
      }
      const timeoutMs = Math.max(1000, Math.min(15 * 60 * 1000, Number(body.timeout_ms) || 60000));
      const run = () => command(target, op, body.args, body.from, timeoutMs);
      // e.g. Figma renders only while it draws: its launcher keeps it drawing (invisibly) for such jobs
      const lt = launchers[target];
      const r = lt && lt.whileDrawing ? await lt.whileDrawing(op, body.args, run) : await run();
      return sendJson(res, 200, r);
    }

    if (url.pathname === '/push') {
      const target = String(body.target || '');
      const op = String(body.op || '');
      if (!target || !op) return sendJson(res, 400, { ok: false, error: 'target and op are required' });
      if (restricted && !(target === 'roblox' && BROWSER_PUSH_OPS.has(op))) {
        return sendJson(res, 403, { ok: false, error: 'not allowed' });
      }
      const online = isOnline(target);
      if (!online) launch(target, `${body.from || 'someone'} sent ${op}`);
      enqueue(target, { id: crypto.randomUUID(), kind: 'push', op, args: body.args || {}, from: body.from || null });
      log(`push ${body.from || '?'} -> ${target}.${op}${online ? '' : ' (queued, target offline)'}`);
      return sendJson(res, 200, { ok: true, delivered: online });
    }

    // Studio's plugin checks the place when it opens (older copy, files on disk, settings). Never from a browser page.
    if (route === 'POST /place/check') {
      if (origin !== undefined) return sendJson(res, 403, { ok: false, error: 'not allowed' });
      const r = require('./place-check').analyze(body, filesDir ? { home: filesDir } : {});
      lastPlaceCheck = {
        place: body.place || null,
        place_id: body.place_id || 0,
        time: Date.now(),
        errors: r.errors,
        warnings: r.warnings,
        problems: r.problems.filter((p) => p.level !== 'info').slice(0, 8),
      };
      if (r.errors || r.warnings) log(`place check ${body.place || '?'}: ${r.errors} problem(s), ${r.warnings} warning(s)`);
      return sendJson(res, 200, { ok: true, problems: r.problems, text: r.text, errors: r.errors, warnings: r.warnings });
    }

    // For the RobloxStudioBridge control script only: never from a browser page (those always send an Origin header).
    if (route === 'POST /control') {
      if (origin !== undefined) return sendJson(res, 403, { ok: false, error: 'not allowed' });
      const name = String(body.name || 'blender');
      const l = launchers[name];
      if (body.action === 'shutdown') {
        log('shutting down (asked by the control script)');
        sendJson(res, 200, { ok: true });
        setTimeout(() => onShutdown(), 50);
        return;
      }
      if (body.action === 'background_stop') {
        if (l && l.running()) {
          l.stop();
          log(`stopped background ${name} (asked by the control script)`);
          return sendJson(res, 200, { ok: true, stopped: true });
        }
        return sendJson(res, 200, { ok: true, stopped: false });
      }
      if (body.action === 'background_start') {
        // url: (Figma) start the plugin in that file even when the plugin already runs in another one
        if (isOnline(name) && !body.url) return sendJson(res, 200, { ok: true, already: true });
        const r = launch(name, body.reason ? String(body.reason) : 'started from the control script', { url: body.url });
        return sendJson(res, 200, r ? { ...r } : { ok: false, reason: `no background mode for ${name}` });
      }
      return sendJson(res, 400, { ok: false, error: 'unknown action' });
    }

    return sendJson(res, 404, { ok: false, error: `no route ${route}` });
  }

  const makeServer = () => {
    const s = http.createServer((req, res) => {
      handle(req, res).catch((e) => {
        log(`error: ${e && e.stack ? e.stack : e}`);
        sendJson(res, 500, { ok: false, error: String(e && e.message ? e.message : e) });
      });
    });
    s.keepAliveTimeout = 65000;
    s.requestTimeout = 0;
    s.headersTimeout = 70000;
    return s;
  };
  const server = makeServer();
  // Figma only allows "http://localhost:PORT" for dev plugins, and "localhost" may resolve to IPv6 first,
  // so on the default loopback host we also answer on [::1] (best effort: skipped where IPv6 is unavailable).
  let server6 = null;

  return {
    server,
    status,
    setUpdate: (info) => {
      updateInfo = info || null;
    },
    listen: () =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          if (host !== '127.0.0.1') return resolve();
          server6 = makeServer();
          server6.once('error', (e) => {
            log(`IPv6 loopback not available (${e.code || e.message}); using 127.0.0.1 only`);
            server6 = null;
            resolve();
          });
          server6.listen({ port: server.address().port, host: '::1', ipv6Only: true }, () => resolve());
        });
      }),
    close: () =>
      new Promise((resolve) => {
        clearInterval(watch);
        for (const c of clients.values()) if (c.waiter) sendJson(c.waiter.res, 200, { messages: [] });
        let pending = server6 ? 2 : 1;
        const done = () => --pending === 0 && resolve();
        server.close(done);
        server.closeAllConnections && server.closeAllConnections();
        if (server6) {
          server6.close(done);
          server6.closeAllConnections && server6.closeAllConnections();
        }
      }),
  };
}

function setCors(res, origin) {
  res.setHeader('Access-Control-Allow-Origin', origin || '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  res.setHeader('Access-Control-Max-Age', '600');
}

function sendRaw(res, code, text) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(text);
}

function sendJson(res, code, obj) {
  sendRaw(res, code, JSON.stringify(obj));
}

function sendHtml(res, html) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    'X-Frame-Options': 'DENY',
    // not "no-referrer": with it, browsers send "Origin: null" with the setup page's forms, and the hub needs its own origin
    'Referrer-Policy': 'same-origin',
  });
  res.end(html);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
}

// The newest place check from Studio (an older copy of the place, scripts missing vs. the files on disk, settings).
function placeCheckHtml(pc) {
  if (!pc || !(pc.errors || pc.warnings)) return '';
  const items = (pc.problems || []).map((p) => `<li class="${p.level === 'error' ? 'bad' : 'warn'}">${escapeHtml(p.text)}</li>`).join('');
  return `<p class="box" style="margin-top:16px">Place check of <b>${escapeHtml(pc.place || 'the open place')}</b> (${new Date(pc.time).toLocaleTimeString()}): ${pc.errors} problem(s), ${pc.warnings} warning(s)<ul>${items}</ul></p>`;
}

// A plain status page for people: open http://localhost:38741 in a browser. Refreshes itself every 3 seconds.
function statusPage(s) {
  const names = { ai: 'AI agent', roblox: 'Roblox Studio', blender: 'Blender', figma: 'Figma' };
  let figmaToken = false;
  try {
    figmaToken = Boolean(process.env.FIGMA_TOKEN || require('./config').loadConfig().figma.token);
  } catch (_) {}
  const rows = ['ai', 'roblox', 'blender', 'figma']
    .map((n) => {
      const c = s.clients[n] || {};
      const bg = s.background && s.background[n];
      let state = c.online ? 'connected' : 'not connected';
      let cls = c.online ? 'on' : 'off';
      let dot = c.online ? '●' : '○';
      let detail = c.info ? Object.entries(c.info).filter(([k]) => k !== 'pid').map(([k, v]) => `${k}: ${v}`).join(' · ') : '';
      const ready = (why) => {
        state = 'ready';
        cls = 'rd';
        dot = '◐';
        detail = why;
      };
      if (!c.online && n === 'blender' && bg && bg.mode !== 'off') {
        if (bg.problem) detail = `background copy problem: ${bg.problem}`;
        else ready('closed to save resources · a hidden Blender starts by itself when needed');
      }
      if (!c.online && n === 'figma') {
        if (bg && bg.mode !== 'off' && !bg.problem) ready(`app closed to save resources · runs hidden in the background (not on your taskbar) with the plugin when needed${figmaToken ? ' · Figma links work too' : ''}`);
        else if (figmaToken) ready(`app closed · Figma links still work${bg && bg.problem ? ` · could not start the plugin: ${bg.problem}` : ''}`);
        else detail = bg && bg.problem ? `could not start the plugin: ${bg.problem}` : 'open the Roblox Studio Bridge plugin in Figma, or run: RobloxStudioBridge figma-token';
      }
      if (!c.online && n === 'ai') detail = 'connects when Claude Code, Codex or another AI uses a bridge tool';
      return `<tr><td class="${cls}">${dot}</td><td>${names[n]}</td><td>${state}</td><td class="d">${escapeHtml(detail)}</td></tr>`;
    })
    .join('') +
    // a running Studio playtest: its server and each player's client
    Object.entries(s.clients)
      .filter(([n, c]) => /^roblox-(server|client-)/.test(n) && c.online)
      .map(([n, c]) => `<tr><td class="on">●</td><td>${n === 'roblox-server' ? 'Playtest server' : `Playtest client${c.info && c.info.player ? ` (${escapeHtml(c.info.player)})` : ''}`}</td><td>connected</td><td class="d">${escapeHtml(n)}</td></tr>`)
      .join('');
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="3"><title>Roblox Studio Bridge</title>
<style>body{font:15px/1.5 system-ui,sans-serif;margin:40px;background:#16171d;color:#e8e8ee}h1{font-size:20px;margin:0 0 4px}
p{color:#9a9cab;margin:0 0 20px}table{border-collapse:collapse}td{padding:8px 14px;border-bottom:1px solid #2a2c36}
.on{color:#3ddc84}.rd{color:#e8b84a}.off{color:#6b6e80}.d{color:#9a9cab;font-size:13px}a{color:#7fb2ff}.box{background:#1e2029;border:1px solid #2a2c36;border-radius:8px;padding:10px 14px;color:#e8e8ee}
.bad{color:#ff6b6b}.warn{color:#e8b84a}ul{margin:6px 0 0;padding-left:20px}</style></head><body>
<h1>Roblox Studio Bridge ${escapeHtml(s.version)}</h1><p>Running on port ${s.port} · up ${Math.round(s.uptime_s / 60)} min</p>
${s.update ? `<p class="box">A new version is out: <b>${escapeHtml(s.update.latest)}</b> (you have ${escapeHtml(s.version)}). <a href="/setup">Update…</a></p>` : ''}<table>${rows}</table>
${placeCheckHtml(s.place_check)}<p style="margin-top:16px">● connected now · ◐ ready: starts or works when needed · ○ needs you</p>
<p><a href="/setup">Setup check: is every part installed? (with Fix buttons) →</a></p></body></html>`;
}

function readRaw(req, max) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > max) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        const err = new Error('request body too large');
        err.status = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (size === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

module.exports = { createBridge, VERSION, DEFAULT_PORT, statusPage };

if (require.main === module) {
  const argv = process.argv.slice(2);
  const arg = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const port = Number(arg('--port')) || Number(process.env.ROBLOXSTUDIO_BRIDGE_PORT || process.env.CLAUDE_BRIDGE_PORT) || DEFAULT_PORT;
  const logFile = arg('--log');
  if (logFile) {
    // keep the log small when the bridge runs all the time
    try {
      if (fs.statSync(logFile).size > 5 * 1024 * 1024) fs.renameSync(logFile, logFile + '.old');
    } catch {}
  }
  const log = (msg) => {
    const line = `${new Date().toISOString()} ${msg}`;
    if (!logFile) return console.log(line);
    try {
      fs.appendFileSync(logFile, line + '\n');
    } catch {}
  };
  // A crash is logged for problem reports (RobloxStudioBridge report / bridge_report) before the hub stops; the MCP
  // server, Studio or Blender start it again.
  const report = require('./report');
  process.on('uncaughtException', (e) => {
    log(`CRASH: ${e && e.stack ? e.stack : e}`);
    report.recordError({ source: 'hub', where: 'crash', message: e && e.message ? e.message : String(e), stack: e && e.stack });
    process.exit(1);
  });
  process.on('unhandledRejection', (e) => {
    log(`unhandled error: ${e && e.stack ? e.stack : e}`);
    report.recordError({ source: 'hub', where: 'promise', message: e && e.message ? e.message : String(e), stack: e && e.stack });
  });
  // The hub runs all the time, so it should never compete with games or Studio for the CPU.
  try {
    os.setPriority(0, os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {}
  const launchers = {};
  if (!argv.includes('--no-background')) {
    const { createBlenderLauncher } = require('./blender-launcher');
    launchers.blender = createBlenderLauncher({ port, log });
    if (process.platform === 'win32') {
      const { createFigmaLauncher } = require('./figma-launcher');
      launchers.figma = createFigmaLauncher({ port, log });
    }
  }
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    for (const l of Object.values(launchers)) l.stop();
    bridge.close().then(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  const bridge = createBridge({ port, log, launchers, onShutdown: stop, filesDir: require('./config').HOME_DIR });
  bridge
    .listen()
    .then(() => {
      log(`Roblox Studio Bridge ${VERSION} listening on http://127.0.0.1:${port}`);
      if (!argv.includes('--no-update-check')) require('./update').schedule((info) => bridge.setUpdate(info), { log });
    })
    .catch((e) => {
      if (e.code === 'EADDRINUSE') {
        log(`Port ${port} is already in use - the Roblox Studio Bridge is probably already running.`);
        process.exit(0);
      }
      log(`failed to start: ${e.message}`);
      process.exit(1);
    });
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
