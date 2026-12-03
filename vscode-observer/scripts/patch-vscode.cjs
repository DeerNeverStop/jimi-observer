'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const {
  findWorkbenchTargets,
  checkWorkbenchHud,
  installWorkbenchHud,
  uninstallWorkbenchHud
} = require('../src/workbench-hud.cjs');

function discoverVscodeAppRoots() {
  const roots = new Set();
  const addFromInstallRoot = installRoot => {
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
  };

  if (process.env.VSCODE_APP_ROOT) {
    if (findWorkbenchTargets(process.env.VSCODE_APP_ROOT)) roots.add(process.env.VSCODE_APP_ROOT);
    addFromInstallRoot(process.env.VSCODE_APP_ROOT);
  }

  if (process.platform === 'win32') {
    try {
      const out = execFileSync('where.exe', ['code.cmd'], { encoding: 'utf8', windowsHide: true });
      for (const line of out.split(/\r?\n/).map(s => s.trim()).filter(Boolean)) {
        addFromInstallRoot(path.dirname(path.dirname(line)));
      }
    } catch {}
    const localPrograms = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Microsoft VS Code');
    addFromInstallRoot(localPrograms);
  } else if (process.platform === 'darwin') {
    for (const base of ['/Applications', path.join(require('node:os').homedir(), 'Applications')]) {
      const app = path.join(base, 'Visual Studio Code.app', 'Contents', 'Resources', 'app');
      if (findWorkbenchTargets(app)) roots.add(app);
    }
  }
  return [...roots];
}

function main() {
  const action = process.argv[2] || '--install';
  const roots = discoverVscodeAppRoots();
  if (!roots.length) {
    console.log(JSON.stringify({ ok: false, message: '未检测到本地 VS Code 安装目录。' }));
    process.exitCode = 1;
    return;
  }
  const results = [];
  for (const appRoot of roots) {
    if (action === '--check') {
      const st = checkWorkbenchHud(appRoot);
      results.push({ appRoot, installed: st.installed, checksumAligned: st.checksumAligned, writable: st.writable });
    } else if (action === '--uninstall') {
      results.push({ appRoot, ...uninstallWorkbenchHud(appRoot) });
    } else {
      results.push({ appRoot, ...installWorkbenchHud(appRoot) });
    }
  }
  console.log(JSON.stringify({ ok: results.every(r => r.ok !== false), results }, null, 2));
}

if (require.main === module) main();
module.exports = { discoverVscodeAppRoots };
