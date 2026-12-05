'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { ClaudeTelemetryEngine, formatLocalDateKey } = require('../server/telemetry.cjs');

const DAY = 86400000;
const iso = (ms) => new Date(ms).toISOString();

function assistant(t, { id, req, usage = [10, 0, 100, 5], stop = 'end_turn', block = { type: 'text', text: 'ok' } }) {
  const [input_tokens, cache_creation_input_tokens, cache_read_input_tokens, output_tokens] = usage;
  return { type: 'assistant', timestamp: iso(t), requestId: req, message: { id, role: 'assistant', model: 'claude-opus-4-5',
    stop_reason: stop, content: [block], usage: { input_tokens, cache_creation_input_tokens, cache_read_input_tokens, output_tokens } } };
}
const user = (t, content, extra = {}) => ({ type: 'user', timestamp: iso(t), message: { role: 'user', content }, ...extra });
const total = (u) => u.reduce((a, b) => a + b, 0);

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-usage-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'projects', 'D--work-demo');
  fs.mkdirSync(project, { recursive: true });
  const write = (name, rows, mtimeMs) => {
    const fp = path.join(project, name + '.jsonl');
    fs.writeFileSync(fp, rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r)) + '\n').join(''));
    if (mtimeMs) fs.utimesSync(fp, new Date(mtimeMs), new Date(mtimeMs));
    return fp;
  };
  const engine = (extra = {}) => new ClaudeTelemetryEngine({ claudeCodeDir: root, desktopDataDirs: [], stateDir: root, readOnly: true, ...extra });
  return { root, project, write, engine };
}

test('one API response split over several JSONL lines is counted once, distinct responses each once', (t) => {
  const { write, engine } = fixture(t);
  const base = Date.now() - 3600000;
  const r1 = [12, 300, 4000, 50];
  const r2 = [3, 20, 4350, 9];
  write('s1', [
    user(base, '修一下登录页'),
    assistant(base + 1000, { id: 'msg_1', req: 'req_1', usage: r1, stop: 'tool_use', block: { type: 'thinking', thinking: 'hmm' } }),
    assistant(base + 2000, { id: 'msg_1', req: 'req_1', usage: r1, stop: 'tool_use', block: { type: 'text', text: '先看看' } }),
    assistant(base + 3000, { id: 'msg_1', req: 'req_1', usage: r1, stop: 'tool_use', block: { type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: 'a.js' } } }),
    user(base + 4000, [{ type: 'tool_result', tool_use_id: 'tu1', content: 'x' }]),
    assistant(base + 5000, { id: 'msg_2', req: 'req_2', usage: r2 }),
    assistant(base + 6000, { id: 'msg_2', req: 'req_2', usage: r2 }),
    // A proxy reusing one message id for a different request must still count both.
    assistant(base + 7000, { id: 'msg_2', usage: [1, 1, 1, 1] })
  ]);
  const e = engine();
  e.refreshIndex(true, { fullSync: true });
  const s = e.getStatus({ noBackfill: true }).conversations[0];
  assert.equal(s.steps, 3);
  assert.equal(s.totalTokens, total(r1) + total(r2) + 4);
  assert.equal(s.totalOutputTokens, 50 + 9 + 1);
  assert.equal(s.contextTokens, 4);
  const daily = e.getDailyTokens({ days: 7, noRefresh: true, force: true });
  assert.equal(daily.allTime.totalTokens, s.totalTokens);
  const day = daily.days.find((d) => d.date === formatLocalDateKey(base));
  assert.equal(day.steps, 3);
  assert.equal(day.rounds, 1);
});

test('responses and prompts copied into a resumed session count once in daily totals and survive either file disappearing', (t) => {
  const { write, engine } = fixture(t);
  const d1 = Date.now() - 3 * DAY;
  const d2 = Date.now() - DAY;
  const r1 = [5, 100, 1000, 20], r2 = [6, 50, 1200, 30], r3 = [7, 10, 1500, 40];
  const copied = [user(d1, '第一天的需求', { uuid: 'u1' }), assistant(d1 + 1000, { id: 'msg_a', req: 'req_a', usage: r1 }),
    user(d1 + 2000, '继续', { uuid: 'u2' }), assistant(d1 + 3000, { id: 'msg_b', req: 'req_b', usage: r2 })];
  const original = write('original', copied, d1 + 4000);
  const resumedRows = [...copied, user(d2, '第二天接着做', { uuid: 'u3' }), assistant(d2 + 1000, { id: 'msg_c', req: 'req_c', usage: r3 })];
  const resumed = write('resumed', resumedRows, d2 + 2000);
  const e = engine();
  e.refreshIndex(true, { fullSync: true });
  const byId = Object.fromEntries(e.getStatus({ noBackfill: true }).conversations.map((c) => [c.id, c]));
  assert.equal(byId.original.totalTokens, total(r1) + total(r2));
  assert.equal(byId.resumed.totalTokens, total(r1) + total(r2) + total(r3));
  const days = () => {
    const d = e.getDailyTokens({ days: 7, noRefresh: true, force: true });
    const first = d.days.find((x) => x.date === formatLocalDateKey(d1));
    return [d.allTime.totalTokens, first.totalTokens, first.rounds];
  };
  const all = [total(r1) + total(r2) + total(r3), total(r1) + total(r2), 2];
  assert.deepEqual(days(), all);
  assert.deepEqual(Object.keys(e.fileCache.get(original).sharedUsage).map((k) => e.usageOwners.get(k)), Array(4).fill(resumed));

  // The newer resumed file was read first and owns the copies; rewritten without them, the original takes over.
  write('resumed', [assistant(d2 + 1000, { id: 'msg_c', req: 'req_c', usage: r3 })], d2 + 3000);
  e.refreshIndex(true, { fullSync: true });
  assert.deepEqual(days(), all);
  fs.rmSync(resumed);
  e.refreshIndex(true, { fullSync: true });
  assert.deepEqual(days(), [total(r1) + total(r2), total(r1) + total(r2), 2]);

  // Re-created after the original owns the copies, then the original vanishes: the copies are adopted back.
  write('resumed', resumedRows, d2 + 2000);
  e.refreshIndex(true, { fullSync: true });
  assert.deepEqual(days(), all);
  fs.rmSync(original);
  e.refreshIndex(true, { fullSync: true });
  assert.deepEqual(days(), all);
  assert.equal(e.getStatus({ noBackfill: true }).conversations[0].totalTokens, all[0]);
});

test('the index cache round-trips de-duplicated totals and older cache versions are rebuilt', (t) => {
  const { root, write, engine } = fixture(t);
  const base = Date.now() - DAY;
  const r = [1, 2, 3, 4];
  const rows = [user(base, '你好'), assistant(base + 1, { id: 'm', req: 'q', usage: r }), assistant(base + 2, { id: 'm', req: 'q', usage: r })];
  write('a', rows, base + 5);
  write('b', rows, base + 10);
  const cachePath = path.join(root, 'index_cache.json');
  fs.writeFileSync(cachePath, JSON.stringify({ version: 2, files: { stale: { id: 'stale', dailyUsage: {} } } }));
  const first = engine({ readOnly: false });
  t.after(() => first.dispose());
  assert.equal(first.fileCache.size, 0);
  first.refreshIndex(true, { fullSync: true });
  first.dirtyCache = true;
  first.saveIndexCacheSync();
  const second = engine();
  assert.equal(second.fileCache.size, 2);
  assert.equal(second.getDailyTokens({ days: 3, noRefresh: true, force: true }).allTime.totalTokens, total(r));
  assert.deepEqual([...second.fileCache.values()].map((e) => e.steps), [1, 1]);
});

test('an I/O error part-way through a read leaves the cached entry untouched and nothing is counted twice', (t) => {
  const { write, engine } = fixture(t);
  const base = Date.now() - 3600000;
  const a = [1, 0, 10, 1], b = [2, 0, 20, 2], c = [3, 0, 30, 3];
  const head = [user(base, '开始'), assistant(base + 1, { id: 'a', req: 'ra', usage: a })];
  const fp = write('s', head);
  const e = engine();
  e.refreshIndex(true, { fullSync: true });
  const padding = JSON.stringify({ type: 'queue-operation', timestamp: iso(base + 3), pad: 'x'.repeat(4000) });
  fs.appendFileSync(fp, [assistant(base + 2, { id: 'b', req: 'rb', usage: b }), ...Array(200).fill(padding),
    assistant(base + 4, { id: 'c', req: 'rc', usage: c })].map((r) => (typeof r === 'string' ? r : JSON.stringify(r)) + '\n').join(''));
  const realRead = fs.readSync;
  let calls = 0;
  const mock = t.mock.method(fs, 'readSync', (...args) => {
    if (++calls === 2) throw Object.assign(new Error('locked by antivirus'), { code: 'EBUSY' });
    return realRead(...args);
  });
  assert.equal(e._updateFileIncremental(fp, 'D--work-demo', fs.statSync(fp)).changed, false);
  assert.equal(e.fileCache.get(fp).totalTokens, total(a));
  assert.equal(e.usageOwners.size, 1);
  mock.mock.restore();
  assert.equal(e._updateFileIncremental(fp, 'D--work-demo', fs.statSync(fp)).changed, true);
  assert.equal(e.fileCache.get(fp).totalTokens, total(a) + total(b) + total(c));
  assert.equal(e.getDailyTokens({ days: 2, noRefresh: true, force: true }).allTime.totalTokens, total(a) + total(b) + total(c));
});

test('cold start stays within the sync byte budget and huge logs hydrate in background slices', async (t) => {
  const { write, engine } = fixture(t);
  const base = Date.now() - 60000;
  const pad = JSON.stringify({ type: 'data-flow-records', pad: 'y'.repeat(16000) });
  const huge = 'z'.repeat(3 * 1024 * 1024);
  const rows = [user(base, '大日志'), assistant(base + 1, { id: 'h1', req: 'r1', stop: 'tool_use',
    block: { type: 'tool_use', id: 'tb', name: 'Bash', input: { command: 'npm test' } } })];
  for (let i = 0; i < 1250; i++) rows.push(pad); // ~20MB, over the 18MB cold budget
  rows.push(JSON.stringify({ type: 'queue-operation', pad: huge })); // one line longer than a slice
  rows.push(user(base + 2, [{ type: 'tool_result', tool_use_id: 'tb', content: 'ok' }]));
  rows.push(assistant(base + 3, { id: 'h2', req: 'r2', usage: [1, 1, 1, 1] }));
  const fp = write('huge', rows, base + 4);

  const cold = engine();
  t.after(() => cold.dispose());
  const started = Date.now();
  cold.refreshIndex(true);
  assert.ok(!cold.fileCache.has(fp), 'the over-budget log must not be parsed inside the listen callback');
  assert.equal(cold.backfillQueue.length, 1);
  while (cold.backfillQueue.length) await new Promise((r) => setTimeout(r, 20));
  assert.ok(Date.now() - started < 20000);
  const done = cold.fileCache.get(fp);
  assert.equal(done.hydrating, false);
  assert.equal(done.steps, 2);
  assert.equal(done.rounds, 1);

  // Callers that never run background hydration still get the hottest sessions synchronously.
  const oneShot = engine();
  oneShot.refreshIndex(true, { noBackfill: true });
  assert.equal(oneShot.fileCache.get(fp).steps, 2);

  // While a log is only partly read, its stale pending tools must not raise alerts or a working state.
  const partial = engine();
  const st = fs.statSync(fp);
  assert.equal(partial._updateFileIncremental(fp, 'D--work-demo', st, 1024 * 1024).changed, true);
  assert.equal(partial.fileCache.get(fp).hydrating, true);
  const conv = partial._buildConversationSummary(partial.fileCache.get(fp), Date.now());
  assert.deepEqual([conv.waitState, conv.isThinking], [null, false]);
  let guard = 0;
  while (partial.fileCache.get(fp).hydrating && guard++ < 100) partial._updateFileIncremental(fp, 'D--work-demo', st, 256 * 1024);
  assert.equal(partial.fileCache.get(fp).steps, 2);
  assert.equal(partial.fileCache.get(fp).offset, st.size);
});

test('Smart Handoff and the context breakdown read a cold, over-budget live session to its end', (t) => {
  const { write, engine } = fixture(t);
  const now = Date.now();
  const oldFp = write('old', [user(now - 3600000, '旧会话的需求'), assistant(now - 3599000, { id: 'o1', req: 'ro' })], now - 3598000);
  const pad = JSON.stringify({ type: 'data-flow-records', pad: 'y'.repeat(16000) });
  const rows = [user(now - 3 * 3600000, '早期需求'), assistant(now - 3 * 3600000 + 1000, { id: 'b1', req: 'rb1' })];
  for (let i = 0; i < 1250; i++) rows.push(pad); // ~20MB, over the 18MB cold budget
  rows.push(user(now - 2000, '当前会话最新需求'), assistant(now - 1000, { id: 'b2', req: 'rb2', block: { type: 'text', text: '登录页已改完' } }));
  const fp = write('big', rows, now);
  const latest = (e, res) => {
    assert.equal(res.convId, 'big');
    assert.match(res.markdown, /当前会话最新需求/);
    assert.match(res.markdown, /登录页已改完/);
    assert.equal(e.fileCache.get(fp).hydrating, false);
    assert.equal(e.backfillQueue.length, 0);
  };
  const open = () => {
    const e = engine();
    t.after(() => e.dispose());
    return e;
  };

  // Cold: the live log is only queued for backfill when the user asks.
  const cold = open();
  latest(cold, cold.buildHandoffSummary(''));
  const queued = open();
  queued.refreshIndex(true);
  assert.ok(!queued.fileCache.has(fp));
  const bd = queued.getContextBreakdown('big');
  assert.equal(bd.ok, true);
  assert.equal(bd.conversation.id, 'big');
  assert.equal(bd.conversation.steps, 2);

  // Part-read: its early events must not lose to an older, fully parsed session or stand in for the latest ones.
  const partial = open();
  partial.refreshIndex(true);
  assert.equal(partial._updateFileIncremental(fp, 'D--work-demo', fs.statSync(fp), 1024 * 1024).changed, true);
  assert.equal(partial.fileCache.get(fp).hydrating, true);
  latest(partial, partial.buildHandoffSummary(''));
  const sliced = open();
  sliced.refreshIndex(true);
  sliced._updateFileIncremental(fp, 'D--work-demo', fs.statSync(fp), 1024 * 1024);
  latest(sliced, sliced.buildHandoffSummary('big'));

  // The only session left, part-read and now locked: hand off what was read rather than report no session.
  fs.rmSync(oldFp);
  const locked = open();
  locked._updateFileIncremental(fp, 'D--work-demo', fs.statSync(fp), 1024 * 1024);
  const realOpen = fs.openSync;
  t.mock.method(fs, 'openSync', (p, ...rest) => {
    if (p === fp) throw Object.assign(new Error('locked by antivirus'), { code: 'EBUSY' });
    return realOpen(p, ...rest);
  });
  const res = locked.buildHandoffSummary('');
  assert.deepEqual([res.ok, res.convId, locked.fileCache.get(fp).hydrating], [true, 'big', true]);
  assert.match(res.markdown, /早期需求/);
});
