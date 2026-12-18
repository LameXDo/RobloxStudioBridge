'use strict';
// Usage: node tests/mcp-call.js <tool> [json-args] [image-out-dir]
// Starts the installed MCP server over stdio, calls one tool and prints the result (images are saved to disk).
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const [tool, argsJson, outDir] = process.argv.slice(2);
const server = path.join(os.homedir(), 'RobloxStudioBridge', 'bridge', 'mcp-server.js');
const mcp = spawn(process.execPath, [server], { stdio: ['pipe', 'pipe', 'inherit'] });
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

(async () => {
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'live-test', version: '1' } });
  mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  // args: inline JSON, or @file.json, or code:@file.lua / code:@file.py (wraps a source file as {"code": ...})
  let args = {};
  if (argsJson && argsJson.startsWith('code:@')) args = { code: fs.readFileSync(argsJson.slice(6), 'utf8') };
  else if (argsJson && argsJson.startsWith('@')) args = JSON.parse(fs.readFileSync(argsJson.slice(1), 'utf8').replace(/^﻿/, ''));
  else if (argsJson) args = JSON.parse(argsJson);
  const r = await rpc('tools/call', { name: tool, arguments: args });
  if (r.error) console.log('RPC ERROR', r.error);
  else {
    if (r.result.isError) console.log('[isError]');
    for (const c of r.result.content) {
      if (c.type === 'text') console.log(c.text);
      else if (c.type === 'image') {
        const file = path.join(outDir || os.tmpdir(), `${tool}-${Date.now()}.png`);
        fs.writeFileSync(file, Buffer.from(c.data, 'base64'));
        console.log('[image saved] ' + file);
      }
    }
  }
  mcp.stdin.end();
})();
