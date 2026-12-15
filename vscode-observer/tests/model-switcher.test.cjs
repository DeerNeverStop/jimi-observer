'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const {compileFunction} = require('node:vm');

const {createChat, personaForModel} = require('../src/chat.cjs');
const {
  providerForModel,
  readCodexModelEntries,
  readClaudeModelEntries,
  createCliModelHandle
} = require('../src/local-models.cjs');
const {installWorkbenchHud, computeVscodeChecksum} = require('../src/workbench-hud.cjs');
const {createFloating, createMacAppKitFloating} = require('../src/floating.cjs');

const EXTENSION_ROOT = path.resolve(__dirname, '..');

function mockModel(id, name, vendor, extra = {}) {
  const calls = [];
  return {
    id,
    name,
    family: id,
    vendor,
    version: '1',
    maxInputTokens: 100000,
    calls,
    ...extra,
    async countTokens(msg) {
      const t = typeof msg === 'string' ? msg : msg.text;
      return t.length;
    },
    async sendRequest(messages) {
      calls.push(messages);
      return {
        text: (async function* () {
          yield `[${id}] 回复`;
        })()
      };
    }
  };
}

test('Codex cache reader prioritizes gpt-6.2-astra and gpt-6.2-sol and maps personas accurately', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimi-codex-models-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));

  fs.writeFileSync(path.join(dir, 'config.toml'), 'model = "gpt-6.1-sol"\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'models_cache.json'), JSON.stringify({
    models: [
      {slug: 'gpt-6-luna', display_name: 'GPT-6-Luna'},
      {slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol'},
      {slug: 'gpt-6.2-astra', display_name: 'GPT-6.2-Astra'},
      {slug: 'gpt-6.1-sol', display_name: 'GPT-6.1-Sol'},
      {slug: 'codex-auto-review', display_name: 'Codex Auto Review'}
    ]
  }), 'utf8');

  const list = readCodexModelEntries(dir);
  assert.equal(list[0].id, 'gpt-6.2-astra');
  assert.equal(list[1].id, 'gpt-6.2-sol');
  assert.equal(list[2].id, 'gpt-6.1-sol');
  assert.equal(list.some(m => m.id === 'codex-auto-review'), false);

  assert.equal(providerForModel({id: 'gpt-6.2-astra', vendor: 'codex-cli'}), 'chatgpt');
  assert.equal(providerForModel({id: 'claude-opus-5-5', vendor: 'claude-cli'}), 'claude');
  assert.equal(providerForModel({id: 'gemini-3.5-flash', vendor: 'gemini-cli'}), 'gemini');
  assert.equal(personaForModel({id: 'gpt-6.2-astra'}), 'codex');
  assert.equal(personaForModel({id: 'claude-fable-5-2'}), 'claude');
});

test('current Codex priority and usable context take precedence over names, hidden models and profiles', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimi-catalog-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const cache = path.join(dir, 'models_cache.json');
  fs.writeFileSync(path.join(dir, 'config.toml'), '[profiles.work]\nmodel = "private"\n');
  fs.writeFileSync(cache, '\ufeff' + JSON.stringify({models: [
    {slug: 'gpt-6.2-astra', priority: 100},
    {slug: 'new-release', display_name: 'Current', visibility: 'list', priority: 5,
      context_window: 320000, effective_context_window_percent: 90},
    {slug: 'deprecated', visibility: 'hide', priority: 0}, {slug: 'codex-auto-review', priority: 1},
    {slug: 'new-release', priority: 6}, {slug: '--help'}, {slug: 'older-cache'}, null
  ]}));
  const models = readCodexModelEntries(dir);
  assert.deepEqual(models.map(m => m.id), ['new-release','gpt-6.2-astra','older-cache']);
  assert.deepEqual(models[0], {id: 'new-release', name: 'Current', maxInputTokens: 288000});
  fs.writeFileSync(cache, '{');
  assert.equal(readCodexModelEntries(dir)[0].id, 'codex-default');
  fs.writeFileSync(path.join(dir, 'config.toml'), '\ufeffmodel = "custom-alias"\n[profiles.work]\nmodel = "private"\n');
  fs.truncateSync(cache, 9 * 1024 * 1024);
  assert.deepEqual(readCodexModelEntries(dir).map(m => m.id), ['custom-alias']);
});

test('Claude reads the chosen profile and only the bounded prefix of its observer history', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimi-claude-catalog-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  fs.writeFileSync(path.join(dir,'settings.json'), '\ufeff' + JSON.stringify({
    model:'claude-current',modelSettings:{'claude-user-choice':{},'--help':{}}
  }));
  fs.writeFileSync(path.join(dir,'index_cache.json'), JSON.stringify(['claude-history', ' '.repeat(600000), 'claude-late']));
  const entries = readClaudeModelEntries(dir, {CLAUDE_CONFIG_DIR:dir,CLAUDE_OBSERVER_DATA_DIR:dir});
  assert.deepEqual(entries.map(m => m.id), ['claude-current','claude-user-choice','claude-history','opus','sonnet','haiku']);
});

function mockCodexCli(t, source) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimi-mock-codex-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force:true}));
  const main = path.join(dir, 'mock.cjs');
  fs.writeFileSync(main, [
    'const fs = require("node:fs");',
    'const output = process.argv[process.argv.indexOf("-o") + 1];',
    'if (process.argv.includes("-m")) throw Error("default must not override config.toml");',
    'const write = event => console.log(JSON.stringify(event));',
    source
  ].join('\n'));
  return createCliModelHandle({id: 'codex-default', name: 'Default', kind:'codex',
    runner:{command:process.execPath, prefixArgs:[main]}});
}

test('Codex default omits -m, mixed JSONL events append once, and last-message files are removed', async t => {
  const model = mockCodexCli(t, [
    'process.stdin.resume();',
    'const item = (type, text) => write({type, item:{type:"agent_message",id:"a",text}});',
    'const delta = text => write({msg:{type:"agent_message_delta",delta:text}});',
    'fs.writeFileSync(output, "fallback");',
    'delta("a"); item("item.updated", "ab"); delta("cd"); item("item.completed", "abcde");',
    'write({type:"item.completed",item:{type:"agent_message",id:"file",text:output}});'
  ].join('\n'));
  const reply = await model.sendRequest([{role:'user',text:'ok'}], {});
  let answer = '';
  for await (const token of reply.text) answer += token;
  assert.equal(answer.slice(0,5), 'abcde');
  assert.match(path.basename(answer.slice(5)), /^jimi-codex-.*\.txt$/);
  assert.ok(!fs.existsSync(answer.slice(5)));
});

test('CLI exit while stdin is still being written reports an error after partial text', async t => {
  const model = mockCodexCli(t, [
    'write({type:"item.updated", item:{type:"agent_message",id:"first",text:"partial"}});',
    'write({type:"turn.failed",error:{message:"provider unavailable"}});',
    'process.stdout.write("",()=>process.exit(2));'
  ].join('\n'));
  const reply = await model.sendRequest([{role:'user',text:'x'.repeat(1024*1024)}], {});
  let answer = '';
  await assert.rejects(async () => { for await (const token of reply.text) answer += token; }, /provider unavailable/);
  assert.equal(answer, 'partial');
});

test('two-level model groups, two-step QuickPick back navigation, and live in-panel switching work end-to-end', async () => {
  const localModels = [
    mockModel('gpt-6.2-astra', 'GPT-6.2-Astra', 'codex-cli', {isLocalCli: true, persona: 'codex', providerGroup: 'chatgpt'}),
    mockModel('gpt-6.2-sol', 'GPT-6.2-Sol', 'codex-cli', {isLocalCli: true, persona: 'codex', providerGroup: 'chatgpt'}),
    mockModel('claude-opus-5-5', 'Claude Opus 5.5', 'claude-cli', {isLocalCli: true, persona: 'claude', providerGroup: 'claude'}),
    mockModel('gemini-3.5-flash', 'Gemini 3.5 Flash', 'gemini-cli', {isLocalCli: true, persona: 'gemini', providerGroup: 'gemini'})
  ];
  const lmModels = [
    mockModel('claude-sonnet-4.6', 'Claude Sonnet 4.6', 'copilot')
  ];

  const pickQueue = [];
  const panels = [];
  const updates = [];
  const vscode = {
    ViewColumn: {Beside: -2},
    LanguageModelChatMessage: {
      User: text => ({role: 'user', text}),
      Assistant: text => ({role: 'assistant', text})
    },
    CancellationTokenSource: class {
      token = {isCancellationRequested: false};
      cancel() { this.token.isCancellationRequested = true; }
      dispose() {}
    },
    lm: {
      async selectChatModels() { return lmModels; },
      onDidChangeChatModels() { return {dispose() {}}; }
    },
    window: {
      async showQuickPick(items) {
        const handler = pickQueue.shift();
        return handler ? handler(items) : undefined;
      },
      async showInformationMessage() {},
      createWebviewPanel() {
        let receive;
        const panel = {
          states: [],
          send(msg) { receive?.(msg); },
          onDidDispose() {},
          dispose() {},
          webview: {
            postMessage(st) { panel.states.push(st); return Promise.resolve(true); },
            onDidReceiveMessage(fn) { receive = fn; return {dispose() {}}; }
          }
        };
        panels.push(panel);
        return panel;
      }
    }
  };

  const chat = createChat(vscode, {
    onModel: m => updates.push(m),
    localProviders: true,
    twoStepPicker: true,
    discoverLocal: () => localModels
  });

  const groups = await chat.getModelGroups();
  assert.deepEqual(groups.map(g => g.id), ['chatgpt', 'claude', 'gemini']);
  assert.deepEqual(groups[0].models.map(m => m.id), ['gpt-6.2-astra', 'gpt-6.2-sol']);
  assert.deepEqual(groups[1].models.map(m => m.id), ['claude-opus-5-5', 'claude-sonnet-4.6']);

  // Two-step QuickPick: pick Claude -> click Back -> pick ChatGPT -> pick GPT-6.2-Sol
  pickQueue.push(
    items => items.find(i => i.groupId === 'claude'),
    items => items.find(i => i.label.includes('返回上一级')),
    items => items.find(i => i.groupId === 'chatgpt'),
    items => items.find(i => i.label.includes('GPT-6.2-Sol'))
  );
  const chosen = await chat.pickModel();
  assert.equal(chosen.id, 'gpt-6.2-sol');
  assert.equal(chosen.persona, 'codex');

  // Open conversation using GPT-6.2-Sol, then switch directly inside conversation window to Claude Opus 5.5
  await chat.ask({selections: ['const x = 1;']});
  assert.equal(localModels[1].calls.length, 1);
  const panel = panels[0];
  const claudeKey = (await chat.getModelGroups()).find(g => g.id === 'claude').models[0].key;
  panel.send({type: 'selectModel', key: claudeKey});
  await new Promise(r => setTimeout(r, 25));
  assert.equal(chat.getModel().id, 'claude-opus-5-5');
  assert.equal(chat.getModel().persona, 'claude');

  panel.send({type: 'send', text: '继续分析'});
  await new Promise(r => setTimeout(r, 25));
  assert.equal(localModels[2].calls.length, 1);
  assert.equal(panel.states.at(-1).messages.at(-1).text, '[claude-opus-5-5] 回复');

  chat.dispose();
});

test('local CLI model handle streams JSONL output from codex, claude, and gemini formats', async () => {
  const script = [
    'const kind = process.argv[2];',
    'process.stdin.resume();',
    'process.stdin.on("end", () => {',
    '  if (kind === "codex") {',
    '    console.log(JSON.stringify({type: "item.updated", item: {id: "m1", type: "agent_message", text: "你好"}}));',
    '    console.log(JSON.stringify({type: "item.completed", item: {id: "m1", type: "agent_message", text: "你好，世界"}}));',
    '  } else if (kind === "claude") {',
    '    console.log(JSON.stringify({type: "stream_event", event: {type: "content_block_delta", delta: {type: "text_delta", text: "Claude "}}}));',
    '    console.log(JSON.stringify({type: "stream_event", event: {type: "content_block_delta", delta: {type: "text_delta", text: "OK"}}}));',
    '  } else {',
    '    console.log(JSON.stringify({type: "message", role: "assistant", content: "Gemini OK", delta: true}));',
    '  }',
    '});'
  ].join('\n');

  const tmpScript = path.join(os.tmpdir(), `jimi-cli-mock-${process.pid}-${crypto.randomBytes(4).toString('hex')}.cjs`);
  fs.writeFileSync(tmpScript, script, 'utf8');
  try {
    for (const [kind, expected] of [['codex', '你好，世界'], ['claude', 'Claude OK'], ['gemini', 'Gemini OK']]) {
      const handle = createCliModelHandle({
        id: 'test-model',
        name: 'Test',
        kind,
        runner: {command: process.execPath, prefixArgs: [tmpScript, kind], useElectronNode: true}
      });
      const res = await handle.sendRequest([{role: 'user', text: '测试'}], {}, {isCancellationRequested: false});
      let out = '';
      for await (const chunk of res.text) out += chunk;
      assert.equal(out, expected);
    }
  } finally {
    fs.rmSync(tmpScript, {force: true});
  }
});

test('Auto or unmapped native model keeps companion character on duty instead of hiding bottom-right sprite', () => {
  const entry = require.resolve('../src/extension.cjs');
  const load = compileFunction(fs.readFileSync(entry, 'utf8'), ['require', 'module', 'exports'], {filename: entry});

  let nativeModelChanged;
  const floatingRoles = [];
  const vscode = {
    ThemeIcon: class {},
    workspace: {
      getConfiguration: () => ({get: (_k, fb) => fb}),
      onDidChangeConfiguration() { return {dispose() {}}; }
    },
    commands: {registerCommand() { return {dispose() {}}; }},
    window: {showWarningMessage() {}}
  };
  const context = {subscriptions: [], workspaceState: {get: (_k, fb) => fb}};
  const modules = {
    vscode,
    './companion.cjs': {createCompanion: () => ({setAwake() {}, setRole() {}, setPresentation() {}})},
    './floating.cjs': {
      createFloating: () => ({
        setVisible() {},
        setRole(role, model) { floatingRoles.push({role, model}); },
        setQuota() {},
        setModelGroups() {}
      })
    },
    './native-model.cjs': {
      watchNativeModel(_v, _c, onChange) {
        nativeModelChanged = onChange;
        return {setVisible() {}, dispose() {}};
      }
    },
    './chat.cjs': {
      personaForModel: ({id}) => (/claude/i.test(id) ? 'claude' : null),
      createChat: () => ({
        getModel: () => null,
        pickModel: async () => null,
        getModelGroups: async () => [],
        ask: async () => {},
        dispose() {}
      })
    },
    './context.cjs': {captureSelection: () => null},
    './quota.cjs': {readModelQuota: async () => ({text: '未提供'})}
  };
  const mod = {exports: {}};
  load(id => (id.startsWith('node:') ? require(id) : modules[id]), mod, mod.exports);
  mod.exports.activate(context);

  // Switch native panel to Claude, then to Auto -> sprite stays on duty with last known role instead of null!
  nativeModelChanged('copilot/claude-sonnet-4.6');
  assert.equal(floatingRoles.at(-1).role, 'claude');
  nativeModelChanged('copilot/auto');
  assert.equal(floatingRoles.at(-1).role, 'claude');
  assert.notEqual(floatingRoles.at(-1).role, null);
});

test('DOM bridge forwards modelGroups and dispatches selectModel directly from HUD window menu', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimi-dom-models-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const wbDir = path.join(dir, 'out', 'vs', 'code', 'electron-browser', 'workbench');
  fs.mkdirSync(wbDir, {recursive: true});
  const htmlPath = path.join(wbDir, 'workbench.html');
  fs.writeFileSync(htmlPath, '<!DOCTYPE html>\n<html>\n<body></body>\n</html>\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'product.json'), JSON.stringify({
    checksums: {'vs/code/electron-browser/workbench/workbench.html': computeVscodeChecksum(fs.readFileSync(htmlPath))}
  }), 'utf8');
  installWorkbenchHud(dir);

  let anchorResolve;
  const anchorPromise = new Promise(r => { anchorResolve = r; });
  const selectedKeys = [];

  const floating = createFloating(
    {
      UIKind: {Desktop: 1},
      env: {uiKind: 1, appRoot: dir},
      window: {state: {focused: true}, onDidChangeWindowState: () => ({dispose() {}})}
    },
    {extensionPath: EXTENSION_ROOT, extension: {id: 'jimi-observer.jimi-companion'}},
    {
      onPresentation(p) { if (p.anchor && anchorResolve) { anchorResolve(p.anchor); anchorResolve = null; } },
      onAction() {},
      onSelectModel: key => selectedKeys.push(key)
    }
  );
  t.after(() => floating.dispose());

  floating.setModelGroups([{id: 'chatgpt', label: 'ChatGPT', models: [{key: 'codex/gpt-6.2-astra', label: 'GPT-6.2-Astra'}]}]);
  floating.setRole('codex', 'GPT-6.2-Astra', '每周剩余 73%');
  floating.setVisible(true);

  const anchor = await anchorPromise;
  const hex = anchor.slice('jimi-dom-'.length);
  const port = parseInt(hex.slice(0, 4), 16);
  const secret = hex.slice(4);

  const wsKey = crypto.randomBytes(16).toString('base64');
  const socket = net.connect(port, '127.0.0.1');
  t.after(() => socket.destroy());

  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.on('connect', () => {
      socket.write(
        `GET /${secret} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${wsKey}\r\nSec-WebSocket-Version: 13\r\n\r\n`
      );
    });
    let buf = Buffer.alloc(0);
    socket.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.includes('\r\n\r\n')) resolve();
    });
  });

  // Send selectModel client frame
  const payload = Buffer.from(JSON.stringify({type: 'selectModel', key: 'codex/gpt-6.2-astra', generation: 1}), 'utf8');
  const mask = crypto.randomBytes(4);
  const masked = Buffer.allocUnsafe(payload.length);
  for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3];
  socket.write(Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, masked]));

  await new Promise(r => setTimeout(r, 30));
  assert.deepEqual(selectedKeys, ['codex/gpt-6.2-astra']);
});

test('macOS AppKit floating bridge delivers modelGroups on ready/update and routes selectModel actions', async t => {
  const {EventEmitter} = require('node:events');
  const {PassThrough} = require('node:stream');
  const {createInterface} = require('node:readline');
  const proc = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    exitCode: null,
    signalCode: null,
    kill() { this.exitCode = 0; this.emit('close', 0); }
  });
  const inbound = [];
  createInterface({input: proc.stdin}).on('line', line => inbound.push(JSON.parse(line)));
  const selected = [];
  const floating = createMacAppKitFloating(
    {
      UIKind: {Desktop: 1},
      env: {uiKind: 1, appRoot: ''},
      workspace: {getConfiguration: () => ({get: (_k, fb) => fb})},
      window: {state: {focused: true}, onDidChangeWindowState: () => ({dispose() {}})}
    },
    {extensionPath: EXTENSION_ROOT, extension: {id: 'jimi-observer.jimi-companion'}},
    {
      onPresentation() {},
      onAction() {},
      onSelectModel: key => selected.push(key),
      resolveBinary: async () => '/mock/JimiWidget',
      spawnWidget: () => proc
    }
  );
  t.after(() => floating.dispose());

  const initialGroups = [{id: 'chatgpt', label: 'ChatGPT', active: true, models: [{key: 'codex/gpt-6.2-astra', label: 'GPT-6.2-Astra', active: true}]}];
  floating.setModelGroups(initialGroups);
  floating.setRole('codex', 'GPT-6.2-Astra', '每周剩余 70%');
  floating.setVisible(true);
  await new Promise(r => setTimeout(r, 15));
  proc.stdout.write(JSON.stringify({type: 'ready'}) + '\n');
  await new Promise(r => setTimeout(r, 20));

  const cfg = inbound.find(m => m.type === 'configure');
  assert.ok(cfg);
  assert.deepEqual(cfg.menu.modelGroups, initialGroups);

  const updatedGroups = [{id: 'claude', label: 'Claude', active: true, models: [{key: 'claude/opus-5.5', label: 'Claude Opus 5.5', active: true}]}];
  floating.setModelGroups(updatedGroups);
  await new Promise(r => setTimeout(r, 15));
  const menuMsg = inbound.findLast(m => m.type === 'menu');
  assert.ok(menuMsg);
  assert.deepEqual(menuMsg.modelGroups, updatedGroups);

  proc.stdout.write(JSON.stringify({type: 'menuAction', action: 'selectModel', key: 'claude/opus-5.5'}) + '\n');
  await new Promise(r => setTimeout(r, 15));
  assert.deepEqual(selected, ['claude/opus-5.5']);
});
