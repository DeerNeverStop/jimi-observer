'use strict';

const fs = require('node:fs');
const path = require('node:path');

const characters = Object.freeze({
  codex: 'GPT 白龙娘',
  claude: '克劳德大小姐',
  gemini: 'Gemini 猫娘'
});

function createCompanion(vscode, context, {command = 'jimi.menu', role = null, modelName = ''} = {}) {
  const entry = vscode.window.createStatusBarItem('jimi.companion', vscode.StatusBarAlignment.Right, -100);
  const portraits = new Map();
  entry.name = '基米 · 角色';
  let marker, markerId, floating = false, awake = true, disposed = false, knownRole, roleIcon, roleTooltip, roleLabel;

  function setRole(family, selectedName = '', source = 'ask') {
    const name = typeof selectedName === 'string' ? selectedName.trim() : '';
    const onDuty = !Object.hasOwn(characters, family) && !name && source !== 'native';
    if (onDuty) family = 'codex';
    const known = Object.hasOwn(characters, family);
    knownRole = known;
    const heading = known ? characters[family] : '基米助手';
    let model = '模型由 VS Code 决定';
    if (onDuty) model = '白龙娘值班 · 模型由 VS Code 决定';
    else if (source === 'standby') model = `白龙娘值班 · ${name || '未知模型'}`;
    else if (source === 'native') model = `VS Code 记住的模型 · ${name || '未知'}`;
    else if (name) model = `帮我看看使用 · ${name}`;
    const tooltip = new vscode.MarkdownString();
    tooltip.appendText(heading);
    if (known) {
      if (!portraits.has(family)) {
        const file = path.join(context.extensionPath, 'widget', family + '.png');
        portraits.set(family, fs.readFileSync(file).toString('base64'));
      }
      tooltip.appendMarkdown(`\n\n![${characters[family]}](data:image/png;base64,${portraits.get(family)})`);
    }
    tooltip.appendMarkdown('\n\n');
    tooltip.appendText(model);
    roleIcon = known ? `$(jimi-companion-${family})` : '$(comment-discussion)';
    roleTooltip = tooltip;
    roleLabel = `${heading}，${model}`;
    updateVisibility();
  }

  function updateVisibility() {
    if (disposed) return;
    const item = awake && marker ? marker : entry;
    if (item !== entry) entry.hide();
    if (item !== marker) marker?.hide();
    const wake = !awake || !knownRole;
    item.text = wake ? '$(eye) 唤醒 AI 娘' : floating ? '$(list-selection)' : roleIcon;
    item.command = wake ? 'jimi.wake' : floating ? 'jimi.pickModel' : command;
    const action = wake ? '唤醒 AI 娘' : floating ? '选择模型' : '打开基米菜单';
    item.tooltip = wake ? action : roleTooltip;
    item.accessibilityInformation = {label: wake ? action : `${roleLabel}，${action}`};
    item.show();
  }

  function setPresentation({anchor, floating: nextFloating}) {
    if (disposed) return;
    if (anchor !== markerId) {
      marker?.dispose();
      marker = undefined;
      markerId = anchor;
      if (anchor) {
        // Chromium exposes the item ID as a UIA AutomationId. The accessible
        // label and the single visible menu remain meaningful to screen readers.
        marker = vscode.window.createStatusBarItem(anchor, vscode.StatusBarAlignment.Right, 10000);
        marker.name = entry.name;
      }
    }
    floating = nextFloating;
    updateVisibility();
  }

  setRole(role, modelName);
  const companion = {
    setRole, setPresentation,
    setAwake(value) { awake = value; updateVisibility(); },
    dispose() { disposed = true; marker?.dispose(); entry.dispose(); }
  };
  context.subscriptions.push(companion);
  return companion;
}

module.exports = {createCompanion, characters};
