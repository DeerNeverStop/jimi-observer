'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {compactPng} = require('./compact-png.cjs');
const project = path.resolve(__dirname, '..');

// Derive this from each installer's manifest so CI packages exactly the runtime,
// editable dialogue and user documentation. Keep developer tools out of downloads.
function desktopFiles(platform) {
  if (platform !== 'windows' && platform !== 'macos') throw Error('Expected windows or macos');
  const {files} = require('../setup.cjs');
  const {runtimeFiles} = require('../codex-observer/setup.cjs');
  const gemini = require('../gemini-observer/setup.cjs');
  const installers = platform === 'windows'
    ? ['hub/Shortcut.cs', '一键安装全部插件.bat', '一键卸载全部插件.bat', '一键健康体检.bat', '一键同步台词.bat']
    : ['macos/install.command', 'macos/runtime.cjs', 'macos/companion.cjs', 'macos/Companion.swift', 'macos/build-universal.sh'];
  return [...new Set([
    ...Object.values(files), ...installers, 'setup.cjs', 'hub/launcher.cjs', '.agents/plugins/marketplace.json',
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

async function stageDesktop(platform, folder, sharp) {
  if (!folder || fs.existsSync(folder)) throw Error('请指定尚未创建的输出目录，避免混入旧文件。');
  const files = desktopFiles(platform);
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
    fs.writeFileSync(dest, bytes, {flag:'wx', mode:/\.(command|sh)$/.test(file) ? 0o755 : 0o644});
  }
  return {files:files.length, optimized, saved};
}

if (require.main === module) {
  const [platform, folder, option] = process.argv.slice(2);
  if (!folder || (option && option !== '--compact')) throw Error('node scripts/stage-desktop.cjs <windows|macos> <directory> [--compact]');
  const sharp = option && require(require.resolve('sharp', {paths:[path.join(project, 'vscode-observer')]}));
  stageDesktop(platform, folder, sharp).then(console.log).catch(e => {console.error(e); process.exitCode = 1;});
}
module.exports = {stageDesktop, desktopFiles};
