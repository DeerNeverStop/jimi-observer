'use strict';

// The local HTTP server hands its token only to the dashboard opened directly, refuses other
// pages and rebound host names, and exits when the widget that started it is gone.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {setTimeout: delay} = require('node:timers/promises');

function isolated(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-http-guard-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}

function request(port, {method = 'GET', path: route = '/ui.html', headers = {}} = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, method, path: route, headers}, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({status: res.statusCode, headers: res.headers, body}));
    });
    req.on('error', reject);
    req.end();
  });
}

test('dashboard token and API are limited to this origin and local programs', async t => {
  const dir = isolated(t);
  const {ClaudeObserverHttpServer} = require('../server/http_server.cjs');
  const srv = new ClaudeObserverHttpServer({port: 0, publishEndpoint: false,
    engineOptions: {desktopDataDirs: [dir], claudeCodeDir: dir, stateDir: dir}});
  const {port, token} = await srv.start();
  t.after(() => { const stopped = srv.stop(); srv.server.closeAllConnections(); return stopped; });
  const self = `http://127.0.0.1:${port}`;
  const auth = {'X-Observer-Token': token};

  // Opened from the widget (direct navigation), reloaded by the page itself, or read by setup --doctor.
  for (const headers of [{}, {'Sec-Fetch-Site': 'none', 'Sec-Fetch-Mode': 'navigate'}, {'Sec-Fetch-Site': 'same-origin'},
    {Host: `localhost:${port}`}, {Host: `[::1]:${port}`}]) {
    const res = await request(port, {headers});
    assert.equal(res.status, 200, JSON.stringify(headers));
    assert.ok(res.body.includes(token));
    assert.equal(res.headers['x-frame-options'], 'DENY');
  }
  // Pages on other local ports, other sites, sandboxed frames and DNS-rebound host names.
  for (const headers of [{'Sec-Fetch-Site': 'same-site'}, {'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate'},
    {Origin: 'http://localhost:3000'}, {Origin: 'null'}, {Host: `observer.example:${port}`}, {Host: `127.0.0.1:${port + 1}`},
    {Host: '127.0.0.1'}]) {
    const res = await request(port, {headers});
    assert.equal(res.status, 403, JSON.stringify(headers));
    assert.ok(!res.body.includes(token));
  }
  const preflight = await request(port, {method: 'OPTIONS', path: '/api/handoff-summary',
    headers: {Origin: 'http://localhost:3000', 'Access-Control-Request-Headers': 'x-observer-token'}});
  assert.equal(preflight.status, 403);
  assert.equal((await request(port, {path: '/api/handoff-summary', headers: {...auth, Origin: 'http://127.0.0.1:3000'}})).status, 403);
  assert.equal((await request(port, {path: '/api/status', headers: {...auth, Host: `rebind.example:${port}`}})).status, 403);

  // The dashboard's own requests, the widget (no Origin) and the hub (Node fetch) keep working.
  const page = await request(port, {path: '/api/prefs', headers: {...auth, Origin: self}});
  assert.equal(page.status, 200);
  assert.equal((await request(port, {path: '/api/status', headers: auth})).status, 200);
  assert.equal((await request(port, {path: '/api/status'})).status, 401);
  const hub = await fetch(`${self}/api/status`, {headers: auth, redirect: 'error'});
  assert.equal(hub.status, 200);
  assert.equal((await hub.json()).ok, true);
  for (const res of [page, preflight]) assert.equal(res.headers['access-control-allow-origin'], undefined);
});

test('a server started by a widget exits once that widget is gone', {timeout: 20000}, async t => {
  const dir = isolated(t);
  const env = {...process.env};
  for (const key of ['APPDATA','LOCALAPPDATA','HOME','USERPROFILE','CLAUDE_CONFIG_DIR','CLAUDE_DESKTOP_DATA_DIR','CLAUDE_OBSERVER_DATA_DIR']) {
    env[key] = path.join(dir, key);
    fs.mkdirSync(env[key]);
  }
  const owner = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {stdio: 'ignore', windowsHide: true});
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'http_server.cjs'), '--parent-pid', String(owner.pid)],
    {env, stdio: 'ignore', windowsHide: true});
  t.after(() => { for (const child of [owner, srv]) if (child.exitCode === null) child.kill(); });
  const info = path.join(env.CLAUDE_OBSERVER_DATA_DIR, 'server_info.json');
  for (let i = 0; i < 200 && !fs.existsSync(info); i++) await delay(25);
  const published = JSON.parse(fs.readFileSync(info, 'utf8'));
  assert.equal(published.ownerPid, owner.pid);
  assert.equal(published.pid, srv.pid);
  const exited = once(srv, 'exit');
  owner.kill();
  const [code] = await Promise.race([exited, delay(8000).then(() => ['still running'])]);
  assert.equal(code, 0);
  assert.equal(fs.existsSync(info), false);
});
