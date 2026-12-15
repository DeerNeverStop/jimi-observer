'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { URL } = require('node:url');
const { ClaudeTelemetryEngine, resolveObserverStateDir } = require('./telemetry.cjs');
const { createDialogue } = require('../widget/dialogue.js');
const builtInQuotes = createDialogue().pool('poke').map(([line]) => line);

const PROJECT_ROOT = path.resolve(__dirname, '..');
const UI_HTML_PATH = path.join(__dirname, 'ui.html');
const ASSETS_DIR = path.join(PROJECT_ROOT, 'assets');
const STATE_DIR = resolveObserverStateDir();
const SERVER_INFO_PATH = path.join(STATE_DIR, 'server_info.json');
const PREFS_PATH = path.join(STATE_DIR, 'widget_prefs.json');

const DEFAULT_PREFS = {
  size: 116,
  opacity: 1.0,
  soundEnabled: true,
  soundVolume: 0.78,
  pokeSound: 'boing',
  reviewAlertEnabled: true,
  turnEndBubbleEnabled: true,
  bubbleAutoHideSec: 8,
  customQuotes: builtInQuotes
};

// Earlier versions saved a copy of the original list even for unrelated settings.
const OLD_DEFAULT_QUOTE_HASHES = new Set([
  '1aede2ce39c1dcb71be56d8335a649f18da66e9000e31413fec698dc17e79c60',
  '888d4766585c97668c1dff290d4c9b87aef342a6d7109d150f4babea765b4e0b'
]);
function resolveQuotes(stored) {
  if (!Array.isArray(stored) || !stored.length) return builtInQuotes;
  const digest = crypto.createHash('sha256').update(JSON.stringify(stored)).digest('hex');
  return OLD_DEFAULT_QUOTE_HASHES.has(digest) ? builtInQuotes : stored;
}

function readPrefs() {
  try {
    const raw = JSON.parse(fs.readFileSync(PREFS_PATH, 'utf8'));
    const src = raw && typeof raw === 'object' ? raw : {};
    // The old settings dialog saved the previous defaults even when only sound changed.
    if (!src.interactionPrefsVersion) {
      if (src.size === 138) delete src.size;
      if (src.bubbleAutoHideSec === 7) delete src.bubbleAutoHideSec;
    }
    return {
      size: Number.isFinite(Number(src.size)) ? Math.max(72, Math.min(220, Math.round(Number(src.size)))) : DEFAULT_PREFS.size,
      opacity: Number.isFinite(Number(src.opacity)) ? Math.max(0.35, Math.min(1.0, Number(src.opacity))) : DEFAULT_PREFS.opacity,
      soundEnabled: typeof src.soundEnabled === 'boolean' ? src.soundEnabled : DEFAULT_PREFS.soundEnabled,
      soundVolume: Number.isFinite(Number(src.soundVolume)) ? Math.max(0, Math.min(1, Number(src.soundVolume))) : DEFAULT_PREFS.soundVolume,
      pokeSound: typeof src.pokeSound === 'string' && ['boing', 'nya', 'duck', 'combo_chime'].includes(src.pokeSound) ? src.pokeSound : DEFAULT_PREFS.pokeSound,
      reviewAlertEnabled: typeof src.reviewAlertEnabled === 'boolean' ? src.reviewAlertEnabled : DEFAULT_PREFS.reviewAlertEnabled,
      turnEndBubbleEnabled: typeof src.turnEndBubbleEnabled === 'boolean' ? src.turnEndBubbleEnabled : DEFAULT_PREFS.turnEndBubbleEnabled,
      bubbleAutoHideSec: Number.isFinite(Number(src.bubbleAutoHideSec)) ? Math.max(0, Math.min(30, Math.round(Number(src.bubbleAutoHideSec)))) : DEFAULT_PREFS.bubbleAutoHideSec,
      customQuotes: resolveQuotes(src.customQuotes)
    };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

function writePrefs(patch) {
  const cur = readPrefs();
  const next = { ...cur };
  if (patch && typeof patch === 'object') {
    if (Number.isFinite(Number(patch.size))) next.size = Math.max(72, Math.min(220, Math.round(Number(patch.size))));
    if (Number.isFinite(Number(patch.opacity))) next.opacity = Math.max(0.35, Math.min(1.0, Number(patch.opacity)));
    if (typeof patch.soundEnabled === 'boolean') next.soundEnabled = patch.soundEnabled;
    if (Number.isFinite(Number(patch.soundVolume))) next.soundVolume = Math.max(0, Math.min(1, Number(patch.soundVolume)));
    if (typeof patch.pokeSound === 'string' && ['boing', 'nya', 'duck', 'combo_chime'].includes(patch.pokeSound)) {
      next.pokeSound = patch.pokeSound;
    }
    if (typeof patch.reviewAlertEnabled === 'boolean') next.reviewAlertEnabled = patch.reviewAlertEnabled;
    if (typeof patch.turnEndBubbleEnabled === 'boolean') next.turnEndBubbleEnabled = patch.turnEndBubbleEnabled;
    if (Number.isFinite(Number(patch.bubbleAutoHideSec))) {
      next.bubbleAutoHideSec = Math.max(0, Math.min(30, Math.round(Number(patch.bubbleAutoHideSec))));
    }
    if (Array.isArray(patch.customQuotes)) {
      next.customQuotes = patch.customQuotes
        .filter((q) => typeof q === 'string' && q.trim())
        .map((q) => q.trim().slice(0, 140))
        .slice(0, 40);
    }
  }
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const tmp = `${PREFS_PATH}.tmp.${process.pid}`;
  next.customQuotes = resolveQuotes(next.customQuotes);
  const saved = { ...next, interactionPrefsVersion: 1 };
  if (JSON.stringify(saved.customQuotes) === JSON.stringify(builtInQuotes)) delete saved.customQuotes;
  fs.writeFileSync(tmp, JSON.stringify(saved, null, 2), 'utf8');
  try {
    fs.renameSync(tmp, PREFS_PATH);
  } catch {
    fs.copyFileSync(tmp, PREFS_PATH);
    try { fs.unlinkSync(tmp); } catch {}
  }
  return next;
}

function timingSafeTokenEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

// Only loopback names with this server's port are accepted, which defeats DNS rebinding.
function isOwnHost(host, port) {
  const value = String(host || '').toLowerCase();
  return ['127.0.0.1', 'localhost', '[::1]'].some((name) => value === `${name}:${port}` || (port === 80 && value === name));
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readRequestBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

class ClaudeObserverHttpServer {
  constructor(options = {}) {
    this.port = Number(options.port ?? process.env.CLAUDE_OBSERVER_PORT ?? 0);
    this.publishEndpoint = options.publishEndpoint !== false;
    this.token = options.token || crypto.randomBytes(24).toString('hex');
    this.ownerPid = Number(options.ownerPid) || 0;
    this.engine = new ClaudeTelemetryEngine(options.engineOptions || {});
    this.server = null;
    this.actualPort = 0;
  }

  _checkAuth(req) {
    const hdr = req.headers['x-observer-token'];
    const token = Array.isArray(hdr) ? hdr[0] : hdr || '';
    return timingSafeTokenEqual(token, this.token);
  }

  async _handleRequest(req, res) {
    // Every client is same-origin (the dashboard page) or a local program (widget, hub, setup),
    // so no CORS headers are sent and foreign pages or rebound host names are refused.
    const host = req.headers.host || '';
    const origin = req.headers.origin;
    if (!isOwnHost(host, this.actualPort) || (origin !== undefined && origin.toLowerCase() !== `http://${host.toLowerCase()}`)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const urlObj = new URL(req.url || '/', `http://127.0.0.1:${this.actualPort || 80}`);
    const pathname = urlObj.pathname;

    // The dashboard page carries the API token, so it is served only to a direct navigation
    // (Sec-Fetch-Site: none, e.g. opened from the widget) or to this origin itself. Local
    // programs send no Fetch Metadata and can read server_info.json anyway.
    if (req.method === 'GET' && (pathname === '/' || pathname === '/ui.html')) {
      const site = req.headers['sec-fetch-site'];
      if (site !== undefined && site !== 'none' && site !== 'same-origin') {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('请从 Claude 娘挂件中打开观察台。');
        return;
      }
      try {
        let html = fs.readFileSync(UI_HTML_PATH, 'utf8');
        const bootScript = `<script>window.__OBSERVER_BOOT__=${JSON.stringify({ token: this.token, port: this.actualPort })};</script>`;
        html = html.replace('<!--__OBSERVER_BOOT__-->', bootScript);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Frame-Options': 'DENY',
          'Referrer-Policy': 'no-referrer'
        });
        res.end(html);
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err.message });
      }
      return;
    }

    // Static assets (images/sounds strictly under assets/)
    if (req.method === 'GET' && pathname.startsWith('/assets/')) {
      const rel = pathname.slice('/assets/'.length);
      const target = path.resolve(ASSETS_DIR, rel);
      const relCheck = path.relative(ASSETS_DIR, target);
      if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
        res.writeHead(403);
        res.end();
        return;
      }
      try {
        const st = fs.statSync(target);
        if (!st.isFile()) {
          res.writeHead(404);
          res.end();
          return;
        }
        const ext = path.extname(target).toLowerCase();
        const mime =
          ext === '.webp'
            ? 'image/webp'
            : ext === '.png'
              ? 'image/png'
              : ext === '.wav'
                ? 'audio/wav'
                : 'application/octet-stream';
        res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'public, max-age=3600' });
        fs.createReadStream(target).pipe(res);
      } catch {
        res.writeHead(404);
        res.end();
      }
      return;
    }

    // All /api/* endpoints require timing-safe X-Observer-Token
    if (pathname.startsWith('/api/')) {
      if (!this._checkAuth(req)) {
        sendJson(res, 401, { ok: false, error: 'Unauthorized' });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, { ok: true, pid: process.pid, port: this.actualPort, version: '1.2.0' });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/status') {
        const force = urlObj.searchParams.get('refresh') === '1';
        const convId = urlObj.searchParams.get('convId') || '';
        const sinceVersion = parseInt(urlObj.searchParams.get('sinceVersion') || '0', 10) || 0;
        const st = this.engine.getStatus({ force, convId, summaryOnly: urlObj.searchParams.get('summary') === '1' });
        if (sinceVersion > 0 && sinceVersion === st.version && !force && !st.isThinking && st.waitingAlerts.length === 0) {
          sendJson(res, 200, { ok: true, unchanged: true, version: st.version, ts: st.ts });
          return;
        }
        sendJson(res, 200, st);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/daily-tokens') {
        const days = urlObj.searchParams.get('days') || '126';
        const force = urlObj.searchParams.get('refresh') === '1';
        sendJson(res, 200, this.engine.getDailyTokens({ days, force }));
        return;
      }

      if (req.method === 'GET' && pathname === '/api/context-breakdown') {
        const convId = urlObj.searchParams.get('convId') || '';
        sendJson(res, 200, this.engine.getContextBreakdown(convId));
        return;
      }

      if (req.method === 'GET' && pathname === '/api/handoff-summary') {
        const convId = urlObj.searchParams.get('convId') || '';
        sendJson(res, 200, this.engine.buildHandoffSummary(convId));
        return;
      }

      if (req.method === 'GET' && pathname === '/api/prefs') {
        sendJson(res, 200, { ok: true, prefs: readPrefs() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/prefs') {
        try {
          const bodyStr = await readRequestBody(req);
          const patch = bodyStr ? JSON.parse(bodyStr) : {};
          const prefs = writePrefs(patch);
          sendJson(res, 200, { ok: true, prefs });
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err.message });
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/api/shutdown') {
        sendJson(res, 200, { ok: true, shuttingDown: true });
        setTimeout(() => this.stop().then(() => process.exit(0)), 80);
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not found' });
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  }

  _writeServerInfo() {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const info = {
      pid: process.pid,
      port: this.actualPort,
      token: this.token,
      ownerPid: this.ownerPid,
      startedAt: Date.now(),
      version: '1.2.0'
    };
    const tmp = `${SERVER_INFO_PATH}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(info, null, 2), 'utf8');
    try {
      fs.renameSync(tmp, SERVER_INFO_PATH);
    } catch {
      fs.copyFileSync(tmp, SERVER_INFO_PATH);
      try { fs.unlinkSync(tmp); } catch {}
    }
  }

  _cleanupServerInfo() {
    try {
      const cur = JSON.parse(fs.readFileSync(SERVER_INFO_PATH, 'utf8'));
      if (cur && cur.pid === process.pid) {
        fs.unlinkSync(SERVER_INFO_PATH);
      }
    } catch {
      // ignore
    }
  }

  start() {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => {
        void this._handleRequest(req, res);
      });
      this.server.on('error', (err) => {
        if (err.code === 'EADDRINUSE' && this.port !== 0) {
          this.port = 0;
          this.server.listen(0, '127.0.0.1');
          return;
        }
        reject(err);
      });
      this.server.listen(this.port, '127.0.0.1', () => {
        const addr = this.server.address();
        this.actualPort = typeof addr === 'object' && addr ? addr.port : this.port;
        if (this.publishEndpoint) this._writeServerInfo();
        // Trigger initial fast warm scan
        this.engine.refreshIndex(true);
        resolve({ port: this.actualPort, token: this.token });
      });
    });
  }

  stop() {
    return new Promise((resolve) => {
      this.engine.dispose();
      if (this.publishEndpoint) this._cleanupServerInfo();
      if (!this.server) {
        resolve();
        return;
      }
      this.server.close(() => resolve());
    });
  }
}

if (require.main === module) {
  // The widget passes its pid so a crashed or killed widget does not leave this server behind.
  const at = process.argv.indexOf('--parent-pid');
  const ownerPid = at > 0 ? Number(process.argv[at + 1]) || 0 : 0;
  const srv = new ClaudeObserverHttpServer({ ownerPid });
  srv
    .start()
    .then(({ port }) => {
      process.stdout.write(`[claude-observer] HTTP server listening on http://127.0.0.1:${port}\n`);
    })
    .catch((err) => {
      process.stderr.write(`[claude-observer] Failed to start: ${err.message}\n`);
      process.exit(1);
    });

  const handleExit = () => {
    srv.stop().finally(() => process.exit(0));
  };
  process.on('SIGINT', handleExit);
  process.on('SIGTERM', handleExit);
  if (ownerPid > 0) {
    const ownerWatch = setInterval(() => {
      if (isPidAlive(ownerPid)) return;
      clearInterval(ownerWatch);
      handleExit();
    }, 2000);
  }
}

module.exports = {
  ClaudeObserverHttpServer,
  SERVER_INFO_PATH,
  PREFS_PATH,
  DEFAULT_PREFS,
  readPrefs,
  writePrefs
};
