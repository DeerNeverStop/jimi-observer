'use strict';

// The in-window character needs a script tag in VS Code's own workbench.html (and the matching
// product.json checksum). That is only ever written after the user opts in, and every write
// stays reversible from the command palette and the extension's uninstall hook.
const {checkWorkbenchHud, installWorkbenchHud, uninstallWorkbenchHud} = require('./workbench-hud.cjs');

const CONSENT_KEY = 'jimiWorkbenchHud';
const RELOAD = '立即重载';
const ENABLE = '启用';
const LATER = '暂不';
const READONLY = '没有写入 VS Code 安装目录的权限（例如装在 Program Files 的系统级安装），继续使用独立浮窗。';
let asked = false;

function remember(context, value) {
  return Promise.resolve(context.globalState?.update?.(CONSENT_KEY, value)).catch(() => {});
}

function offerReload(vscode, text) {
  Promise.resolve(vscode.window?.showInformationMessage?.(text, RELOAD)).then(choice => {
    if (choice === RELOAD) return vscode.commands?.executeCommand?.('workbench.action.reloadWindow');
  }).catch(() => {});
}

const eligible = check => process.platform === 'win32' && check.supported && !check.signedMacBundle;

// Called on activation when this window cannot (or, after a "暂不", must not) use the in-window script.
async function syncWorkbenchHud(vscode, context, check = checkWorkbenchHud(vscode.env?.appRoot)) {
  const consent = context.globalState?.get?.(CONSENT_KEY);
  if (!eligible(check) || (check.installed && consent !== 'declined')) return;
  const appRoot = vscode.env.appRoot;
  // Older versions wrote the script without asking. Without a "yes" it is removed, never refreshed.
  const leftover = check.htmlPatched || check.hudPresent;
  if (consent === 'enabled') {
    // VS Code updates replace workbench.html; the earlier opt-in still stands.
    const res = installWorkbenchHud(appRoot);
    if (res.ok && res.changed) offerReload(vscode, '基米窗内角色已重新写入 VS Code（例如更新后），重载窗口后生效。');
    return;
  }
  if (consent === 'declined') {
    if (leftover) uninstallWorkbenchHud(appRoot);
    return;
  }
  if (!check.writable || asked || !vscode.window?.showInformationMessage) return;
  asked = true;
  const choice = await vscode.window.showInformationMessage(
    '基米可以把角色直接画进 VS Code 窗口（更跟手，不额外启动进程）。这会修改 VS Code 安装目录里的 workbench.html，' +
    '并同步 product.json 中它的校验和。VS Code 更新会还原这些文件，之后基米会自动重新写入；' +
    '随时可按 F1 运行「基米：还原 VS Code 原始窗口文件」撤销。不启用时使用独立浮窗。' +
    (leftover ? '选择「暂不」会同时移除旧版本写入的内容。' : ''),
    ENABLE, LATER);
  if (choice === ENABLE) {
    await enableWorkbenchHud(vscode, context).catch(error => {
      void Promise.resolve(vscode.window.showWarningMessage?.('基米：' + error.message)).catch(() => {});
    });
  } else if (choice === LATER) {
    await remember(context, 'declined');
    // The notice can stay open for a long time and another window may have enabled it meanwhile,
    // so remove what is on disk now, not what was there when it opened (nothing there: no write).
    uninstallWorkbenchHud(appRoot);
  }
}

// Command and notification action: record the opt-in, then write.
async function enableWorkbenchHud(vscode, context, {interactive = false} = {}) {
  const appRoot = vscode.env?.appRoot;
  const check = checkWorkbenchHud(appRoot);
  if (!eligible(check)) throw new Error('窗内角色目前只支持 Windows 桌面版 VS Code。');
  await remember(context, 'enabled');
  const res = installWorkbenchHud(appRoot);
  if (!res.ok) throw new Error(READONLY);
  if (res.changed) offerReload(vscode, '已写入基米窗内角色，重载窗口后生效。');
  else if (interactive) void Promise.resolve(vscode.window.showInformationMessage('窗内角色已经启用。')).catch(() => {});
}

// Command: record the opt-out first, so nothing is written again on the next start.
async function restoreWorkbenchHud(vscode, context) {
  await remember(context, 'declined');
  const appRoot = vscode.env?.appRoot;
  if (!appRoot) return;
  const res = uninstallWorkbenchHud(appRoot);
  if (!res.ok) {
    throw new Error(res.reason === 'unsupported'
      ? '没有找到 VS Code 的窗口文件。'
      : '没有写入 VS Code 安装目录的权限，未能还原。请以管理员身份运行 VS Code 后再试一次。');
  }
  if (res.changed) offerReload(vscode, '已还原 VS Code 原始窗口文件，重载窗口后生效。之后不会再自动写入。');
  else void Promise.resolve(vscode.window.showInformationMessage('VS Code 窗口文件里没有基米的改动，无需还原。之后也不会自动写入。')).catch(() => {});
}

module.exports = {CONSENT_KEY, syncWorkbenchHud, enableWorkbenchHud, restoreWorkbenchHud};
