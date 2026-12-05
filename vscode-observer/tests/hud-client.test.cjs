'use strict';

// Executes the page script that runs inside VS Code's workbench (HUD_CLIENT_SOURCE)
// against a small DOM with mocked timers.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {createDom} = require('./fake-dom.cjs');
const {HUD_CLIENT_SOURCE, buildRoleAssetsPayload} = require('../src/workbench-hud.cjs');

const EXTENSION_ROOT = path.resolve(__dirname, '..');
const settle = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };

function bootHud(t) {
  t.mock.timers.enable({apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000});
  const dom = createDom();
  const workbench = dom.element('div', 'monaco-workbench');
  const statusbar = dom.element('div', 'part statusbar');
  statusbar.rect = {left: 0, top: 778, width: 1280, height: 22};
  const toasts = dom.element('div', 'notifications-toasts');
  workbench.append(statusbar, toasts);
  dom.document.body.append(workbench);
  dom.run(HUD_CLIENT_SOURCE);
  const advance = async (ms, step = 25) => {
    for (let left = ms; left > 0; left -= step) {
      t.mock.timers.tick(Math.min(step, left));
      await settle();
    }
  };
  const anchors = [];
  function setAnchor(itemId) {
    for (const node of anchors.splice(0)) node.remove();
    const node = dom.element('div', 'statusbar-item', 'jimi-observer.jimi-companion.' + itemId);
    statusbar.append(node);
    anchors.push(node);
  }
  const root = () => dom.document.getElementById('jimi-vscode-companion-root');
  return {dom, statusbar, toasts, advance, setAnchor, root};
}

const domAnchor = (port, secret = '0123456789ab') => 'jimi-dom-' + port.toString(16).padStart(4, '0') + secret;

async function connect(hud, {visible = true, role = 'gemini', port = 0xc001} = {}) {
  hud.setAnchor(domAnchor(port));
  await hud.advance(900);
  const socket = hud.dom.sockets.at(-1);
  assert.ok(socket, 'the page script should open a socket for its anchor');
  assert.equal(socket.url, 'ws://127.0.0.1:' + port + '/0123456789ab');
  socket.accept();
  assert.deepEqual(socket.sent[0], {type: 'hello'});
  socket.receive(buildRoleAssetsPayload(EXTENSION_ROOT, role));
  socket.receive({type: 'state', generation: 1, visible, role, model: 'Gemini fixture', quota: '未提供', quotaAction: false, modelGroups: []});
  await hud.advance(100);
  return socket;
}

test('the page script stays idle while disconnected or hidden and never re-triggers itself', async t => {
  const hud = bootHud(t);
  await hud.advance(200);
  assert.equal(hud.root().classList.contains('is-hidden'), true);
  // No editor anchor yet: nothing observes the workbench and nothing writes to it.
  assert.equal(hud.dom.activeObservers(), 0);
  let before = hud.dom.stats.records;
  await hud.advance(3000);
  assert.equal(hud.dom.stats.records, before, 'a disconnected page must not keep mutating the DOM');

  const socket = await connect(hud, {visible: false});
  assert.deepEqual(socket.sent.at(-1), {type: 'visibility', visible: false, generation: 1});
  assert.equal(hud.dom.activeObservers(), 0, 'a hidden companion does not watch the workbench');
  before = hud.dom.stats.records;
  await hud.advance(3000);
  assert.equal(hud.dom.stats.records, before, 'hidden state must not feed the MutationObserver');

  socket.receive({type: 'state', generation: 2, visible: true, role: 'gemini', model: 'Gemini fixture', quota: '未提供'});
  await hud.advance(100);
  assert.equal(hud.root().classList.contains('is-hidden'), false);
  assert.deepEqual(socket.sent.at(-1), {type: 'visibility', visible: true, generation: 2});
  assert.equal(hud.dom.activeObservers(), 1);
  before = hud.dom.stats.records;
  await hud.advance(3000);
  assert.equal(hud.dom.stats.records, before, 'a visible companion settles without self-triggered work');

  // A workbench change (a notification toast appearing) is handled once, then it is quiet again.
  hud.toasts.classList.add('visible');
  await hud.advance(200);
  before = hud.dom.stats.records;
  await hud.advance(2000);
  assert.ok(hud.dom.stats.records - before <= 2, 'one external change must not start a loop');

  socket.receive({type: 'state', generation: 3, visible: false, role: 'gemini'});
  await hud.advance(100);
  assert.equal(hud.dom.activeObservers(), 0);
  socket.refuse();
  await hud.advance(100);
  assert.equal(hud.root().classList.contains('is-hidden'), true);
});

test('only the editor\'s own jimi-dom anchor is dialed, with growing back-off on refusals', async t => {
  const hud = bootHud(t);
  // The separate Windows widget's anchor and the old 16-digit format are never mistaken for a port.
  hud.setAnchor('jimi-anchor-' + 'ab'.repeat(16));
  await hud.advance(3000);
  hud.setAnchor('jimi-anchor-c0010123456789ab');
  await hud.advance(3000);
  assert.equal(hud.dom.sockets.length, 0);

  hud.setAnchor(domAnchor(0xc002));
  const attempts = [];
  for (let elapsed = 0; elapsed < 90000; elapsed += 50) {
    await hud.advance(50, 50);
    const socket = hud.dom.sockets.at(-1);
    if (socket && socket.readyState === 0) {
      attempts.push(Date.now());
      socket.refuse();
    }
  }
  assert.equal(attempts.length, 6, 'a refusing anchor is retried a few times, then left alone');
  const gaps = attempts.slice(1).map((at, i) => at - attempts[i]);
  for (let i = 1; i < gaps.length; i++) assert.ok(gaps[i] >= gaps[i - 1] * 1.9, 'retry gaps grow: ' + gaps.join(', '));
  assert.ok(gaps[0] >= 1000);

  // A new anchor (for example after the extension host restarted) is picked up again.
  hud.setAnchor(domAnchor(0xc003));
  await hud.advance(6000);
  assert.equal(hud.dom.sockets.at(-1).url, 'ws://127.0.0.1:' + 0xc003 + '/0123456789ab');
});

test('poking the in-window character never shows unfilled dialogue placeholders', async t => {
  const hud = bootHud(t);
  await connect(hud, {role: 'gemini'});
  const hit = hud.dom.document.querySelector('#jimi-vscode-companion-root .jm-hit');
  const text = hud.dom.document.querySelector('#jimi-vscode-companion-root .jm-bubble-text');
  const shown = new Set();
  for (let i = 0; i < 30; i++) {
    hit.dispatchEvent(new hud.dom.Event('pointerdown', {button: 0, pointerId: 1, clientX: 60, clientY: 60}));
    hit.dispatchEvent(new hud.dom.Event('pointerup', {button: 0, pointerId: 1, clientX: 60, clientY: 60}));
    shown.add(text.textContent);
    await hud.advance(1600, 100);
  }
  assert.ok(shown.size >= 5, 'several different lines were shown');
  for (const line of shown) assert.doesNotMatch(line, /\{[a-zA-Z_]\w*\}/);
});
