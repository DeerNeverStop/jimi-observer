'use strict';

const assert = require('node:assert/strict');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const { once } = require('node:events');
const test = require('node:test');
const {createWidgetSampler, ensureWidgetDaemon, widgetPipeName} = require('../server/widget.cjs');
const {createQuotaRevivalTracker} = require('../server/quota-revival.js');

const start = Date.parse('2026-01-01T00:00:00Z');
const working = {id: 'a', status: 'working', model: 'demo', context: {percent: 85}};
const completed = {...working, status: 'idle', turnOutcome: 'completed', turnOutcomeAt: new Date(start + 1000).toISOString()};

test('speaks only on the visible chat’s observed completion, even when another chat becomes latest', () => {
  const sample = createWidgetSampler();
  assert.equal(sample(working, start).contextPercent, 85);
  assert.deepEqual(sample(completed, start + 2000), {
    sessionId: 'a', state: 'done', announceCompletion: true, announceRevival: false, contextPercent: 85, quotaRemainingPercent: null, model: 'demo'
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

test('resuming the same chat preserves an observed quota reset, while switching chat or correcting it early stays quiet', () => {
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

  for (const intervening of [{...working, id: 'b'}, snapshot(5, quota(300, 95, 800, 1000))]) {
    const sample = createWidgetSampler();
    sample(empty, start + 500);
    sample(intervening, start + 900);
    assert.equal(sample(fresh, start + 1500).announceRevival, false);
  }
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
  assert.deepEqual(spawns[0].args, [path.resolve(__dirname, '..', 'server', 'widget.cjs'), '--daemon']);
  assert.equal(spawns[0].opts.detached, true);
});
