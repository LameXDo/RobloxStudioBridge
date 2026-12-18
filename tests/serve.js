'use strict';
// Test server for the Figma UI harness. Serves files and proxies /bridge/* to the real bridge, so ui.html's
// logic (polling, PNG decoding, results) can run in a browser that blocks sandboxed iframes from the network.
const http = require('http');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const types = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json' };
const port = Number(process.argv[2]) || 38790;

http
  .createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/bridge/')) {
      const headers = { ...req.headers, host: '127.0.0.1:38741' };
      delete headers.origin;
      delete headers.referer;
      const p = http.request({ host: '127.0.0.1', port: 38741, method: req.method, path: url.pathname.slice(7) + url.search, headers }, (r) => {
        res.writeHead(r.statusCode, r.headers);
        r.pipe(res);
      });
      p.on('error', (e) => {
        res.writeHead(502);
        res.end(String(e));
      });
      req.pipe(p);
      return;
    }
    const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '') || 'tests/harness.html';
    const file = path.join(root, rel);
    if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404);
      return res.end('not found');
    }
    let body = fs.readFileSync(file, 'utf8');
    if (rel === 'figma/ui.html') body = body.replace(/const BRIDGE = '[^']*';/, "const BRIDGE = '/bridge';");
    res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' });
    res.end(body);
  })
  .listen(port, '127.0.0.1', () => console.log(`serving ${root} on http://127.0.0.1:${port}`));
