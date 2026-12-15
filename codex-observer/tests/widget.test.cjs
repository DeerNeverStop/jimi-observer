'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const {createWidgetSampler, ensureWidgetDaemon, widgetPipeName, codexHomeIdentity, startWidget} = require('../server/widget.cjs');
const {createQuotaRevivalTracker} = require('../server/quota-revival.js');

const start = Date.parse('2026-01-01T00:00:00Z');
const working = {id: 'a', status: 'working', model: 'demo', context: {percent: 85}};
const completed = {...working, status: 'idle', turnOutcome: 'completed', turnOutcomeAt: new Date(start + 1000).toISOString()};

test('passes observed active turn identity and drops it when work stops', () => {
  const sample = createWidgetSampler();
  assert.equal(sample({...working, turnId:'A'}, start).turnId, 'A');
  assert.equal(sample({...working, turnId:'B'}, start + 1000).turnId, 'B');
  assert.equal(sample({...completed, turnId:'B'}, start + 2000).turnId, null);
});

test('speaks only on the visible chat’s observed completion, even when another chat becomes latest', () => {
  const sample = createWidgetSampler();
  assert.equal(sample(working, start).contextPercent, 85);
  assert.deepEqual(sample(completed, start + 2000), {
    sessionId: 'a', turnId: null, state: 'done', announceCompletion: true, announceRevival: false, contextPercent: 85, quotaRemainingPercent: null, model: 'demo'
  });
  assert.equal(sample(completed, start + 3000).announceCompletion, false);
  sample({...working, id: 'b'}, start + 4000);
  assert.equal(sample(completed, start + 5000).announceCompletion, false);
  sample(working, start + 6000);
  assert.equal(sample(completed, start + 7000).announceCompletion, false);
  assert.equal(sample(completed, start + 12000).state, 'idle');
});

test('a fresh view can display recent results quietly, including after wake or a sampling gap', () => {
  const sample = createWidgetSampler();
  const first = sample(completed, start + 2000);
  assert.equal(first.state, 'done');
  assert.equal(first.announceCompletion, false);
  sample(working, start + 3000);
  assert.equal(sample({...completed, turnOutcomeAt: new Date(start + 23000).toISOString()}, start + 24000).announceCompletion, false);
  sample(working, start + 25000);
  sample(null, start + 26000);
  assert.equal(sample({...completed, turnOutcomeAt: null}, start + 27000).state, 'idle');
});

test('a brief look at another chat does not hide the watched chat’s completion', () => {
  const sample = createWidgetSampler();
  sample(working, start);
  sample({...working, id: 'b'}, start + 1000);
  const back = sample({...completed, turnOutcomeAt: new Date(start + 1500).toISOString()}, start + 2000);
  assert.equal(back.state, 'done');
  assert.equal(back.announceCompletion, true);
});

test('old clients can report completion or interruption without an event timestamp', () => {
  const sample = createWidgetSampler();
  sample(working, start);
  assert.equal(sample({...completed, turnOutcomeAt: null}, start + 4000).announceCompletion, true);
  sample(working, start + 8000);
  const interrupted = sample({...completed, turnOutcomeAt: null, turnOutcome: 'aborted'}, start + 12000);
  assert.equal(interrupted.state, 'interrupted');
  assert.equal(interrupted.announceCompletion, false);
});

function quota(minutes, usedPercent, sampled, reset, limitId = 'codex') {
  return {limitId, name: 'Codex', windowMinutes: minutes, usedPercent,
    sampledAt: new Date(start + sampled).toISOString(), resetsAt: new Date(start + reset).toISOString()};
}
const snapshot = (remaining, ...limits) => ({...working, quotaRemainingPercent: remaining, limits});

test('an expired zero, an unrelated remaining window, and a stale or future sample cannot revive the dragon', () => {
  const sample = createWidgetSampler();
  const weekly = quota(10080, 100, 1000, 2000);
  const hourly = quota(300, 10, 1000, 9000);
  const revival = (remaining, now, ...limits) => sample(snapshot(remaining, ...limits), start + now).announceRevival;
  assert.equal(revival(0, 1000, weekly), false);
  assert.equal(revival(null, 2050), false);
  assert.equal(revival(90, 2100, hourly), false);
  assert.equal(revival(10, 2200, hourly, quota(10080, 90, 1900, 10000)), false);
  assert.equal(revival(10, 2300, hourly, quota(10080, 90, 3000, 10000)), false);
  const fresh = quota(10080, 90, 2400, 10000);
  assert.equal(revival(10, 2500, hourly, fresh), true);
  assert.equal(revival(10, 2600, fresh, hourly), false);
});

test('every exhausted window must recover and a different limit with the same title and duration cannot confirm it', () => {
  const see = createQuotaRevivalTracker();
  assert.equal(see(snapshot(0, quota(300, 100, 100, 1000), quota(10080, 100, 100, 1500)), start + 500), false);
  assert.equal(see(snapshot(90, quota(300, 10, 1100, 9000)), start + 1200), false);
  assert.equal(see(snapshot(90, quota(10080, 10, 1510, 9500, 'other')), start + 1520), false);
  assert.equal(see(snapshot(90, quota(10080, 10, 1530, 9700)), start + 1540), true);

  const corrected = createQuotaRevivalTracker();
  corrected(snapshot(0, quota(300, 100, 100, 1000), quota(10080, 100, 100, 9000)), start + 500);
  assert.equal(corrected(snapshot(90, quota(300, 10, 1100, 5000), quota(10080, 10, 1100, 9000)), start + 1200), false);
});

test('resuming or switching chat preserves an observed account quota reset, while correcting it early stays quiet', () => {
  const history = createQuotaRevivalTracker();
  const empty = snapshot(0, quota(300, 100, 100, 1000));
  const fresh = snapshot(90, quota(300, 10, 1100, 9000));
  const previous = createWidgetSampler(history);
  previous(empty, start + 500);
  const resumed = createWidgetSampler(history);
  resumed(null, start + 1050);
  const after = resumed({...fresh, ...completed}, start + 1500);
  assert.equal(after.announceCompletion, false);
  assert.equal(after.announceRevival, true);

  // Rate limits belong to the account: another chat reports the same windows.
  for (const intervening of [{...working, id: 'b'}, {...empty, id: 'b'}]) {
    const sample = createWidgetSampler();
    sample(empty, start + 500);
    sample(intervening, start + 900);
    assert.equal(sample(fresh, start + 1500).announceRevival, true);
  }
  for (const id of ['a', 'b']) {
    const sample = createWidgetSampler();
    sample(empty, start + 500);
    sample({...snapshot(5, quota(300, 95, 800, 1000)), id}, start + 900);
    assert.equal(sample(fresh, start + 1500).announceRevival, false);
  }
});

test('spellings of the default or a custom CODEX_HOME elect the same widget owner', t => {
  const prevHome = process.env.CODEX_HOME;
  t.after(() => { if (prevHome == null) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prevHome; });
  const standard = path.join(os.homedir(), '.codex');
  assert.equal(codexHomeIdentity(''), '');
  assert.equal(codexHomeIdentity(standard), '');
  assert.equal(codexHomeIdentity(standard + path.sep), '');
  delete process.env.CODEX_HOME;
  const unset = widgetPipeName();
  process.env.CODEX_HOME = standard + path.sep;
  assert.equal(widgetPipeName(), unset);
  const custom = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-home-id-'));
  t.after(() => fs.rmSync(custom, {recursive: true, force: true}));
  assert.notEqual(codexHomeIdentity(custom), '');
  assert.equal(codexHomeIdentity(custom + path.sep), codexHomeIdentity(custom));
  if (process.platform === 'win32') assert.equal(codexHomeIdentity(custom.toUpperCase()), codexHomeIdentity(custom));
  process.env.CODEX_HOME = custom;
  assert.notEqual(widgetPipeName(), unset);
});

test('ensureWidgetDaemon skips spawning when pipe is active and spawns detached daemon when absent', {skip: process.platform !== 'win32'}, async t => {
  const prevHome = process.env.CODEX_HOME;
  const prevNoWidget = process.env.CODEX_OBSERVER_NO_WIDGET;
  t.after(() => {
    if (prevHome == null) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prevHome;
    if (prevNoWidget == null) delete process.env.CODEX_OBSERVER_NO_WIDGET; else process.env.CODEX_OBSERVER_NO_WIDGET = prevNoWidget;
  });
  process.env.CODEX_HOME = path.join(os.tmpdir(), 'codex-daemon-probe-' + process.pid + '-' + Date.now());
  process.env.CODEX_OBSERVER_NO_WIDGET = '0';

  const spawns = [];
  t.mock.method(childProcess, 'spawn', (cmd, args, opts) => {
    spawns.push({ cmd, args, opts });
    return { on() {}, unref() {} };
  });

  const server = net.createServer(s => s.end());
  await new Promise(resolve => server.listen(widgetPipeName(), resolve));
  try {
    ensureWidgetDaemon();
    await new Promise(r => setTimeout(r, 60));
    assert.equal(spawns.length, 0, 'must not spawn a daemon when named pipe is already listening');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }

  ensureWidgetDaemon();
  await new Promise(r => setTimeout(r, 80));
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].cmd, process.execPath);
  // The app-server parent is passed on so the view can tell the desktop app from a CLI or IDE.
  assert.deepEqual(spawns[0].args, [path.resolve(__dirname, '..', 'server', 'widget.cjs'), '--daemon', '--host-pid', String(process.ppid)]);
  assert.equal(spawns[0].opts.detached, true);
});

// The daemon owns the pipe for its whole life: a crashed view is relaunched,
// while another owner (23), a CLI/IDE host (24), host-gone or a removed plugin end it.
test('widget daemon relaunches a crashed view and exits for a taken session, a non-desktop host or a removed plugin', {skip: process.platform !== 'win32'}, async t => {
  const prev = {home: process.env.CODEX_HOME, off: process.env.CODEX_OBSERVER_NO_WIDGET};
  t.after(() => {
    for (const [key, value] of [['CODEX_HOME', prev.home], ['CODEX_OBSERVER_NO_WIDGET', prev.off]]) {
      if (value == null) delete process.env[key]; else process.env[key] = value;
    }
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-daemon-life-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  process.env.CODEX_HOME = dir;
  process.env.CODEX_OBSERVER_NO_WIDGET = '0';
  const script = path.join(dir, 'observer.ps1');
  const spawns = [];
  const exits = [];
  t.mock.method(childProcess, 'spawn', (cmd, args) => {
    const proc = new EventEmitter();
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stdin.resume();
    spawns.push({args, proc});
    return proc;
  });
  t.mock.method(process, 'exit', code => { exits.push(code); });
  const telemetry = {snapshot: async () => ({selected: null})};
  const until = async check => {
    for (let i = 0; i < 200 && !check(); i++) await new Promise(r => setTimeout(r, 10));
    assert.ok(check());
  };
  const listening = () => new Promise(resolve => {
    const probe = net.createConnection(widgetPipeName());
    probe.once('connect', () => { probe.destroy(); resolve(true); });
    probe.once('error', () => resolve(false));
  });

  for (const [ending, removeScript] of [[proc => proc.emit('exit', 23)], [proc => proc.emit('exit', 24)],
    [proc => proc.stdout.write('host-gone\n')], [proc => proc.emit('exit', 1), true]]) {
    fs.writeFileSync(script, '');
    spawns.length = 0;
    exits.length = 0;
    const stop = startWidget(telemetry, {daemon: true, script, hostPid: 4242, relaunchMs: 5});
    try {
      await until(() => spawns.length === 1);
      assert.deepEqual(spawns[0].args.slice(-2), ['-HostPid', '4242']);
      spawns[0].proc.emit('exit', 1);
      await until(() => spawns.length === 2);
      assert.deepEqual(exits, []);
      assert.equal(await listening(), true, 'a relaunch keeps the session lock');
      if (removeScript) fs.rmSync(script);
      ending(spawns[1].proc);
      await until(() => exits.length === 1);
      assert.deepEqual(exits, [0]);
      assert.equal(await listening(), false);
      await new Promise(r => setTimeout(r, 30));
      assert.equal(spawns.length, 2);
    } finally { stop(); }
  }
});
