'use strict';

const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const childProcess = require('node:child_process');
const { createInterface } = require('node:readline');
const { createQuotaRevivalTracker } = require('./quota-revival.js');
const { overviewScript } = require('./overview.cjs');

// A recent outcome can be shown when opening the window. Only a transition
// seen in this same visible chat may also start a conversation.
function createWidgetSampler(observeQuota = createQuotaRevivalTracker()) {
  let previous;
  let outcomeUntil = 0;
  return function sample(selected, now = Date.now()) {
    const sessionId = selected?.id ?? null;
    const status = selected?.status ?? 'unknown';
    const outcome = selected?.turnOutcome;
    const ended = Date.parse(selected?.turnOutcomeAt);
    const observedEnd = sessionId !== null && previous?.id === sessionId &&
      previous.status === 'working' && status === 'idle' &&
      now >= previous.at && now - previous.at <= 10000;

    if (status !== 'idle' || !outcome) outcomeUntil = 0;
    else if (Number.isFinite(ended)) outcomeUntil = ended <= now ? ended + 10000 : 0;
    else if (observedEnd) outcomeUntil = now + 10000;
    else if (sessionId !== previous?.id) outcomeUntil = 0;

    let state = status;
    if (now < outcomeUntil) state = outcome === 'aborted' ? 'interrupted' : 'done';
    const announceCompletion = state === 'done' && observedEnd &&
      (!Number.isFinite(ended) || ended >= previous.at);
    previous = {id: sessionId, status, at: now};
    return {
      state, sessionId, announceCompletion, announceRevival: selected ? observeQuota(selected, now) : false,
      contextPercent: selected?.context?.percent ?? null,
      quotaRemainingPercent: selected?.quotaRemainingPercent ?? null, model: selected?.model ?? null
    };
  };
}

function widgetPipeName() {
  const identity = [os.homedir(), process.env.CODEX_HOME || '', process.env.SESSIONNAME || ''].join('|');
  const digest = createHash('sha256').update(identity).digest('hex').slice(0, 24);
  return '\\\\.\\pipe\\jimi-codex-observer-' + digest;
}

// Many Codex sessions can initialize an MCP server at once, and newer Codex
// clients close stdio right after capability discovery. Keep a single
// UI companion per session identity on Windows and macOS.
function startWidget(telemetry, options = {}) {
  if (process.env.CODEX_OBSERVER_NO_WIDGET === '1') return () => {};
  if (process.platform === 'darwin') return require('./macos.cjs').startMacWidget(telemetry, createWidgetSampler, options);
  if (process.platform !== 'win32') return () => {};
  const daemon = Boolean(options.daemon);
  const pipe = widgetPipeName();
  let lock, child, timer, retry;
  let launched = false;
  let stopped = false;

  function release() {
    clearTimeout(timer);
    if (child) {
      child.stdin.end();
      child = null;
    }
    if (lock?.listening) lock.close();
    lock = null;
  }

  function retryLater() {
    release();
    if (daemon && !launched) {
      process.exit(0);
      return;
    }
    if (!stopped) retry = setTimeout(elect, 45000 + Math.random() * 30000);
  }

  function launch() {
    try {
      if (stopped) return;
      launched = true;
      const executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const script = path.join(__dirname, '..', 'widget', 'observer.ps1');
      const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass',
        '-File', script, '-NodePath', process.execPath];
      const overview = overviewScript();
      if (overview) args.push('-OverviewScript', overview);
      const proc = childProcess.spawn(executable, args, { cwd: os.tmpdir(), windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
      child = proc;
      let visible = false;
      let reading = false;
      // A tab switch interrupts observing work. An exhausted quota, however,
      // may genuinely reset while the window is away; keep its evidence.
      const observeQuota = createQuotaRevivalTracker();
      let sample = createWidgetSampler(observeQuota);
      function send(data) {
        if (child === proc && proc.stdin.writable && !proc.stdin.writableEnded) {
          proc.stdin.write(JSON.stringify(data) + '\n');
        }
      }
      async function refresh() {
        if (reading || !visible || child !== proc) return;
        reading = true;
        const currentSample = sample;
        let nextDelay = 6000;
        try {
          const { selected } = await telemetry.snapshot({recent: true});
          if (selected?.status === 'working') nextDelay = 2500;
          if (visible && sample === currentSample) send(sample(selected));
        } catch {
          if (visible && sample === currentSample) send(sample(null));
        } finally {
          reading = false;
          if (visible && child === proc) timer = setTimeout(refresh, nextDelay);
        }
      }
      proc.stdin.on('error', () => {}); // A host can close the pipe while a sample is in flight.
      proc.once('error', () => { if (child === proc && !stopped) retryLater(); });
      proc.once('exit', () => { if (child === proc && !stopped) retryLater(); });
      createInterface({input: proc.stdout}).on('line', line => {
        if (line === 'host-gone') {
          stopped = true;
          clearTimeout(retry);
          release();
          if (daemon) process.exit(0);
          return;
        }
        if (line !== 'visible' && line !== 'hidden') return;
        visible = line === 'visible';
        if (!visible) sample = createWidgetSampler(observeQuota);
        clearTimeout(timer);
        if (visible) void refresh();
      });
      send(sample(null));
    } catch {
      retryLater();
    }
  }

  function elect() {
    if (stopped) return;
    const candidate = net.createServer(socket => {
      socket.on('error', () => {});
      socket.end();
    });
    lock = candidate;
    candidate.once('error', retryLater);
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
      const proc = childProcess.spawn(process.execPath, [__filename, '--daemon'], {
        cwd: os.tmpdir(), detached: true, stdio: 'ignore', windowsHide: true,
      });
      proc.on('error', () => {});
      proc.unref();
    } catch { /* Non-fatal if background spawn is unavailable. */ }
  });
}

if (require.main === module && process.argv[2] === '--daemon') {
  const { createTelemetry } = require('./telemetry.cjs');
  const stop = process.platform === 'darwin'
    ? require('./macos.cjs').startMacWidget(createTelemetry(), createWidgetSampler, { daemon: true, desktop: () => true })
    : startWidget(createTelemetry(), { daemon: true });
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.once(sig, () => {
      stop();
      process.exit(0);
    });
  }
}

module.exports = { startWidget, ensureWidgetDaemon, widgetPipeName, createWidgetSampler };
