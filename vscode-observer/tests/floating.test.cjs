'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {PassThrough} = require('node:stream');
const {createFloating} = require('../src/floating.cjs');

function fixture(t, {focused = true, supported = true} = {}) {
  const windows = new EventEmitter();
  const window = {
    state: {focused},
    onDidChangeWindowState(fn) {
      windows.on('state', fn);
      return {dispose() { windows.off('state', fn); }};
    }
  };
  const home = {extension: {id: 'jimi-observer.jimi-companion'}};
  const ui = [], hosts = [], actions = [];
  function launch() {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.sent = [];
    child.emitMessage = event => child.stdout.write(JSON.stringify(event) + '\n');
    child.stdin.on('data', value => child.sent.push(JSON.parse(value.toString())));
    child.kill = () => { child.exitCode = 0; child.emit('close', 0); };
    hosts.push(child);
    return child;
  }
  const overlay = createFloating({window}, home, {
    onPresentation: value => ui.push(value), onAction: action => actions.push(action), supported, launch
  });
  t.after(() => { overlay.dispose(); for (const host of hosts) host.kill(); });
  function focus(next) { window.state = {focused: next}; windows.emit('state', window.state); }
  return {overlay, hosts, actions, ui, focus};
}

function handshake(f, host) {
  host.emitMessage({type: 'ready'});
  const state = host.sent.at(-1);
  // 32 hex digits: the in-window page script only reads "jimi-dom-" ids, and older copies only 16 digits.
  assert.match(state.anchorId, /^jimi-observer\.jimi-companion\.jimi-anchor-[a-f\d]{32}$/);
  host.emitMessage({type: 'challenge', generation: state.generation, token: 'abcd'});
  assert.deepEqual(host.sent.at(-1), {type: 'confirm', generation: state.generation, token: 'abcd'});
  host.emitMessage({type: 'bound', generation: state.generation});
  assert.deepEqual(f.ui.at(-1), {anchor: null, floating: false});
  host.emitMessage({type: 'visibility', visible: true, generation: state.generation});
  assert.deepEqual(f.ui.at(-1), {anchor: null, floating: true});
  return state;
}

test('yielding to a popup releases the menu and restores the same window and model', t => {
  const f = fixture(t);
  f.overlay.setVisible(true);
  const host = f.hosts[0];
  const {generation} = handshake(f, host);
  host.emitMessage({type: 'visibility', visible: false, generation});
  host.emitMessage({type: 'askSelection', generation});
  host.emitMessage({type: 'menuOpened', generation});
  host.emitMessage({type: 'pickModel', generation});
  assert.deepEqual(f.actions, []);
  assert.deepEqual(f.ui.at(-1), {anchor: null, floating: false});
  f.overlay.setRole('claude', 'Claude');
  assert.equal(host.sent.at(-1).role, 'claude');
  assert.equal(f.ui.at(-1).floating, false);
  host.emitMessage({type: 'visibility', visible: true, generation});
  host.emitMessage({type: 'menuOpened', generation});
  host.emitMessage({type: 'quotaDetails', generation});
  assert.deepEqual(f.actions, ['menuOpened']);
  f.overlay.setQuota('点此读取账户额度', true);
  assert.equal(host.sent.at(-1).quotaAction, true);
  host.emitMessage({type: 'quotaDetails', generation});
  f.overlay.setQuota('本月剩余 0%');
  assert.equal(host.sent.at(-1).quota, '本月剩余 0%');
  assert.equal(host.sent.at(-1).quotaAction, false);
  host.emitMessage({type: 'pickModel', generation});
  host.emitMessage({type: 'askSelection', generation});
  assert.deepEqual(f.actions, ['menuOpened', 'quotaDetails', 'pickModel', 'askSelection']);
  host.emitMessage({type: 'hide', generation});
  assert.deepEqual(f.actions, ['menuOpened', 'quotaDetails', 'pickModel', 'askSelection', 'hide']);
  assert.deepEqual(f.ui.at(-1), {anchor: null, floating: true});
  assert.equal(f.hosts.length, 1);
});

test('only a ready, identified, focused editor opens the menu and shows its character', t => {
  const f = fixture(t, {focused: false});
  f.overlay.setVisible(true);
  assert.equal(f.hosts.length, 0);
  f.focus(true);
  const host = f.hosts[0];
  assert.equal(host.sent.length, 0);
  host.emitMessage({type: 'askSelection', generation: 2});
  host.emitMessage({type: 'bound', generation: 2});
  assert.equal(f.actions.length, 0);
  assert.equal(f.ui.at(-1).floating, false);
  const state = handshake(f, host);
  assert.equal(state.role, 'codex');
  host.emitMessage({type: 'askSelection', generation: state.generation});
  assert.equal(f.actions.length, 1);
  f.overlay.setRole('gemini', 'Gemini fixture');
  assert.equal(host.sent.at(-1).role, 'gemini');
  assert.equal(host.sent.at(-1).model, 'Gemini fixture');
  assert.equal(host.sent.at(-1).anchorId, '');
  f.overlay.setRole(null, 'Auto');
  assert.equal(host.sent.at(-1).role, null);
  assert.equal(f.ui.at(-1).floating, false);
  host.emitMessage({type: 'askSelection', generation: state.generation});
  assert.equal(f.actions.length, 1);
  f.overlay.setRole('claude', 'Claude fixture');
  f.focus(false);
  assert.equal(host.sent.at(-1).focused, false);
  assert.equal(host.sent.at(-1).anchorId, '');
  assert.equal(f.ui.at(-1).floating, false);
  host.emitMessage({type: 'askSelection', generation: state.generation});
  f.focus(true);
  assert.equal(f.ui.at(-1).floating, false);
  host.emitMessage({type: 'visibility', visible: true, generation: host.sent.at(-1).generation});
  assert.equal(f.ui.at(-1).floating, true);
  host.emitMessage({type: 'askSelection', generation: state.generation});
  assert.equal(f.actions.length, 1);
  host.emitMessage({type: 'askSelection', generation: host.sent.at(-1).generation});
  assert.equal(f.actions.length, 2);
});

test('an unbound desktop stops ownership scans on timeout and re-arms on focus', t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const f = fixture(t);
  f.overlay.setVisible(true);
  const host = f.hosts[0];
  assert.equal(host.sent.length, 0);
  host.emitMessage({type: 'ready'});
  const marker = host.sent.at(-1).anchorId;
  assert.ok(marker);
  t.mock.timers.tick(12001);
  assert.equal(host.sent.at(-1).anchorId, '');
  assert.deepEqual(f.ui.at(-1), {anchor: null, floating: false});
  host.emitMessage({type: 'challenge', token: 'late', generation: host.sent.at(-1).generation});
  assert.equal(host.sent.at(-1).type, 'state');
  const writes = host.sent.length;
  t.mock.timers.tick(60000);
  assert.equal(host.sent.length, writes);
  f.focus(false);
  f.focus(true);
  assert.equal(host.sent.at(-1).anchorId, marker);
});

test('each editor has private ownership proof and refocusing invalidates stale challenges', t => {
  const a = fixture(t), b = fixture(t);
  for (const f of [a, b]) { f.overlay.setVisible(true); f.hosts[0].emitMessage({type: 'ready'}); }
  const first = a.hosts[0], aState = first.sent.at(-1);
  assert.notEqual(aState.anchorId, b.hosts[0].sent.at(-1).anchorId);
  a.focus(false);
  a.focus(true);
  first.emitMessage({type: 'visibility', visible: true, generation: first.sent.at(-1).generation});
  first.emitMessage({type: 'challenge', generation: aState.generation, token: 'older'});
  assert.equal(first.sent.at(-1).type, 'state');
  const current = first.sent.at(-1);
  first.emitMessage({type: 'challenge', generation: current.generation, token: 'fresh'});
  a.focus(false);
  first.emitMessage({type: 'bound', generation: current.generation});
  assert.equal(a.ui.at(-1).floating, false);
  a.focus(true);
  first.emitMessage({type: 'visibility', visible: true, generation: first.sent.at(-1).generation});
  assert.equal(a.ui.at(-1).floating, true);
  first.emitMessage({type: 'anchor', generation: first.sent.at(-1).generation});
  assert.equal(a.ui.at(-1).floating, false);
  assert.equal(first.sent.at(-1).anchorId, aState.anchorId);
});

test('hiding, shutdown, unsupported desktops and host failures preserve the ordinary entry', t => {
  const f = fixture(t);
  f.overlay.setVisible(true);
  const first = f.hosts[0];
  const firstState = handshake(f, first);
  f.overlay.setVisible(false);
  assert.equal(first.stdin.writableEnded, true);
  assert.deepEqual(f.ui.at(-1), {anchor: null, floating: false});
  f.overlay.setVisible(true);
  first.emitMessage({type: 'askSelection', generation: firstState.generation});
  assert.equal(f.actions.length, 0);
  const second = f.hosts[1];
  second.emitMessage({type: 'ready'});
  second.kill();
  assert.deepEqual(f.ui.at(-1), {anchor: null, floating: false});
  f.focus(false);
  f.focus(true);
  assert.equal(f.hosts.length, 3);
  f.overlay.dispose();
  f.focus(false);
  f.focus(true);
  assert.equal(f.hosts.length, 3);
  assert.equal(f.hosts[2].stdin.writableEnded, true);
  const unsupported = fixture(t, {supported: false});
  unsupported.overlay.setVisible(true);
  assert.equal(unsupported.hosts.length, 0);
  assert.deepEqual(unsupported.ui.at(-1), {anchor: null, floating: false});
});

test('a window that stays in the background releases its widget host and relaunches on focus', t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const f = fixture(t);
  f.overlay.setVisible(true);
  const first = f.hosts[0];
  handshake(f, first);
  f.focus(false);
  t.mock.timers.tick(60000);
  f.focus(true);
  f.focus(false);
  t.mock.timers.tick(119000);
  assert.equal(first.stdin.writableEnded, false, 'short trips to another window keep the host');
  t.mock.timers.tick(2000);
  assert.equal(first.stdin.writableEnded, true);
  assert.deepEqual(f.ui.at(-1), {anchor: null, floating: false});
  first.kill();
  assert.equal(f.hosts.length, 1, 'a released host is not restarted in the background');
  f.focus(true);
  assert.equal(f.hosts.length, 2);
  handshake(f, f.hosts[1]);
});

test('an in-window page that never answers hands the window to the separate widget with the latest state', async t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const {installWorkbenchHud, computeVscodeChecksum} = require('../src/workbench-hud.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimi-dom-timeout-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const wbDir = path.join(dir, 'out', 'vs', 'code', 'electron-browser', 'workbench');
  fs.mkdirSync(wbDir, {recursive: true});
  fs.writeFileSync(path.join(wbDir, 'workbench.html'), '<html>\n</html>\n');
  fs.writeFileSync(path.join(dir, 'product.json'), JSON.stringify({checksums: {
    'vs/code/electron-browser/workbench/workbench.html': computeVscodeChecksum(Buffer.from('<html>\n</html>\n'))
  }}));
  installWorkbenchHud(dir);

  const ui = [], hosts = [];
  const vscode = {
    UIKind: {Desktop: 1}, env: {uiKind: 1, appRoot: dir},
    window: {state: {focused: true}, onDidChangeWindowState: () => ({dispose() {}})}
  };
  const launch = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.sent = [];
    child.emitMessage = event => child.stdout.write(JSON.stringify(event) + '\n');
    child.stdin.on('data', value => child.sent.push(JSON.parse(value.toString())));
    child.kill = () => { child.exitCode = 0; child.emit('close', 0); };
    hosts.push(child);
    return child;
  };
  const overlay = createFloating(vscode, {extensionPath: path.join(__dirname, '..'), extension: {id: 'jimi-observer.jimi-companion'}}, {
    dom: true, launch, supported: true, domConnectTimeoutMs: 60, onPresentation: value => ui.push(value), onAction() {}
  });
  t.after(() => { overlay.dispose(); for (const host of hosts) host.kill(); });
  overlay.setQuota('旧额度');
  overlay.setRole('claude', 'Claude fixture', '读取中…');
  overlay.setQuota('剩余 40%', true);
  overlay.setVisible(true);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.match(ui.at(-1).anchor, /^jimi-dom-[0-9a-f]{16}$/);
  assert.equal(hosts.length, 0);
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(hosts.length, 1, 'the separate widget took over');
  hosts[0].emitMessage({type: 'ready'});
  await new Promise(resolve => setImmediate(resolve));
  const state = hosts[0].sent.at(-1);
  assert.equal(state.role, 'claude');
  assert.equal(state.model, 'Claude fixture');
  assert.equal(state.quota, '剩余 40%');
  assert.equal(state.quotaAction, true);
  assert.match(state.anchorId, /\.jimi-anchor-[0-9a-f]{32}$/);
});

test('macOS tries the Swift build once, and never through xcrun when no developer tools exist', async t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const {ensureMacWidgetBinary} = require('../src/floating.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jimi-mac-build-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const previousHome = process.env.JIMI_OBSERVER_HOME;
  process.env.JIMI_OBSERVER_HOME = path.join(root, 'observer');
  t.after(() => { if (previousHome === undefined) delete process.env.JIMI_OBSERVER_HOME; else process.env.JIMI_OBSERVER_HOME = previousHome; });
  const extension = path.join(root, 'ext');
  fs.mkdirSync(path.join(extension, 'native', 'macos'), {recursive: true});
  fs.writeFileSync(path.join(extension, 'native', 'macos', 'Companion.swift'), '// fixture ' + Math.random());
  const calls = [];
  const values = new Map();
  const globalState = {get: key => values.get(key), update: async (key, value) => { values.set(key, value); }};
  let developerDir = '', compileError = new Error('swiftc failed');
  const run = (file, args, options, callback) => {
    calls.push(file);
    if (file.endsWith('xcode-select')) callback(developerDir ? null : new Error('no developer directory'), developerDir + '\n');
    else callback(compileError);
  };
  const exists = file => Boolean(developerDir) && path.normalize(file).startsWith(path.normalize(developerDir));
  const opts = () => ({globalState, failures: new Set(), home: path.join(root, 'home'), run, exists});

  assert.equal(await ensureMacWidgetBinary(extension, opts()), null);
  assert.deepEqual(calls, ['/usr/bin/xcode-select'], 'no Command Line Tools: xcrun is never touched');

  developerDir = '/Library/Developer/CommandLineTools';
  const session = opts();
  assert.equal(await ensureMacWidgetBinary(extension, session), null);
  assert.deepEqual(calls.slice(1), ['/usr/bin/xcode-select', '/usr/bin/xcrun']);
  assert.equal(await ensureMacWidgetBinary(extension, session), null);
  assert.equal(await ensureMacWidgetBinary(extension, opts()), null, 'a failed build is remembered across sessions');
  assert.equal(calls.length, 3);
});

test('macOS taps skip dialogue lines whose telemetry placeholders the editor cannot fill', async t => {
  const path = require('node:path');
  const {createInterface} = require('node:readline');
  const {createMacAppKitFloating} = require('../src/floating.cjs');
  const proc = Object.assign(new EventEmitter(), {stdin: new PassThrough(), stdout: new PassThrough(), exitCode: null, signalCode: null,
    kill() { this.exitCode = 0; this.emit('close', 0); }});
  const said = [];
  createInterface({input: proc.stdin}).on('line', line => { const msg = JSON.parse(line); if (msg.type === 'say') said.push(msg.text); });
  const floating = createMacAppKitFloating({
    UIKind: {Desktop: 1}, env: {uiKind: 1, appRoot: ''},
    workspace: {getConfiguration: () => ({get: (_k, fallback) => fallback})},
    window: {state: {focused: true}, onDidChangeWindowState: () => ({dispose() {}})}
  }, {extensionPath: path.join(__dirname, '..'), extension: {id: 'jimi-observer.jimi-companion'}}, {
    onPresentation() {}, onAction() {}, resolveBinary: async () => '/mock/JimiWidget', spawnWidget: () => proc
  });
  t.after(() => floating.dispose());
  floating.setRole('gemini', 'Gemini fixture', '未提供');
  floating.setVisible(true);
  await new Promise(resolve => setTimeout(resolve, 15));
  proc.stdout.write(JSON.stringify({type: 'ready'}) + '\n');
  for (let i = 0; i < 24; i++) proc.stdout.write(JSON.stringify({type: 'tap', combo: false, source: 'pet'}) + '\n');
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(said.length, 24);
  assert.ok(new Set(said).size >= 5);
  for (const text of said) assert.doesNotMatch(text, /\{[a-zA-Z_]\w*\}/);
});
