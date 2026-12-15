'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const {spawnSync} = require('node:child_process');
const {poseNames, soundNames, takeLock} = require('./server.cjs');

const pluginId = 'jimi-observer-sidecar';
const receipt = '.jimi-observer-files.json';
const files = ['plugin.json','mcp_config.json','server.cjs','protocol.cjs','app/view.html','app/view.css','app/view.js',
  'hud/dialogue.js','assets/logo.png','LICENSE','NOTICES.md','README.md','docs/companion.png',
  ...['assets/frames','assets/skins/heterochromia'].flatMap(dir => poseNames.map(key => dir+'/'+key+'.webp')),
  ...soundNames.map(key => 'assets/sounds/'+key+'.wav')];
const digest = data => crypto.createHash('sha256').update(data).digest('hex');
function lookup(file) { return fs.lstatSync(file,{throwIfNoEntry:false}); }
// Receipt entries come from disk, so only plain relative names inside the plugin folder are honoured.
const safeName = name => typeof name === 'string' && name !== receipt && /^[\w.-]+(?:\/[\w.-]+)*$/.test(name) &&
  !name.split('/').some(part => part === '.' || part === '..');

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
function parents(names) {
  const dirs = new Set();
  for (const name of names) for (let dir = path.posix.dirname(name); dir !== '.'; dir = path.posix.dirname(dir)) dirs.add(dir);
  return [...dirs].sort((a,b) => b.length-a.length);
}
function listFiles(dir, prefix = '') {
  if (!lookup(dir)?.isDirectory()) return [];
  return fs.readdirSync(dir,{withFileTypes:true}).flatMap(entry =>
    entry.isDirectory() ? listFiles(path.join(dir,entry.name),prefix+entry.name+'/') : [prefix+entry.name]);
}
function installBytes(file) {
  const source = file === 'protocol.cjs' ? '../codex-observer/server/protocol.cjs' : file;
  const content = fs.readFileSync(path.join(__dirname,source));
  if (file !== 'mcp_config.json' || process.platform !== 'darwin') return content;
  const manifest = JSON.parse(content);
  manifest.mcpServers.companion.command = require('../macos/runtime.cjs').stableNodePath();
  return Buffer.from(JSON.stringify(manifest,null,2)+'\n');
}
function configDir(home) {
  return home ? path.join(home,'.gemini','config') : process.env.ANTIGRAVITY_CONFIG_DIR || path.join(os.homedir(),'.gemini','config');
}
// This installer itself creates config/plugins/<pluginId>, so only other entries there show that Antigravity has run.
function foreignConfig(config) {
  const entries = dir => { try { return fs.readdirSync(dir).filter(name => !name.startsWith('.')); } catch { return []; } };
  return entries(config).some(name => name !== 'plugins') || entries(path.join(config,'plugins')).some(name => !name.startsWith(pluginId));
}
// Antigravity creates its data folders on first launch; the app folders cover a fresh install.
function detectHost(config = configDir()) {
  const user = os.homedir();
  const places = [path.join(user,'.gemini','antigravity'), ...(process.platform === 'darwin' ?
    ['/Applications/Antigravity.app', path.join(user,'Applications','Antigravity.app'), path.join(user,'Library','Application Support','Antigravity')] :
    [path.join(process.env.LOCALAPPDATA || path.join(user,'AppData','Local'),'Programs','Antigravity'),
      path.join(process.env.APPDATA || path.join(user,'AppData','Roaming'),'Antigravity')])];
  return !!process.env.ANTIGRAVITY_CONFIG_DIR || places.some(place => fs.existsSync(place)) || foreignConfig(config);
}
function resolveCommand(command) {
  if (typeof command !== 'string' || !command) return null;
  if (path.isAbsolute(command)) return lookup(command)?.isFile() ? command : null;
  const name = process.platform === 'win32' && !path.extname(command) ? command+'.exe' : command;
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    const file = path.join(dir.replace(/^"|"$/g,''),name);
    if (lookup(file)?.isFile()) return file;
  }
  return null;
}
// Start the installed server the way Antigravity does and wait for its MCP handshake.
function launchCheck(pluginDir) {
  let entry;
  try { entry = JSON.parse(fs.readFileSync(safeFile(pluginDir,'mcp_config.json'),'utf8')).mcpServers.companion; }
  catch { return {ok:false, command:null, error:'无法读取 mcp_config.json'}; }
  const command = resolveCommand(entry?.command);
  if (!command) return {ok:false, command:entry?.command ?? null, error:'找不到启动命令 '+entry?.command+'。请安装 Node.js，装好后重新打开 Antigravity'};
  const args = (Array.isArray(entry.args) ? entry.args : []).map(arg => String(arg).replaceAll('${PLUGIN_ROOT}',pluginDir));
  const hello = {jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'jimi-doctor',version:'1'}}};
  const proc = spawnSync(command,args,{cwd:pluginDir,input:JSON.stringify(hello)+'\n',encoding:'utf8',timeout:15000,windowsHide:true});
  let reply = null;
  try { reply = JSON.parse(String(proc.stdout).split('\n')[0]); } catch { /* Reported below. */ }
  if (reply?.result?.serverInfo?.name === pluginId) return {ok:true, command};
  return {ok:false, command, error:'侧栏服务没有正常启动：'+(proc.error?.message || String(proc.stderr || '').trim().slice(0,300) || '没有输出')};
}
function run(action, config) {
  const pluginDir = path.join(path.resolve(config),'plugins',pluginId);
  if (lookup(pluginDir)?.isSymbolicLink()) throw Error('同名插件路径是符号链接。');
  const marker = safeFile(pluginDir,receipt);
  const owned = lookup(marker) && JSON.parse(fs.readFileSync(marker,'utf8'));
  if (owned && (owned.owner !== pluginId || !owned.hashes || typeof owned.hashes !== 'object')) throw Error('同名插件记录不属于本安装器。');
  const state = (launch = false) => {
    const different = files.filter(file => {
      const dest = safeFile(pluginDir,file);
      return !lookup(dest)?.isFile() || !fs.readFileSync(dest).equals(installBytes(file));
    });
    const result = {pluginId,pluginDir,pluginInstalled:!!lookup(safeFile(pluginDir,'plugin.json')),hostDetected:detectHost(path.resolve(config)),
      healthy:different.length===0, different, integration:'mcp-apps-aux-pane'};
    if (launch && result.pluginInstalled) {
      result.launch = launchCheck(pluginDir);
      result.healthy &&= result.launch.ok;
    }
    return result;
  };
  if (action === '--check' || action === '--doctor') return state(true);
  if (action === '--uninstall' && !owned) return {...state(),managed:false,removed:false,kept:[]};
  if (!owned && lookup(pluginDir)) throw Error('已有同名目录未被本安装器管理，请保留并使用原安装方式。');
  fs.mkdirSync(path.dirname(pluginDir),{recursive:true});
  const lock = pluginDir+'.setup.lock';
  let fd;
  try { fd = takeLock(lock,120000); }
  catch (e) { throw e.code === 'EEXIST' ? Error('另一个基米小屋安装程序正在运行。如果确定没有，请删除 '+lock+' 后重试。') : e; }
  // Files from earlier versions are tracked by the receipt even when this version no longer ships them.
  const tracked = owned ? Object.keys(owned.hashes).filter(safeName) : [];
  const obsolete = tracked.filter(name => !files.includes(name));
  const removeOwned = names => {
    for (const name of names) {
      const file = safeFile(pluginDir,name);
      if (lookup(file)?.isFile() && digest(fs.readFileSync(file)) === owned.hashes[name]) fs.unlinkSync(file);
    }
    for (const dir of parents(names)) removeEmpty(safeFile(pluginDir,dir));
  };
  try {
    if (action === '--uninstall') {
      removeOwned([...files,...obsolete]);
      const kept = listFiles(pluginDir).filter(name => name !== receipt);
      // The receipt stays with any personal files so a later install still recognises the folder.
      if (fs.readdirSync(pluginDir).every(name => name === receipt)) {
        fs.unlinkSync(marker);
        removeEmpty(pluginDir);
      }
      const after = state();
      return {...after,managed:true,removed:!after.pluginInstalled,kept};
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
    if (obsolete.length) removeOwned(obsolete);
    put(marker,JSON.stringify({owner:pluginId,hashes},null,2));
    return state();
  } finally { fs.closeSync(fd); fs.rmSync(lock,{force:true}); }
}
function report(action, result) {
  const hostLine = result.hostDetected ? null : '提示：没有检测到 Antigravity。安装并打开一次 Antigravity 2.34 或更新版本后即可使用。';
  const listed = names => names.slice(0,5).join('、')+(names.length > 5 ? ' 等 '+names.length+' 个文件' : '');
  if (action === '--install') return [result.healthy ? '基米小屋已安装到 '+result.pluginDir : '基米小屋没有装完整：'+listed(result.different),
    '重新打开 Antigravity 后，在侧栏选择「＋ → 插件 → 基米小屋」。', hostLine];
  if (action === '--uninstall') {
    if (!result.managed) return [lookup(result.pluginDir) ? '同名插件目录不是本安装器创建的，已保留：'+result.pluginDir : '没有找到基米小屋的安装记录，无需卸载。'];
    return [result.removed ? '基米小屋已从 Antigravity 卸载。' : '插件文件被手动改过，已保留原样，Antigravity 里可能仍会显示基米小屋。',
      result.kept.length ? '保留了你的文件：'+listed(result.kept)+'（位于 '+result.pluginDir+'）。不再需要时可以手动删除这个文件夹。' : null];
  }
  if (!result.pluginInstalled) return ['[FAIL] 尚未安装基米小屋，请运行 node setup.cjs --install。', hostLine];
  return [result.different.length ? '[FAIL] 插件文件：'+listed(result.different)+' 缺失或与安装包不一致' : '[PASS] 插件文件：与安装包一致',
    result.launch.ok ? '[PASS] 启动检查：'+result.launch.command+' 能正常启动侧栏服务' : '[FAIL] 启动检查：'+result.launch.error,
    result.hostDetected ? '[PASS] Antigravity：已检测到' : '[WARN] Antigravity：没有检测到，安装并打开一次 Antigravity 2.34 或更新版本后才能使用',
    result.healthy ? '体检通过。' : '体检未通过，请运行 node setup.cjs --install 修复。'];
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
    const result = run(action,configDir(home));
    // --check is the machine-readable form used by the combined installer.
    process.stdout.write(action === '--check' ? JSON.stringify(result,null,2)+'\n' : report(action,result).filter(Boolean).join('\n')+'\n');
    if (['--install','--doctor'].includes(action) && !result.healthy) process.exitCode=1;
  } catch (err) { process.stderr.write(err.message+'\n'); process.exitCode=1; }
}
module.exports = {run,files,pluginId,configDir,detectHost,report};
