'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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
  '.codex-plugin/plugin.json', '.mcp.json', 'server/mcp.cjs', 'server/telemetry.cjs',
  'server/dashboard.cjs', 'server/widget.cjs', 'server/macos.cjs', 'server/overview.cjs', 'server/ui.html', 'server/quota-revival.js',
  'widget/observer.ps1', 'widget/observer.xaml', 'widget/DesktopWindow.cs', 'widget/SpriteMotion.cs', 'widget/dialogue.js',
  'widget/FeedbackAudio.cs', 'widget/feedback.ps1',
  ...['boing_press','boing_release','nya_press','nya_release','duck_press','duck_release','combo_chime','review_alert'].map(name => 'assets/sounds/' + name + '.wav'),
  ...['idle', 'think', 'proud', 'shy', 'focus', 'playful', 'dizzy', 'dead', 'revived'].map(name => 'assets/frames/' + name + '.png'),
];
const macMarket = mac ? require('./mac-install.cjs').createMacMarket(home, root, runtimeFiles) : null;
const marketRoot = macMarket?.root || root;
const nativeRuntime = () => require('../macos/runtime.cjs');

function cliCommand() {
  if (mac) return require('./mac-install.cjs').macCli();
  if (!windows) return ['codex'];
  // npm's codex.cmd needs a shell on Windows. Invoke its JS entry point
  // directly so spaces, ampersands, and non-ASCII paths remain literal.
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    const base = dir.replace(/^"|"$/g, '');
    const exe = path.join(base, 'codex.exe');
    if (fs.existsSync(exe)) return [exe];
    const js = path.join(base, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    if (fs.existsSync(js)) return [process.execPath, js];
  }
  const bundled = path.join(home, 'plugins', '.plugin-appserver', 'codex.exe');
  if (fs.existsSync(bundled)) return [bundled];
  throw new Error('找不到 Codex CLI。请将支持 codex plugin 的 Codex CLI 加入 PATH。');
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

function samePath(a, b) {
  if (typeof a !== 'string' || !a) return false;
  function canonical(value) {
    let absolute = path.resolve(value);
    try { absolute = fs.realpathSync.native(absolute); } catch { /* May have been moved. */ }
    return windows ? absolute.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '').toLowerCase() : absolute;
  }
  return canonical(a) === canonical(b);
}

function findMarket() {
  const entries = cli('marketplace', 'list').marketplaces.filter(row => row.name === market);
  if (entries.some(row => !samePath(row.root, marketRoot) && !(mac && samePath(row.root, root)))) {
    throw new Error('已存在其他来源的同名市场 ' + market + '。请从已登记的原目录管理观察台。');
  }
  return entries[0] || null;
}

function plugins() {
  const rows = cli('list', '--marketplace', market, '--available');
  for (const row of [...rows.installed, ...rows.available].filter(row => row.pluginId === selector)) {
    if (row.source?.source !== 'local' || !(samePath(row.source.path, __dirname) || macMarket?.accepts(row.source.path))) {
      throw new Error('同名插件指向不同的来源目录，已停止操作。');
    }
  }
  return rows;
}

function differingRuntimeFile(dir) {
  return runtimeFiles.find(name => {
    const target = path.join(dir, name);
    const expected = mac ? macMarket.payload(name) : fs.readFileSync(path.join(__dirname, name));
    return !fs.existsSync(target) || !fs.readFileSync(target).equals(expected);
  });
}

function checkCache(dir) {
  const changed = differingRuntimeFile(dir);
  if (changed) throw new Error('安装缓存缺失或与源码不一致：' + changed + '。请重新运行 node setup.cjs 更新。');
}

function stopCachedWidgets() {
  const cacheRoot = path.join(home, 'plugins', 'cache', market, plugin);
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
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const cmd = [
    "$prefix = $env:CODEX_PLUGIN_CACHE_ROOT",
    "if ($prefix) {",
    "  Get-CimInstance Win32_Process | Where-Object {",
    "    ($_.Name -in 'powershell.exe','node.exe') -and $_.CommandLine -and ($_.CommandLine.IndexOf($prefix, [StringComparison]::OrdinalIgnoreCase) -ge 0)",
    "  } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }",
    "  Start-Sleep -Milliseconds 150",
    "}"
  ].join('\n');
  spawnSync(ps, ['-NoProfile', '-NonInteractive', '-Command', cmd], {
    windowsHide: true, timeout: 8000, env: { ...process.env, CODEX_PLUGIN_CACHE_ROOT: cacheRoot }
  });
}

function install() {
  const existing = findMarket();
  // Verify the registered source before writing any managed installation files.
  const before = plugins();
  const legacy = mac && existing && samePath(existing.root,root);
  if (legacy && [...before.available,...before.installed].some(row => row.pluginId !== selector)) {
    throw new Error('旧市场还含有其他插件，请先单独迁移该市场。');
  }
  if (mac) {
    macMarket.prepare();
    nativeRuntime().installRuntime('codex');
  }
  const previous = before.installed.find(row => row.pluginId === selector);
  const version = require('./.codex-plugin/plugin.json').version;
  if (existing && !legacy && previous?.enabled && previous.version === version) {
    const cached = path.join(home, 'plugins', 'cache', market, plugin, version);
    if (!differingRuntimeFile(cached)) return {message: 'Codex 观察台已是当前版本。', version, path: cached};
  }
  stopCachedWidgets();
  if (legacy) cli('marketplace','remove',market);
  try {
    if (!existing || legacy) cli('marketplace', 'add', marketRoot);
    if (![...plugins().available, ...before.installed].some(row => row.pluginId === selector)) {
      throw new Error('本地市场没有列出 ' + selector + '。');
    }
    const result = cli('add', selector);
    if (result.pluginId !== selector || !result.installedPath) throw new Error('Codex 未返回插件安装路径。');
    checkCache(result.installedPath);
    return { message: previous ? 'Codex 观察台已更新。' : 'Codex 观察台已安装。', version: result.version, path: result.installedPath };
  } catch (error) {
    // The CLI retains installed plugin records when unregistering a market.
    // Restore the original registration if the switch did not complete.
    if (legacy) {
      if (samePath(findMarket()?.root, marketRoot)) cli('marketplace','remove',market);
      if (!findMarket()) cli('marketplace','add',root);
    }
    // Leave any successfully installed plugin available for inspection or retry.
    if (!existing && findMarket() && plugins().installed.length === 0) cli('marketplace', 'remove', market);
    throw error;
  }
}

function uninstall() {
  const existing = findMarket();
  const rows = plugins().installed;
  if (!existing && rows.length) throw new Error('同名插件仍有安装记录，但市场来源无法确认。');
  if (rows.some(row => row.pluginId === selector)) {
    stopCachedWidgets();
    cli('remove', selector);
  }
  if (existing && plugins().installed.length === 0) cli('marketplace', 'remove', market);
  if (mac) {
    nativeRuntime().removeRuntime('codex');
    macMarket.remove();
  }
  return { message: 'Codex 观察台已卸载。' };
}

function doctor() {
  const existing = findMarket();
  const record = plugins().installed.find(row => row.pluginId === selector);
  if (!existing || !record) throw new Error('尚未安装 Codex 观察台。请运行 node setup.cjs。');
  if (!record.enabled) throw new Error('Codex 观察台已安装但未启用。请在 Codex 的插件页面启用。');
  const cached = path.join(home, 'plugins', 'cache', market, plugin, record.version);
  checkCache(cached);
  const { createTelemetry } = require(path.join(cached, 'server', 'telemetry.cjs'));
  const { sessions, selected } = createTelemetry({ home }).snapshot({ recent: true });
  const overview = require(path.join(cached, 'server', 'overview.cjs')).overviewScript();
  const unified = Boolean(overview && fs.existsSync(overview));
  if (unified) run(process.execPath, ['--check', overview]);
  if (windows) {
    const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    run(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', path.join(cached, 'widget', 'observer.ps1'), '-Check', '-NodePath', process.execPath]);
  }
  if (mac) {
    if (!macMarket.selected()) throw new Error('Codex 本地市场来源不完整，请重新安装。');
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
