'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');

test('Codex opens the native panel on demand, preserves the caller, and returns only text in standalone mode', { timeout: 15000 }, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-observer-mcp-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const dir = path.join(home, 'sessions');
  fs.mkdirSync(dir);
  const hubHome = path.join(home, '统一概览 & test');
  fs.mkdirSync(hubHome);
  const entry = path.join(hubHome, 'overview.cjs');
  const calls = path.join(hubHome, 'calls.jsonl');
  fs.writeFileSync(entry, [
    "const args = process.argv.slice(2);",
    "require('node:fs').appendFileSync(require('node:path').join(__dirname, 'calls.jsonl'), JSON.stringify(args) + '\\n');",
  ].join('\n'));
  const records = [
    {type: 'session_meta', payload: {id}},
    {type: 'event_msg', payload: {type: 'user_message', message: 'PRIVATE_FIXTURE_TEXT'}},
    {type: 'turn_context', payload: {model: 'test-model'}},
    {type: 'event_msg', payload: {type: 'token_count', info: {
      last_token_usage: {total_tokens: 5}, total_token_usage: {total_tokens: 222}, model_context_window: 20
    }}}
  ];
  fs.writeFileSync(path.join(dir, 'rollout-' + id + '.jsonl'), records.map(row => JSON.stringify(row)).join('\n') + '\n');
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'mcp.cjs')], {
    env: {...process.env, CODEX_HOME: home, CODEX_THREAD_ID: '', CODEX_OBSERVER_NO_WIDGET: '1', JIMI_OBSERVER_HOME: hubHome},
    stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true
  });
  const exited = once(child, 'exit');
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const output = createInterface({input: child.stdout})[Symbol.asyncIterator]();
  let serial = 0;
  async function request(method, params = {}) {
    child.stdin.write(JSON.stringify({jsonrpc: '2.0', id: ++serial, method, params}) + '\n');
    const {value} = await output.next();
    const msg = JSON.parse(value);
    assert.equal(msg.id, serial);
    assert.ok(!msg.error, JSON.stringify(msg.error));
    return msg.result;
  }
  const init = await request('initialize', {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'test', version: '1'}});
  assert.equal(init.protocolVersion, '2025-06-18');
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  assert.deepEqual((await request('tools/list')).tools.map(tool => tool.name).sort(), ['get_status', 'open_dashboard']);
  const caller = {_meta: {threadId: id}};
  const status = await request('tools/call', {name: 'get_status', ...caller});
  const data = JSON.parse(status.content[0].text);
  assert.equal(data.selection, 'thread');
  assert.equal(data.selected.usage.total, 222);
  assert.ok(!status.content[0].text.includes('PRIVATE_FIXTURE_TEXT'));

  const otherThread = await request('tools/call', {name: 'get_status', _meta: {threadId: 'unrecorded'}});
  assert.deepEqual(JSON.parse(otherThread.content[0].text), {selection: 'thread', selected: null});
  assert.equal(fs.existsSync(calls), false, 'Initializing MCP and reading status must not start the shared hub');
  for (const metadata of [caller, {}]) {
    const result = await request('tools/call', {name: 'open_dashboard', ...metadata});
    assert.equal(result.content[0].text, '已打开本机观察面板。');
  }
  assert.deepEqual(fs.readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line)), [
    ['--open', 'codex', '--thread', id], ['--open', 'codex'],
  ]);
  fs.writeFileSync(entry, 'process.exit(1)');
  const failed = await request('tools/call', {name: 'open_dashboard', ...caller});
  assert.ok(failed.isError);
  assert.doesNotMatch(failed.content[0].text, /https?:/);
  fs.unlinkSync(entry);
  const summary = await request('tools/call', {name: 'open_dashboard', ...caller});
  assert.match(summary.content[0].text, /test-model.*222.*25%/);
  assert.doesNotMatch(summary.content[0].text, /PRIVATE_FIXTURE_TEXT|https?:/);
  const missing = await request('tools/call', {name: 'open_dashboard', _meta: {threadId: 'unrecorded'}});
  assert.match(missing.content[0].text, /暂无用量采样/);
  child.stdin.end();
  assert.equal((await exited)[0], 0);
});
