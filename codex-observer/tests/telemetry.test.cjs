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
  assert.equal(current().turnOutcome, null);
  fs.appendFileSync(file, event('task_complete', { turn_id: 'one' }));
  assert.equal(current().turnOutcome, 'completed');
  assert.equal(current().turnOutcomeAt, at);
  fs.appendFileSync(file, event('turn_started', { turn_id: 'two' }) + event('turn_complete', { turn_id: 'one' }));
  assert.equal(current().turnOutcome, null);
  assert.equal(current().status, 'working');
  assert.equal(current().turnOutcomeAt, null);
  fs.appendFileSync(file, event('turn_aborted', { turn_id: 'two' }));
  assert.equal(current().turnOutcome, 'aborted');
  assert.equal(current().turnOutcomeAt, at);
  assert.equal(current().status, 'idle');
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
