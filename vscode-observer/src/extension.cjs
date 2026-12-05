'use strict';
const path = require('node:path');
const fs = require('node:fs/promises');
const {spawn} = require('node:child_process');
const {createChat, personaForModel} = require('./chat.cjs');
const {createCompanion} = require('./companion.cjs');
const {createFloating} = require('./floating.cjs');
const {captureSelection} = require('./context.cjs');
const {watchNativeModel} = require('./native-model.cjs');
const {readModelQuota} = require('./quota.cjs');

function activate(context) {
  const vscode = require('vscode');
  const companion = createCompanion(vscode, context);
  const floating = createFloating(vscode, context, {
    onPresentation: companion.setPresentation,
    onAction: action => handle(actions[action]),
    onSelectModel: key => handle(() => selectModelFromMenu(key))
  });
  let nativeId = null;
  let sawNativeReading = false;
  let currentRole = 'codex';
  let lastKnownRole = 'codex';
  let sleeping = context.workspaceState.get('companionHidden', false);
  let explicitlyAwake = false;
  let restoringSaved = true;
  let menuModel = null, quotaRevision = 0, hasOpenedMenu = false;
  let canReadQuota = false;
  let fallbackPicker;
  const quotaButton = {iconPath: new vscode.ThemeIcon('key'), tooltip: '读取当前账户的额度'};

  function paintQuota(text, actionable = false) {
    canReadQuota = actionable;
    floating.setQuota(text, actionable);
    if (fallbackPicker) {
      fallbackPicker.title = '模型 · ' + (menuModel?.name || '由 VS Code 决定');
      fallbackPicker.placeholder = '额度 · ' + text.replace(/\s*\n\s*/g, ' · ');
      fallbackPicker.buttons = actionable ? [quotaButton] : [];
    }
  }

  async function syncModelGroups() {
    if (!chat.getModelGroups || !floating.setModelGroups) return;
    try {
      const groups = await chat.getModelGroups();
      floating.setModelGroups(groups);
    } catch {}
  }

  async function refreshQuota(interactive = false) {
    if (interactive && !canReadQuota) return;
    hasOpenedMenu = true;
    void syncModelGroups();
    const revision = ++quotaRevision;
    if (!menuModel) { paintQuota('选定模型后显示'); return; }
    paintQuota('读取中…');
    let result;
    try { result = await readModelQuota(vscode, context, menuModel, {interactive}); }
    catch { result = {text: '暂时无法读取'}; }
    if (quotaRevision === revision) paintQuota(result.text, result.canAuthorize === true);
  }

  function persistModelChoice(model) {
    if (restoringSaved || !context.globalState?.update) return;
    const payload = model
      ? {id: model.id, name: model.name, vendor: model.vendor, family: model.family, version: model.version}
      : undefined;
    void Promise.resolve(context.globalState.update('jimiSelectedModel', payload)).catch(() => {});
  }

  function update(model) {
    const source = model ? 'ask' : nativeId ? 'native' : 'default';
    const role = model ? model.persona : nativeId ? personaForModel({id: nativeId}) : 'codex';
    if (role) lastKnownRole = role;
    const name = model?.name || nativeId || '';
    const nativeVendor = nativeId?.includes('/') ? nativeId.split('/')[0] : '';
    menuModel = model || (nativeId ? {id: nativeId, name: nativeId, vendor: nativeVendor} : null);
    quotaRevision++;
    canReadQuota = false;
    // Always keep a character on duty unless the user explicitly hid the companion,
    // so Auto or unmapped native models never make the bottom-right sprite vanish.
    const standby = !role;
    currentRole = standby ? (lastKnownRole || 'codex') : role;
    companion.setRole(source === 'default' ? null : currentRole, name, standby ? 'standby' : source);
    floating.setRole(currentRole, name, menuModel ? '读取中…' : '选定模型后显示');
    persistModelChoice(model);
    void syncModelGroups();
    if (hasOpenedMenu && !sleeping) void refreshQuota();
  }

  const chat = createChat(vscode, {
    onModel: update,
    getRememberedModelId: () => nativeId,
    localProviders: true,
    twoStepPicker: true,
    extensionPath: context.extensionPath || ''
  });

  async function selectModelFromMenu(key) {
    if (!chat.selectModelByKey) {
      await chat.pickModel();
      return;
    }
    await chat.selectModelByKey(key);
  }

  const actions = {
    askSelection: ask,
    pickModel: () => chat.pickModel(),
    hide,
    menuOpened: refreshQuota,
    quotaDetails: () => refreshQuota(true)
  };

  const savedSpec = context.globalState?.get?.('jimiSelectedModel');
  if (savedSpec && chat.restoreSavedModel) {
    Promise.resolve(chat.restoreSavedModel(savedSpec))
      .finally(() => {
        restoringSaved = false;
        void syncModelGroups();
      });
  } else {
    restoringSaved = false;
    void syncModelGroups();
  }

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
    const visible = !sleeping && (explicitlyAwake || vscode.workspace.getConfiguration('jimi').get('showCompanion', true));
    companion.setAwake(visible);
    watcher.setVisible(visible);
    floating.setVisible(visible);
  }
  setVisibility();
  context.subscriptions.push(chat, watcher, floating, vscode.workspace.onDidChangeConfiguration(event => {
    if (event.affectsConfiguration('jimi.showCompanion')) {
      explicitlyAwake = false;
      sleeping = false;
      void context.workspaceState.update('companionHidden', undefined);
      update(chat.getModel());
      setVisibility();
    }
    if (event.affectsConfiguration('workbench.statusBar.visible')) floating.refreshAnchor();
  }));

  async function ask() {
    const snapshot = captureSelection(vscode);
    if (!snapshot) {
      void vscode.window.showInformationMessage('先在编辑器里选中想看的代码，再点「帮我看看」。');
      return;
    }
    await chat.ask(snapshot);
  }

  async function hide() {
    sleeping = true;
    hasOpenedMenu = false;
    quotaRevision++;
    explicitlyAwake = false;
    setVisibility();
    await context.workspaceState.update('companionHidden', true);
  }

  async function wake() {
    sleeping = false;
    explicitlyAwake = true;
    update(chat.getModel());
    setVisibility();
    const bound = floating.refreshAnchor();
    await context.workspaceState.update('companionHidden', undefined);
    const statusBarHidden = () => !vscode.workspace.getConfiguration('workbench.statusBar').get('visible', true);
    if (!bound && statusBarHidden()) {
      const action = '显示状态栏';
      const choice = await vscode.window.showInformationMessage('唤醒入口需要使用当前窗口的状态栏。', action);
      if (choice === action && statusBarHidden()) await vscode.commands.executeCommand('workbench.action.toggleStatusbarVisibility');
    }
  }

  // The status portrait provides the same actions on platforms without the Windows widget.
  function menu() {
    if (fallbackPicker) { fallbackPicker.show(); return; }
    const picker = vscode.window.createQuickPick();
    fallbackPicker = picker;
    picker.items = [
      {label: '帮我看看', action: ask}, {label: '切换模型', action: actions.pickModel}, {label: '隐藏', action: hide}
    ];
    picker.onDidHide(() => { fallbackPicker = undefined; picker.dispose(); });
    picker.onDidTriggerButton(button => { if (button === quotaButton) void handle(actions.quotaDetails); });
    picker.onDidAccept(() => {
      const item = picker.selectedItems[0];
      picker.hide();
      if (item) void handle(item.action);
    });
    void refreshQuota();
    picker.show();
  }

  async function overview() {
    if (!['win32', 'darwin'].includes(process.platform)) return;
    const base = process.platform === 'darwin'
      ? path.join(require('node:os').homedir(), 'Library', 'Application Support')
      : process.env.LOCALAPPDATA;
    if (!base) return;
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

  async function handle(run) {
    try { await run(); }
    catch (error) {
      void vscode.window.showWarningMessage('基米：' + (error?.message || '操作未完成。'));
    }
  }

  async function restoreWorkbench() {
    const appRoot = vscode.env?.appRoot;
    if (!appRoot) return;
    const {uninstallWorkbenchHud} = require('./workbench-hud.cjs');
    const res = uninstallWorkbenchHud(appRoot);
    if (res.ok) {
      const choice = await vscode.window.showInformationMessage('已还原 VS Code 原始窗口文件，重载窗口后生效。', '立即重载');
      if (choice === '立即重载') await vscode.commands.executeCommand('workbench.action.reloadWindow');
    }
  }

  for (const [command, run] of Object.entries({
    'jimi.menu': menu, 'jimi.wake': wake, 'jimi.pickModel': actions.pickModel,
    'jimi.openOverview': overview, 'jimi.restoreWorkbench': restoreWorkbench
  })) {
    context.subscriptions.push(vscode.commands.registerCommand(command, () => handle(run)));
  }
}

module.exports = {activate};
