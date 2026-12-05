'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { ClaudeTelemetryEngine } = require('../server/telemetry.cjs');

const iso = (ms) => new Date(ms).toISOString();
const T0 = Date.now() - 3600000;
const usage = { input_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 100, output_tokens: 7 };
let seq = 0;

const prompt = (t, text, mode = 'default') => ({ type: 'user', timestamp: iso(t), permissionMode: mode, origin: { kind: 'human' },
  message: { role: 'user', content: text } });
const toolUse = (t, name, input = {}) => ({ type: 'assistant', timestamp: iso(t), requestId: 'r' + ++seq, message: { id: 'm' + seq,
  role: 'assistant', model: 'claude-opus-4-5', stop_reason: 'tool_use', usage, content: [{ type: 'tool_use', id: 'tu_' + name + seq, name, input }] } });
const reply = (t, text = '好了') => ({ type: 'assistant', timestamp: iso(t), requestId: 'r' + ++seq, message: { id: 'm' + seq,
  role: 'assistant', model: 'claude-opus-4-5', stop_reason: 'end_turn', usage, content: [{ type: 'text', text }] } });
const result = (t, use, extra = {}) => ({ type: 'user', timestamp: iso(t), ...extra,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: use.message.content[0].id, content: 'ok' }] } });

function session(t, rows, desktop = null) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-activity-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'projects', 'D--work-demo');
  fs.mkdirSync(project, { recursive: true });
  const id = 'sess-' + ++seq;
  const fp = path.join(project, id + '.jsonl');
  const desktopDir = path.join(root, 'desktop');
  if (desktop) {
    fs.mkdirSync(path.join(desktopDir, 'claude-code-sessions', 'acct'), { recursive: true });
    fs.writeFileSync(path.join(desktopDir, 'claude-code-sessions', 'acct', 'local_1.json'),
      JSON.stringify({ sessionId: 'local_1', cliSessionId: id, lastActivityAt: 0, ...desktop }));
  }
  const engine = new ClaudeTelemetryEngine({ claudeCodeDir: root, desktopDataDirs: [desktopDir], stateDir: root, readOnly: true });
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  const write = (lines) => {
    fs.writeFileSync(fp, lines.map((r) => JSON.stringify(r) + '\n').join(''));
    const last = Math.max(...lines.map((r) => Date.parse(r.timestamp)));
    fs.utimesSync(fp, new Date(last), new Date(last));
  };
  write(rows);
  return {
    engine, write,
    at(ms) {
      clock = ms;
      return engine.getStatus({ force: true, noBackfill: true }).conversations.find((c) => c.id === id);
    }
  };
}

test('a long auto-approved tool run keeps the turn working instead of raising a false approval alert', (t) => {
  const bash = toolUse(T0 + 1000, 'Bash', { command: 'npm test' });
  const s = session(t, [prompt(T0, '跑一下测试', 'auto'), bash]);
  const c = s.at(T0 + 61000);
  assert.deepEqual([c.waitState, c.isThinking], [null, true]);
  s.write([prompt(T0, '跑一下测试', 'auto'), bash, result(T0 + 62000, bash), reply(T0 + 63000)]);
  const done = s.at(T0 + 64000);
  assert.deepEqual([done.isThinking, done.turnEndedAt], [false, T0 + 63000]);
});

test('approval alerts follow the permission mode, the tool kind and saved rules', (t) => {
  const check = (mode, name, waitMs, rows = [], desktop = null) => {
    const use = toolUse(T0 + 1000, name, { command: 'ls' });
    const c = session(t, [prompt(T0, '做事', mode), ...rows, use], desktop).at(T0 + 1000 + waitMs);
    return c.waitState ? c.waitState.kind : (c.isThinking ? 'working' : 'idle');
  };
  assert.equal(check('default', 'Bash', 3000), 'working');
  assert.equal(check('default', 'Bash', 6000), 'command');
  assert.equal(check('default', 'Agent', 60000), 'working');
  assert.equal(check('default', 'WebSearch', 8000), 'permission');
  assert.equal(check('bypassPermissions', 'AskUserQuestion', 500), 'question');
  assert.equal(check('bypassPermissions', 'Bash', 60000), 'working');
  assert.equal(check('acceptEdits', 'Edit', 30000), 'working');
  assert.equal(check('acceptEdits', 'Bash', 30000), 'command');
  assert.equal(check('plan', 'ExitPlanMode', 100), 'review');
  // The Desktop session's current mode wins over the mode recorded with the prompt.
  assert.equal(check('default', 'Bash', 30000, [], { permissionMode: 'bypassPermissions' }), 'working');
  const earlier = toolUse(T0 + 200, 'mcp__browser__click');
  const allowed = [earlier, result(T0 + 300, earlier, { permissionDecision: { decision: 'accept', source: 'config', reasonType: 'rule' } })];
  assert.equal(check('default', 'mcp__browser__click', 30000, allowed), 'working');
  assert.equal(check('default', 'mcp__browser__type', 30000, allowed), 'browser');
});

test('a long silent generation still counts as working; an interrupt or local command does not', (t) => {
  const bash = toolUse(T0 + 1000, 'Bash');
  const s = session(t, [prompt(T0, '分析一下'), bash, result(T0 + 2000, bash)]);
  assert.equal(s.at(T0 + 62000).isThinking, true);
  assert.equal(s.at(T0 + 2000 + 4 * 60000).isThinking, false);
  s.write([prompt(T0, '分析一下'), { type: 'user', timestamp: iso(T0 + 3000), message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } }]);
  assert.equal(s.at(T0 + 4000).isThinking, false);
  s.write([prompt(T0, '/model'), { type: 'user', timestamp: iso(T0 + 100), message: { role: 'user', content: '<command-name>/model</command-name>\n<command-args></command-args>' } },
    { type: 'user', timestamp: iso(T0 + 200), message: { role: 'user', content: '<local-command-stdout>Set model to Opus</local-command-stdout>' } }]);
  assert.equal(s.at(T0 + 1000).isThinking, false);
});

test('injected user-role text is neither a round nor part of the handoff requirements', (t) => {
  const s = session(t, [
    prompt(T0, '帮我重构支付模块'),
    { type: 'user', timestamp: iso(T0 + 100), isMeta: true, message: { role: 'user', content: [{ type: 'text', text: '# Workflow authoring reference 技能正文' }] } },
    { type: 'user', timestamp: iso(T0 + 200), origin: { kind: 'task-notification' }, message: { role: 'user', content: '<task-notification>后台任务完成</task-notification>' } },
    { type: 'user', timestamp: iso(T0 + 300), isMeta: true, origin: { kind: 'peer' }, message: { role: 'user', content: 'Another Claude session sent a message' } },
    { type: 'user', timestamp: iso(T0 + 400), isMeta: true, message: { role: 'user', content: '<local-command-caveat>Caveat</local-command-caveat>' } },
    { type: 'user', timestamp: iso(T0 + 500), message: { role: 'user', content: '<command-name>/cost</command-name>' } },
    { type: 'user', timestamp: iso(T0 + 600), isCompactSummary: true, message: { role: 'user', content: 'This session is being continued from a previous conversation' } },
    { type: 'user', timestamp: iso(T0 + 700), message: { role: 'user', content: '<task-notification>旧版通知</task-notification>' } },
    { type: 'user', timestamp: iso(T0 + 750), promptSource: 'system', message: { role: 'user', content: '系统转发的消息' } },
    reply(T0 + 800),
    prompt(T0 + 900, '再补上单元测试'),
    reply(T0 + 1000)
  ]);
  const c = s.at(T0 + 2000);
  assert.equal(c.rounds, 2);
  assert.equal(c.title, '帮我重构支付模块');
  const md = s.engine.buildHandoffSummary(c.id).markdown;
  assert.match(md, /1\. 帮我重构支付模块\n2\. 再补上单元测试\n/);
  assert.doesNotMatch(md, /Workflow authoring|后台任务|Another Claude|Caveat|cost|continued|旧版通知|系统转发/);
  const today = s.engine.getDailyTokens({ days: 2, noRefresh: true, force: true }).days.find((d) => d.rounds);
  assert.equal(today.rounds, 2);
});
