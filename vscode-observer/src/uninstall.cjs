'use strict';

// "vscode:uninstall" hook. VS Code runs it with its own executable as Node (no vscode API)
// once the extension is fully removed. It strips the in-window script, restores the
// checksum, and must never throw.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { findWorkbenchTargets, uninstallWorkbenchHud } = require('./workbench-hud.cjs');

function addFromInstallRoot(roots, installRoot) {
  if (!installRoot || !fs.existsSync(installRoot)) return;
  const direct = path.join(installRoot, 'resources', 'app');
  if (findWorkbenchTargets(direct)) roots.add(direct);
  try {
    for (const entry of fs.readdirSync(installRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const scoped = path.join(installRoot, entry.name, 'resources', 'app');
      if (findWorkbenchTargets(scoped)) roots.add(scoped);
    }
  } catch {}
}

// The running editor: Code.exe (or a helper) next to resources/app, or inside "<name>.app" on macOS.
function appRootsFromExecPath(execPath = process.execPath) {
  const roots = new Set();
  if (!execPath) return [];
  addFromInstallRoot(roots, path.dirname(execPath));
  for (let dir = path.dirname(execPath); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (!dir.endsWith('.app')) continue;
    const app = path.join(dir, 'Contents', 'Resources', 'app');
    if (findWorkbenchTargets(app)) roots.add(app);
  }
  return [...roots];
}

function discoverVscodeAppRoots({ execPath } = {}) {
  const roots = new Set(execPath ? appRootsFromExecPath(execPath) : []);

  if (process.env.VSCODE_APP_ROOT) {
    if (findWorkbenchTargets(process.env.VSCODE_APP_ROOT)) roots.add(process.env.VSCODE_APP_ROOT);
    addFromInstallRoot(roots, process.env.VSCODE_APP_ROOT);
  }

  if (process.platform === 'win32') {
    try {
      const out = execFileSync('where.exe', ['code.cmd'], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
      for (const line of out.split(/\r?\n/).map(s => s.trim()).filter(Boolean)) {
        addFromInstallRoot(roots, path.dirname(path.dirname(line)));
      }
    } catch {}
    const localPrograms = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Microsoft VS Code');
    addFromInstallRoot(roots, localPrograms);
  } else if (process.platform === 'darwin') {
    for (const base of ['/Applications', path.join(require('node:os').homedir(), 'Applications')]) {
      const app = path.join(base, 'Visual Studio Code.app', 'Contents', 'Resources', 'app');
      if (findWorkbenchTargets(app)) roots.add(app);
    }
  }
  return [...roots];
}

function runUninstallHook({ execPath = process.execPath, discover = discoverVscodeAppRoots } = {}) {
  const results = [];
  try {
    // Prefer the editor that is removing the extension; search further only when run by a plain Node.
    let roots = appRootsFromExecPath(execPath);
    if (!roots.length) roots = discover();
    for (const appRoot of roots) {
      try { results.push({ appRoot, ...uninstallWorkbenchHud(appRoot) }); }
      catch (error) { results.push({ appRoot, ok: false, message: error?.message || '' }); }
    }
  } catch (error) {
    results.push({ ok: false, message: error?.message || '' });
  }
  return results;
}

if (require.main === module) {
  try { console.log(JSON.stringify(runUninstallHook())); } catch {}
  process.exitCode = 0;
}

module.exports = { appRootsFromExecPath, discoverVscodeAppRoots, runUninstallHook };
