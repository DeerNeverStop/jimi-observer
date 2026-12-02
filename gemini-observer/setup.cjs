'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const {poseNames, soundNames} = require('./server.cjs');

const pluginId = 'jimi-observer-sidecar';
const receipt = '.jimi-observer-files.json';
const files = ['plugin.json','mcp_config.json','server.cjs','app/view.html','app/view.css','app/view.js',
  'hud/dialogue.js','assets/logo.png','LICENSE','NOTICES.md','README.md','docs/companion.png',
  ...['assets/frames','assets/skins/heterochromia'].flatMap(dir => poseNames.map(key => dir+'/'+key+'.webp')),
  ...soundNames.map(key => 'assets/sounds/'+key+'.wav')];
const digest = data => crypto.createHash('sha256').update(data).digest('hex');
function lookup(file) { return fs.lstatSync(file,{throwIfNoEntry:false}); }

function safeFile(dir, name) {
  let target = dir;
  for (const part of name.split('/')) {
    target = path.join(target,part);
    if (lookup(target)?.isSymbolicLink()) throw Error('挂件目录含符号链接，已保留原文件。');
  }
  return target;
}
function put(file, data) {
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const temp = file+'.'+crypto.randomUUID()+'.tmp';
  try { fs.writeFileSync(temp,data,{flag:'wx'}); fs.renameSync(temp,file); }
  finally { fs.rmSync(temp,{force:true}); }
}
function removeEmpty(dir) {
  try { fs.rmdirSync(dir); }
  catch(e) { if (!['ENOENT','ENOTEMPTY','EEXIST'].includes(e.code)) throw e; }
}
function installBytes(file) {
  const content = fs.readFileSync(path.join(__dirname,file));
  if (file !== 'mcp_config.json' || process.platform !== 'darwin') return content;
  const manifest = JSON.parse(content);
  manifest.mcpServers.companion.command = process.execPath;
  return Buffer.from(JSON.stringify(manifest,null,2)+'\n');
}
function run(action, config) {
  const pluginDir = path.join(path.resolve(config),'plugins',pluginId);
  if (lookup(pluginDir)?.isSymbolicLink()) throw Error('同名插件路径是符号链接。');
  const marker = safeFile(pluginDir,receipt);
  const owned = lookup(marker) && JSON.parse(fs.readFileSync(marker,'utf8'));
  if (owned && (owned.owner !== pluginId || !owned.hashes || typeof owned.hashes !== 'object')) throw Error('同名插件记录不属于本安装器。');
  const state = () => {
    const different = files.filter(file => {
      const dest = safeFile(pluginDir,file);
      return !lookup(dest)?.isFile() || !fs.readFileSync(dest).equals(installBytes(file));
    });
    return {pluginId,pluginDir,pluginInstalled:!!lookup(safeFile(pluginDir,'plugin.json')),
      healthy:different.length===0, different, integration:'mcp-apps-aux-pane'};
  };
  if (action === '--check' || action === '--doctor') return state();
  if (action === '--uninstall' && !owned) return {...state(),removed:false};
  if (!owned && lookup(pluginDir)) throw Error('已有同名目录未被本安装器管理，请保留并使用原安装方式。');
  fs.mkdirSync(path.dirname(pluginDir),{recursive:true});
  const lock = pluginDir+'.setup.lock';
  const fd = fs.openSync(lock,'wx');
  try {
    if (action === '--uninstall') {
      for (const name of files) {
        const file = safeFile(pluginDir,name);
        if (lookup(file)?.isFile() && digest(fs.readFileSync(file)) === owned.hashes[name]) fs.unlinkSync(file);
      }
      const dirs = ['assets/skins/heterochromia','assets/skins','assets/sounds','assets/frames','assets','app','hud','docs'];
      for (const dir of dirs) removeEmpty(safeFile(pluginDir,dir));
      if (fs.readdirSync(pluginDir).every(name => name === receipt)) {
        fs.unlinkSync(marker);
        removeEmpty(pluginDir);
      }
      return {...state(),removed:true};
    }
    const collected = Object.fromEntries(files.map(name => [name,installBytes(name)]));
    const hashes = Object.fromEntries(files.map(name => [name,digest(collected[name])]));
    for (const name of files) {
      const dest = safeFile(pluginDir,name);
      if (!lookup(dest)) continue;
      const existing = digest(fs.readFileSync(dest));
      if (existing !== hashes[name] && existing !== owned?.hashes[name]) throw Error('检测到手动改动，已保留 '+name);
    }
    if (!owned) put(marker,JSON.stringify({owner:pluginId,hashes}));
    for (const name of files) {
      const dest = safeFile(pluginDir,name);
      if (!lookup(dest) || digest(fs.readFileSync(dest)) !== hashes[name]) put(dest,collected[name]);
    }
    put(marker,JSON.stringify({owner:pluginId,hashes},null,2));
    return state();
  } finally { fs.closeSync(fd); fs.unlinkSync(lock); }
}

if (require.main === module) {
  try {
    const args = process.argv.slice(2);
    const index = args.indexOf('--home');
    const home = index === -1 ? null : args[index+1];
    if (index !== -1 && (!home || home.startsWith('--'))) throw Error('--home 需要目录路径。');
    if (index !== -1) args.splice(index,2);
    const action = args[0] || '--install';
    if (!['--install','--check','--doctor','--uninstall'].includes(action) || args.length>1) throw Error('支持 --install、--check、--doctor、--uninstall。');
    const config = home ? path.join(home,'.gemini','config') : process.env.ANTIGRAVITY_CONFIG_DIR || path.join(os.homedir(),'.gemini','config');
    const result = run(action,config);
    process.stdout.write(JSON.stringify(result,null,2)+'\n');
    if (action !== '--uninstall' && !result.healthy) process.exitCode=1;
  } catch (err) { process.stderr.write(err.message+'\n'); process.exitCode=1; }
}
module.exports = {run,files,pluginId};
