'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createChat, personaForModel } = require('../src/chat.cjs');

const claude = { id: 'claude-4', name: 'Claude', family: 'claude', version: '4', vendor: 'copilot' };
const gemini = { id: 'gemini-3', name: 'Gemini', family: 'gemini', version: '3', vendor: 'copilot' };
const gpt = { id: 'gpt-5', name: 'GPT', family: 'gpt5', version: '5', vendor: 'copilot' };

function fixture(models = []) {
  const groups = { tabs: [{ draft: '已有草稿' }] };
  groups.activeTab = groups.tabs[0];
  const state = { models, groups, calls: [], messages: [], updates: [], choose: () => undefined };
  let changed;
  const vscode = {
    lm: {
      selectChatModels: async (selector = {}) => state.models.filter(model =>
        Object.entries(selector).every(([k,v]) => model[k] === v)),
      onDidChangeChatModels(fn) {
        changed = fn;
        return { dispose() { changed = undefined; } };
      },
    },
    commands: {
      async executeCommand(id, arg) {
        state.calls.push({ id, arg });
        if (['workbench.action.openChatToSide', 'workbench.action.openChat'].includes(id) && !state.blockNewTab) {
          const blank = {};
          groups.tabs.push(blank);
          groups.activeTab = blank;
        }
        if (arg?.query) {
          assert.equal(arg.isPartialQuery, true);
          groups.activeTab.draft = arg.query;
        }
      },
    },
    window: {
      tabGroups: { all: [groups], activeTabGroup: groups },
      showQuickPick: async items => state.choose(items),
      showInformationMessage: async (message, action) => {
        state.messages.push(message);
        return state.openNative ? action : undefined;
      },
    },
  };
  const chat = createChat(vscode, { onModel: value => state.updates.push(value) });
  return Object.assign(state, { chat, catalogChanged: () => changed?.() });
}

test('explicit selection maps actual models, preserves cancellation, and leaves Chat closed', async () => {
  const unknown = { ...gpt, id: 'test', name: 'Local', family: 'llama' };
  const auto = { ...gpt, id: 'auto', name: 'Auto', family: 'auto' };
  const f = fixture([claude, gemini, gpt, unknown, auto]);
  assert.equal(f.chat.getModel(), null);
  for (const [index, persona] of ['claude', 'gemini', 'codex', null, null].entries()) {
    f.choose = items => items[index];
    assert.equal((await f.chat.pickModel()).persona, persona);
  }
  f.choose = () => undefined;
  assert.equal((await f.chat.pickModel()).id, 'auto');
  assert.equal(f.updates.length, 5);
  assert.deepEqual(f.calls, []);
  assert.equal(personaForModel({ id: 'openrouter/openai/chatgpt-4o-latest' }), 'codex');
  assert.equal(personaForModel({ id: 'auto', family: 'gpt' }), null);
});

test('new, separate drafts carry exact model, file/selection, and tool references without submission', async () => {
  const f = fixture([claude]);
  f.choose = items => items[0];
  await f.chat.pickModel();
  const uri = { path: 'src/main.js' };
  const range = { start: { line: 1, character: 2 }, end: { line: 5, character: 0 } };
  await Promise.all([
    f.chat.ask({ query: '第一条', uri, range, toolIds: ['fixture_tool'] }),
    f.chat.ask({ query: '第二条', uri }),
  ]);
  assert.deepEqual(f.groups.tabs.map(t => t.draft), ['已有草稿', '第一条', '第二条']);
  assert.deepEqual(f.calls[1].arg, {
    query: '第一条', isPartialQuery: true, attachFiles: [{ uri, range: {
      startLineNumber: 2, startColumn: 3, endLineNumber: 6, endColumn: 1,
    } }], toolIds: ['fixture_tool'],
    modelSelector: { id: claude.id, vendor: claude.vendor, family: claude.family, version: claude.version },
  });
  assert.equal(f.calls[2].id, 'workbench.action.openChat');
  assert.equal(f.calls[3].arg.attachFiles, undefined);
  f.blockNewTab = true;
  await assert.rejects(f.chat.ask({ query: '不应覆盖' }), /原有草稿/);
  assert.equal(f.groups.activeTab.draft, '第二条');
});

test('invalid ranges, unsaved buffers and truncated text use the excerpt alone', async () => {
  const f = fixture();
  const a = { line: 0, character: 1 }, b = { line: 1, character: 0 };
  for (const context of [
    {}, { range: { start: a } }, { range: { start: b, end: a } }, { range: { start: a, end: a } },
    { range: { start: a, end: b }, truncated: true }, { range: { start: a, end: b }, dirty: true },
    { uri: { scheme: 'untitled' }, range: { start: a, end: b } },
  ]) {
    await f.chat.ask({ query: '带行号的节选', uri: { path: 'file.js' }, ...context });
    assert.equal(f.calls.at(-1).arg.attachFiles, undefined);
  }
});

test('changes to model availability never substitute another endpoint for the requested model', async () => {
  const f = fixture([gpt]);
  f.choose = items => items[0];
  await f.chat.pickModel();
  f.models = [];
  await assert.rejects(f.chat.ask({ query: '请解释' }), /重新选择/);
  assert.equal(f.chat.getModel(), null);
  assert.deepEqual(f.calls, []);
  f.models = [claude];
  await f.chat.pickModel();
  f.models = [gemini];
  await f.catalogChanged();
  assert.equal(f.chat.getModel(), null);
  f.chat.dispose();
  await f.chat.ask({ query: '关闭后' });
  assert.deepEqual(f.calls, []);
});

test('empty or ambiguous directories keep drafts available and open native picker only on request', async () => {
  const f = fixture([gpt, { ...gpt, name: '另一端点' }]);
  await f.chat.pickModel();
  assert.equal(f.messages.length, 1);
  assert.deepEqual(f.calls, []);
  await f.chat.ask({ query: '按 Chat 设置' });
  assert.equal(f.calls[1].arg.modelSelector, undefined);
  f.models = [];
  f.openNative = true;
  await f.chat.pickModel();
  assert.deepEqual(f.calls.slice(2).map(c => c.id), ['workbench.action.chat.open', 'workbench.action.chat.openModelPicker']);
});
