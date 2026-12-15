'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTelemetry } = require('../server/telemetry.cjs');

const mainId = '00000000-0000-0000-0000-000000000001';
const childId = '00000000-0000-0000-0000-000000000002';
const at = '2026-01-03T00:05:00.000Z';
const row = (type, payload, ordinal) => JSON.stringify({ timestamp: at, ordinal, type, payload }) + '\n';
const event = (type, data, ordinal) => row('event_msg', { type, ...data }, ordinal);
const token = n => event('token_count', { info: { model_context_window: 100, total_token_usage: { total_tokens: n * 10 }, last_token_usage: { total_tokens: n } } });

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-observer-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, 'sessions', '2026', '01', '03');
  fs.mkdirSync(dir, { recursive: true });
  function rollout(id, records = '', metadata = {}) {
    const file = path.join(dir, 'rollout-2026-01-03T00-00-00-' + id + '.jsonl');
    fs.writeFileSync(file, row('session_meta', { id, ...metadata }, 0) + records);
    return file;
  }
  return { rollout, create: threadId => createTelemetry({ home, threadId: threadId ?? '', refreshMs: 0 }) };
}

test('chooses a main thread for the shared widget and honors explicit child/missing selection', t => {
  const { rollout, create } = fixture(t);
  rollout(mainId, token(61));
  rollout(childId, event('token_count', { info: { total_token_usage: { total_tokens: 997 } } }, 2) +
    event('task_started', { turn_id: 'new' }, 11), {
    thread_source: 'subagent', session_id: mainId, subagent_history_start_ordinal: 10,
  });
  const telemetry = create(childId);
  assert.equal(telemetry.snapshot().selected.id, childId);
  assert.equal(telemetry.snapshot().selection, 'thread');
  assert.equal(telemetry.snapshot().selected.usage.total, null);
  assert.equal(telemetry.snapshot().selected.status, 'working');
  const latest = telemetry.snapshot({ recent: true });
  assert.deepEqual(latest.sessions.map(s => s.id), [mainId]);
  assert.equal(latest.selection, 'recent');
  assert.equal(latest.selected.context.percent, 61);
  assert.equal(telemetry.snapshot({ sessionId: mainId }).selection, 'requested');
  assert.equal(telemetry.snapshot({ sessionId: 'absent' }).selected, null);
});

test('binds to the calling MCP thread and never substitutes another thread for a missing chat', t => {
  const { rollout, create } = fixture(t);
  rollout(mainId);
  rollout(childId, '', { thread_source: 'subagent' });
  const telemetry = create(childId);
  const current = telemetry.snapshot({ threadId: mainId });
  assert.equal(current.selected.id, mainId);
  assert.equal(current.selection, 'thread');
  const missing = telemetry.snapshot({ threadId: 'absent' });
  assert.equal(missing.selected, null);
  assert.equal(missing.selection, 'thread');
  const manual = telemetry.snapshot({ threadId: mainId, sessionId: childId, recent: true });
  assert.equal(manual.selected.id, childId);
  assert.equal(manual.selection, 'requested');
  const recent = telemetry.snapshot({ threadId: childId, recent: true });
  assert.equal(recent.selected.id, mainId);
  assert.equal(recent.selection, 'recent');
});

test('tracks completion and interruption separately and clears the previous outcome on a new turn', t => {
  const { rollout, create } = fixture(t);
  const file = rollout(mainId, event('task_started', { turn_id: 'one' }));
  const telemetry = create();
  const current = () => telemetry.snapshot().selected;
  assert.equal(current().turnId, 'one');
  assert.equal(current().turnOutcome, null);
  fs.appendFileSync(file, event('task_complete', { turn_id: 'one' }));
  assert.equal(current().turnOutcome, 'completed');
  assert.equal(current().turnOutcomeAt, at);
  fs.appendFileSync(file, event('turn_started', { turn_id: 'two' }) + event('turn_complete', { turn_id: 'one' }));
  assert.equal(current().turnOutcome, null);
  assert.equal(current().status, 'working');
  assert.equal(current().turnId, 'two');
  assert.equal(current().turnOutcomeAt, null);
  fs.appendFileSync(file, event('turn_aborted', { turn_id: 'two' }));
  assert.equal(current().turnOutcome, 'aborted');
  assert.equal(current().turnOutcomeAt, at);
  assert.equal(current().status, 'idle');
  fs.appendFileSync(file, event('task_started', {}));
  assert.equal(current().turnId, at, 'legacy start events keep a stable identity');
});

test('preserves partial UTF-8 records, ignores unrelated rows, and handles truncation', t => {
  const { rollout, create } = fixture(t);
  const file = rollout(mainId, token(4));
  const telemetry = create();
  const current = () => telemetry.snapshot().selected;
  assert.equal(current().usage.total, 40);
  const line = Buffer.from(row('turn_context', { pad: 'x'.repeat(70_000), model: '测试模型' }));
  const split = line.indexOf(Buffer.from('试')) + 1;
  fs.appendFileSync(file, line.subarray(0, split));
  assert.equal(current().model, null);
  fs.appendFileSync(file, line.subarray(split));
  const unrelated = row('response_item', { type: 'message', text: 'do not render '.repeat(110_000) });
  fs.appendFileSync(file, unrelated + 'bad json\n' + token(5));
  assert.equal(current().usage.total, 50);
  assert.equal(current().model, '测试模型');
  assert.ok(!JSON.stringify(telemetry.snapshot()).includes('do not render'));
  rollout(mainId, event('task_complete', {}));
  assert.equal(current().usage.total, null);
  assert.equal(current().model, null);
  assert.equal(current().status, 'idle');
});

test('preserves actual quota windows and samples, with missing and expired limits handled separately', t => {
  const { rollout, create } = fixture(t);
  const file = rollout(mainId, row('token_usage_record', {
    thread_id: mainId, usage: { total_tokens: 10 },
    thread_token_usage: { total_tokens: 12345, input_tokens: 12002, reasoning_output_tokens: 0 },
  }) + event('token_count', { info: { total_token_usage: { total_tokens: 70 }, model_context_window: 20 },
    rate_limits: { limit_id: 'codex', primary: { window_minutes: 10080, used_percent: 0, resets_at: 4102444800 },
      secondary: { window_minutes: 300, used_percent: 80, resets_at: 1 } } }));
  const telemetry = create();
  const s = telemetry.snapshot().selected;
  assert.equal(s.usage.total, 12345);
  assert.equal(s.usage.cached, null);
  assert.equal(s.usage.reasoning, 0);
  assert.deepEqual(s.context, { used: 10, window: 20, percent: 50 });
  assert.deepEqual(s.limits, [{ name: 'codex', limitId: 'codex', windowMinutes: 10080, usedPercent: 0, resetsAt: '2100-01-01T00:00:00.000Z', sampledAt: at }]);
  fs.appendFileSync(file, event('context_compacted', {}) + event('token_count', { info: null, rate_limits: null }));
  assert.equal(telemetry.snapshot().selected.context.used, null);
});

test('starts safely inside very large records and detects truncate-plus-regrow with the same inode', t => {
  const { rollout, create } = fixture(t);
  const file = rollout(mainId, row('response_item', { text: 'x'.repeat(5 * 1024 * 1024) }) + token(8));
  const telemetry = create();
  assert.equal(telemetry.snapshot().selected.usage.total, 80);
  rollout(mainId, row('response_item', { text: 'y'.repeat(6 * 1024 * 1024) }) +
    event('token_count', { info: { last_token_usage: { total_tokens: 0 } } }));
  const s = telemetry.snapshot().selected;
  assert.equal(s.usage.total, null);
  assert.equal(s.context.used, 0);
  assert.equal(s.context.window, null);
  assert.equal(s.context.percent, null);
  assert.ok(fs.statSync(file).size > 6 * 1024 * 1024);
});

test('resolves paginated multi-UUID rollout files to the canonical thread, deduplicates segments, and reads thread_settings_applied model', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-observer-paginated-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, 'sessions', '2026', '12', '04');
  fs.mkdirSync(dir, { recursive: true });
  const seg1 = '01a23ff6-b767-7a13-8b08-4c83f50270ae';
  const seg2 = '01a24099-c878-7b24-9c19-5d94f61381bf';
  const page1 = path.join(dir, `rollout-2026-12-03T16-43-49-${mainId}.jsonl`);
  const page2 = path.join(dir, `rollout-2026-12-04T02-31-03-${mainId}_${seg1}.jsonl`);
  const page3 = path.join(dir, `rollout-2026-12-04T06-15-00-${mainId}_${seg1}_${seg2}.jsonl`);
  fs.writeFileSync(page1, row('session_meta', { id: mainId }, 0) + token(20));
  fs.utimesSync(page1, new Date('2026-12-03T16:45:00Z'), new Date('2026-12-03T16:45:00Z'));
  fs.writeFileSync(page2, row('session_meta', { id: mainId, history_base: { thread_id: mainId, end_ordinal_exclusive: 660 } }, 660) + token(55));
  fs.utimesSync(page2, new Date('2026-12-04T02:35:00Z'), new Date('2026-12-04T02:35:00Z'));
  fs.writeFileSync(page3, row('session_meta', { id: mainId, history_base: { thread_id: mainId, end_ordinal_exclusive: 990 } }, 990) +
    event('thread_settings_applied', { thread_id: mainId, thread_settings: { model: 'gpt-6.2-astra' } }, 991) +
    token(88));
  fs.utimesSync(page3, new Date('2026-12-04T06:20:00Z'), new Date('2026-12-04T06:20:00Z'));

  const telemetry = createTelemetry({ home, refreshMs: 0 });
  const snap = telemetry.snapshot({ recent: true });
  assert.deepEqual(snap.sessions.map(s => s.id), [mainId]);
  assert.equal(snap.selected.id, mainId);
  assert.equal(snap.selected.model, 'gpt-6.2-astra');
  assert.equal(snap.selected.context.percent, 88);
  assert.equal(snap.selected.usage.total, 880);

  const byThread = telemetry.snapshot({ threadId: mainId });
  assert.equal(byThread.selection, 'thread');
  assert.equal(byThread.selected.context.percent, 88);
});

const rowAt = (time, type, payload) => JSON.stringify({ timestamp: new Date(time).toISOString(), type, payload }) + '\n';
const eventAt = (time, type, data) => rowAt(time, 'event_msg', { type, ...data });
const limitsAt = (time, used, extra = {}) => eventAt(time, 'token_count', { info: null,
  rate_limits: { limit_id: 'codex', primary: { window_minutes: 300, used_percent: used, resets_at: 4102444800 }, ...extra } });
const touch = (file, time) => fs.utimesSync(file, new Date(time), new Date(time));

test('quota is account-wide: every chat shows the newest sample, including chats that never reported one', t => {
  const { rollout, create } = fixture(t);
  const thirdId = '00000000-0000-0000-0000-000000000003';
  const old = rollout(mainId, limitsAt('2026-01-03T00:01:00Z', 90));
  rollout(childId, limitsAt('2026-01-03T00:02:00Z', 20));
  touch(old, Date.now() - 60_000);
  const quiet = rollout(thirdId, event('task_started', { turn_id: 'q' }));
  touch(quiet, Date.now() - 120_000);
  const telemetry = create();
  assert.equal(telemetry.snapshot({ sessionId: mainId }).selected.quotaRemainingPercent, 80);
  const fresh = telemetry.snapshot({ sessionId: thirdId }).selected;
  assert.equal(fresh.quotaRemainingPercent, 80);
  assert.equal(fresh.limits[0].sampledAt, '2026-01-03T00:02:00.000Z');
  // A later sample in any chat replaces the whole account snapshot.
  fs.appendFileSync(old, limitsAt('2026-01-03T00:03:00Z', 50));
  assert.equal(telemetry.snapshot({ sessionId: thirdId }).selected.quotaRemainingPercent, 50);
});

test('clamps overshooting usage and honors a reached limit unless credits can pay for requests', t => {
  const { rollout, create } = fixture(t);
  const file = rollout(mainId, limitsAt('2026-01-03T00:01:00Z', 104));
  const telemetry = create();
  const current = () => telemetry.snapshot().selected;
  assert.equal(current().limits[0].usedPercent, 100);
  assert.equal(current().quotaRemainingPercent, 0);
  fs.appendFileSync(file, limitsAt('2026-01-03T00:02:00Z', -3));
  assert.equal(current().quotaRemainingPercent, 100);
  fs.appendFileSync(file, limitsAt('2026-01-03T00:03:00Z', 30, { rate_limit_reached_type: 'workspace_member_usage_limit_reached',
    credits: { has_credits: false, unlimited: false, balance: '0' } }));
  assert.equal(current().quotaRemainingPercent, 0);
  assert.deepEqual(current().credits, { unlimited: false, available: false, balance: 0 });
  fs.appendFileSync(file, limitsAt('2026-01-03T00:04:00Z', 30, { rate_limit_reached_type: 'workspace_member_usage_limit_reached',
    credits: { has_credits: true, unlimited: false, balance: '12.5' } }));
  assert.equal(current().quotaRemainingPercent, 70);
  assert.deepEqual(current().credits, { unlimited: false, available: true, balance: 12.5 });
  fs.appendFileSync(file, limitsAt('2026-01-03T00:05:00Z', 30));
  assert.equal(current().credits, null);
});

test('the shared widget stays on a running or just-finished chat until another chat starts a newer turn', t => {
  const { rollout, create } = fixture(t);
  const now = Date.now();
  const a = rollout(mainId, eventAt(now - 5_000, 'task_started', { turn_id: 'a1' }));
  const b = rollout(childId, eventAt(now - 60_000, 'task_started', { turn_id: 'b1' }));
  touch(a, now - 1_000);
  touch(b, now - 2_000);
  const telemetry = create();
  const recent = () => telemetry.snapshot({ recent: true }).selected.id;
  assert.equal(recent(), mainId);
  // B writes output for an older turn while A still works: stay with A.
  fs.appendFileSync(b, token(3));
  touch(b, now + 1_000);
  assert.equal(recent(), mainId);
  // A turn that starts after A's makes B the chat the user is in.
  fs.appendFileSync(b, eventAt(now, 'task_started', { turn_id: 'b2' }) + eventAt(now, 'task_complete', { turn_id: 'b2' }));
  touch(b, now + 2_000);
  assert.equal(recent(), childId);
  // B just finished: A's background writes do not steal the view yet...
  fs.appendFileSync(a, token(4));
  touch(a, now + 3_000);
  assert.equal(recent(), childId);
  // ...but once B's result is older than the hold, the latest chat wins again.
  fs.appendFileSync(b, eventAt(now - 20_000, 'task_complete', { turn_id: 'b2' }));
  touch(b, now + 2_000);
  assert.equal(recent(), mainId);
});

test('between full scans only recent day folders and hot rollouts are listed; a requested missing chat forces a rescan', t => {
  const { rollout } = fixture(t);
  const a = rollout(mainId, token(5));
  const home = path.dirname(path.dirname(path.dirname(path.dirname(path.dirname(a)))));
  const root = path.join(home, 'sessions');
  const telemetry = createTelemetry({ home, threadId: '', refreshMs: 0, fullScanMs: 3_600_000 });
  assert.equal(telemetry.snapshot().selected.id, mainId);
  const listed = [];
  const readdir = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (dir, ...rest) => { listed.push(path.resolve(dir)); return readdir(dir, ...rest); });

  const day = new Date();
  const today = path.join(root, String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0'));
  fs.mkdirSync(today, { recursive: true });
  const newId = '00000000-0000-0000-0000-00000000000b';
  fs.writeFileSync(path.join(today, 'rollout-now-' + newId + '.jsonl'), row('session_meta', { id: newId }, 0) + token(9));
  const snap = telemetry.snapshot({ recent: true });
  assert.equal(snap.selected.id, newId);
  assert.ok(!listed.includes(path.resolve(root)), 'no walk of the whole history');

  const lateId = '00000000-0000-0000-0000-00000000000c';
  const archive = path.join(root, '2025', '06', '01');
  fs.mkdirSync(archive, { recursive: true });
  fs.writeFileSync(path.join(archive, 'rollout-old-' + lateId + '.jsonl'), row('session_meta', { id: lateId }, 0) + token(7));
  assert.ok(!telemetry.snapshot({ recent: true }).sessions.some(s => s.id === lateId));
  const requested = telemetry.snapshot({ sessionId: lateId });
  assert.equal(requested.selected.id, lateId);
  assert.equal(requested.selected.context.percent, 7);
  assert.ok(listed.includes(path.resolve(root)));

  // A hot rollout's new writes reorder the list without a full scan.
  listed.length = 0;
  fs.appendFileSync(a, token(6));
  touch(a, Date.now() + 5_000);
  assert.equal(telemetry.snapshot({ recent: true }).sessions[0].id, mainId);
  assert.ok(!listed.includes(path.resolve(root)));
});

test('recovers the model of a huge rollout whose last turn_context precedes the tail window', t => {
  const { rollout, create } = fixture(t);
  rollout(mainId, row('turn_context', { model: 'deep-model' }) + row('response_item', { type: 'turn_context', model: 'decoy' }) +
    row('response_item', { text: 'x'.repeat(5 * 1024 * 1024) }) + token(8));
  const s = create().snapshot().selected;
  assert.equal(s.model, 'deep-model');
  assert.equal(s.usage.total, 80);
});
