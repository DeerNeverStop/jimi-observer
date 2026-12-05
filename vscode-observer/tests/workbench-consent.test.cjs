'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {computeVscodeChecksum, checkWorkbenchHud, installWorkbenchHud, HUD_FILENAME} = require('../src/workbench-hud.cjs');

const skip = process.platform !== 'win32' && 'the in-window mode is only offered on Windows';
const KEY = 'vs/code/electron-browser/workbench/workbench.html';
const tick = () => new Promise(resolve => setImmediate(resolve));

function appRoot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimi-consent-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const wbDir = path.join(dir, 'out', 'vs', 'code', 'electron-browser', 'workbench');
  fs.mkdirSync(wbDir, {recursive: true});
  const html = '<!DOCTYPE html>\n<html>\n\t<body></body>\n</html>\n';
  fs.writeFileSync(path.join(wbDir, 'workbench.html'), html);
  const product = JSON.stringify({checksums: {[KEY]: computeVscodeChecksum(Buffer.from(html))}}, null, '\t') + '\n';
  fs.writeFileSync(path.join(dir, 'product.json'), product);
  return {dir, wbDir, html, product, read: () => fs.readFileSync(path.join(wbDir, 'workbench.html'), 'utf8')};
}

// A fresh module per test: the first-run notice is shown at most once per extension host.
function consentModule() {
  delete require.cache[require.resolve('../src/workbench-consent.cjs')];
  return require('../src/workbench-consent.cjs');
}

function editor(dir, stored = {}) {
  const prompts = [], warnings = [], commands = [], answers = [];
  const values = new Map(Object.entries(stored));
  const vscode = {
    UIKind: {Desktop: 1},
    env: {uiKind: 1, appRoot: dir},
    commands: {executeCommand: async id => { commands.push(id); }},
    window: {
      state: {focused: true},
      onDidChangeWindowState: () => ({dispose() {}}),
      showInformationMessage(message, ...items) {
        prompts.push({message, items});
        return Promise.resolve(answers.shift());
      },
      showWarningMessage: async message => { warnings.push(message); }
    }
  };
  const context = {globalState: {get: key => values.get(key), update: async (key, value) => { values.set(key, value); }}};
  return {vscode, context, values, prompts, warnings, commands, answers};
}

test('nothing in VS Code changes until the user opts in, and "暂不" is remembered', {skip}, async t => {
  const root = appRoot(t);
  const e = editor(root.dir);
  e.answers.push('暂不');
  const {syncWorkbenchHud, CONSENT_KEY} = consentModule();
  await syncWorkbenchHud(e.vscode, e.context);
  assert.equal(e.prompts.length, 1);
  assert.match(e.prompts[0].message, /workbench\.html/);
  assert.match(e.prompts[0].message, /product\.json/);
  assert.match(e.prompts[0].message, /更新/);
  assert.deepEqual(e.prompts[0].items, ['启用', '暂不']);
  assert.equal(e.values.get(CONSENT_KEY), 'declined');
  assert.equal(root.read(), root.html);
  assert.equal(fs.readFileSync(path.join(root.dir, 'product.json'), 'utf8'), root.product);

  await consentModule().syncWorkbenchHud(e.vscode, e.context);
  assert.equal(e.prompts.length, 1, 'a remembered "暂不" is not asked again');
  assert.equal(root.read(), root.html);
});

test('the first-run notice is the only automatic prompt and the floating widget stays the default', {skip}, async t => {
  const root = appRoot(t);
  const e = editor(root.dir);
  const {createFloating} = require('../src/floating.cjs');
  const options = {dom: true, launch: () => { throw new Error('no host in tests'); }, onPresentation() {}, onAction() {}};
  const extension = {extensionPath: path.resolve(__dirname, '..'), extension: {id: 'jimi-observer.jimi-companion'}, ...e.context};
  const floating = createFloating(e.vscode, extension, options);
  t.after(() => floating.dispose());
  await tick();
  assert.equal(e.prompts.length, 1);
  assert.equal(root.read(), root.html, 'an unanswered notice writes nothing');
});

test('"启用" writes the page script, offers a reload, and is re-applied after a VS Code update', {skip}, async t => {
  const root = appRoot(t);
  const e = editor(root.dir);
  e.answers.push('启用', '立即重载');
  const {syncWorkbenchHud, CONSENT_KEY} = consentModule();
  await syncWorkbenchHud(e.vscode, e.context);
  await tick();
  assert.equal(e.values.get(CONSENT_KEY), 'enabled');
  assert.equal(checkWorkbenchHud(root.dir).installed, true);
  assert.equal(e.prompts.at(-1).items[0], '立即重载');
  assert.deepEqual(e.commands, ['workbench.action.reloadWindow']);

  // An update ships pristine files again.
  fs.writeFileSync(path.join(root.wbDir, 'workbench.html'), root.html);
  fs.writeFileSync(path.join(root.dir, 'product.json'), root.product);
  fs.rmSync(path.join(root.wbDir, HUD_FILENAME));
  const prompts = e.prompts.length;
  await consentModule().syncWorkbenchHud(e.vscode, e.context);
  assert.equal(checkWorkbenchHud(root.dir).installed, true);
  assert.equal(e.prompts.length, prompts + 1);
  assert.match(e.prompts.at(-1).message, /重载/);
});

test('restoring records the opt-out, so the next start does not patch VS Code again', {skip}, async t => {
  const root = appRoot(t);
  const e = editor(root.dir, {jimiWorkbenchHud: 'enabled'});
  installWorkbenchHud(root.dir);
  const {restoreWorkbenchHud, syncWorkbenchHud, CONSENT_KEY} = consentModule();
  await restoreWorkbenchHud(e.vscode, e.context);
  assert.equal(e.values.get(CONSENT_KEY), 'declined');
  assert.equal(root.read(), root.html);
  assert.equal(fs.readFileSync(path.join(root.dir, 'product.json'), 'utf8'), root.product);
  assert.match(e.prompts.at(-1).message, /之后不会再自动写入/);

  await syncWorkbenchHud(e.vscode, e.context);
  assert.equal(root.read(), root.html);
  await restoreWorkbenchHud(e.vscode, e.context);
  assert.match(e.prompts.at(-1).message, /无需还原/);
});

test('a script left by an older version is removed, not refreshed, without an opt-in', {skip}, async t => {
  const root = appRoot(t);
  const e = editor(root.dir, {jimiWorkbenchHud: 'declined'});
  installWorkbenchHud(root.dir);
  fs.writeFileSync(path.join(root.wbDir, HUD_FILENAME), '/* older page script */');
  assert.equal(checkWorkbenchHud(root.dir).installed, false);
  await consentModule().syncWorkbenchHud(e.vscode, e.context);
  assert.equal(root.read(), root.html);
  assert.equal(fs.existsSync(path.join(root.wbDir, HUD_FILENAME)), false);
  assert.equal(fs.readFileSync(path.join(root.dir, 'product.json'), 'utf8'), root.product);
  assert.equal(e.prompts.length, 0);

  // Not asked yet: the notice says that "暂不" also removes the old script.
  const fresh = appRoot(t);
  installWorkbenchHud(fresh.dir);
  fs.writeFileSync(path.join(fresh.wbDir, HUD_FILENAME), '/* older page script */');
  const asked = editor(fresh.dir);
  asked.answers.push('暂不');
  await consentModule().syncWorkbenchHud(asked.vscode, asked.context);
  assert.match(asked.prompts[0].message, /旧版本/);
  assert.equal(fresh.read(), fresh.html);
});

test('the last answer wins across windows: "暂不" after another window\'s "启用" removes what it wrote', {skip}, async t => {
  const root = appRoot(t);
  const a = editor(root.dir), b = editor(root.dir);
  let answerB;
  b.answers.push(new Promise(resolve => { answerB = resolve; }));
  a.answers.push('启用');
  // Each window has its own extension host but they share globalState.
  const pendingB = consentModule().syncWorkbenchHud(b.vscode, a.context);
  await tick();
  assert.equal(b.prompts.length, 1);
  await consentModule().syncWorkbenchHud(a.vscode, a.context);
  assert.equal(checkWorkbenchHud(root.dir).installed, true);
  answerB('暂不');
  await pendingB;
  assert.equal(a.values.get('jimiWorkbenchHud'), 'declined');
  assert.equal(root.read(), root.html);
  assert.equal(fs.existsSync(path.join(root.wbDir, HUD_FILENAME)), false);
  assert.equal(fs.readFileSync(path.join(root.dir, 'product.json'), 'utf8'), root.product);
});

test('a remembered "暂不" wins over a page script still on disk: separate widget, script removed', {skip}, async t => {
  const root = appRoot(t);
  installWorkbenchHud(root.dir);
  assert.equal(checkWorkbenchHud(root.dir).installed, true);
  const e = editor(root.dir, {jimiWorkbenchHud: 'declined'});
  const ui = [], launched = [];
  const {createFloating} = require('../src/floating.cjs');
  const options = {dom: true, launch: () => { launched.push(1); throw new Error('no host in tests'); }, onPresentation: value => ui.push(value), onAction() {}};
  const extension = {extensionPath: path.resolve(__dirname, '..'), extension: {id: 'jimi-observer.jimi-companion'}};
  const floating = createFloating(e.vscode, {...extension, ...e.context}, options);
  t.after(() => floating.dispose());
  await tick();
  assert.equal(root.read(), root.html);
  assert.equal(fs.existsSync(path.join(root.wbDir, HUD_FILENAME)), false);
  assert.equal(fs.readFileSync(path.join(root.dir, 'product.json'), 'utf8'), root.product);
  assert.equal(e.prompts.length, 0);
  floating.setRole('claude', 'Claude fixture', '读取中…');
  floating.setVisible(true);
  assert.equal(launched.length, 1, 'the separate widget is started');
  assert.equal(ui.some(value => /^jimi-dom-/.test(value.anchor || '')), false, 'the in-window bridge is not used');

  // A restore without permission also leaves the script behind; the opt-out still holds.
  const locked = appRoot(t);
  installWorkbenchHud(locked.dir);
  const html = path.join(locked.wbDir, 'workbench.html');
  fs.chmodSync(html, 0o444);
  try {
    const l = editor(locked.dir, {jimiWorkbenchHud: 'enabled'});
    await assert.rejects(consentModule().restoreWorkbenchHud(l.vscode, l.context), /没有写入 VS Code 安装目录的权限/);
    assert.equal(l.values.get('jimiWorkbenchHud'), 'declined');
    assert.equal(checkWorkbenchHud(locked.dir).installed, true);
    const other = createFloating(l.vscode, {...extension, ...l.context}, {...options, onPresentation() {}});
    t.after(() => other.dispose());
    await tick();
    other.setRole('claude', 'Claude fixture', '读取中…');
    other.setVisible(true);
    assert.equal(launched.length, 2, 'the separate widget is started');
  } finally {
    fs.chmodSync(html, 0o666);
  }
});

test('enabling on a read-only install explains why and keeps the separate widget', {skip}, async t => {
  const root = appRoot(t);
  const html = path.join(root.wbDir, 'workbench.html');
  fs.chmodSync(html, 0o444);
  try {
    const e = editor(root.dir);
    const {enableWorkbenchHud, syncWorkbenchHud} = consentModule();
    await syncWorkbenchHud(e.vscode, e.context);
    assert.equal(e.prompts.length, 0, 'no notice when VS Code cannot be changed anyway');
    await assert.rejects(enableWorkbenchHud(e.vscode, e.context, {interactive: true}), /没有写入 VS Code 安装目录的权限/);
    assert.equal(root.read(), root.html);
  } finally {
    fs.chmodSync(html, 0o666);
  }
});
