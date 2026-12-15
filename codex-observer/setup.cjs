'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const market = 'jimi-observers';
const plugin = 'codex-observer';
const selector = plugin + '@' + market;
const home = path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
const windows = process.platform === 'win32';
const mac = process.platform === 'darwin';
const runtimeFiles = [
  'LICENSE', 'LICENSES/antigravity-observer-MIT.txt', 'ASSET-NOTICES.md',
  '.codex-plugin/plugin.json', '.mcp.json', 'server/mcp.cjs', 'server/protocol.cjs', 'server/telemetry.cjs',
  'server/widget.cjs', 'server/macos.cjs', 'server/overview.cjs', 'server/quota-revival.js',
  'widget/observer.ps1', 'widget/observer.xaml', 'widget/DesktopWindow.cs', 'widget/SpriteMotion.cs', 'widget/dialogue.js',
  'widget/FeedbackAudio.cs', 'widget/feedback.ps1',
  ...['boing_press','boing_release','nya_press','nya_release','duck_press','duck_release','combo_chime','review_alert'].map(name => 'assets/sounds/' + name + '.wav'),
  ...['idle', 'think', 'proud', 'shy', 'focus', 'playful', 'dizzy', 'dead', 'revived'].map(name => 'assets/frames/' + name + '.png'),
];
// Register a managed copy under CODEX_HOME rather than the extracted download,
// so a new release unpacked elsewhere can still upgrade or remove it.
const managed = mac || windows ? require('./mac-install.cjs').createMacMarket(home, root, runtimeFiles, mac ? undefined : null) : null;
const marketRoot = managed?.root || root;
const cacheRoot = path.join(home, 'plugins', 'cache', market, plugin);
const nativeRuntime = () => require('../macos/runtime.cjs');
const restartHint = '请完全退出并重新打开 Codex';
let resolvedCli;

function powershell() {
  return path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function windowsCliCandidates(env = process.env, codexHome = home) {
  // npm's codex.cmd needs a shell on Windows. Invoke its JS entry point
  // directly so spaces, ampersands, and non-ASCII paths remain literal.
  const npm = dir => [process.execPath, path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js')];
  const list = [];
  for (const dir of (env.PATH || '').split(path.delimiter).filter(Boolean)) {
    const base = dir.replace(/^"|"$/g, '');
    list.push([path.join(base, 'codex.exe')], npm(base));
  }
  // npm's default global prefix even when it is not on PATH, then the copy the
  // desktop app keeps for plugin management.
  if (env.APPDATA) list.push(npm(path.join(env.APPDATA, 'npm')));
  list.push([path.join(codexHome, 'plugins', '.plugin-appserver', 'codex.exe')]);
  return list.filter(command => fs.existsSync(command[command.length - 1]));
}

// The Codex desktop app ships its CLI inside the MSIX package without a PATH alias.
function desktopCliCandidates() {
  const out = spawnSync(powershell(), ['-NoProfile', '-NonInteractive', '-Command',
    "Get-AppxPackage -Name 'OpenAI.Codex' | ForEach-Object { $_.InstallLocation }"], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
  return String(out.stdout || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    .map(dir => [path.join(dir, 'app', 'resources', 'codex.exe')]).filter(command => fs.existsSync(command[0]));
}

function supportsPlugins(command) {
  const result = spawnSync(command[0], [...command.slice(1), 'plugin', 'marketplace', '--help'], { windowsHide: true, timeout: 30000, stdio: 'ignore' });
  return !result.error && result.status === 0;
}

// An old CLI on PATH can lack `codex plugin`; keep looking instead of failing on it.
function findWindowsCli({ env = process.env, codexHome = home, desktop = desktopCliCandidates, works = supportsPlugins } = {}) {
  const tried = new Set();
  for (const source of [() => windowsCliCandidates(env, codexHome), desktop]) {
    for (const command of source()) {
      const key = command.join('\0').toLowerCase();
      if (tried.has(key)) continue;
      tried.add(key);
      if (works(command)) return command;
    }
  }
  throw new Error('找不到支持插件管理的 Codex CLI。请先安装并打开一次 Codex 桌面版，或在命令行运行 npm install -g @openai/codex 安装 Codex CLI，然后重新运行。');
}

function cliCommand() {
  if (resolvedCli) return resolvedCli;
  if (mac) return resolvedCli = require('./mac-install.cjs').macCli();
  if (!windows) return resolvedCli = ['codex'];
  return resolvedCli = findWindowsCli();
}

function run(command, args) {
  const result = spawnSync(command, args, {
    encoding: 'utf8', windowsHide: true, timeout: 60_000, maxBuffer: 8 * 1024 * 1024,
    // npm's CLI uses "#!/usr/bin/env node" even when its entry was found by
    // absolute path. Finder and Dock can supply a minimal login PATH.
    ...(mac && {env:{...process.env, PATH:[path.dirname(process.execPath),process.env.PATH].filter(Boolean).join(path.delimiter)}}),
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || '命令未完成').trim().slice(-2400));
  return result.stdout;
}

function cli(...args) {
  const [exe, ...prefix] = cliCommand();
  return JSON.parse(run(exe, [...prefix, 'plugin', ...args, '--json']));
}

function plain(value) {
  return windows ? value.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '') : value;
}

function samePath(a, b) {
  if (typeof a !== 'string' || !a) return false;
  function canonical(value) {
    let absolute = path.resolve(value);
    try { absolute = fs.realpathSync.native(absolute); } catch { /* May have been moved. */ }
    return windows ? plain(absolute).toLowerCase() : absolute;
  }
  return canonical(a) === canonical(b);
}

// A registration left by an earlier Windows release: the extracted folder is
// gone, or it still holds this project's single-plugin marketplace.
function earlierRelease(dir) {
  if (!windows || typeof dir !== 'string' || !dir) return false;
  const manifest = path.join(dir, '.agents', 'plugins', 'marketplace.json');
  if (!fs.existsSync(manifest)) return true;
  try {
    const spec = JSON.parse(fs.readFileSync(manifest, 'utf8').replace(/^\uFEFF/, ''));
    return spec.name === market && Array.isArray(spec.plugins) && spec.plugins.every(entry => entry?.name === plugin);
  } catch { return false; }
}

function findMarket() {
  const entries = cli('marketplace', 'list').marketplaces.filter(row => row.name === market);
  if (entries.some(row => !samePath(row.root, marketRoot) && !(managed && samePath(row.root, root)) && !earlierRelease(row.root))) {
    throw new Error('已存在其他来源的同名市场 ' + market + '。请从已登记的原目录管理观察台。');
  }
  return entries[0] || null;
}

function plugins(registered) {
  const rows = cli('list', '--marketplace', market, '--available');
  for (const row of [...rows.installed, ...rows.available].filter(row => row.pluginId === selector)) {
    const source = row.source?.path;
    // The CLI keeps a plugin record after its market is unregistered, so an
    // interrupted move can leave one pointing into an earlier release's folder.
    const earlier = typeof source === 'string' && path.basename(source).toLowerCase() === plugin && earlierRelease(path.dirname(source));
    if (row.source?.source !== 'local' || !(samePath(source, __dirname) || managed?.accepts(source) ||
        (registered && samePath(source, path.join(registered, plugin))) || earlier)) {
      throw new Error('同名插件指向不同的来源目录，已停止操作。');
    }
  }
  return rows;
}

function differingRuntimeFile(dir) {
  return runtimeFiles.find(name => {
    const target = path.join(dir, name);
    const expected = managed ? managed.payload(name) : fs.readFileSync(path.join(__dirname, name));
    return !fs.existsSync(target) || !fs.readFileSync(target).equals(expected);
  });
}

function checkCache(dir) {
  const changed = differingRuntimeFile(dir);
  if (changed) throw new Error('安装缓存缺失或与源码不一致：' + changed + '。请重新运行 node setup.cjs 更新。');
}

function stopCachedWidgets() {
  if (mac) {
    try {
      const out = spawnSync('/bin/ps', ['-axww', '-o', 'pid=', '-o', 'args='], { encoding: 'utf8', timeout: 4000 });
      const runtimeExe = path.join(nativeRuntime().runtimeDir('codex'), 'JimiWidget');
      for (const line of String(out.stdout || '').split(/\r?\n/)) {
        const m = /^\s*(\d+)\s+(.+)$/.exec(line);
        if (!m) continue;
        const pid = Number(m[1]), cmd = m[2];
        if (pid === process.pid || pid <= 1) continue;
        if ((cmd.includes(cacheRoot) && cmd.includes('widget.cjs')) || cmd.includes(runtimeExe)) {
          try { process.kill(pid, 'SIGTERM'); } catch {}
        }
      }
    } catch {}
    return;
  }
  if (!windows) return;
  // The widget daemon and its PowerShell view run from the plugin cache by
  // absolute path. Stop the daemon first so it cannot restart the view.
  const cmd = [
    "$prefix = $env:CODEX_PLUGIN_CACHE_ROOT",
    "if ($prefix) {",
    "  $owned = @(Get-CimInstance Win32_Process | Where-Object {",
    "    ($_.Name -in 'powershell.exe','node.exe') -and $_.CommandLine -and ($_.CommandLine.IndexOf($prefix, [StringComparison]::OrdinalIgnoreCase) -ge 0)",
    "  } | Sort-Object { $_.Name -ne 'node.exe' })",
    "  $owned | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }",
    "  if ($owned.Count) { Start-Sleep -Milliseconds 300 }",
    "}"
  ].join('\n');
  spawnSync(powershell(), ['-NoProfile', '-NonInteractive', '-Command', cmd], {
    windowsHide: true, timeout: 15000, env: { ...process.env, CODEX_PLUGIN_CACHE_ROOT: cacheRoot }
  });
}

// observer.ps1 compiles its helpers once into the shared native cache; the
// file name is derived from these sources exactly as the script derives it.
function widgetLibrary(dir) {
  const hash = createHash('sha256');
  for (const name of ['DesktopWindow.cs', 'SpriteMotion.cs', 'FeedbackAudio.cs']) {
    const file = path.join(dir, 'widget', name);
    if (!fs.existsSync(file)) return null;
    hash.update(name + '\0').update(fs.readFileSync(file));
  }
  return 'WidgetCore-4-' + hash.digest('hex').slice(0, 16) + '.dll';
}

function installedVersions() {
  try { return fs.readdirSync(cacheRoot).map(name => path.join(cacheRoot, name)); } catch { return []; }
}

function removeWidgetLibraries(names, keep) {
  if (!windows) return;
  const base = process.env.JIMI_OBSERVER_HOME || (process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'JimiObserver') : os.tmpdir());
  const cache = path.join(base, 'native-cache');
  let entries;
  try { entries = fs.readdirSync(cache); } catch { return; }
  for (const entry of entries) {
    const name = entry.replace(/\.\d+\.[0-9a-f]{32}\.tmp\.dll$/i, '');
    if (!names.has(name) || name === keep) continue;
    // VS Code's companion can load the same build; leave a locked file for later.
    try { fs.rmSync(path.join(cache, entry), { force: true }); }
    catch (error) { if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error; }
  }
  try { fs.rmdirSync(cache); } catch { /* Still in use or not empty. */ }
}

function install() {
  const existing = findMarket();
  const registered = existing?.root;
  // Verify the registered source before writing any managed installation files.
  const before = plugins(registered);
  const legacy = Boolean(managed && existing && !samePath(registered, marketRoot));
  if (legacy && [...before.available,...before.installed].some(row => row.pluginId !== selector)) {
    throw new Error('旧市场还含有其他插件，请先单独迁移该市场。');
  }
  if (managed) managed.prepare();
  if (mac) nativeRuntime().installRuntime('codex');
  const previous = before.installed.find(row => row.pluginId === selector);
  const version = require('./.codex-plugin/plugin.json').version;
  if (existing && !legacy && previous?.enabled && previous.version === version) {
    const cached = path.join(cacheRoot, version);
    if (!differingRuntimeFile(cached)) return {message: 'Codex 观察台已是当前版本。', version, path: cached};
  }
  const oldLibraries = new Set(installedVersions().map(widgetLibrary).filter(Boolean));
  stopCachedWidgets();
  if (legacy) cli('marketplace','remove',market);
  try {
    if (!existing || legacy) cli('marketplace', 'add', marketRoot);
    if (![...plugins(registered).available, ...before.installed].some(row => row.pluginId === selector)) {
      throw new Error('本地市场没有列出 ' + selector + '。');
    }
    const result = cli('add', selector);
    if (result.pluginId !== selector || !result.installedPath) throw new Error('Codex 未返回插件安装路径。');
    checkCache(result.installedPath);
    removeWidgetLibraries(oldLibraries, widgetLibrary(result.installedPath));
    return {
      message: (previous ? 'Codex 观察台已更新。' : 'Codex 观察台已安装。') + restartHint + '后生效。',
      version: result.version, path: result.installedPath,
    };
  } catch (error) {
    // The CLI retains installed plugin records when unregistering a market.
    // Restore the original registration if the switch did not complete, unless
    // its folder is gone; then keep the managed one so a retry can finish.
    if (legacy) {
      try {
        const restore = mac ? root : plain(registered);
        if (fs.existsSync(restore)) {
          if (samePath(findMarket()?.root, marketRoot)) cli('marketplace','remove',market);
          if (!findMarket()) cli('marketplace','add',restore);
        }
      } catch { /* Report the original failure. */ }
    }
    // Leave any successfully installed plugin available for inspection or retry.
    if (!existing && findMarket() && plugins(registered).installed.length === 0) cli('marketplace', 'remove', market);
    throw error;
  }
}

// Read-only fallback when no CLI is available: Codex keeps marketplace and
// plugin registrations in config.toml and installed copies in its cache.
function registeredWithoutCli() {
  let config = '';
  try { config = fs.readFileSync(path.join(home, 'config.toml'), 'utf8'); } catch { /* No configuration yet. */ }
  const table = name => new RegExp('^\\s*\\[\\s*' + name + '\\s*\\]', 'm');
  return [`marketplaces\\.(?:"${market}"|'${market}'|${market})`, `plugins\\.(?:"${selector}"|'${selector}')`]
    .some(name => table(name).test(config)) || fs.existsSync(cacheRoot);
}

function uninstall() {
  const libraries = new Set([__dirname, ...installedVersions()].map(widgetLibrary).filter(Boolean));
  try { cliCommand(); }
  catch (error) {
    if (registeredWithoutCli()) {
      throw new Error(error.message + '\n也可以在 Codex 桌面版的插件页面卸载“Codex 观察台”，再重新运行卸载。');
    }
    // Nothing is registered, so the CLI is not needed to finish cleaning up.
    stopCachedWidgets();
    removeWidgetLibraries(libraries);
    managed?.remove();
    if (mac) nativeRuntime().removeRuntime('codex');
    return { message: '没有找到 Codex 观察台的安装记录，已清理本机残留。' };
  }
  const existing = findMarket();
  // plugins() has confirmed our own record, which can outlive its market
  // registration; records of other plugins are left alone.
  const rows = plugins(existing?.root).installed;
  stopCachedWidgets();
  if (rows.some(row => row.pluginId === selector)) cli('remove', selector);
  if (existing && plugins(existing.root).installed.length === 0) cli('marketplace', 'remove', market);
  if (mac) nativeRuntime().removeRuntime('codex');
  managed?.remove();
  removeWidgetLibraries(libraries);
  return { message: 'Codex 观察台已卸载。' + restartHint + '，挂件才会完全退出。' };
}

function doctor() {
  const existing = findMarket();
  const record = plugins(existing?.root).installed.find(row => row.pluginId === selector);
  if (!existing || !record) throw new Error('尚未安装 Codex 观察台。请运行 node setup.cjs。');
  if (!record.enabled) throw new Error('Codex 观察台已安装但未启用。请在 Codex 的插件页面启用。');
  const cached = path.join(cacheRoot, record.version);
  checkCache(cached);
  const { createTelemetry } = require(path.join(cached, 'server', 'telemetry.cjs'));
  const { sessions, selected } = createTelemetry({ home }).snapshot({ recent: true });
  const overview = require(path.join(cached, 'server', 'overview.cjs')).overviewScript();
  const unified = Boolean(overview && fs.existsSync(overview));
  if (unified) run(process.execPath, ['--check', overview]);
  if (windows) {
    run(powershell(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', path.join(cached, 'widget', 'observer.ps1'), '-Check', '-NodePath', process.execPath]);
  }
  if (mac) {
    if (!managed.selected()) throw new Error('Codex 本地市场来源不完整，请重新安装。');
    nativeRuntime().checkRuntime('codex');
    const entry = JSON.parse(fs.readFileSync(path.join(cached,'.mcp.json'))).mcpServers['codex-observer'];
    run(entry.command,['--check',path.join(cached,'server','mcp.cjs')]);
  }
  return {
    message: 'Codex 观察台体检通过。', version: record.version, path: cached,
    recentSessions: sessions.length, telemetry: selected?.sampledAt ? '已读到用量样本' : '等待本地会话记录用量',
    overview: unified ? '本机观察面板启动器检查通过' : '使用挂件气泡和文字用量摘要',
    widget: windows ? 'Windows 挂件自检通过' : mac ? 'macOS 原生挂件自检通过' : '当前系统只提供文字用量查询',
  };
}

if (require.main === module) {
  try {
    const args = process.argv.slice(2);
    const actions = new Map([['', install], ['--doctor', doctor], ['--uninstall', uninstall]]);
    const action = actions.get(args[0] || '');
    if (!action || args.length > 1) throw new Error('用法：node setup.cjs [--doctor | --uninstall]');
    console.log(JSON.stringify({ ok: true, ...action() }, null, 2));
  } catch (error) {
    console.log(JSON.stringify({ ok: false, message: error.message }, null, 2));
    process.exitCode = 1;
  }
}

module.exports = { runtimeFiles, windowsCliCandidates, findWindowsCli, widgetLibrary, earlierRelease };
