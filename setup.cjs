'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {spawnSync} = require('node:child_process');
const {hosts, home} = require('./hub/providers.cjs');
const version = '1.5.0';
const mac = process.platform === 'darwin';
const root = __dirname;
const launcher = path.join(home,'overview.cjs');
const marker = path.join(home,'active.json');
const key = path.join(home,'instance.key');
const claudeRuntime = [
  'setup.cjs','LICENSE','LICENSES/antigravity-observer-MIT.txt','ASSET-NOTICES.md','skills/claude-observer/SKILL.md','assets/logo.png',
  ...['idle','think','strict','shy','proud','tsundere','tired','dizzy','dead','revived'].map(n => 'assets/frames/' + n + '.png'),
  ...['boing_press','boing_release','nya_press','nya_release','duck_press','duck_release','combo_chime','review_alert'].map(n => 'assets/sounds/' + n + '.wav'),
  ...['claude_widget.py','dialogue_client.py','win32_tracker.py','feedback.py','speech_bubble.py','dialogue.js'].map(n => 'widget/' + n),
  ...['mcp_server.cjs','macos_widget.cjs','python_runtime.cjs','telemetry.cjs','http_server.cjs','ui.html','mcp_app.html'].map(n => 'server/' + n)
];
const files = {
  'LICENSE':'LICENSE', 'NOTICES.md':'NOTICES.md', 'LICENSES/antigravity-observer-MIT.txt':'LICENSES/antigravity-observer-MIT.txt',
  ...Object.fromEntries(['overview.cjs','providers.cjs','mac-panel.cjs','panel.xaml','panel.ps1','PanelHost.cs'].map(name => [name,'hub/' + name])),
  'engines/codex.cjs':'codex-observer/server/telemetry.cjs',
  ...Object.fromEntries(claudeRuntime.map(file => ['claude/' + file,'claude-observer/' + file]))
};
function source(name) {return fs.readFileSync(path.join(root,name));}
function digest() {
  const h = crypto.createHash('sha256');
  for (const [file,src] of Object.entries(files)) h.update(file).update('\0').update(source(src));
  return version + '-' + h.digest('hex').slice(0,16);
}
function atomic(file, data) {
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const tmp = file + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
  try {fs.writeFileSync(tmp,data,{flag:'wx',mode:0o600}); fs.renameSync(tmp,file);}
  finally {fs.rmSync(tmp,{force:true});}
}
function registered() {
  if (!fs.existsSync(marker)) return null;
  const value = JSON.parse(fs.readFileSync(marker,'utf8'));
  if (value.product !== 'jimi-observer' || !/^\d+\.\d+\.\d+-[0-9a-f]{16}$/.test(value.release)) throw new Error('目标目录已有其他安装记录：' + home);
  return value;
}
function run(script,args = [], quiet = false) {
  const proc = spawnSync(process.execPath,[script,...args],{cwd:path.dirname(script),encoding:'utf8',stdio:quiet?'pipe':'inherit',windowsHide:true,
    env:{...process.env,JIMI_OBSERVER_HOME:home},maxBuffer:8*1024*1024});
  if (proc.error) throw proc.error;
  if (proc.status !== 0) throw new Error(path.basename(path.dirname(script)) + ' 执行失败 (' + proc.status + ')' + (quiet ? ' ' + proc.stderr.trim() : ''));
  return proc.stdout?.trim();
}
function installCore() {
  const old = registered();
  if (mac) require('./macos/runtime.cjs').installRuntime('panel');
  if (!old && fs.existsSync(launcher) && !fs.readFileSync(launcher).equals(source('hub/launcher.cjs'))) throw new Error('目标目录的 overview.cjs 已被占用。');
  const release = digest(), dir = path.join(home,'releases',release);
  for (const [file,src] of Object.entries(files)) {
    const dest = path.join(dir,file), bytes = source(src);
    if (!fs.existsSync(dest) || !fs.readFileSync(dest).equals(bytes)) atomic(dest,bytes);
  }
  if (!fs.existsSync(key)) fs.writeFileSync(key,crypto.randomBytes(24).toString('hex'),{mode:0o600,flag:'wx'});
  if (!/^[a-f0-9]{48}$/.test(fs.readFileSync(key,'utf8').trim())) throw new Error('instance.key 格式异常。');
  if (old && old.release !== release && fs.existsSync(launcher)) run(launcher,['--stop'],true);
  atomic(launcher,source('hub/launcher.cjs'));
  atomic(marker,JSON.stringify({product:'jimi-observer',version,release},null,2));
  if (old && old.release !== release && old.version === '1.0.0') {
    const legacy = path.join(home,'releases',old.release);
    for (const file of ['index.html','style.css','ui.js','gemini.webp','claude.png','codex.png','overview.cjs','providers.cjs','engines/codex.cjs','engines/claude.cjs']) {
      fs.rmSync(path.join(legacy,file),{force:true});
    }
    removeEmpty(path.join(legacy,'engines'));
    removeEmpty(legacy);
  }
  console.log('基米观察台 ' + version + ' 已安装至 ' + home);
}
async function checkCore() {
  const record = registered();
  if (!record || record.release !== digest() || !fs.readFileSync(launcher).equals(source('hub/launcher.cjs'))) throw new Error('共享观察台需要安装或更新。');
  for (const [file,src] of Object.entries(files)) {
    if (!fs.readFileSync(path.join(home,'releases',record.release,file)).equals(source(src))) throw new Error('安装文件与源码不一致：' + file);
  }
  const view = JSON.parse(run(launcher,['--check'],true));
  if (!view.ok || view.native !== (mac ? 'AppKit' : 'WPF') || view.roles !== 3 || !view.singleHost) throw new Error('原生控件自检失败。');
  for (const host of hosts) {
    const status = JSON.parse(run(launcher,['--status',host],true));
    if (status.host !== host || !Array.isArray(status.limits)) throw new Error('状态接口异常：' + host);
  }
  console.log('共享观察台通过：'+view.native+' 面板、三个宿主的状态接口和安装文件均已校验。');
}
function removeCore() {
  const record = registered();
  if (!record) return;
  if (fs.existsSync(launcher)) run(launcher,['--stop'],true);
  const releases = path.join(home,'releases');
  if (fs.existsSync(releases)) for (const dir of fs.readdirSync(releases)) {
    if (!/^\d+\.\d+\.\d+-[0-9a-f]{16}$/.test(dir)) continue;
    for (const file of Object.keys(files)) fs.rmSync(path.join(releases,dir,file),{force:true});
    const base = path.join(releases,dir);
    // Earlier releases shipped a separate telemetry-only Claude adapter.
    fs.rmSync(path.join(base,'engines','claude.cjs'),{force:true});
    if (/^1\.[01]\./.test(dir)) for (const sound of ['boing','nya','duck']) {
      fs.rmSync(path.join(base,'claude','assets','sounds',sound + '.wav'),{force:true});
    }
    const cache = path.join(base,'claude','widget','__pycache__');
    if (fs.existsSync(cache)) for (const entry of fs.readdirSync(cache)) {
      if (/^(?:claude_widget|dialogue_client|win32_tracker|feedback|speech_bubble)\.cpython-\d+\.pyc$/.test(entry)) fs.rmSync(path.join(cache,entry));
    }
    removeEmpty(cache);
    const dirs = new Set();
    for (const file of Object.keys(files)) {
      for (let dir = path.dirname(file); dir !== '.'; dir = path.dirname(dir)) dirs.add(dir);
    }
    for (const subdir of [...dirs].sort((a,b) => b.length-a.length)) removeEmpty(path.join(base,subdir));
    removeEmpty(base);
  }
  for (const f of [marker,key,launcher]) fs.rmSync(f,{force:true});
  if (!mac) {
    const nativeCache = path.join(home,'native-cache');
    if (fs.existsSync(nativeCache)) {
      for (const entry of fs.readdirSync(nativeCache)) {
        if (/^(?:PanelHost|WidgetCore|VSCodeWindow)-\d+-[0-9a-f]{16}\.dll(?:\..*\.tmp\.dll)?$/.test(entry)) {
          fs.rmSync(path.join(nativeCache,entry),{force:true});
        }
      }
      removeEmpty(nativeCache);
    }
  }
  removeEmpty(releases);
  if (mac) require('./macos/runtime.cjs').removeRuntime('panel');
  console.log('共享程序已卸载，个人数据保留。');
}
function removeEmpty(dir) {try {fs.rmdirSync(dir);} catch(e) {if (!['ENOENT','ENOTEMPTY','EEXIST'].includes(e.code)) throw e;}}
function verifyAdapter(host, nativeSetup) {
  if (host === 'codex') return; // Its native installer and doctor verify the official plugin cache.
  const state = JSON.parse(run(nativeSetup,['--check'],true));
  if (host === 'gemini') {
    if (state.pluginId === 'jimi-observer-sidecar' && state.pluginInstalled && state.healthy) return;
    throw new Error('Gemini 官方侧栏未完成安装。');
  }
  const normalize = file => mac ? path.resolve(file) : path.resolve(file).toLowerCase();
  const expected = normalize(path.join(path.dirname(nativeSetup),'server','mcp_server.cjs'));
  const configs = state.mcpInstalledPaths || [];
  if (!configs.length || !state.skillInstalled || !configs.every(file => {
    const config = JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
    const entry = config.mcpServers?.['claude-observer'];
    return entry?.args?.some(arg => typeof arg === 'string' && normalize(arg) === expected)
      && typeof entry.command === 'string' && normalize(entry.command) === normalize(process.execPath);
  })) throw new Error('Claude Desktop 没有登记当前安装版本。');
}
function shortcut(action) {
  if (process.platform !== 'win32') return;
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
  const program = [
    "$ErrorActionPreference='Stop'",
    "$ProgressPreference='SilentlyContinue'",
    "$folder=[Environment]::GetFolderPath('Programs')",
    "$file=Join-Path $folder '基米观察台.lnk'",
    "$argsForLink=([char]34).ToString()+$env:JIMI_LAUNCHER+([char]34).ToString()+' --open codex'",
    "$exists=Test-Path -LiteralPath $file",
    "$link=(New-Object -ComObject WScript.Shell).CreateShortcut($file)",
    "$owned=$exists -and ($link.Arguments -ceq $argsForLink)",
    "if ($env:JIMI_LINK_ACTION -eq 'install') { if ($exists -and !$owned) {throw '开始菜单同名快捷方式已被占用'}; $link.TargetPath=$env:JIMI_NODE; $link.Arguments=$argsForLink; $link.WorkingDirectory=(Split-Path -Parent $env:JIMI_LAUNCHER); $link.Description='打开基米观察台'; $link.WindowStyle=7; $link.Save() }",
    "if ($env:JIMI_LINK_ACTION -eq '--doctor' -and (!$owned -or $link.TargetPath -ne $env:JIMI_NODE)) {throw '开始菜单快捷方式需要更新'}",
    "if ($env:JIMI_LINK_ACTION -eq '--uninstall' -and $owned) {Remove-Item -LiteralPath $file}"
  ].join('\n');
  const proc = spawnSync(ps,['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(program,'utf16le').toString('base64')],
    {stdio:'inherit',windowsHide:true,env:{...process.env,JIMI_LINK_ACTION:action,JIMI_LAUNCHER:launcher,JIMI_NODE:process.execPath}});
  if (proc.error || proc.status !== 0) throw new Error('无法管理开始菜单的基米观察台快捷方式。');
}
function lock() {
  const file = path.join(home,'setup.lock');
  try {fs.writeFileSync(file,String(process.pid),{flag:'wx'});}
  catch(e) {
    if (e.code !== 'EEXIST') throw e;
    const pid = Number(fs.readFileSync(file,'utf8'));
    if (Number.isInteger(pid) && pid > 0) {
      try {process.kill(pid,0);} catch(err) {
        if (err.code === 'ESRCH') {fs.unlinkSync(file); return lock();}
      }
    }
    throw new Error('另一个安装程序正在运行。');
  }
  return () => fs.rmSync(file,{force:true});
}
async function main() {
  const args = process.argv.slice(2), action = args[0] || 'install';
  if (args.length > 1 || !['install','--doctor','--uninstall'].includes(action)) throw new Error('用法：node setup.cjs [--doctor | --uninstall]');
  fs.mkdirSync(home,{recursive:true});
  const unlock = lock();
  try {
    if (action === 'install') {installCore(); shortcut(action);}
    const errors = [];
    for (const host of hosts) {
      console.log('\n[' + host + ']');
      try {
        let nativeSetup = path.join(root,host + '-observer','setup.cjs');
        if (!mac && host === 'claude' && registered()) {
          const installed = path.join(home,'releases',registered().release,'claude','setup.cjs');
          if (fs.existsSync(installed)) nativeSetup = installed;
        }
        run(nativeSetup, action === 'install' ? [] : [action]);
        if (action !== '--uninstall') verifyAdapter(host,nativeSetup);
      }
      catch(e) {errors.push(e.message);}
    }
    if (action === '--uninstall') {if (!errors.length) {shortcut(action); removeCore();}}
    else {try {await checkCore(); shortcut('--doctor');} catch (e) {errors.push(e.message);}}
    if (errors.length) throw new Error(errors.join('\n'));
  } finally {unlock();}
}
if (require.main === module) main().catch(e => {console.error(e.message); process.exitCode = 1;});
module.exports = {installCore, checkCore, removeCore, files};
