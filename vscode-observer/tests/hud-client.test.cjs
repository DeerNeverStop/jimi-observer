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

test('minimized editors suspend observers and anchor scans, and restore roles after a manual hide', async t => {
  const hud = bootHud(t);
  const doc = hud.dom.document;
  const background = hidden => {
    doc.hidden = hidden;
    doc.dispatchEvent({type: 'visibilitychange'});
  };
  background(true);
  hud.setAnchor(domAnchor(0xc001));
  await hud.advance(6000);
  assert.equal(hud.dom.sockets.length, 0);
  background(false);
  const socket = await connect(hud);
  assert.equal(hud.dom.activeObservers(), 1);
  background(true);
  assert.equal(hud.dom.activeObservers(), 0);
  assert.equal(socket.sent.at(-1).visible, false);
  const before = hud.dom.stats.records;
  await hud.advance(12000);
  assert.equal(hud.dom.stats.records, before);
  background(false);
  assert.equal(hud.dom.activeObservers(), 1);
  assert.equal(socket.sent.at(-1).visible, true);

  const sprite = doc.querySelector('#jimi-vscode-companion-root .jm-sprite');
  assert.ok(sprite.getAttribute('src'));
  socket.receive({type: 'state', generation: 2, visible: false, discardAssets: true, role: 'gemini'});
  assert.ok(!sprite.getAttribute('src'));
  socket.receive(buildRoleAssetsPayload(EXTENSION_ROOT, 'gemini'));
  socket.receive({type: 'state', generation: 3, visible: true, role: 'gemini'});
  assert.equal(socket.sent.at(-1).visible, true);
  assert.ok(sprite.getAttribute('src'));
});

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

test('model cascade stays stable across diagonal sweeps, quota updates, and clicks', async t => {
  const hud = bootHud(t);
  const socket = await connect(hud, {role: 'claude'});
  const styleText = hud.dom.document.getElementById('jimi-vscode-companion-style').textContent;
  assert.match(styleText, /\.jm-cascade\s*\{[^}]*height:\s*min\(268px,\s*calc\(100vh - 64px\)\)/);

  const modelGroups = [
    {id: 'chatgpt', label: 'ChatGPT', persona: 'codex', active: false, models: [
      {key: 'openai:gpt-5.4', id: 'gpt-5.4', label: 'GPT-5.4', vendor: 'OpenAI', active: false}
    ]},
    {id: 'claude', label: 'Claude', persona: 'claude', active: true, models: [
      {key: 'anthropic:claude-sonnet-4-6', id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', vendor: 'Anthropic', active: true},
      {key: 'anthropic:claude-opus-4-6', id: 'claude-opus-4-6', label: 'Claude Opus 4.6', vendor: 'Anthropic', active: false}
    ]},
    {id: 'gemini', label: 'Gemini', persona: 'gemini', active: false, models: [
      {key: 'google:gemini-2.5-pro', id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', vendor: 'Google', active: false}
    ]}
  ];
  socket.receive({type: 'modelGroups', groups: modelGroups});
  await hud.advance(50);

  const hit = hud.dom.document.querySelector('#jimi-vscode-companion-root .jm-hit');
  hit.dispatchEvent(new hud.dom.Event('pointerdown', {button: 2, pointerId: 2, clientX: 60, clientY: 60}));
  const items = hud.dom.document.querySelectorAll('#jimi-vscode-companion-root .jm-item');
  const [btnAsk, btnPick] = items;
  btnPick.dispatchEvent(new hud.dom.Event('mouseenter'));

  const cascade = hud.dom.document.querySelector('#jimi-vscode-companion-root .jm-cascade');
  assert.equal(cascade.classList.contains('is-hidden'), false);

  // Diagonal sweep across adjacent menu item and into cascade does not snap cascade shut.
  btnAsk.dispatchEvent(new hud.dom.Event('mouseenter'));
  await hud.advance(100);
  assert.equal(cascade.classList.contains('is-hidden'), false);
  cascade.dispatchEvent(new hud.dom.Event('mouseenter'));
  await hud.advance(300);
  assert.equal(cascade.classList.contains('is-hidden'), false);

  // Brief diagonal skim (< 75ms) across Gemini provider does not overwrite Claude models.
  const provBtns = hud.dom.document.querySelectorAll('#jimi-vscode-companion-root .jm-prov-btn');
  const geminiProv = provBtns[2];
  geminiProv.dispatchEvent(new hud.dom.Event('mouseenter'));
  await hud.advance(30);
  geminiProv.dispatchEvent(new hud.dom.Event('mouseleave'));
  await hud.advance(100);

  const modelsCol = hud.dom.document.querySelector('#jimi-vscode-companion-root .jm-models');
  modelsCol.scrollTop = 48;
  const opusBtnBefore = hud.dom.document.querySelectorAll('#jimi-vscode-companion-root .jm-model-btn')[1];
  assert.ok(opusBtnBefore.textContent.includes('Claude Opus 4.6'));

  // Async quota state updates while cascade is open must NOT detach model buttons or reset scrollTop.
  socket.receive({type: 'state', generation: 1, visible: true, role: 'claude', model: 'Claude Sonnet 4.6', quota: '5h 80%', quotaAction: false, modelGroups});
  await hud.advance(50);
  const opusBtnAfter = hud.dom.document.querySelectorAll('#jimi-vscode-companion-root .jm-model-btn')[1];
  assert.equal(opusBtnAfter, opusBtnBefore, 'model button node stays mounted across quota state refresh');
  assert.equal(modelsCol.scrollTop, 48);

  // Deliberate hover (>= 75ms) switches provider cleanly, and clicking selects the model.
  geminiProv.dispatchEvent(new hud.dom.Event('mouseenter'));
  await hud.advance(90);
  const geminiModelBtn = hud.dom.document.querySelector('#jimi-vscode-companion-root .jm-model-btn');
  assert.ok(geminiModelBtn.textContent.includes('Gemini 2.5 Pro'));
  geminiModelBtn.dispatchEvent(new hud.dom.Event('click'));
  assert.deepEqual(socket.sent.at(-1), {type: 'selectModel', key: 'google:gemini-2.5-pro', generation: 1});
});

test('companion docks flush to statusbar top and editor right divider without covering right chat bars', async t => {
  const hud = bootHud(t);
  const workbench = hud.dom.document.querySelector('.monaco-workbench');
  const editor = hud.dom.element('div', 'part editor');
  editor.rect = {left: 48, top: 35, width: 1232, height: 743};
  const auxBar = hud.dom.element('div', 'part auxiliarybar');
  auxBar.style.display = 'none';
  auxBar.rect = {left: 1280, top: 35, width: 0, height: 743};
  workbench.append(editor, auxBar);

  await connect(hud, {role: 'claude'});
  // Closed right chat bar -> flush 0px at window right edge and 22px above status bar (no 14px gap).
  assert.equal(hud.root().style.right, '0px');
  assert.equal(hud.root().style.bottom, '22px');

  // Opening a 340px right AI chat bar (Claude Code / Codex / Copilot) docks flush to left of divider.
  editor.rect = {left: 48, top: 35, width: 892, height: 743};
  auxBar.rect = {left: 940, top: 35, width: 340, height: 743};
  auxBar.style.display = 'block';
  await hud.advance(80);
  assert.equal(hud.root().style.right, '340px');
  assert.equal(hud.root().style.bottom, '22px');

  // A notification toast at the far right over the chat bar does not overlap or dim the docked pet.
  hud.toasts.rect = {left: 980, top: 700, width: 280, height: 64};
  hud.toasts.classList.add('visible');
  await hud.advance(80);
  assert.equal(hud.root().classList.contains('is-toast-dim'), false);

  // A notification toast overlapping the editor's bottom-right corner dims the pet as expected.
  hud.toasts.rect = {left: 800, top: 700, width: 280, height: 64};
  hud.toasts.style.opacity = '0.99';
  await hud.advance(80);
  assert.equal(hud.root().classList.contains('is-toast-dim'), true);
  hud.toasts.classList.remove('visible');

  // Closing the right AI chat bar and opening a split webview chat editor beside code docks to the split border.
  auxBar.style.display = 'none';
  editor.rect = {left: 48, top: 35, width: 1232, height: 743};
  const splitLeft = hud.dom.element('div', 'split-view-view');
  splitLeft.rect = {left: 48, top: 35, width: 732, height: 743};
  const groupLeft = hud.dom.element('div', 'editor-group-container');
  groupLeft.rect = {left: 48, top: 35, width: 732, height: 743};
  splitLeft.append(groupLeft);

  const splitRight = hud.dom.element('div', 'split-view-view');
  splitRight.rect = {left: 780, top: 35, width: 500, height: 743};
  const groupRight = hud.dom.element('div', 'editor-group-container');
  groupRight.rect = {left: 781, top: 35, width: 499, height: 743};
  groupRight.append(hud.dom.element('div', 'editor-instance', 'workbench.editor.webviewEditor'));
  splitRight.append(groupRight);
  editor.append(splitLeft, splitRight);

  await hud.advance(80);
  assert.equal(hud.root().style.right, '500px');

  // Fractional 150% DPI snaps cleanly to physical device pixels.
  hud.dom.window.devicePixelRatio = 1.5;
  hud.statusbar.rect = {left: 0, top: 777.3333, width: 1280, height: 22.6667};
  hud.dom.window.dispatchEvent(new hud.dom.Event('resize'));
  assert.equal(hud.root().style.bottom, (Math.round((800 - 777.3333) * 1.5) / 1.5) + 'px');
});
