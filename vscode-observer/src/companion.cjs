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
  entry.command = command;

  function setRole(family, selectedName = '', source = 'ask') {
    const name = typeof selectedName === 'string' ? selectedName.trim() : '';
    const onDuty = !Object.hasOwn(characters, family) && !name && source !== 'native';
    if (onDuty) family = 'codex';
    const known = Object.hasOwn(characters, family);
    const heading = known ? characters[family] : '基米助手';
    let model = '模型由 VS Code 决定';
    if (onDuty) model = '白龙娘值班 · 模型由 VS Code 决定';
    else if (source === 'native') model = `VS Code 记住的模型 · ${name || '未知'}`;
    else if (name) model = `问基米使用 · ${name}`;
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
    entry.text = known ? `$(jimi-companion-${family})` : '$(comment-discussion)';
    entry.tooltip = tooltip;
    entry.accessibilityInformation = {label: `${heading}，${model}，打开基米菜单`};
  }

  function updateVisibility() {
    if (vscode.workspace.getConfiguration('jimi').get('showCompanion', true)) entry.show();
    else entry.hide();
  }

  setRole(role, modelName);
  updateVisibility();
  const config = vscode.workspace.onDidChangeConfiguration(event => {
    if (event.affectsConfiguration('jimi.showCompanion')) updateVisibility();
  });
  const companion = {setRole, dispose() { config.dispose(); entry.dispose(); }};
  context.subscriptions.push(companion);
  return companion;
}

module.exports = {createCompanion};
