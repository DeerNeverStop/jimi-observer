'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {compileFunction} = require('node:vm');
const {setImmediate: nextTurn} = require('node:timers/promises');

const entry = require.resolve('../src/extension.cjs');
const load = compileFunction(fs.readFileSync(entry, 'utf8'), ['require', 'module', 'exports'], {filename: entry});

function activateFixture() {
  const reads = [], painted = [], roleChanges = [];
  const code = {editorReads: 0, captures: 0, sends: 0};
  let action, nativeModelChanged, chosen;
  const nextModel = {id: 'new-model', name: 'New model', vendor: 'fixture', persona: 'gemini'};
  const vscode = {
    ThemeIcon: class {},
    workspace: {
      getConfiguration: () => ({get: (_key, fallback) => fallback}),
      onDidChangeConfiguration() {}
    },
    commands: {registerCommand() {}},
    window: {
      get activeTextEditor() { code.editorReads++; return undefined; },
      showWarningMessage(text) { assert.fail(text); }
    }
  };
  const context = {subscriptions: [], workspaceState: {get: (_key, fallback) => fallback}};
  const modules = {
    vscode,
    './companion.cjs': {createCompanion: () => ({setAwake() {}, setRole() {}, setPresentation() {}})},
    './floating.cjs': {createFloating(_v, _context, options) {
      action = options.onAction;
      return {
        setVisible() {}, setRole(role, model) { roleChanges.push({role, model}); },
        setQuota(text, actionable) { painted.push({text, actionable}); }
      };
    }},
    './native-model.cjs': {watchNativeModel(_v, _context, onRead) {
      nativeModelChanged = onRead;
      return {setVisible() {}};
    }},
    './chat.cjs': {
      personaForModel: () => 'codex',
      createChat: (_v, {onModel}) => ({
        getModel: () => chosen,
        pickModel() { chosen = nextModel; onModel(chosen); },
        ask() { code.sends++; }
      })
    },
    './context.cjs': {captureSelection() { code.captures++; return {selections: ['fixture']}; }},
    './quota.cjs': {readModelQuota(_v, _context, model, {interactive}) {
      return new Promise(resolve => reads.push({model, interactive, resolve}));
    }}
  };
  const module = {exports: {}};
  load(id => {
    if (id.startsWith('node:')) return require(id);
    assert.ok(Object.hasOwn(modules, id), 'Unexpected extension dependency: ' + id);
    return modules[id];
  }, module, module.exports);
  module.exports.activate(context);
  nativeModelChanged('copilot/old-model');
  return {action, nextModel, reads, painted, roleChanges, code};
}

test('opening the native menu reads silently; only an offered quota link can request authorization and publish zero', async () => {
  const {action, reads, painted} = activateFixture();
  await action('quotaDetails');
  assert.equal(reads.length, 0);
  const open = action('menuOpened');
  assert.equal(reads.length, 1);
  assert.equal(reads[0].model.id, 'copilot/old-model');
  assert.equal(reads[0].interactive, false);
  reads[0].resolve({text: '点击授权查看额度', canAuthorize: true});
  await open;
  assert.deepEqual(painted.at(-1), {text: '点击授权查看额度', actionable: true});

  const consent = action('quotaDetails');
  assert.equal(reads.length, 2);
  assert.equal(reads[1].model.id, 'copilot/old-model');
  assert.equal(reads[1].interactive, true);
  const amounts = '高级请求剩余 0%\n聊天剩余 42%';
  reads[1].resolve({text: amounts});
  await consent;
  assert.deepEqual(painted.at(-1), {text: amounts, actionable: false});
  await action('quotaDetails');
  assert.equal(reads.length, 2);
});

test('the native model picker refreshes the chosen model, discards late prior quota, and never reads or sends code', async () => {
  const {action, nextModel, reads, painted, roleChanges, code} = activateFixture();
  const first = action('menuOpened');
  const second = action('menuOpened');
  const [oldEarly, oldLate] = reads;
  await action('pickModel');
  assert.deepEqual(roleChanges.at(-1), {role: nextModel.persona, model: nextModel.name});
  assert.equal(reads.length, 3);
  assert.equal(reads[2].model.id, nextModel.id);
  assert.equal(reads[2].interactive, false);

  const countWhilePending = painted.length;
  oldEarly.resolve({text: '旧模型剩余 75%', canAuthorize: true});
  await first;
  assert.equal(painted.length, countWhilePending);
  reads[2].resolve({text: '新模型剩余 18%'});
  await nextTurn();
  const expected = {text: '新模型剩余 18%', actionable: false};
  assert.deepEqual(painted.at(-1), expected);
  oldLate.resolve({text: '旧模型剩余 54%', canAuthorize: true});
  await second;
  assert.deepEqual(painted.at(-1), expected);
  assert.deepEqual(code, {editorReads: 0, captures: 0, sends: 0});
});
