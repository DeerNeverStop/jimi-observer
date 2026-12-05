'use strict';

const {
  checkWorkbenchHud,
  installWorkbenchHud,
  uninstallWorkbenchHud
} = require('../src/workbench-hud.cjs');
const { discoverVscodeAppRoots } = require('../src/uninstall.cjs');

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
