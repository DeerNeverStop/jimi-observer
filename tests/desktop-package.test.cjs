'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const test = require('node:test');
const {stageDesktop, desktopFiles} = require('../scripts/stage-desktop.cjs');

for (const platform of ['windows', 'macos']) test(platform + ' bundle includes runtime dependencies, notices and editable dialogue without local configuration', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'jimi-stage-'));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  const dest = path.join(root,'jimi-observer');
  const names = desktopFiles(platform);
  const result = await stageDesktop(platform, dest);
  assert.equal(result.files, names.length);
  assert.equal(new Set(names.map(file => file.toLowerCase())).size, names.length);
  for (const name of names) {
    assert.doesNotMatch(name, /(^|\/)(?:node_modules|tests?|__pycache__|\.git|\.env|[^/]+\.(?:key|exe|dll|log))(\/|$)/);
    const file = path.join(dest,name);
    const bytes = fs.readFileSync(file);
    assert.ok(bytes.length > 0, name);
    assert.doesNotMatch(name, /\.test\.cjs$|smoke\.cjs$|^\.github\//);
    if (platform==='macos') assert.doesNotMatch(name, /\.bat$|^hub\/Shortcut\.cs$/);
    if (process.platform!=='win32' && name.endsWith('.command')) fs.accessSync(file,fs.constants.X_OK);
    if (name.endsWith('.bat')) assert.doesNotMatch(bytes.toString('utf8'), /(?<!\r)\n/);
    if (name.endsWith('.md')) {
      for (const [,href] of bytes.toString('utf8').matchAll(/\]\((\.{1,2}\/[^)#]+)(?:#[^)]*)?\)/g)) {
        assert.ok(fs.existsSync(path.resolve(path.dirname(file),href)), name + ' → ' + href);
      }
    }
  }
  const installers = platform==='windows' ? ['hub/Shortcut.cs','一键健康体检.bat'] :
    ['macos/install.command','macos/runtime.cjs','macos/Companion.swift','macos/companion.cjs'];
  for (const name of [...installers,'hub/launcher.cjs','codex-observer/server/protocol.cjs','claude-observer/server/python_runtime.cjs',
      'gemini-observer/mcp_config.json','gemini-observer/LICENSE','对白改稿/三角色台词总表.xlsx']) {
    assert.ok(names.includes(name), name);
  }
  if (process.platform === (platform==='windows' ? 'win32' : 'darwin')) {
    execFileSync(process.execPath, ['-e', "for (const dir of ['.', './codex-observer', './gemini-observer']) require(dir + '/setup.cjs')"],
      {cwd:dest, windowsHide:true, timeout:15000});
  }
  await assert.rejects(stageDesktop(platform,dest), /尚未创建/);
});
