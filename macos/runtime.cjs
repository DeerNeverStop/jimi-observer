'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const {execFileSync} = require('node:child_process');

const component = 'jimi-macos-runtime';
const managed = ['JimiWidget', 'companion.cjs'];
const remembered = ['collapsed.json', 'position.json', 'rage.json']; // Written by companion.cjs beside itself.
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function runtimeDir(role) {
  if (!['codex', 'claude', 'panel'].includes(role)) throw new Error('未知的挂件');
  const home = process.env.JIMI_OBSERVER_HOME || path.join(os.homedir(), 'Library', 'Application Support', 'JimiObserver');
  return path.join(home, 'mac-runtime', role);
}
function receipt(dir) {
  const file = path.join(dir, 'receipt.json');
  if (!fs.existsSync(file)) return null;
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { data = null; }
  if (!data || typeof data !== 'object') throw new Error('macOS 挂件的安装记录已损坏：' + file + '。请在访达中删除文件夹「' + dir + '」，再重新运行安装命令。');
  if (data.component !== component || !data.hashes) throw new Error('原生挂件目录已被其他程序使用。');
  return data;
}
function selfTest(exe) {
  execFileSync(exe, ['--self-test'], {stdio:'pipe', timeout:20000});
}
function checkRuntime(role) {
  const dir = runtimeDir(role), data = receipt(dir);
  if (!data || !managed.every(name => fs.existsSync(path.join(dir, name)) &&
      digest(fs.readFileSync(path.join(dir, name))) === data.hashes[name])) {
    throw new Error('macOS 挂件文件不完整，请从发布目录重新安装。');
  }
  selfTest(path.join(dir, 'JimiWidget'));
  return dir;
}
function installRuntime(role) {
  if (process.platform !== 'darwin') throw new Error('此组件需要 macOS。');
  const dir = runtimeDir(role);
  const source = fs.readFileSync(path.join(__dirname, 'Companion.swift'));
  const bridge = fs.readFileSync(path.join(__dirname, 'companion.cjs'));
  const binary = path.join(__dirname, 'bin', 'JimiWidget');
  const prebuilt = fs.existsSync(binary) ? fs.readFileSync(binary) : null;
  const build = digest(Buffer.concat([source, bridge, prebuilt || Buffer.from(process.arch)]));
  const record = receipt(dir);
  if (record?.build === build) {
    try { return checkRuntime(role); } catch { /* Repair an incomplete installation. */ }
  }
  fs.mkdirSync(dir, {recursive:true, mode:0o700});
  if (!record && managed.some(name => fs.existsSync(path.join(dir, name)))) throw new Error('同名目录中已有其他文件：' + dir);
  const stage = fs.mkdtempSync(path.join(dir, '.install-'));
  try {
    const exe = path.join(stage, 'JimiWidget');
    if (prebuilt) fs.writeFileSync(exe, prebuilt, {mode:0o755});
    else {
      const arch = {arm64:'arm64', x64:'x86_64'}[process.arch];
      if (!arch) throw new Error('需要 Apple Silicon 或 Intel Mac。');
      try {
        execFileSync('/usr/bin/xcrun', ['swiftc', '-swift-version', '5', '-O', '-target', arch+'-apple-macos14.0',
          path.join(__dirname, 'Companion.swift'), '-o', exe], {stdio:'inherit'});
      } catch { throw new Error('源码构建需要 Xcode Command Line Tools。也可使用含通用挂件的 macOS 发布包。'); }
    }
    selfTest(exe);
    fs.writeFileSync(path.join(stage, 'companion.cjs'), bridge);
    const hashes = Object.fromEntries(managed.map(name => [name, digest(fs.readFileSync(path.join(stage, name)))]));
    fs.writeFileSync(path.join(stage, 'receipt.json'), JSON.stringify({component, build, hashes}), {mode:0o600});
    // Reserve the directory before the first rename so an interrupted first install can be repaired.
    if (!record) fs.writeFileSync(path.join(dir, 'receipt.json'), JSON.stringify({component, hashes:{}}), {flag:'wx',mode:0o600});
    for (const name of [...managed, 'receipt.json']) fs.renameSync(path.join(stage, name), path.join(dir, name));
  } finally { fs.rmSync(stage, {recursive:true,force:true}); }
  return dir;
}
function removeRuntime(role) {
  const dir = runtimeDir(role), data = receipt(dir);
  if (!data) return;
  for (const name of managed) {
    const file = path.join(dir, name);
    if (fs.existsSync(file) && digest(fs.readFileSync(file)) === data.hashes[name]) fs.unlinkSync(file);
  }
  // The widget's remembered fold and position, and stages left by an interrupted installation.
  for (const name of fs.readdirSync(dir)) {
    if (remembered.includes(name) || name.startsWith('.install-')) fs.rmSync(path.join(dir, name), {recursive:true, force:true});
  }
  fs.unlinkSync(path.join(dir, 'receipt.json'));
  if (!fs.readdirSync(dir).length) fs.rmdirSync(dir);
  try { fs.rmdirSync(path.dirname(dir)); } catch { /* Other widgets are still installed. */ }
}
// Node reports Homebrew's versioned Cellar path, which `brew upgrade` deletes.
// Register the formula's stable opt/bin link instead when it is the same binary.
function stableNodePath(executable = process.execPath, platform = process.platform, real = file => fs.realpathSync.native(file)) {
  const match = platform === 'darwin' && /^(.+)\/Cellar\/(node(?:@[^/]+)?)\/[^/]+\/bin\/node$/.exec(executable);
  if (!match) return executable;
  const [, prefix, formula] = match;
  const links = [path.posix.join(prefix, 'opt', formula, 'bin', 'node')];
  if (formula === 'node') links.push(path.posix.join(prefix, 'bin', 'node'));
  let target;
  try { target = real(executable); } catch { return executable; }
  for (const link of links) {
    try { if (real(link) === target) return link; } catch { /* Link absent. */ }
  }
  return executable;
}
module.exports = {runtimeDir, installRuntime, checkRuntime, removeRuntime, stableNodePath};
