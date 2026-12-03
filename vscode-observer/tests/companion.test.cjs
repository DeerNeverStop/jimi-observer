'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {createCompanion} = require('../src/companion.cjs');

function fixture() {
  const makeEntry = () => ({
    show() { this.visible = true; },
    hide() { this.visible = false; },
    dispose() { this.disposed = true; }
  });
  const entry = makeEntry();
  const markerEntries = new Map();
  class MarkdownString {
    constructor() { this.parts = []; }
    appendText(text) { this.parts.push({text}); }
    appendMarkdown(markdown) { this.parts.push({markdown}); }
  }
  const vscode = {
    MarkdownString,
    StatusBarAlignment: {Right: 2},
    window: {
      createStatusBarItem(id, alignment) {
        assert.equal(alignment, 2);
        if (id === 'jimi.companion') return entry;
        assert.match(id, /^jimi-anchor-[0-9a-f]{16}$/);
        const marker = makeEntry();
        markerEntries.set(id, marker);
        return marker;
      }
    }
  };
  const context = {extensionPath: path.join(__dirname, '..'), subscriptions: []};
  const companion = createCompanion(vscode, context);
  return {companion, entry, context, markerEntries};
}

test('the initial on-duty portrait does not claim a selected model', () => {
  const {entry} = fixture();
  assert.equal(entry.text, '$(jimi-companion-codex)');
  assert.match(entry.accessibilityInformation.label, /白龙娘值班 · 模型由 VS Code 决定/);
  assert.equal(entry.command, 'jimi.menu');
});

test('the floating character leaves a model picker and native loss restores the fallback portrait menu', () => {
  const {companion, entry, markerEntries} = fixture();
  const anchor = 'jimi-anchor-1234567890abcdef';
  companion.setPresentation({anchor, floating: false});
  const marker = markerEntries.get(anchor);
  assert.equal(entry.visible, false);
  assert.equal(marker.visible, true);
  assert.equal(marker.command, 'jimi.menu');
  assert.doesNotMatch(marker.accessibilityInformation.label, /1234567890abcdef/);
  companion.setRole('claude', 'Claude test');
  assert.equal(marker.text, '$(jimi-companion-claude)');
  companion.setPresentation({anchor: null, floating: true});
  assert.equal(entry.visible, true);
  assert.equal(entry.text, '$(list-selection)');
  assert.equal(entry.command, 'jimi.pickModel');
  assert.match(entry.accessibilityInformation.label, /Claude test，选择模型/);
  assert.equal(marker.disposed, true);
  companion.setPresentation({anchor: null, floating: false});
  assert.equal(entry.text, '$(jimi-companion-claude)');
  assert.equal(entry.command, 'jimi.menu');
  assert.match(entry.accessibilityInformation.label, /打开基米菜单/);
});

test('each known role has a distinct local hover portrait and the tooltip identifies its model source', () => {
  const {companion, entry} = fixture();
  const portraits = new Set();
  for (const role of ['gemini','claude','codex']) {
    companion.setRole(role, role + '-test');
    assert.equal(entry.text, `$(jimi-companion-${role})`);
    const portrait = entry.tooltip.parts.find(part => part.markdown?.includes('data:image/png;base64,'));
    assert.ok(portrait);
    portraits.add(portrait.markdown);
    assert.ok(entry.tooltip.parts.some(part => part.text === '帮我看看使用 · ' + role + '-test'));
  }
  assert.equal(portraits.size, 3);
  companion.setRole('claude', 'Claude', 'native');
  assert.match(entry.accessibilityInformation.label, /VS Code 记住的模型 · Claude/);
  const name = '[Claude](https://example.org)';
  companion.setRole('claude', name);
  assert.ok(entry.tooltip.parts.some(part => part.text === '帮我看看使用 · ' + name));
  assert.ok(entry.tooltip.parts.every(part => !part.markdown?.includes(name)));
});

function assertWakeEntry(entry) {
  assert.equal(entry.visible, true);
  assert.equal(entry.text, '$(eye) 唤醒 AI 娘');
  assert.equal(entry.command, 'jimi.wake');
  assert.equal(entry.tooltip, '唤醒 AI 娘');
  assert.equal(entry.accessibilityInformation.label, '唤醒 AI 娘');
}

test('Auto and unmapped models show the wake action; explicitly waking can put the white dragon on duty', () => {
  const {companion, entry} = fixture();
  companion.setRole(null, 'Auto', 'native');
  assertWakeEntry(entry);
  companion.setRole(null, 'Unmapped');
  assertWakeEntry(entry);
  companion.setRole('codex', 'Auto', 'standby');
  assert.equal(entry.text, '$(jimi-companion-codex)');
  assert.match(entry.accessibilityInformation.label, /白龙娘值班 · Auto/);
  assert.equal(entry.command, 'jimi.menu');
});

test('sleep keeps one wake entry during a binding handshake and restores the latest role when woken', () => {
  const first = fixture();
  const second = fixture();
  const anchor = 'jimi-anchor-fedcba0987654321';
  first.companion.setPresentation({anchor, floating: false});
  const marker = first.markerEntries.get(anchor);
  first.companion.setAwake(false);
  assertWakeEntry(first.entry);
  assert.equal(marker.visible, false);
  assert.equal(second.entry.text, '$(jimi-companion-codex)');
  first.companion.setRole('gemini', 'Gemini');
  assertWakeEntry(first.entry);
  first.companion.setAwake(true);
  assert.equal(marker.visible, true);
  assert.equal(marker.text, '$(jimi-companion-gemini)');
  assert.equal(marker.command, 'jimi.menu');
  assert.equal(first.entry.visible, false);
  first.companion.setPresentation({anchor: null, floating: true});
  assert.equal(first.entry.command, 'jimi.pickModel');
  first.companion.setAwake(false);
  assertWakeEntry(first.entry);
  first.companion.setAwake(true);
  assert.equal(first.entry.command, 'jimi.pickModel');
});

test('disposing a window removes its status and handshake items', () => {
  const first = fixture();
  const anchor = 'jimi-anchor-0123456789abcdef';
  first.companion.setPresentation({anchor, floating: false});
  first.context.subscriptions.forEach(sub => sub.dispose());
  assert.equal(first.entry.disposed, true);
  assert.equal(first.markerEntries.get(anchor).disposed, true);
});
