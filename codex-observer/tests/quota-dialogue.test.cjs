'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {createTelemetry} = require('../server/telemetry.cjs');
const {createWidgetSampler} = require('../server/widget.cjs');
const dialogue = require('../widget/dialogue.js').createDialogue();

test('WPF rage opt-in, foreground dwell, cooldown and completion priority', {skip: process.platform !== 'win32'}, () => {
  const ps = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass',
    '-File', path.join(__dirname, 'rage.ps1')], {encoding:'utf8', timeout:20000, windowsHide:true});
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /rage scenarios passed/);
});

test('widget greetings and quota groups share the first caption with the dashboard', () => {
  for (const event of ['opening', 'quotaLow', 'quotaEmpty', 'quotaRevived']) {
    const pool = dialogue.pool(event);
    assert.ok(pool.length > 0, event);
    assert.deepEqual(dialogue.next(event), pool[0]);
    dialogue.next(event);
    assert.equal(dialogue.first(event), pool[0][0]);
  }
});

// Feed the same messages that the stdio widget receives, starting with the
// Codex rollout's *used* percentages so a reversed threshold is caught here.
function quotaSamples(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'observer-quota-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  const sessions = path.join(home, 'sessions');
  fs.mkdirSync(sessions);
  const now = Date.now();
  const stamp = new Date(now).toISOString();
  const idA = '00000000-0000-0000-0000-000000000001';
  const idB = '00000000-0000-0000-0000-000000000002';
  const telemetry = createTelemetry({home, refreshMs: 0});
  const sample = createWidgetSampler();
  const fileFor = id => path.join(sessions, 'rollout-fixture-' + id + '.jsonl');
  const row = (type, payload) => JSON.stringify({timestamp: stamp, type, payload}) + '\n';
  for (const id of [idA, idB]) {
    fs.writeFileSync(fileFor(id), row('session_meta', {id}) + row('event_msg', {type: 'task_started', turn_id: id}));
  }
  function window(used, minutes, offset = 3600) {
    return {used_percent: used, window_minutes: minutes, resets_at: Math.floor(now / 1000) + offset};
  }
  function read(id, primary, secondary) {
    if (primary) {
      fs.appendFileSync(fileFor(id), row('event_msg', {type: 'token_count', info: null, rate_limits: {limit_id: 'codex', primary, secondary}}));
    }
    return sample(telemetry.snapshot({sessionId: id}).selected, now);
  }
  const data = {
    unknown: read(idA),
    normal: read(idA, window(20, 300), window(10, 10080)),
    edge: read(idA, window(80, 300), window(40, 10080)),
    low: read(idA, window(10, 300), window(81, 10080)),
    fraction: read(idA, window(80.1, 300)),
    otherLow: read(idB, window(81, 300)),
    empty: read(idA, window(25, 300), window(100, 10080)),
    expired: read(idA, window(100, 300, -60)),
    missingReset: read(idA, {used_percent: 100, window_minutes: 300}),
    invalid: read(idA, window('101', 300), window(null, 10080)),
    overshoot: read(idA, window(100.4, 300), window(-5, 10080)),
    afterReset: read(idA, window(100, 300, -60), window(5, 10080)),
  };
  // Advance only the timestamp passed to the observer. Run the new records
  // through the same rollout reader, including quota window identity and reset.
  const observe = createWidgetSampler();
  const reset = (Math.floor(now / 1000) + 10) * 1000;
  function report(used, sampled, ends) {
    const rate = {limit_id: 'codex', primary: {used_percent: used, window_minutes: 300, resets_at: ends / 1000}};
    fs.appendFileSync(fileFor(idA), JSON.stringify({type: 'event_msg', timestamp: new Date(sampled).toISOString(),
      payload: {type: 'token_count', rate_limits: rate}}) + '\n');
    return observe(telemetry.snapshot({sessionId: idA}).selected, sampled);
  }
  data.spentCycle = report(100, now, reset);
  data.revivedLow = report(90, reset + 100, reset + 3600000);
  data.repeatRevivedLow = observe(telemetry.snapshot({sessionId: idA}).selected, reset + 4000);
  return data;
}

test('chooses the tightest live Codex quota window and preserves strict boundaries and unknowns', t => {
  const data = quotaSamples(t);
  // Overshooting a limit clamps to exhausted; non-numeric values stay unknown.
  const expected = {unknown: null, normal: 80, edge: 20, low: 19, otherLow: 19, empty: 0,
    expired: null, missingReset: null, invalid: null, overshoot: 0, afterReset: 95};
  for (const [key, percent] of Object.entries(expected)) assert.equal(data[key].quotaRemainingPercent, percent, key);
  assert.ok(Math.abs(data.fraction.quotaRemainingPercent - 19.9) < 1e-8);
  assert.notEqual(data.low.sessionId, data.otherLow.sessionId);
});

test('WPF plays opening, low and empty dialogue with the actual rollout samples', {skip: process.platform !== 'win32'}, t => {
  const ps = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass',
    '-File', path.join(__dirname, 'quota-dialogue.ps1')], {
    input: JSON.stringify(quotaSamples(t)), encoding: 'utf8', timeout: 20000, windowsHide: true
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /quota scenarios passed/);
});
