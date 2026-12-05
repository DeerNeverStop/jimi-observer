'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {createHash, randomUUID} = require('node:crypto');
const {execFileSync} = require('node:child_process');

function indexedBundles() {
  try {
    return execFileSync('/usr/bin/mdfind',['-0','kMDItemCFBundleIdentifier == "com.openai.codex"'],
      {encoding:'utf8',timeout:3000,stdio:['ignore','pipe','ignore']}).split('\0').filter(Boolean);
  } catch { return []; }
}

function macCli(env = process.env, user = os.homedir(), executable = process.execPath, discover = indexedBundles) {
  const paths = (env.PATH || '').split(':').filter(dir => path.isAbsolute(dir));
  const codexHome = env.CODEX_HOME && path.isAbsolute(env.CODEX_HOME) ? env.CODEX_HOME : path.join(user, '.codex');
  const appDirs = [path.join(user,'Applications'),'/Applications'];
  const names = [...paths, path.dirname(executable), path.join(user,'.local','bin'), path.join(user,'.codex','bin'),
    path.join(codexHome, 'plugins', '.plugin-appserver'),
    '/opt/homebrew/bin', '/usr/local/bin', ...appDirs.flatMap(dir =>
      ['ChatGPT.app','Codex.app'].map(name => path.join(dir,name,'Contents','Resources')))].map(dir => path.join(dir,'codex'));
  function runnable(name) {
    try {
      if (fs.statSync(name).isFile()) { fs.accessSync(name,fs.constants.X_OK); return true; }
    } catch { /* Not installed here. */ }
    return false;
  }
  const standard = names.find(runnable);
  if (standard) return [standard];
  const bundled = discover().filter(p => path.isAbsolute(p) && p.endsWith('.app'))
    .map(p => path.join(p,'Contents','Resources','codex')).find(runnable);
  if (bundled) return [bundled];
  throw new Error('找不到 Codex CLI。请安装支持 codex plugin 的 Codex CLI，再运行安装器。');
}

const sha = data => createHash('sha256').update(data).digest('hex');
const owner = 'jimi-observer-macos-marketplace-v1\n';
const marketFile = '.agents/plugins/marketplace.json';

// A managed copy of the local marketplace under CODEX_HOME, so the
// registration survives moving or deleting the extracted download. macOS pins
// Node in .mcp.json for Dock-launched clients; pass null to keep "node".
function createMacMarket(home, repository, files, executable = require('../macos/runtime.cjs').stableNodePath()) {
  const root = path.join(home, 'jimi-observer-marketplace');
  const plugin = path.join(repository, 'codex-observer');
  const marker = path.join(root,'.jimi-owner');
  const contents = path.join(root,'sources');

  function managed() {
    try {
      return fs.lstatSync(root).isDirectory() && fs.lstatSync(marker).isFile() && fs.readFileSync(marker,'utf8') === owner;
    } catch { return false; }
  }

  function regularPath(file) {
    // Only follow the user's configured home itself. A link subsequently
    // inserted inside our managed directory must never redirect file writes
    // or uninstall cleanup into somebody else's project.
    const relative = path.relative(root,file);
    if (path.isAbsolute(relative) || relative.split(path.sep).includes('..')) return false;
    let part = root;
    for (const component of relative.split(path.sep)) {
      part = path.join(part,component);
      const stat = fs.lstatSync(part,{throwIfNoEntry:false});
      if (stat?.isSymbolicLink()) return false;
    }
    return true;
  }

  function accepts(source) {
    if (!managed() || typeof source !== 'string' || !path.isAbsolute(source)) return false;
    // Codex may report the physical path of a symlinked CODEX_HOME, e.g.
    // a macOS temporary directory reached through the system /var alias.
    try {
      const relative = path.relative(fs.realpathSync.native(contents),fs.realpathSync.native(source));
      const parts = relative.split(path.sep);
      return parts.length === 2 && /^[0-9a-f]{64}$/.test(parts[0]) && parts[1] === 'codex-observer' &&
        regularPath(path.join(contents,relative));
    } catch { return false; }
  }

  function payload(name) {
    const bytes = fs.readFileSync(path.join(plugin,name));
    if (name !== '.mcp.json' || !executable) return bytes;
    const config = JSON.parse(bytes);
    config.mcpServers['codex-observer'].command = executable;
    return Buffer.from(JSON.stringify(config,null,2)+'\n');
  }

  function prepare() {
    fs.mkdirSync(home,{recursive:true});
    try {
      fs.mkdirSync(root,{mode:0o700});
      fs.writeFileSync(marker,owner,{flag:'wx',mode:0o600});
    } catch (error) { if (error.code !== 'EEXIST') throw error; }
    if (!managed()) throw new Error('本地市场目录已被其他程序使用。');
    const manifest = path.join(root,marketFile);
    if (!regularPath(manifest) || !regularPath(contents)) throw new Error('本地市场被重定向，请检查安装目录。');
    if (fs.existsSync(manifest) && !selected()) throw new Error('本地市场清单已被手动修改。');
    fs.mkdirSync(contents,{recursive:true});
    const hashes = Object.fromEntries(files.map(name => [name,sha(payload(name))]));
    const spec = JSON.parse(fs.readFileSync(path.join(repository,marketFile),'utf8'));
    spec.plugins = spec.plugins.filter(entry => entry.name === 'codex-observer');
    if (spec.plugins.length !== 1) throw new Error('发行包缺少 Codex 市场条目。');
    const record = JSON.stringify({hashes, market:sha(JSON.stringify(spec))});
    const version = sha(record);
    spec.plugins[0].source.path = './sources/' + version + '/codex-observer';
    const manifestBytes = Buffer.from(JSON.stringify(spec,null,2)+'\n');
    const dir = path.join(contents,version);
    const target = path.join(dir,'codex-observer');
    if (!fs.existsSync(dir)) {
      const stage = fs.mkdtempSync(path.join(contents,'.install-'));
      try {
        for (const name of files) {
          const out = path.join(stage,'codex-observer',name);
          fs.mkdirSync(path.dirname(out),{recursive:true});
          const bytes = payload(name);
          if (sha(bytes) !== hashes[name]) throw new Error('插件源码在安装过程中已更改，请重试。');
          fs.writeFileSync(out,bytes);
        }
        fs.writeFileSync(path.join(stage,'receipt.json'),record);
        fs.writeFileSync(path.join(stage,'marketplace.json'),manifestBytes);
        try { fs.renameSync(stage,dir); }
        catch (error) { if (!fs.existsSync(dir)) throw error; }
      } finally { fs.rmSync(stage,{recursive:true,force:true}); }
    }
    for (const name of files) if (!regularPath(path.join(target,name)) || sha(fs.readFileSync(path.join(target,name))) !== hashes[name])
      throw new Error('本地市场源码已被改动，请保留修改后再安装。');
    fs.mkdirSync(path.dirname(manifest),{recursive:true});
    const temp = manifest + '.' + randomUUID() + '.tmp';
    try { fs.writeFileSync(temp,manifestBytes,{flag:'wx'}); fs.renameSync(temp,manifest); }
    finally { fs.rmSync(temp,{force:true}); }
    return target;
  }

  function selected() {
    if (!managed()) return null;
    const file = path.join(root,marketFile);
    if (!regularPath(file) || !fs.existsSync(file)) return null;
    try {
      const bytes = fs.readFileSync(file);
      const entry = JSON.parse(bytes).plugins.find(p => p.name === 'codex-observer');
      const dir = entry && path.resolve(root,entry.source.path);
      const copy = dir && path.join(dir,'..','marketplace.json');
      return accepts(dir) && regularPath(copy) && fs.readFileSync(copy).equals(bytes) ? dir : null;
    } catch { return null; }
  }

  function dropEmpty(dir) {
    if (regularPath(dir) && fs.existsSync(dir) && fs.lstatSync(dir).isDirectory() && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  }

  function remove() {
    if (!managed()) return;
    const spec = path.join(root,marketFile);
    if (selected()) fs.unlinkSync(spec);
    for (const item of regularPath(contents) && fs.existsSync(contents) ? fs.readdirSync(contents,{withFileTypes:true}) : []) {
      if (!item.isDirectory() || !/^[0-9a-f]{64}$/.test(item.name)) continue;
      const dir = path.join(contents,item.name), receipt = path.join(dir,'receipt.json');
      if (!regularPath(receipt) || !fs.existsSync(receipt)) continue;
      const raw = fs.readFileSync(receipt);
      if (sha(raw) !== item.name) continue;
      const {hashes,market} = JSON.parse(raw);
      const parents = new Set();
      // An older release may have shipped files this one no longer lists.
      for (const name of Object.keys(hashes || {})) {
        if (path.isAbsolute(name) || name.split(/[\\/]/).includes('..')) continue;
        const file = path.join(dir,'codex-observer',name);
        if (regularPath(file) && fs.existsSync(file) && fs.lstatSync(file).isFile() && sha(fs.readFileSync(file)) === hashes[name]) fs.unlinkSync(file);
        for (let d = path.dirname(file); d !== dir; d = path.dirname(d)) parents.add(d);
      }
      [...parents].sort((a,b) => b.length - a.length).forEach(dropEmpty);
      const savedSpec = path.join(dir,'marketplace.json');
      if (regularPath(savedSpec) && fs.existsSync(savedSpec)) {
        try {
          const value = JSON.parse(fs.readFileSync(savedSpec));
          value.plugins[0].source.path = './codex-observer';
          if (sha(JSON.stringify(value)) === market) fs.unlinkSync(savedSpec);
        } catch { /* Preserve an independently edited copy. */ }
      }
      fs.unlinkSync(receipt);
      dropEmpty(dir);
    }
    [path.dirname(spec),path.join(root,'.agents'),contents].forEach(dropEmpty);
    if (fs.readdirSync(root).length === 1) fs.unlinkSync(marker);
    dropEmpty(root);
  }

  return {root, accepts, prepare, selected, remove, payload};
}

module.exports = {macCli,createMacMarket};
