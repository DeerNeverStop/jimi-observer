'use strict';

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const childProcess = require('node:child_process');
const { createInterface } = require('node:readline');
const { createQuotaRevivalTracker } = require('./quota-revival.js');
const { overviewScript } = require('./overview.cjs');

// A recent outcome can be shown when opening the window. Only a transition
// seen in the same chat may also start a conversation. Each chat keeps its
// own last sample, so a brief look at another chat cannot hide it.
function createWidgetSampler(observeQuota = createQuotaRevivalTracker()) {
  const seen = new Map();
  let current = null;
  let outcomeUntil = 0;
  return function sample(selected, now = Date.now()) {
    const sessionId = selected?.id ?? null;
    const status = selected?.status ?? 'unknown';
    const outcome = selected?.turnOutcome;
    const ended = Date.parse(selected?.turnOutcomeAt);
    const previous = sessionId === null ? undefined : seen.get(sessionId);
    const observedEnd = !!previous && previous.status === 'working' && status === 'idle' &&
      now >= previous.at && now - previous.at <= 10000;

    if (status !== 'idle' || !outcome) outcomeUntil = 0;
    else if (Number.isFinite(ended)) outcomeUntil = ended <= now ? ended + 10000 : 0;
    else if (observedEnd) outcomeUntil = now + 10000;
    else if (sessionId !== current) outcomeUntil = 0;

    let state = status;
    if (now < outcomeUntil) state = outcome === 'aborted' ? 'interrupted' : 'done';
    const announceCompletion = state === 'done' && observedEnd &&
      (!Number.isFinite(ended) || ended >= previous.at);
    current = sessionId;
    // A failed read or a missing chat is a gap: nothing before it was observed.
    if (sessionId === null) seen.clear();
    else {
      seen.delete(sessionId);
      seen.set(sessionId, {status, at: now});
      if (seen.size > 16) seen.delete(seen.keys().next().value);
    }
    return {
      state, sessionId, turnId: state === 'working' ? selected?.turnId ?? null : null,
      announceCompletion, announceRevival: selected ? observeQuota(selected, now) : false,
      contextPercent: selected?.context?.percent ?? null,
      quotaRemainingPercent: selected?.quotaRemainingPercent ?? null, model: selected?.model ?? null
    };
  };
}

// File events are hints, not a replacement for the periodic quota/status check. Run at
// most one read at a time and coalesce bursts without postponing a busy thread forever.
function createLiveFeed(telemetry, send, observeQuota) {
  let sample, unsubscribe, periodic, eventTimer, reading = false, dirty = false;
  let lastRead = 0, lastSent = 0, lastJson = '';
  function schedule() {
    if (!sample) return;
    if (reading) { dirty = true; return; }
    if (eventTimer) return;
    const elapsed = performance.now() - lastRead;
    eventTimer = setTimeout(refresh, Math.max(65, 350 - elapsed));
  }
  async function refresh() {
    clearTimeout(periodic);
    clearTimeout(eventTimer);
    eventTimer = null;
    if (!sample || reading) return;
    reading = true;
    dirty = false;
    lastRead = performance.now();
    const current = sample;
    let selected;
    try { ({selected} = await telemetry.snapshot({recent:true,summaryOnly:true})); }
    catch { selected = null; }
    reading = false;
    if (!sample) return;
    if (sample !== current) { void refresh(); return; }
    const result = current(selected), now = performance.now();
    const json = JSON.stringify(result);
    // Working states need a heartbeat even when the model and rounded usage stay identical.
    if (json !== lastJson || result.announceCompletion || result.announceRevival || now-lastSent >= 4000) {
      send(result);
      lastJson = json;
      lastSent = now;
    }
    periodic = setTimeout(refresh, selected?.status === 'working' ? 2500 : 6000);
    if (dirty) schedule();
  }
  return visible => {
    if (visible === Boolean(sample)) return;
    clearTimeout(periodic);
    clearTimeout(eventTimer);
    eventTimer = null;
    unsubscribe?.();
    unsubscribe = null;
    lastJson = '';
    sample = visible ? createWidgetSampler(observeQuota) : null;
    if (visible) {
      try { unsubscribe = telemetry.watch?.(schedule); }
      catch { unsubscribe = null; } // Periodic samples still work on unsupported filesystems.
      void refresh();
    }
  };
}

// Spellings of the same CODEX_HOME (case, trailing separator, a junction to
// ~/.codex) must elect the same owner instead of fighting over the window.
function codexHomeIdentity(value = process.env.CODEX_HOME) {
  if (!value) return '';
  const canonical = file => {
    let full = path.resolve(file);
    try { full = fs.realpathSync.native(full); } catch { /* Not created yet. */ }
    return process.platform === 'win32' ? full.toLowerCase() : full;
  };
  const home = canonical(value);
  return home === canonical(path.join(os.homedir(), '.codex')) ? '' : home;
}

function widgetPipeName() {
  const identity = [os.homedir(), codexHomeIdentity(), process.env.SESSIONNAME || ''].join('|');
  const digest = createHash('sha256').update(identity).digest('hex').slice(0, 24);
  return '\\\\.\\pipe\\jimi-codex-observer-' + digest;
}

// Exit codes from observer.ps1: another companion already owns this desktop
// session (23), or the MCP host is a CLI or IDE client rather than the app (24).
const WIDGET_TAKEN = 23, NOT_DESKTOP = 24;

// Many Codex sessions can initialize an MCP server at once, and newer Codex
// clients close stdio right after capability discovery. Keep a single
// UI companion per session identity on Windows and macOS.
function startWidget(telemetry, options = {}) {
  if (process.env.CODEX_OBSERVER_NO_WIDGET === '1') return () => {};
  if (process.platform === 'darwin') return require('./macos.cjs').startMacWidget(telemetry, createWidgetSampler, options);
  if (process.platform !== 'win32') return () => {};
  const daemon = Boolean(options.daemon);
  const hostPid = Number.isInteger(options.hostPid) && options.hostPid > 0 ? options.hostPid : 0;
  const script = options.script || path.join(__dirname, '..', 'widget', 'observer.ps1');
  const relaunchMs = options.relaunchMs ?? 2000;
  const pipe = widgetPipeName();
  // An exhausted quota may genuinely reset while the window is away or the
  // view restarts; keep its evidence for the lifetime of this owner.
  const observeQuota = createQuotaRevivalTracker();
  let lock, child, feed, retry, startedAt = 0, failures = 0;
  let launched = false;
  let stopped = false;

  function release() {
    feed?.(false);
    if (child) {
      child.stdin.end();
      child = null;
    }
    if (lock?.listening) lock.close();
    lock = null;
  }

  function quit() {
    stopped = true;
    clearTimeout(retry);
    release();
    if (daemon) process.exit(0);
  }

  function retryLater(code) {
    if (stopped) return;
    // Nothing to show: a removed plugin, another owner, or a non-desktop host.
    if (code === NOT_DESKTOP || !fs.existsSync(script)) return quit();
    if (daemon) {
      if (!launched || code === WIDGET_TAKEN || !lock?.listening) return quit();
      // Keep ownership and restart a crashed view soon, backing off if it keeps failing.
      feed?.(false);
      if (child) { child.stdin.end(); child = null; }
      failures = Date.now() - startedAt > 120000 ? 1 : failures + 1;
      retry = setTimeout(launch, Math.min(60000, relaunchMs * 2 ** (failures - 1)));
      return;
    }
    release();
    retry = setTimeout(elect, 45000 + Math.random() * 30000);
  }

  function launch() {
    try {
      if (stopped) return;
      if (!fs.existsSync(script)) return quit();
      launched = true;
      startedAt = Date.now();
      const executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass',
        '-File', script, '-NodePath', process.execPath];
      const overview = overviewScript();
      if (overview) args.push('-OverviewScript', overview);
      if (hostPid) args.push('-HostPid', String(hostPid));
      const proc = childProcess.spawn(executable, args, { cwd: os.tmpdir(), windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
      child = proc;
      function send(data) {
        if (child === proc && proc.stdin.writable && !proc.stdin.writableEnded) {
          proc.stdin.write(JSON.stringify(data) + '\n');
        }
      }
      feed = createLiveFeed(telemetry, send, observeQuota);
      proc.stdin.on('error', () => {}); // A host can close the pipe while a sample is in flight.
      proc.once('error', () => { if (child === proc) retryLater(null); });
      proc.once('exit', code => { if (child === proc) retryLater(code); });
      createInterface({input: proc.stdout}).on('line', line => {
        if (child !== proc) return;
        if (line === 'host-gone') return quit();
        if (line === 'visible' || line === 'hidden') feed(line === 'visible');
      });
      send(createWidgetSampler(observeQuota)(null));
    } catch {
      retryLater(null);
    }
  }

  function elect() {
    if (stopped) return;
    const candidate = net.createServer(socket => {
      socket.on('error', () => {});
      socket.end();
    });
    lock = candidate;
    candidate.once('error', () => retryLater(null));
    candidate.listen(pipe, () => {
      if (stopped) { candidate.close(); return; }
      void launch();
    });
  }
  elect();
  return () => {
    stopped = true;
    clearTimeout(retry);
    release();
  };
}

function ensureWidgetDaemon(options = {}) {
  if (process.env.CODEX_OBSERVER_NO_WIDGET === '1') return;
  const platform = options.platform || process.platform;
  let target;
  if (platform === 'win32') {
    target = widgetPipeName();
  } else if (platform === 'darwin') {
    const macos = require('./macos.cjs');
    if (!(options.desktop ?? macos.isDesktopHost)()) return;
    const addr = options.address || macos.macWidgetAddress();
    target = { host: addr.host, port: addr.port };
  } else {
    return;
  }
  let settled = false;
  const probe = net.createConnection(target);
  probe.setTimeout(150, () => probe.destroy(new Error('timeout')));
  probe.once('connect', () => {
    settled = true;
    probe.destroy();
  });
  probe.once('error', () => {
    if (settled) return;
    settled = true;
    try {
      // The app-server that launched this MCP server identifies the host client.
      const args = [__filename, '--daemon'];
      if (platform === 'win32' && process.ppid > 0) args.push('--host-pid', String(process.ppid));
      const proc = childProcess.spawn(process.execPath, args, {
        cwd: os.tmpdir(), detached: true, stdio: 'ignore', windowsHide: true,
      });
      proc.on('error', () => {});
      proc.unref();
    } catch { /* Non-fatal if background spawn is unavailable. */ }
  });
}

if (require.main === module && process.argv[2] === '--daemon') {
  const { createTelemetry } = require('./telemetry.cjs');
  const hostArg = process.argv.indexOf('--host-pid');
  const hostPid = hostArg > 0 ? Number(process.argv[hostArg + 1]) || 0 : 0;
  const stop = process.platform === 'darwin'
    ? require('./macos.cjs').startMacWidget(createTelemetry(), createWidgetSampler, { daemon: true, desktop: () => true })
    : startWidget(createTelemetry(), { daemon: true, hostPid });
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.once(sig, () => {
      stop();
      process.exit(0);
    });
  }
}

module.exports = { startWidget, ensureWidgetDaemon, widgetPipeName, codexHomeIdentity, createWidgetSampler, createLiveFeed };
