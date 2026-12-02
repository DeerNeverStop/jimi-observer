'use strict';

const http = require('node:http');
const { randomBytes } = require('node:crypto');
const { readFile } = require('node:fs/promises');
const path = require('node:path');

const frames = ['idle', 'think', 'proud', 'shy', 'focus', 'playful', 'dizzy', 'dead', 'revived'];
const staticFiles = new Map([
  ['', [path.join(__dirname, 'ui.html'), 'text/html; charset=utf-8']],
  ['dialogue.js', [path.join(__dirname, '..', 'widget', 'dialogue.js'), 'text/javascript; charset=utf-8']],
  ['quota-revival.js', [path.join(__dirname, 'quota-revival.js'), 'text/javascript; charset=utf-8']],
  ...frames.map(name => {
    const file = 'assets/frames/' + name + '.png';
    return [file, [path.join(__dirname, '..', file), 'image/png']];
  })
]);

async function startDashboard(telemetry) {
  const prefix = '/' + randomBytes(24).toString('hex') + '/';
  const server = http.createServer(async (req, res) => {
    const host = '127.0.0.1:' + server.address().port;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    try {
      if (req.method !== 'GET' || req.headers.host !== host || !req.url.startsWith(prefix)) {
        res.writeHead(404).end();
        return;
      }
      const url = new URL(req.url, 'http://' + host);
      const route = url.pathname.slice(prefix.length);
      if (route === 'api/status') {
        const sessionId = url.searchParams.get('sessionId');
        const threadId = url.searchParams.get('threadId');
        if ([sessionId, threadId].some(id => id !== null && (!id || id.length > 128))) {
          res.writeHead(400).end();
          return;
        }
        const snapshot = await telemetry.snapshot({sessionId, threadId, recent: url.searchParams.get('recent') === '1'});
        res.writeHead(200, {'Content-Type': 'application/json; charset=utf-8'}).end(JSON.stringify(snapshot));
        return;
      }
      const asset = staticFiles.get(route);
      if (!asset) {
        res.writeHead(404).end();
        return;
      }
      const data = await readFile(asset[0]);
      res.writeHead(200, {'Content-Type': asset[1]}).end(data);
    } catch {
      res.writeHead(500).end('Observer data unavailable');
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: 'http://127.0.0.1:' + server.address().port + prefix,
    close() {
      server.close();
      server.closeAllConnections();
    }
  };
}

module.exports = { startDashboard };
