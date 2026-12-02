'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {createCompanion} = require('../src/companion.cjs');

function fixture(initiallyVisible = true) {
  let visible = initiallyVisible;
  let listener;
  const entry = {
    show() { this.visible = true; },
    hide() { this.visible = false; },
    dispose() { this.disposed = true; }
  };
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
        assert.equal(id, 'jimi.companion');
        assert.equal(alignment, 2);
        return entry;
      }
    },
    workspace: {
      getConfiguration() { return {get() { return visible; }}; },
      onDidChangeConfiguration(fn) {
        listener = fn;
        return {dispose() { listener = null; }};
      }
    }
  };
  const context = {extensionPath: path.join(__dirname, '..'), subscriptions: []};
  const companion = createCompanion(vscode, context);
  return {
    companion, entry, context,
    toggle(next) {
      visible = next;
      listener?.({affectsConfiguration: key => key === 'jimi.showCompanion'});
    }
  };
}

test('the initial on-duty portrait does not claim a selected model', () => {
  const {entry} = fixture();
  assert.equal(entry.text, '$(jimi-companion-codex)');
  assert.match(entry.accessibilityInformation.label, /白龙娘值班 · 模型由 VS Code 决定/);
  assert.equal(entry.command, 'jimi.menu');
});

test('recognized models have distinct local PNGs and unrecognized models are neutral', () => {
  const {companion, entry} = fixture();
  const portraits = new Set();
  for (const role of ['gemini','claude','codex']) {
    companion.setRole(role, role + '-test');
    assert.equal(entry.text, `$(jimi-companion-${role})`);
    const portrait = entry.tooltip.parts.find(part => part.markdown?.includes('data:image/png;base64,'));
    assert.ok(portrait);
    portraits.add(portrait.markdown);
    assert.ok(entry.tooltip.parts.some(part => part.text === '问基米使用 · ' + role + '-test'));
  }
  assert.equal(portraits.size, 3);
  companion.setRole(null, '[private](https://example.org)/{unmapped}');
  assert.equal(entry.text, '$(comment-discussion)');
  assert.ok(entry.tooltip.parts.some(part => part.text === '问基米使用 · [private](https://example.org)/{unmapped}'));
  assert.ok(entry.tooltip.parts.every(part => !part.markdown?.includes('data:')));
  companion.setRole('claude', 'Claude', 'native');
  assert.match(entry.accessibilityInformation.label, /VS Code 记住的模型 · Claude/);
  companion.setRole(null, 'Auto', 'native');
  assert.equal(entry.text, '$(comment-discussion)');
  assert.match(entry.accessibilityInformation.label, /VS Code 记住的模型 · Auto/);
});

test('visibility follows the setting in each window and disposal removes its listener', () => {
  const first = fixture(false);
  const second = fixture();
  first.companion.setRole('gemini', 'Gemini');
  assert.equal(first.entry.visible, false);
  assert.equal(second.entry.text, '$(jimi-companion-codex)');
  first.toggle(true);
  assert.equal(first.entry.visible, true);
  first.toggle(false);
  assert.equal(first.entry.visible, false);
  assert.equal(second.entry.visible, true);
  first.context.subscriptions.forEach(sub => sub.dispose());
  first.toggle(true);
  assert.equal(first.entry.visible, false);
  assert.equal(first.entry.disposed, true);
});
