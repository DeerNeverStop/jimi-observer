'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { activeAction, captureContext } = require('../src/context.cjs');

class Range {
  constructor(a, b, c, d) {
    this.start = { line: a, character: b };
    this.end = { line: c, character: d };
    this.active = this.end;
    this.isEmpty = a === c && b === d;
  }
  contains(item) {
    if (item.start) return this.contains(item.start) && this.contains(item.end);
    return item.line >= this.start.line && item.line <= this.end.line;
  }
}

function fixture(lines = ['function add(a) {', '  return a + 1;', '}']) {
  const uri = { toString: () => 'untitled:sample' };
  const doc = { uri, version: 1, lineCount: lines.length, isDirty: true,
    lineAt: n => ({ range: new Range(n, 0, n, lines[n].length) }),
    getText: range => lines[range.start.line].slice(range.start.character, range.end.character) };
  const editor = { document: doc, selection: new Range(1, 2, 1, 2) };
  let listener;
  const api = {
    Range, SymbolKind: { Function: 11, Method: 5, Constructor: 8 },
    window: { activeTextEditor: editor }, workspace: { asRelativePath: () => 'sample', textDocuments: [doc] },
    commands: { executeCommand: async () => [] },
    debug: { onDidChangeActiveStackItem: fn => { listener = fn; return { dispose() { listener = null; } }; } },
  };
  const selectFrame = frame => { api.debug.activeStackItem = frame; listener?.(frame); };
  return { api, editor, doc, selectFrame };
}

test('selection wins over a paused debugger and reads exact unsaved columns without requesting DAP', async () => {
  const { api, editor, selectFrame } = fixture(['a', 'prefix SELECTED suffix']);
  editor.selection = new Range(1, 7, 1, 15);
  selectFrame({ frameId: 1, threadId: 2, session: { id: 'debug-session' } });
  assert.equal(activeAction(api).kind, 'selection');
  const result = await captureContext(api);
  assert.match(result.query, /2 \| SELECTED/);
  assert.match(result.query, /未保存/);
  assert.doesNotMatch(result.query, /prefix|suffix/);
  assert.equal(result.range, editor.selection);
});

test('nested symbol, missing provider, no open file, and large buffers', async () => {
  const { api, editor } = fixture();
  api.commands.executeCommand = async () => [{
    kind: 11, name: 'Outer', range: new Range(0, 0, 2, 1),
    children: [{ kind: 5, name: 'Inner', range: new Range(1, 0, 1, 15) }],
  }];
  assert.match((await captureContext(api)).query, /函数 Inner/);
  api.commands.executeCommand = async () => { throw new Error('No provider'); };
  assert.equal((await captureContext(api)).label, '解释光标附近代码');
  api.window.activeTextEditor = undefined;
  assert.equal(activeAction(api).kind, 'none');
  await assert.rejects(captureContext(api), /打开代码/);
  api.window.activeTextEditor = editor;
  await assert.rejects(captureContext(api, 'selection'), /重新选中/);
  const big = fixture(Array(300).fill('x'.repeat(10000)));
  big.editor.selection = new Range(0, 0, 299, 10000);
  const answer = await captureContext(big.api);
  assert.ok(answer.query.length < 8100);
  assert.match(answer.query, /有省略/);
});

test('only the selected paused frame and local scalars are read', async () => {
  const { api, selectFrame } = fixture();
  const commands = [];
  const session = { id: 'test', async customRequest(command, args) {
    commands.push(command);
    if (command === 'stackTrace') return { stackFrames: [{ id: 1, name: 'callee' }, { id: 8, name: 'caller' }] };
    if (command === 'scopes') {
      assert.equal(args.frameId, 8);
      return { scopes: [{ name: 'Global', variablesReference: 7 }, { name: 'Local', variablesReference: 3 }] };
    }
    assert.equal(args.variablesReference, 3);
    return { variables: [{ name: 'count', value: '17', variablesReference: 0 },
      { name: 'container', value: 'complex-value', variablesReference: 19 },
      { name: 'password', value: 'sensitive-value', variablesReference: 0 },
      { name: 'computed', value: 'deferred-value', variablesReference: 0, presentationHint: { lazy: true } }] };
  } };
  selectFrame({ session, threadId: 4, frameId: 8 });
  assert.equal(activeAction(api).kind, 'debug');
  assert.deepEqual(commands, []);
  const result = await captureContext(api);
  assert.match(result.query, /→ caller/);
  assert.match(result.query, /count = 17/);
  assert.doesNotMatch(result.query, /complex-value|sensitive-value|deferred-value/);
  assert.deepEqual(commands, ['stackTrace', 'scopes', 'variables']);
});

test('discard collected data when execution resumes or switches threads during a request', async () => {
  for (const replacement of [undefined, { threadId: 2, frameId: 3 }]) {
    const { api, selectFrame } = fixture();
    const session = { id: 'test', async customRequest(command) {
      if (command === 'stackTrace') return { stackFrames: [{ id: 3, name: 'oldFrame' }] };
      selectFrame(replacement && { ...replacement, session });
      return { scopes: [] };
    } };
    selectFrame({ session, threadId: 1, frameId: 3 });
    await assert.rejects(captureContext(api), /现场已变化/);
  }
});
