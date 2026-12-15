'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createChat, personaForModel} = require('../src/chat.cjs');

const tick = () => new Promise(resolve => setImmediate(resolve));

function model(id, vendor = 'local') {
  const calls = [], counted = [];
  return {
    id, name: id + ' fixture', family: id, vendor, version: '1', maxInputTokens: 10000,
    calls, counted,
    async countTokens(message) { counted.push(message); return message.text.length; },
    async sendRequest(messages, options, token) {
      calls.push({messages, options, token});
      return {text: (async function* () { yield '离线'; yield '回答'; })()};
    }
  };
}

function fixture(models = [], remembered = null, rageMode) {
  const state = {models, enumerations: 0, copied: [], panels: [], notices: [], picks: [], updates: [], choice: () => undefined, remembered};
  let changed;
  const focusListeners = new Set();
  const vscode = {
    env: {clipboard:{async writeText(text) { state.copied.push(text); }}},
    ViewColumn: {Beside: -2},
    LanguageModelChatMessage: {
      User: text => ({role: 'user', text}), Assistant: text => ({role: 'assistant', text})
    },
    CancellationTokenSource: class {
      token = {isCancellationRequested: false};
      cancel() { this.token.isCancellationRequested = true; }
      dispose() {}
    },
    lm: {
      async selectChatModels() { state.enumerations++; return state.models; },
      onDidChangeChatModels(fn) { changed = fn; return {dispose() { changed = undefined; }}; }
    },
    window: {
      state: {focused: true},
      onDidChangeWindowState(fn) {
        focusListeners.add(fn);
        return {dispose: () => focusListeners.delete(fn)};
      },
      async showQuickPick(items) { state.picks.push(items); return state.choice(items); },
      async showInformationMessage(message) { state.notices.push(message); },
      createWebviewPanel(id, title, column, options) {
        assert.equal(id, 'jimi.selectionChat');
        assert.equal(column, -2);
        assert.deepEqual(options, {enableScripts: true, localResourceRoots: []});
        let receive, closed, viewChanged;
        const panel = {
          active: true,
          setActive(value) { this.active = value; viewChanged?.(); },
          onDidChangeViewState(fn) { viewChanged = fn; return {dispose() { viewChanged = undefined; }}; },
          states: [], send(message) { receive?.(message); }, onDidDispose(fn) { closed = fn; },
          dispose() { closed?.(); this.disposed = true; },
          webview: {
            postMessage(value) { panel.states.push(value); return Promise.resolve(true); },
            onDidReceiveMessage(fn) { receive = fn; return {dispose() { receive = undefined; }}; }
          }
        };
        state.panels.push(panel);
        return panel;
      }
    }
  };
  const chat = createChat(vscode, {rageMode, onModel: value => state.updates.push(value), getRememberedModelId: () => state.remembered});
  return Object.assign(state, {chat, catalogChanged: () => changed?.(), focus(value) {
    vscode.window.state.focused = value;
    for (const fn of focusListeners) fn();
  }});
}

test('saved roles and native changes defer discovery, concurrent menus share one enumeration', async () => {
  const m = model('claude'), f = fixture([m]);
  assert.equal(f.chat.restoreSavedModel(m), true);
  assert.equal(f.chat.getModel().persona, 'claude');
  await f.catalogChanged();
  assert.equal(f.enumerations,0);
  await Promise.all([f.chat.getModelGroups(),f.chat.getModelGroups()]);
  assert.equal(f.enumerations,1);
  await f.chat.ask({selections:['x']});
  f.panels[0].send({type:'ready'});
  assert.equal(f.enumerations,2);
  assert.equal(m.calls.length,1);
});

test('the first chunk appears immediately and copy is limited to answers or their fragments', async () => {
  const m = model('claude'), f = fixture([m],'local/claude');
  let resume;
  m.sendRequest = async () => ({text:(async function*() {
    yield '第一段';
    await new Promise(resolve=>{resume=resolve;});
    yield '第二段';
  })()});
  const pending = f.chat.ask({selections:['private']});
  await tick();
  const panel = f.panels[0];
  assert.equal(panel.states.at(-1).messages[1].text,'第一段');
  assert.equal(panel.states.at(-1).busy,true);
  resume();
  await pending;
  for (const [id,index,code] of [[1,0,undefined],[2,1,'private'],[3,1,'第二段'],[4,1,undefined]]) {
    panel.send({type:'copy',id,index,code});
  }
  await tick();
  assert.deepEqual(f.copied,['第二段','第一段第二段']);
  assert.deepEqual(panel.states.filter(s=>s.type==='copyResult').map(s=>[s.id,s.ok]),[[3,true],[4,true]]);
});

test('model picker changes only an explicit window choice; cancellation and follow are reversible', async () => {
  const m = model('claude'), f = fixture([m]);
  f.choice = items => items[0];
  assert.equal((await f.chat.pickModel()).persona, 'claude');
  f.choice = () => undefined;
  assert.equal((await f.chat.pickModel()).id, 'claude');
  assert.deepEqual(f.panels, []);
  f.choice = items => items.at(-1);
  assert.equal(await f.chat.pickModel(), null);
  assert.equal(personaForModel({id: 'openrouter/openai/chatgpt-4o-latest'}), 'codex');
  assert.equal(personaForModel({id: 'auto', family: 'gpt'}), null);
});

test('initial selection and follow-up reach only the pinned model, with this panel’s own text history', async () => {
  const a = model('gemini'), b = model('claude'), f = fixture([a, b], 'local/gemini');
  const snapshot = {selections: ['  SELECTED_A\r\n', 'SELECTED_B\t'], uri: 'DO_NOT_SEND', toolIds: ['DO_NOT_CALL']};
  await f.chat.ask(snapshot);
  const first = f.panels[0], initial = '帮我看看\n\n选区 1\n  SELECTED_A\r\n\n\n选区 2\nSELECTED_B\t';
  assert.deepEqual(a.calls[0].messages, [{role:'user', text:initial}]);
  assert.deepEqual(a.calls[0].options, {});
  assert.equal(first.states.at(-1).messages[1].text, '离线回答');
  assert.equal(first.states.at(-1).model, 'gemini fixture · local');
  f.remembered = 'local/claude';
  await f.chat.ask({selections:['OTHER']});
  first.send({type:'send', text:'追问'});
  await tick();
  assert.deepEqual(a.calls[1].messages, [{role:'user',text:initial}, {role:'assistant', text:'离线回答'}, {role:'user', text:'追问'}]);
  assert.deepEqual(b.calls[0].messages, [{role:'user', text:'帮我看看\n\nOTHER'}]);
  assert.deepEqual(a.counted.map(m => m.role), ['user','assistant','user']);
  assert.equal(first.states.at(-1).busy, false);
  first.send({type:'ready'});
  assert.equal(first.states.at(-1).messages.length, 4);
  f.chat.dispose();
  assert.ok(f.panels.every(p => p.disposed));
});

test('a missing, grouped or ambiguous remembered ID requires a choice; cancellation and empty catalogs never send', async () => {
  const a = model('gemini','A'), b = model('gemini','B'), f = fixture([a,b], 'gemini');
  await f.chat.ask({selections:['x']});
  assert.equal(f.picks.length, 1);
  assert.deepEqual(f.panels, []);
  f.remembered = 'A/group/gemini';
  f.choice = items => items[1];
  await f.chat.ask({selections:['x']});
  assert.equal(f.chat.getModel().vendor, 'B');
  assert.equal(b.calls.length, 1);
  f.models = [];
  await f.catalogChanged();
  assert.equal(f.chat.getModel(), null);
  await f.chat.ask({selections:['x']});
  assert.match(f.notices[0], /没有可用/);
  assert.equal(a.calls.length, 0);
});

test('the model tokenizer rejects oversized input without a partial send and exposes provider errors', async () => {
  const m = model('gpt'), f = fixture([m], 'local/gpt');
  m.maxInputTokens = 8;
  await f.chat.ask({selections:['long selection']});
  assert.equal(m.calls.length, 0);
  assert.match(f.panels[0].states.at(-1).error, /上限（8 tokens）/);
  m.maxInputTokens = 100;
  m.sendRequest = async () => { throw new Error('fixture offline'); };
  await f.chat.ask({selections:['x']});
  assert.equal(f.panels[1].states.at(-1).error, 'fixture offline');
});

test('a corrected follow-up can continue after an oversized question, without losing the selection', async () => {
  const m = model('gpt'), f = fixture([m], 'local/gpt');
  m.maxInputTokens = 25;
  await f.chat.ask({selections:['AB']});
  const panel = f.panels[0];
  panel.send({type:'send', text:'x'.repeat(100)});
  await tick();
  assert.equal(panel.states.at(-1).messages.at(-1).notSent, true);
  assert.equal(m.calls.length, 1);
  panel.send({type:'send', text:'OK?'});
  await tick();
  assert.deepEqual(m.calls[1].messages.map(x => x.text), ['帮我看看\n\nAB', '离线回答', 'OK?']);
});

test('a foreign qualified ID never matches, and numbered duplicates pin the exact chosen API instance', async () => {
  const hijack = model('copilot/gpt', 'other'), f = fixture([hijack], 'copilot/gpt');
  await f.chat.ask({selections:['one']});
  assert.equal(f.picks.length, 1);
  assert.equal(hijack.calls.length, 0);
  const copy = model('copilot/gpt','other');
  f.models.push(copy);
  f.choice = items => items[1];
  await f.chat.ask({selections:['two']});
  assert.equal(f.picks.length, 2);
  assert.deepEqual(f.picks[1].map(item => item.detail.match(/同名项 [12]\/2/)[0]), ['同名项 1/2', '同名项 2/2']);
  assert.equal(hijack.calls.length, 0);
  assert.equal(copy.calls.length, 1);
  f.models = [model('copilot/gpt','other'), model('copilot/gpt','other')];
  await f.chat.ask({selections:['three']});
  assert.equal(f.picks.length, 2);
  assert.equal(copy.calls.length, 2);
  await f.catalogChanged();
  f.choice = () => undefined;
  await f.chat.ask({selections:['four']});
  assert.equal(f.picks.length, 3);
  assert.equal(f.panels.length, 2);
});

test('losing a chosen endpoint never silently substitutes a different remembered vendor', async () => {
  const a = model('gemini', 'A'), b = model('gemini', 'B'), f = fixture([a,b], 'B/gemini');
  f.choice = items => items[0];
  await f.chat.pickModel();
  f.models = [b];
  await f.catalogChanged();
  f.choice = () => undefined;
  await f.chat.ask({selections:['x']});
  assert.equal(f.picks.length, 2);
  assert.equal(b.calls.length, 0);
});

test('rapid clicks deduplicate only the pending launch and keep different selections in order', async () => {
  const m = model('gemini'), f = fixture([m]);
  let resume;
  f.choice = items => new Promise(resolve => { resume = () => resolve(items[0]); });
  const a = f.chat.ask({selections:['A']}), duplicate = f.chat.ask({selections:['A']});
  const b = f.chat.ask({selections:['B']});
  await tick();
  assert.equal(f.picks.length, 1);
  resume();
  await Promise.all([a, duplicate, b]);
  assert.deepEqual(m.calls.map(call => call.messages[0].text), ['帮我看看\n\nA', '帮我看看\n\nB']);
  await f.chat.ask({selections:['A']});
  assert.equal(f.panels.length, 3);
});

test('stop and tab close cancel only their own request and stale chunks cannot enter the transcript', async () => {
  const m = model('claude'), f = fixture([m], 'local/claude'), runs = [];
  m.sendRequest = async (messages, options, token) => {
    let finish;
    const gate = new Promise(resolve => {finish = resolve;});
    runs.push({token,finish,messages});
    return {text: (async function* () { yield '开头'; await gate; yield '迟到'; })()};
  };
  const first = f.chat.ask({selections:['ONE']});
  await tick();
  const panel = f.panels[0];
  panel.send({type:'send', text:'ignore while busy'});
  assert.equal(runs.length, 1);
  panel.send({type:'stop'});
  assert.equal(runs[0].token.isCancellationRequested, true);
  assert.equal(panel.states.at(-1).busy, false);
  panel.send({type:'send', text:'again'});
  await tick();
  assert.deepEqual(runs[1].messages.map(m => m.text), ['帮我看看\n\nONE','开头','again']);
  runs[0].finish();
  await first;
  panel.dispose();
  assert.ok(runs[1].token.isCancellationRequested);
  runs[1].finish();
  await tick();
  assert.ok(!JSON.stringify(panel.states).includes('迟到'));
});

test('rage speech requires an opted-in, continuously foreground model request and clears on stop or completion', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const m = model('claude');
  let enabled = false, awake = true, acceptCount, finish;
  const mode = {enabled: () => enabled, awake: () => awake, async setEnabled(value) { enabled = value; }};
  const f = fixture([m], 'local/claude', mode);
  m.countTokens = () => new Promise(resolve => { acceptCount = resolve; });
  m.sendRequest = () => new Promise(resolve => {
    finish = () => resolve({text: (async function* () { yield 'ok'; })()});
  });
  const pending = f.chat.ask({selections: ['x']});
  await tick();
  const panel = f.panels[0];
  const speeches = () => panel.states.filter(s => s.type === 'rage' && s.speech).map(s => s.speech);
  panel.send({type: 'setRageMode', enabled: true});
  await tick();
  t.mock.timers.tick(90000);
  assert.equal(speeches().length, 0, 'token counting is not a model request');
  acceptCount(5);
  await tick();
  t.mock.timers.tick(19000);
  f.focus(false);
  t.mock.timers.tick(90000);
  f.focus(true);
  t.mock.timers.tick(19000);
  panel.setActive(false);
  t.mock.timers.tick(90000);
  panel.setActive(true);
  t.mock.timers.tick(19999);
  assert.equal(speeches().length, 0);
  t.mock.timers.tick(1);
  assert.equal(speeches()[0].name, '克劳德大小姐');
  assert.match(speeches()[0].portrait, /^data:image\/png;base64,/);
  t.mock.timers.tick(59999);
  assert.equal(speeches().length, 1);
  t.mock.timers.tick(1);
  assert.equal(speeches().length, 2);
  assert.notEqual(speeches()[0].line, speeches()[1].line);
  panel.send({type: 'setRageMode', enabled: false});
  await tick();
  assert.equal(panel.states.filter(s => s.type === 'rage').at(-1).speech, null);
  t.mock.timers.tick(90000);
  assert.equal(speeches().length, 2);
  panel.send({type: 'setRageMode', enabled: true});
  await tick();
  t.mock.timers.tick(10000);
  awake = false;
  f.chat.refreshRageMode();
  t.mock.timers.tick(90000);
  assert.equal(speeches().length, 2);
  awake = true;
  f.chat.refreshRageMode();
  panel.send({type: 'stop'});
  t.mock.timers.tick(90000);
  assert.equal(speeches().length, 2);
  finish();
  await pending;
  m.countTokens = async () => 1;
  panel.send({type: 'send', text: 'again'});
  await tick();
  t.mock.timers.tick(20000);
  assert.equal(speeches().length, 3);
  finish();
  await tick();
  t.mock.timers.tick(90000);
  assert.equal(speeches().length, 3);
  assert.equal(panel.states.at(-1).busy, false);
  f.chat.dispose();
});

test('the question names the file, lines and language and fences code safely', async () => {
  const m = model('gemini'), f = fixture([m], 'local/gemini');
  await f.chat.ask({selections: ['const a = 1;'], file: 'src/a.ts', languageId: 'typescript', lines: [[3, 3]]});
  assert.equal(m.calls[0].messages[0].text, '帮我看看\n\n文件：src/a.ts · 第 3 行 · typescript\n\n```typescript\nconst a = 1;\n```');
  await f.chat.ask({selections: ['x', 'has ```inner``` fence\n'], file: 'docs/a.md', languageId: 'markdown', lines: [[1, 2], [5, 5]]});
  assert.equal(m.calls[1].messages[0].text,
    '帮我看看\n\n文件：docs/a.md · markdown\n\n选区 1 · 第 1-2 行\n```markdown\nx\n```\n\n选区 2 · 第 5 行\n````markdown\nhas ```inner``` fence\n````');
});

test('streaming posts only what the answer gained and the page can ask for a full state again', async () => {
  const m = model('claude'), f = fixture([m], 'local/claude');
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  m.sendRequest = async () => ({text: (async function* () {
    yield 'A'; await wait(90);
    yield 'B'; yield 'C'; await wait(90);
    yield 'D';
  })()});
  const selection = 'S'.repeat(5000);
  await f.chat.ask({selections: [selection]});
  const panel = f.panels[0];
  const appends = panel.states.filter(s => s.type === 'append');
  assert.deepEqual(appends.map(a => [a.index, a.from, a.text]), [[1, 1, 'BC']]);
  const full = panel.states.filter(s => s.type === 'state' && s.messages.length === 2);
  assert.equal(full.length, 2, 'while answering, full states only for the first chunk and the end');
  assert.equal(full.at(-1).messages[1].text, 'ABCD');
  assert.equal(full.at(-1).busy, false);
  panel.send({type: 'resync'});
  assert.equal(panel.states.at(-1).type, 'state');
  assert.equal(panel.states.at(-1).messages[1].text, 'ABCD');
});
