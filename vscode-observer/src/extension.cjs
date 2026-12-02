'use strict';
const path = require('node:path');
const fs = require('node:fs/promises');
const {spawn} = require('node:child_process');
const {createChat, personaForModel} = require('./chat.cjs');
const {createCompanion} = require('./companion.cjs');
const {activeAction, captureContext} = require('./context.cjs');
const {watchNativeModel} = require('./native-model.cjs');

function activate(context) {
  const vscode = require('vscode');
  const companion = createCompanion(vscode, context);
  const names = {codex: '白龙娘', claude: '克劳德大小姐', gemini: 'Gemini 猫娘'};
  let nativeId = null;
  let sawNativeReading = false;
  let currentRole = 'codex';
  let currentModel = '';
  let dialogue = null;
  function update(model) {
    const source = model ? 'ask' : nativeId ? 'native' : 'default';
    const role = model ? model.persona : nativeId ? personaForModel({id: nativeId}) : 'codex';
    const name = model?.name || nativeId || '';
    if (currentRole !== role) dialogue = null;
    currentRole = role;
    currentModel = name;
    companion.setRole(source === 'default' ? null : role, name, source);
  }
  const chat = createChat(vscode, {onModel: update});
  const watcher = watchNativeModel(vscode, context, id => {
    const initial = !sawNativeReading;
    sawNativeReading = true;
    if (nativeId === id) return;
    nativeId = id;
    // An explicit switch in native Chat takes over from an older menu choice.
    // The initial reading may predate that choice; an unavailable reading proves nothing.
    if (!initial && id && chat.getModel()) chat.followNative();
    else if (!chat.getModel()) update(null);
  });
  function setVisibility() {
    watcher.setVisible(vscode.workspace.getConfiguration('jimi').get('showCompanion', true));
  }
  setVisibility();
  context.subscriptions.push(chat, watcher, vscode.workspace.onDidChangeConfiguration(event => {
    if (event.affectsConfiguration('jimi.showCompanion')) setVisibility();
  }));

  async function ask(action = activeAction(vscode)) {
    if (action.kind === 'none') {
      vscode.window.showInformationMessage('先打开代码文件，或在调试器中选中一个暂停的栈帧。');
      return;
    }
    const snapshot = await captureContext(vscode, action);
    await chat.ask(snapshot);
  }

  async function menu() {
    const action = activeAction(vscode);
    let line = '选择要做的事';
    if (currentRole) {
      // Read this character's bundled lines only after the user opens the menu.
      dialogue ??= require(path.join(context.extensionPath, 'characters', currentRole, 'dialogue.js')).createDialogue();
      line = dialogue.takeReply() ?? dialogue.next('poke')[0];
    }
    const choices = [];
    if (action.kind !== 'none') choices.push({label: action.label, id: 'ask'});
    choices.push({label: '选择模型…', id: 'model', description: currentModel || '沿用 VS Code'});
    const choice = await vscode.window.showQuickPick(choices, {
      title: currentRole ? '基米 · ' + names[currentRole] : '基米',
      placeHolder: line.replace(/\s*\n\s*/g, ' ')
    });
    if (choice?.id === 'ask') await ask(action);
    if (choice?.id === 'model') await chat.pickModel();
  }

  async function overview() {
    if (!['win32','darwin'].includes(process.platform)) return;
    const base = process.platform === 'darwin' ? path.join(require('node:os').homedir(),'Library','Application Support') : process.env.LOCALAPPDATA;
    const home = process.env.JIMI_OBSERVER_HOME || path.join(base, 'JimiObserver');
    const launcher = path.join(home, 'overview.cjs');
    try { await fs.access(launcher); }
    catch { throw new Error('尚未安装桌面观察台。可在基米项目根目录运行「一键安装全部插件」。'); }
    // The desktop overview reads its own account telemetry, independent of this editor.
    await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [launcher, '--open', currentRole || 'codex'], {
        cwd: home, env: {...process.env, ELECTRON_RUN_AS_NODE: '1'}, windowsHide: true, stdio: 'ignore'
      });
      child.once('error', reject);
      child.once('exit', code => code === 0 ? resolve() : reject(new Error('桌面观察台未能打开，请运行其健康体检。')));
    });
  }

  for (const [command, run] of Object.entries({
    'jimi.menu': menu, 'jimi.ask': () => ask(), 'jimi.pickModel': () => chat.pickModel(), 'jimi.openOverview': overview
  })) {
    context.subscriptions.push(vscode.commands.registerCommand(command, async () => {
      try { await run(); }
      catch (error) {
        vscode.window.showWarningMessage('基米：' + (error?.message || '操作未完成。'));
      }
    }));
  }
}

module.exports = {activate};
