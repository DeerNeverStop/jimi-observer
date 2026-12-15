'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {compactPng} = require('./compact-png.cjs');
const project = path.resolve(__dirname, '..');

// Derive this from each installer's manifest so CI packages exactly the runtime,
// editable dialogue and user documentation. Keep developer tools out of downloads.
function windowsFiles() {
  const {files} = require('../setup.cjs');
  const {runtimeFiles} = require('../codex-observer/setup.cjs');
  const gemini = require('../gemini-observer/setup.cjs');
  return [...new Set([
    ...Object.values(files), 'setup.cjs', 'hub/launcher.cjs', 'hub/Shortcut.cs', '.agents/plugins/marketplace.json',
    '一键安装全部插件.bat', '一键卸载全部插件.bat', '一键健康体检.bat', '一键同步台词.bat',
    '对白改稿/sync.py', '对白改稿/dialogue.template.js', '对白改稿/三角色台词总表.xlsx', '对白改稿/总表.md',
    'README.md', 'docs/Claude与Gemini额度差分.png', 'docs/Gemini点击与三连试听.wav',
    'macos/README.md', 'vscode-observer/README.md', 'claude-observer/README.md',
    'codex-observer/README.md', 'codex-observer/docs/expressions.png', 'codex-observer/docs/style-comparison.png',
    'codex-observer/setup.cjs', 'codex-observer/mac-install.cjs',
    ...runtimeFiles.map(file => 'codex-observer/' + file),
    'gemini-observer/setup.cjs',
    // In the source tree the three adapters share a single protocol implementation.
    ...gemini.files.filter(file => file !== 'protocol.cjs').map(file => 'gemini-observer/' + file)
  ])].sort();
}

async function stageWindows(folder, sharp) {
  if (!folder || fs.existsSync(folder)) throw Error('请指定尚未创建的输出目录，避免混入旧文件。');
  const files = windowsFiles();
  fs.mkdirSync(folder, {recursive:true});
  let optimized = 0, saved = 0;
  for (const file of files) {
    const src = path.join(project, file), dest = path.join(folder, file);
    if (file.includes('..') || path.isAbsolute(file) || !fs.lstatSync(src).isFile()) throw Error(file);
    fs.mkdirSync(path.dirname(dest), {recursive:true});
    let bytes = fs.readFileSync(src);
    if (sharp && file === 'claude-observer/assets/logo.png') {
      bytes = await compactPng(sharp, bytes, 144);
    }
    if (sharp && /\/(assets\/frames|docs)\/.+\.png$|^docs\/.+\.png$/.test(file) &&
        !file.startsWith('gemini-observer/')) {
      const smaller = await compactPng(sharp, bytes);
      if (smaller.length < bytes.length) {
        optimized++;
        saved += bytes.length - smaller.length;
        bytes = smaller;
      }
    }
    if (file.endsWith('.bat')) bytes = Buffer.from(bytes.toString('utf8').replace(/\r?\n/g,'\r\n'));
    fs.writeFileSync(dest, bytes, {flag:'wx'});
  }
  return {files:files.length, optimized, saved};
}

if (require.main === module) {
  const [folder, option] = process.argv.slice(2);
  if (!folder || (option && option !== '--compact')) throw Error('node scripts/stage-windows.cjs <directory> [--compact]');
  const sharp = option && require(require.resolve('sharp', {paths:[path.join(project, 'vscode-observer')]}));
  stageWindows(folder, sharp).then(console.log).catch(e => {console.error(e); process.exitCode = 1;});
}
module.exports = {stageWindows, windowsFiles};
