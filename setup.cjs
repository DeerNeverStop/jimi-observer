'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {spawnSync} = require('node:child_process');
const {hosts, home} = require('./hub/providers.cjs');
const version = '1.6.0';
const mac = process.platform === 'darwin';
const root = __dirname;
const launcher = path.join(home,'overview.cjs');
const marker = path.join(home,'active.json');
const key = path.join(home,'instance.key');
const lockFile = path.join(home,'setup.lock');
const releaseName = /^\d+\.\d+\.\d+-[0-9a-f]{16}$/;
const releaseReceipt = '.files.json';
const powershell = path.join(process.env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
const labels = {gemini:'Antigravity 基米小屋', claude:'Claude Desktop', codex:'Codex'};
// Files that older releases shipped and later manifests no longer list.
const legacyFiles = ['index.html','style.css','ui.js','gemini.webp','claude.png','codex.png','engines/claude.cjs'];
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
  ...Object.fromEntries(hosts.map(name => ['icons/' + name + '.png','vscode-observer/widget/' + name + '.png'])),
  'engines/codex.cjs':'codex-observer/server/telemetry.cjs',
  'claude/server/protocol.cjs':'codex-observer/server/protocol.cjs',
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
  if (value.product !== 'jimi-observer' || !releaseName.test(value.release)) throw new Error('目标目录已有其他安装记录：' + home);
  return value;
}
function run(script,args = [], quiet = false) {
  const proc = spawnSync(process.execPath,[script,...args],{cwd:path.dirname(script),encoding:'utf8',stdio:quiet?'pipe':'inherit',windowsHide:true,
    env:{...process.env,JIMI_OBSERVER_HOME:home},maxBuffer:8*1024*1024});
  if (proc.error) throw proc.error;
  if (proc.status !== 0) throw new Error(path.basename(path.dirname(script)) + ' 没有完成（退出码 ' + proc.status + '）' + (quiet ? '：' + proc.stderr.trim() : '，原因见上方输出'));
  return proc.stdout?.trim();
}
const safeName = name => typeof name === 'string' && /^[\w.-]+(?:\/[\w.-]+)*$/.test(name) && !name.split('/').some(part => part === '.' || part === '..');
// Files held open by a running widget are reported instead of aborting, so the removal can be repeated later.
function discard(file, left, tries = 1) {
  for (let attempt = 1; ; attempt++) {
    try {fs.rmSync(file,{force:true}); return;}
    catch (e) {
      if (!['EPERM','EBUSY','EACCES'].includes(e.code)) throw e;
      if (attempt >= tries) {left.push(file); return;}
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,250);
    }
  }
}
function removeRelease(base, left) {
  let listed = [];
  try {listed = JSON.parse(fs.readFileSync(path.join(base,releaseReceipt),'utf8'));} catch { /* Releases before 1.5 have no receipt. */ }
  const names = new Set([...Object.keys(files), ...legacyFiles, ...(Array.isArray(listed) ? listed.filter(safeName) : [])]);
  if (/^1\.[01]\./.test(path.basename(base))) for (const sound of ['boing','nya','duck']) names.add('claude/assets/sounds/' + sound + '.wav');
  const pending = left.length;
  for (const file of names) discard(path.join(base,file),left,file === 'JimiPanel.exe' ? 12 : 1);
  const cache = path.join(base,'claude','widget','__pycache__');
  if (fs.existsSync(cache)) for (const entry of fs.readdirSync(cache)) {
    if (/^(?:claude_widget|dialogue_client|win32_tracker|feedback|speech_bubble)\.cpython-\d+\.pyc$/.test(entry)) discard(path.join(cache,entry),left);
  }
  removeEmpty(cache);
  if (left.length === pending) discard(path.join(base,releaseReceipt),left);
  const dirs = new Set();
  for (const file of names) {
    for (let dir = path.dirname(file); dir !== '.'; dir = path.dirname(dir)) dirs.add(dir);
  }
  for (const subdir of [...dirs].sort((a,b) => b.length-a.length)) removeEmpty(path.join(base,subdir));
  removeEmpty(base);
}
// Compile the small WPF entry point locally. The PowerShell fallback runs the same source.
const panelFiles = ['JimiPanel.exe','JimiPanel.exe.sha256'];
function buildPanel(dir, previousFiles, reserveNames) {
  const target = path.join(dir,'JimiPanel.exe');
  const checksum = target + '.sha256';
  const exists = fs.existsSync(target);
  if ((exists && !previousFiles.includes('JimiPanel.exe')) ||
      (fs.existsSync(checksum) && !previousFiles.includes('JimiPanel.exe.sha256'))) {
    throw new Error('面板程序路径已被占用，已保留原文件。');
  }
  const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  // Each source change has its own release directory. Already verified builds can be reused while open.
  if (exists && fs.existsSync(checksum) && hash(target) === fs.readFileSync(checksum,'utf8')) return true;
  const framework = path.join(process.env.SystemRoot || 'C:\\Windows','Microsoft.NET');
  const folder = ['Framework64','Framework'].map(name => path.join(framework,name,'v4.0.30319'))
    .find(base => fs.existsSync(path.join(base,'csc.exe')));
  if (!folder) return false;
  const temp = target + '.' + crypto.randomBytes(8).toString('hex') + '.tmp.exe';
  try {
    const result = spawnSync(path.join(folder,'csc.exe'), [
      '/nologo','/target:exe','/optimize+','/codepage:65001','/out:' + temp,
      '/r:System.Web.Extensions.dll','/r:System.Xaml.dll',
      ...['WindowsBase','PresentationCore','PresentationFramework'].map(name => '/r:' + path.join(folder,'WPF',name + '.dll')),
      path.join(dir,'PanelHost.cs')
    ], {windowsHide:true,timeout:20000,encoding:'utf8'});
    if (result.error || result.status !== 0) throw new Error(result.error?.message || result.stdout || result.stderr);
    const digest = hash(temp);
    // If setup is interrupted between the two renames, a retry can still identify and repair our own files.
    reserveNames();
    fs.renameSync(temp,target);
    atomic(checksum,digest);
    return true;
  } catch (e) {
    console.warn('本机未能预编译面板，将使用 PowerShell 加载。' + e.message.slice(-500));
    return false;
  } finally { fs.rmSync(temp,{force:true}); }
}
// Two consecutive upgrades can push a running Claude MCP server past the
// single rollback slot. Only ask Windows about older builds due for removal.
function unusedReleases(releases, candidates) {
  if (!candidates.length || process.platform !== 'win32') return candidates;
  const query = [
    "$ErrorActionPreference='Stop'",
    "$pattern=[regex]::Escape($env:JIMI_RELEASES_DIR)+'([0-9a-f.-]+)\\\\'",
    "Get-CimInstance Win32_Process -Property CommandLine | ForEach-Object {",
    "  if ($_.CommandLine -and $_.CommandLine.Replace('/','\\') -match $pattern) { [Console]::WriteLine($Matches[1]) }",
    "}"
  ].join('\n');
  // Only the matching version names cross the process boundary.
  const result = spawnSync(powershell,['-NoProfile','-NonInteractive','-Command',query],{
    encoding:'utf8',windowsHide:true,timeout:10000,env:{...process.env,JIMI_RELEASES_DIR:releases+path.sep}
  });
  if (result.error || result.status !== 0) {
    console.warn('无法确认旧版观察台是否仍在运行，已保留旧文件。');
    return [];
  }
  const used = new Set(result.stdout.toLowerCase().split(/\s+/));
  return candidates.filter(name => !used.has(name));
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
  const names = Object.keys(files), receiptFile = path.join(dir,releaseReceipt);
  if (process.platform === 'win32') {
    let previous = [];
    try { previous = JSON.parse(fs.readFileSync(receiptFile,'utf8')); } catch {}
    buildPanel(dir, Array.isArray(previous) ? previous : [], () => atomic(receiptFile, JSON.stringify([...names, ...panelFiles])));
    for (const file of panelFiles) if (fs.existsSync(path.join(dir,file))) names.push(file);
  }
  const listed = JSON.stringify(names);
  if (!fs.existsSync(receiptFile) || fs.readFileSync(receiptFile,'utf8') !== listed) atomic(receiptFile,listed);
  if (!fs.existsSync(key)) fs.writeFileSync(key,crypto.randomBytes(24).toString('hex'),{mode:0o600,flag:'wx'});
  if (!/^[a-f0-9]{48}$/.test(fs.readFileSync(key,'utf8').trim())) throw new Error('instance.key 格式异常。');
  const changed = old && old.release !== release;
  if (changed && fs.existsSync(launcher)) {
    try {run(launcher,['--stop'],true);} catch { /* A panel that cannot be reached is not running. */ }
  }
  // Hosts started before this install keep using the previous release until they restart.
  const previous = changed ? (old.version === '1.0.0' ? null : old.release) : old?.previous;
  atomic(launcher,source('hub/launcher.cjs'));
  atomic(marker,JSON.stringify({product:'jimi-observer',version,release,...(previous && releaseName.test(previous) ? {previous} : {})},null,2));
  const releases = path.join(home,'releases');
  const stale = fs.readdirSync(releases).filter(name => releaseName.test(name) && name !== release && name !== previous);
  for (const name of unusedReleases(releases,stale)) removeRelease(path.join(releases,name),[]);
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
// Leftovers are cleaned even without an install record, and the record goes last so a failed removal can be repeated.
function removeCore() {
  const record = registered(), left = [];
  if (record && fs.existsSync(launcher)) {
    try {run(launcher,['--stop'],true);} catch { /* A damaged or stopped panel must not block removal. */ }
  }
  const releases = path.join(home,'releases');
  if (fs.existsSync(releases)) for (const dir of fs.readdirSync(releases)) {
    if (releaseName.test(dir)) removeRelease(path.join(releases,dir),left);
  }
  removeEmpty(releases);
  if (!mac) {
    const nativeCache = path.join(home,'native-cache');
    if (fs.existsSync(nativeCache)) {
      for (const entry of fs.readdirSync(nativeCache)) {
        // The stopped panel releases its PanelHost library a moment after --stop returns.
        if (/^(?:PanelHost|WidgetCore|VSCodeWindow)-\d+-[0-9a-f]{16}\.dll(?:\..*\.tmp\.dll)?$/.test(entry)) discard(path.join(nativeCache,entry),left,entry.startsWith('PanelHost-') ? 12 : 1);
      }
      removeEmpty(nativeCache);
    }
  }
  if (mac) require('./macos/runtime.cjs').removeRuntime('panel');
  discard(path.join(home,'panel.log'),left);
  if (fs.existsSync(launcher) && (record || fs.readFileSync(launcher).equals(source('hub/launcher.cjs')))) discard(launcher,left);
  if (fs.existsSync(key) && (record || /^[a-f0-9]{48}$/.test(fs.readFileSync(key,'utf8').trim()))) discard(key,left);
  if (record) discard(marker,left);
  if (left.length) {
    console.log('提示：有 ' + left.length + ' 个文件正被占用，暂时没有删除（多半是 VS Code 或 Antigravity 里的挂件还开着）：' + left.slice(0,3).join('、'));
    console.log('关闭它们后重新运行卸载即可清理。');
  }
  console.log('共享程序已卸载，个人数据保留。');
}
function removeEmpty(dir) {try {fs.rmdirSync(dir);} catch(e) {if (!['ENOENT','ENOTEMPTY','EEXIST','EPERM','EBUSY'].includes(e.code)) throw e;}}
function verifyAdapter(host, nativeSetup) {
  if (host === 'codex') return; // Its native installer and doctor verify the official plugin cache.
  const state = JSON.parse(run(nativeSetup,['--check'],true));
  if (host === 'gemini') {
    if (state.pluginId === 'jimi-observer-sidecar' && state.pluginInstalled && state.healthy) return;
    throw new Error('基米小屋没有通过检查：' + (!state.pluginInstalled ? '插件未安装' : state.different?.length ?
      state.different.slice(0,3).join('、') + ' 缺失或与安装包不一致' : state.launch?.error || '启动检查失败') + '。');
  }
  const normalize = file => mac ? path.resolve(file) : path.resolve(file).toLowerCase();
  const expected = normalize(path.join(path.dirname(nativeSetup),'server','mcp_server.cjs'));
  const configs = state.mcpInstalledPaths || [];
  if (!configs.length || !state.skillInstalled || !configs.every(file => {
    const config = JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
    const entry = config.mcpServers?.['claude-observer'];
    return entry?.args?.some(arg => typeof arg === 'string' && normalize(arg) === expected)
      && typeof entry.command === 'string' && normalize(entry.command) === normalize(mac ? require('./macos/runtime.cjs').stableNodePath() : process.execPath);
  })) throw new Error('Claude Desktop 没有登记当前安装版本。');
}
const shortcutErrors = {
  3:'开始菜单里已有同名的「基米观察台」快捷方式，它不是本程序创建的，已保留原样。',
  4:'开始菜单里没有「基米观察台」快捷方式，重新运行一键安装即可创建。',
  5:'开始菜单的「基米观察台」快捷方式是旧版本，重新运行一键安装即可更新。'
};
// The shortcut opens the panel of an installed desktop host; --launch hands off to a hidden process at once.
function shortcut(action, host = 'codex', folder = '') {
  if (process.platform !== 'win32') return;
  const program = [
    "$ErrorActionPreference='Stop'",
    "$ProgressPreference='SilentlyContinue'",
    "[Console]::OutputEncoding=[Text.Encoding]::UTF8",
    "try {",
    "Add-Type -TypeDefinition ([IO.File]::ReadAllText($env:JIMI_LINK_SOURCE))",
    "$folder=if ($env:JIMI_LINK_FOLDER) {$env:JIMI_LINK_FOLDER} else {[Environment]::GetFolderPath('Programs')}",
    "$file=Join-Path $folder '基米观察台.lnk'",
    "exit [JimiSetup.Shortcut]::Update($file,$env:JIMI_LINK_ACTION,$env:JIMI_NODE,$env:JIMI_LAUNCHER,$env:JIMI_LINK_HOST,'打开基米观察台')",
    "} catch { [Console]::Error.WriteLine($_.Exception.GetBaseException().Message); exit 1 }"
  ].join('\n');
  const proc = spawnSync(powershell,['-NoProfile','-NonInteractive','-STA','-EncodedCommand',Buffer.from(program,'utf16le').toString('base64')],
    {stdio:'pipe',encoding:'utf8',windowsHide:true,timeout:60000,env:{...process.env,
      JIMI_LINK_SOURCE:path.join(root,'hub','Shortcut.cs'),JIMI_LINK_ACTION:action,JIMI_LINK_HOST:host,
      JIMI_LINK_FOLDER:folder,JIMI_LAUNCHER:launcher,JIMI_NODE:process.execPath}});
  if (proc.error || proc.status !== 0) {
    const reason = proc.error?.message || proc.stderr?.trim().slice(0,300) || 'PowerShell 不可用或被系统策略禁止';
    throw new Error(shortcutErrors[proc.status] || '无法管理开始菜单的「基米观察台」快捷方式（' + reason + '）。');
  }
}
function alive(pid) {
  try {process.kill(pid,0); return true;} catch (e) {return e.code === 'EPERM';}
}
// PIDs are reused, so a lock older than any real run is stale even if its PID now belongs to another process.
function lock(maxAge = 10*60*1000) {
  try {fs.writeFileSync(lockFile,String(process.pid),{flag:'wx'});}
  catch(e) {
    if (e.code !== 'EEXIST') throw e;
    let stale = true;
    try {
      const pid = Number(fs.readFileSync(lockFile,'utf8')), age = Date.now() - fs.statSync(lockFile).mtimeMs;
      stale = age > maxAge || (Number.isInteger(pid) && pid > 0 ? !alive(pid) : age > 5000);
    } catch (err) {if (err.code !== 'ENOENT') throw err;}
    if (stale) {fs.rmSync(lockFile,{force:true}); return lock(maxAge);}
    throw new Error('另一个安装程序正在运行。如果确定没有，请删除 ' + lockFile + ' 后重试。');
  }
  return () => fs.rmSync(lockFile,{force:true});
}
function checkNode(current = process.versions.node) {
  const [major, minor] = current.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 13)) {
    throw new Error('当前 Node.js 版本是 ' + current + '，需要 22.13 或更新版本。请从 https://nodejs.org 下载安装 LTS 版，然后重新运行。');
  }
}
function checkPackage() {
  const missing = [...Object.values(files),'hub/launcher.cjs',...hosts.map(host => host + '-observer/setup.cjs')].find(file => !fs.existsSync(path.join(root,file)));
  if (missing) throw new Error('安装包不完整，缺少 ' + missing + '。请重新下载发布包，完整解压后再运行。');
}
const codexHome = () => path.resolve(process.env.CODEX_HOME || path.join(os.homedir(),'.codex'));
// Returns why a host is skipped, or null when it should be processed. Removal only skips hosts with nothing to remove.
function absent(host, action) {
  if (host === 'gemini') return action === '--uninstall' || require('./gemini-observer/setup.cjs').detectHost() ? null : '未检测到 Antigravity';
  if (host === 'claude') {
    return action === '--uninstall' || require('./claude-observer/server/telemetry.cjs').resolveClaudeDesktopDataDirs().length ? null : '未检测到 Claude Desktop';
  }
  const dir = codexHome();
  if (action !== '--uninstall') return fs.existsSync(dir) ? null : '未检测到 Codex';
  let config = '';
  try {config = fs.readFileSync(path.join(dir,'config.toml'),'utf8');} catch { /* Never configured. */ }
  const footprint = ['plugins/cache/jimi-observers','jimi-observer-marketplace'].some(name => fs.existsSync(path.join(dir,name))) || config.includes('jimi-observers');
  return footprint ? null : '没有找到 Codex 端的安装记录';
}
const installHints = {gemini:'安装并打开一次 Antigravity 后重新运行即可。', claude:'安装并打开一次 Claude Desktop 后重新运行即可。',
  codex:'需要时安装 Codex 并登录一次，再重新运行即可。'};
function adapter(host, action) {
  let nativeSetup = path.join(root,host + '-observer','setup.cjs');
  const record = !mac && host === 'claude' && registered();
  if (record) {
    const installed = path.join(home,'releases',record.release,'claude','setup.cjs');
    if (fs.existsSync(installed)) nativeSetup = installed;
  }
  run(nativeSetup, action === 'install' ? [] : [action]);
  if (action !== '--uninstall') verifyAdapter(host,nativeSetup);
}
// Claude Desktop on Windows starts its MCP server from the shared release folder.
function coreUsers() {
  const inside = arg => {
    const rel = path.relative(home,path.resolve(arg));
    return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
  };
  return require('./claude-observer/server/telemetry.cjs').resolveClaudeDesktopDataDirs().map(dir => path.join(dir,'claude_desktop_config.json')).filter(file => {
    try {
      const entry = JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,'')).mcpServers?.['claude-observer'];
      return Array.isArray(entry?.args) && entry.args.some(arg => typeof arg === 'string' && inside(arg));
    } catch {return false;}
  });
}
async function main(args = process.argv.slice(2), deps = {}) {
  const io = {installCore, checkCore, removeCore, shortcut, absent, adapter, coreUsers, log:console.log, ...deps};
  const action = args[0] || 'install';
  if (args.length > 1 || !['install','--doctor','--uninstall'].includes(action)) throw new Error('用法：node setup.cjs [--doctor | --uninstall]');
  checkNode();
  if (action !== '--uninstall') checkPackage();
  fs.mkdirSync(home,{recursive:true});
  const unlock = lock();
  try {
    const skipped = Object.fromEntries(hosts.map(host => [host,io.absent(host,action)]));
    const none = hosts.every(host => skipped[host]);
    if (action === '--doctor' && none) {
      throw new Error('没有检测到 Claude Desktop、Codex 或 Antigravity。请先安装并打开一次要使用的软件，再重新运行。');
    }
    // Only a desktop host needs the native panel check and the Start menu entry; the Antigravity side panel is self-contained.
    const desktop = !skipped.claude || !skipped.codex;
    const results = {}, failed = [], notes = [];
    if (action === 'install') {
      // The VS Code extension opens the shared panel and reads usage through it as well, so the core is installed without a desktop host too.
      try {io.installCore();}
      catch (e) {
        if (desktop) throw e;
        (none ? failed : notes).push('共享观察台没有装好（VS Code 扩展的总览和额度显示会用到它）：' + e.message);
      }
    }
    for (const host of hosts) {
      io.log('\n[' + host + ']');
      if (skipped[host]) {
        io.log(skipped[host] + '，已跳过。' + (action === 'install' ? installHints[host] : ''));
        results[host] = '已跳过（' + skipped[host] + '）';
        continue;
      }
      try {io.adapter(host,action); results[host] = {install:'已安装','--doctor':'体检通过','--uninstall':'已卸载'}[action];}
      catch (e) {io.log(e.message); results[host] = '失败'; failed.push(labels[host] + '：' + e.message);}
    }
    const ok = hosts.filter(host => !skipped[host] && results[host] !== '失败');
    if (action === 'install') {
      // Only a desktop host has a usage panel worth a Start menu entry.
      const linkHost = ['codex','claude'].find(host => ok.includes(host));
      try {if (linkHost) io.shortcut('install',linkHost);} catch (e) {notes.push(e.message);}
    }
    if (action !== '--uninstall') {
      if (desktop) try {await io.checkCore();} catch (e) {failed.push('共享观察台：' + e.message);}
      if (action === '--doctor' && desktop) {
        try {io.shortcut('--doctor');} catch (e) {notes.push(e.message);}
      }
    } else {
      try {io.shortcut('--uninstall');} catch (e) {notes.push(e.message);}
      // A host that failed to uninstall must not lose the files it still starts from; the others never block removal.
      const users = io.coreUsers();
      if (users.length) failed.push('共享观察台：Claude Desktop 仍在使用它（' + users.join('、') + '），已保留。处理好 Claude 端的问题后重新运行卸载即可。');
      else try {io.removeCore();} catch (e) {failed.push('共享观察台：' + e.message);}
    }
    io.log('\n—— ' + {install:'安装','--doctor':'体检','--uninstall':'卸载'}[action] + '结果 ——');
    for (const host of hosts) io.log('  ' + labels[host] + '：' + results[host]);
    for (const note of notes) io.log('提示：' + note);
    if (failed.length) throw new Error('以下项目没有完成：\n' + failed.map(line => '  - ' + line).join('\n'));
    const apps = {gemini:'Antigravity', claude:'Claude Desktop', codex:'Codex'};
    io.log(action === 'install' ? (none ? '没有检测到 Claude Desktop、Codex 或 Antigravity，这次只安装了共享观察台（VS Code 扩展的总览和额度显示会用到它）。' +
      '装好要用的软件并打开一次后，重新运行即可接入。' : '安装完成。请重新打开正在运行的 ' + ok.map(host => apps[host]).join('、') + '，让改动生效。') :
      action === '--doctor' ? '体检通过。' : '卸载完成，个人设置和数据已保留。');
  } finally {unlock();}
}
if (require.main === module) main().catch(e => {console.error(e.message); process.exitCode = 1;});
module.exports = {installCore, checkCore, removeCore, files, main, lock, checkNode, shortcut, absent, coreUsers};
