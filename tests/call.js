'use strict';
// Usage: node tests/call.js <target> <op> [json-args] [timeout-seconds]   (or: node tests/call.js status)
// Sends one command through the running bridge and prints a shortened result.
const http = require('http');

const [target, op, argsJson, timeoutS] = process.argv.slice(2);

function shorten(v) {
  if (typeof v === 'string') return v.length > 160 ? v.slice(0, 160) + `…(${v.length} chars)` : v;
  if (Array.isArray(v)) return v.length > 12 ? [...v.slice(0, 12).map(shorten), `…(${v.length} items)`] : v.map(shorten);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shorten(x)]));
  return v;
}

function request(method, path, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = http.request({ host: '127.0.0.1', port: 38741, method, path, timeout: timeoutMs, headers: data ? { 'Content-Type': 'application/json' } : {} }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString())));
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

(async () => {
  if (target === 'status') {
    const s = await request('GET', '/status', null, 5000);
    for (const [name, c] of Object.entries(s.clients)) console.log(`${c.online ? '●' : '○'} ${name} ${c.info ? JSON.stringify(c.info) : ''}`);
    return;
  }
  const timeoutMs = (Number(timeoutS) || 60) * 1000;
  const r = await request('POST', '/cmd', { target, op, args: argsJson ? JSON.parse(argsJson) : {}, timeout_ms: timeoutMs, from: 'test' }, timeoutMs + 5000);
  console.log(JSON.stringify(shorten(r), null, 1));
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
