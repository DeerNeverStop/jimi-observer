#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const {
  ClaudeTelemetryEngine,
  resolveClaudeCodeDir,
  resolveClaudeDesktopDataDirs,
  resolveObserverStateDir
} = require('./server/telemetry.cjs');
const { ClaudeObserverHttpServer, SERVER_INFO_PATH } = require('./server/http_server.cjs');

const { findPythonWithPySide6, pyside6InstallHint } = require('./server/python_runtime.cjs');

const PROJECT_ROOT = __dirname;
const ASSETS_DIR = path.join(PROJECT_ROOT, 'assets');
const MCP_SERVER_PATH = path.join(PROJECT_ROOT, 'server', 'mcp_server.cjs');
const WIDGET_SCRIPT_PATH = path.join(PROJECT_ROOT, 'widget', 'claude_widget.py');
const SKILL_SRC_PATH = path.join(PROJECT_ROOT, 'skills', 'claude-observer', 'SKILL.md');
const MCP_SERVER_KEY = 'claude-observer';
// Marks registrations written by this product on either platform (Windows since this release).
const ADAPTER_ID = 'jimi-observer/claude';
const mac = process.platform === 'darwin';
function macRuntime() { return require('../macos/runtime.cjs'); }
function macHome() {
  return path.resolve(process.env.JIMI_OBSERVER_HOME || path.join(os.homedir(), 'Library', 'Application Support', 'JimiObserver'));
}
function samePath(a, b) {
  return mac ? path.resolve(a) === path.resolve(b) : path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
}
function isThisMcp(entry) {
  return Array.isArray(entry?.args) && typeof entry.args[0] === 'string' &&
    path.isAbsolute(entry.args[0]) && samePath(entry.args[0], MCP_SERVER_PATH);
}
// Registrations of this product from any folder, e.g. an older extraction directory. On macOS
// uninstall only touches the same JimiObserver home; install may replace any marked entry.
function isOurMcp(entry, anyHome = false) {
  if (isThisMcp(entry)) return true;
  if (entry?.env?.JIMI_CLAUDE_ADAPTER === ADAPTER_ID) {
    return anyHome || !mac || path.resolve(entry.env.JIMI_OBSERVER_HOME || macHome()) === macHome();
  }
  if (mac) return false;
  // Windows entries written before the marker: this product's server script, or a deleted folder.
  const script = Array.isArray(entry?.args) ? entry.args[0] : '';
  return typeof script === 'string' && path.isAbsolute(script) && path.basename(script).toLowerCase() === 'mcp_server.cjs' &&
    (!fs.existsSync(script) || fs.existsSync(path.join(path.dirname(script), '..', 'widget', 'claude_widget.py')));
}
// The bundled skill or an earlier version of it (same name, documents this product's tools).
function isOurSkill(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    return text === fs.readFileSync(SKILL_SRC_PATH, 'utf8') ||
      (/^---[^]*?\bname:\s*claude-observer\s*$[^]*?^---/m.test(text) && text.includes('claude_observer_status'));
  } catch {
    return false;
  }
}
const NOTICE_FILES = ['LICENSE', 'ASSET-NOTICES.md', 'LICENSES/antigravity-observer-MIT.txt'];
// Files the observer can rebuild; widget_prefs.json holds the user's own settings and quotes.
const DERIVED_STATE = /^(?:(?:index_cache|server_info|runtime)\.json|mcp\.log)(?:\.tmp\.\d+)?$|^widget_diag\.(?:json|tmp)$|^widget_stop\.json$/;

function getStartupShortcutPath() {
  if (process.platform !== 'win32') return '';
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'Claude娘观察台.lnk');
}

function writeJsonAtomic(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  try {
    fs.renameSync(tmp, filePath);
  } catch {
    fs.copyFileSync(tmp, filePath);
    try { fs.unlinkSync(tmp); } catch {}
  }
}

// Claude Desktop's own config: a BOM is tolerated, anything unparsable stops the installer
// without touching the file, so the user's other MCP servers and preferences are never dropped.
function readDesktopConfig(cfgPath) {
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    throw new Error(`Claude Desktop 的配置文件不是有效的 JSON，安装已停止，文件未做任何改动：\n  ${cfgPath}\n` +
      `请用记事本打开它修正格式（常见原因是多余的逗号或注释），或先退出 Claude Desktop 再把该文件改名备份，然后重新运行安装。` +
      (err && err.message ? `\n（解析错误：${err.message}）` : ''));
  }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
    throw new Error('Claude Desktop 的配置文件内容需要是一个 JSON 对象，安装已停止：\n  ' + cfgPath);
  }
  if (cfg.mcpServers !== undefined && (!cfg.mcpServers || typeof cfg.mcpServers !== 'object' || Array.isArray(cfg.mcpServers))) {
    throw new Error('Claude Desktop 配置里的 mcpServers 需要是对象，安装已停止：\n  ' + cfgPath);
  }
  return cfg;
}

function installMcpConfigs(validateOnly = false) {
  const dirs = resolveClaudeDesktopDataDirs();
  const updated = [];
  for (const dir of dirs) {
    const cfgPath = path.join(dir, 'claude_desktop_config.json');
    let cfg = {};
    if (fs.existsSync(cfgPath)) {
      cfg = readDesktopConfig(cfgPath);
      // Keep a one-time clean backup if not already present
      const cleanBak = `${cfgPath}.claude-observer.bak`;
      if (!validateOnly && !fs.existsSync(cleanBak)) {
        try { fs.copyFileSync(cfgPath, cleanBak); } catch {}
      }
    }
    if (!cfg.mcpServers) cfg.mcpServers = {};
    const existing = cfg.mcpServers[MCP_SERVER_KEY];
    if (existing && !isOurMcp(existing, true)) {
      throw new Error('已有其他来源的 claude-observer MCP，请从原目录先卸载：' + cfgPath);
    }
    if (validateOnly) continue;
    const env = {JIMI_CLAUDE_ADAPTER: ADAPTER_ID};
    if (mac) {
      for (const name of ['JIMI_OBSERVER_HOME','CLAUDE_CONFIG_DIR','CLAUDE_DESKTOP_DATA_DIR','CLAUDE_OBSERVER_DATA_DIR','ANTIGRAVITY_CONFIG_DIR']) {
        if (process.env[name]) env[name] = path.resolve(process.env[name]);
      }
    }
    cfg.mcpServers[MCP_SERVER_KEY] = {
      command: mac ? macRuntime().stableNodePath() : process.execPath,
      args: [MCP_SERVER_PATH],
      env
    };
    writeJsonAtomic(cfgPath, cfg);
    updated.push(cfgPath);
  }
  return updated;
}

// Removes this product's registrations; returns what was cleaned and what other programs keep.
function uninstallMcpConfigs() {
  const dirs = resolveClaudeDesktopDataDirs();
  const cleaned = [];
  const kept = [];
  for (const dir of dirs) {
    const cfgPath = path.join(dir, 'claude_desktop_config.json');
    if (!fs.existsSync(cfgPath)) continue;
    let cfg;
    try {
      cfg = readDesktopConfig(cfgPath);
    } catch {
      kept.push(cfgPath);
      continue;
    }
    const entry = cfg.mcpServers?.[MCP_SERVER_KEY];
    if (!entry) continue;
    if (!isOurMcp(entry)) {
      kept.push(cfgPath);
      continue;
    }
    delete cfg.mcpServers[MCP_SERVER_KEY];
    writeJsonAtomic(cfgPath, cfg);
    cleaned.push(cfgPath);
  }
  return { cleaned, kept };
}

function installSkill() {
  const claudeDir = resolveClaudeCodeDir();
  const dstDir = path.join(claudeDir, 'skills', 'claude-observer');
  const dstPath = path.join(dstDir, 'SKILL.md');
  if (fs.existsSync(dstPath) && (mac ? !fs.readFileSync(dstPath).equals(fs.readFileSync(SKILL_SRC_PATH)) : !isOurSkill(dstPath))) return '';
  fs.mkdirSync(dstDir, { recursive: true });
  fs.copyFileSync(SKILL_SRC_PATH, dstPath);
  return dstPath;
}

function uninstallSkill() {
  const claudeDir = resolveClaudeCodeDir();
  const dstDir = path.join(claudeDir, 'skills', 'claude-observer');
  const skill = path.join(dstDir, 'SKILL.md');
  if (!fs.existsSync(skill) || !isOurSkill(skill)) return '';
  fs.unlinkSync(skill);
  if (fs.readdirSync(dstDir).length === 0) fs.rmdirSync(dstDir);
  return skill;
}

function writeRuntimeRecord(pyInfo) {
  writeJsonAtomic(path.join(resolveObserverStateDir(), 'runtime.json'), {
    python: pyInfo.python,
    pythonw: pyInfo.pythonw,
    node: process.execPath,
    projectRoot: PROJECT_ROOT
  });
}

// Uninstall deletes caches and logs (the index cache holds short prompt and command excerpts)
// but keeps widget_prefs.json, the user's own settings and quotes.
function removeDerivedState() {
  const dir = resolveObserverStateDir();
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  const removed = [];
  for (const name of names) {
    if (!DERIVED_STATE.test(name)) continue;
    try {
      fs.rmSync(path.join(dir, name), { force: true });
      removed.push(name);
    } catch {}
  }
  try { fs.rmdirSync(dir); } catch {}
  return removed;
}

function isClaudeDesktopRunning() {
  if (process.platform !== 'win32') return false;
  try {
    const res = spawnSync('tasklist.exe', ['/FI', 'IMAGENAME eq Claude.exe', '/NH', '/FO', 'CSV'], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true
    });
    return Boolean(res.stdout && /"Claude\.exe"/i.test(res.stdout));
  } catch {
    return false;
  }
}

function stopRunningInstances({ writeStopMarker = true } = {}) {
  // Open Claude Desktop connections would otherwise restart the widget they see exit.
  if (writeStopMarker) {
    try {
      writeJsonAtomic(path.join(resolveObserverStateDir(), 'widget_stop.json'), { at: Date.now() });
    } catch {}
  } else {
    try {
      fs.rmSync(path.join(resolveObserverStateDir(), 'widget_stop.json'), { force: true });
    } catch {}
  }

  // 1. Gracefully ask HTTP server to shut down if running
  if (fs.existsSync(SERVER_INFO_PATH)) {
    try {
      const info = JSON.parse(fs.readFileSync(SERVER_INFO_PATH, 'utf8'));
      if (info && info.port && info.token) {
        spawnSync(
          process.execPath,
          [
            '-e',
            `const http=require('http');const req=http.request({host:'127.0.0.1',port:${Number(info.port)},path:'/api/shutdown',method:'POST',headers:{'X-Observer-Token':${JSON.stringify(String(info.token))}}},()=>{});req.on('error',()=>{});req.end();`
          ],
          { timeout: 2500 }
        );
      }
    } catch {
      // ignore
    }
  }

  // Limit process cleanup to this installed widget (including older pruned releases in the same hub).
  if (process.platform === 'win32') {
    const scripts = [WIDGET_SCRIPT_PATH];
    try {
      const runtime = JSON.parse(fs.readFileSync(path.join(resolveObserverStateDir(), 'runtime.json'), 'utf8'));
      if (typeof runtime.projectRoot === 'string' && path.isAbsolute(runtime.projectRoot)) {
        scripts.push(path.join(runtime.projectRoot, 'widget', 'claude_widget.py'));
      }
    } catch {}
    const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const jimiHome = path.resolve(process.env.JIMI_OBSERVER_HOME || path.join(localApp, 'JimiObserver'));
    const releasesRoot = path.join(jimiHome, 'releases');
    const ps = [
      "$paths = ConvertFrom-Json $env:CLAUDE_OBSERVER_STOP_PATHS",
      "$relRoot = [regex]::Escape($env:CLAUDE_OBSERVER_STOP_RELEASES)",
      "$relWidget = $relRoot + '[\\\\/][^\"\\\\/\\r\\n]+[\\\\/]claude[\\\\/]widget[\\\\/]claude_widget\\.py'",
      "$relServer = $relRoot + '[\\\\/][^\"\\\\/\\r\\n]+[\\\\/]claude[\\\\/]server[\\\\/]http_server\\.cjs'",
      "$alternatives = (($paths | ForEach-Object { [regex]::Escape($_) }) + @($relWidget)) -join '|'",
      "$widgetPattern = '(?:^|\\s)\"?(?:' + $alternatives + ')\"?(?=\\s|$)'",
      "$serverPattern = '(?:^|\\s)\"?' + $relServer + '\"?(?=\\s|$)'",
      "Get-CimInstance Win32_Process | Where-Object { ($_.Name -match '^pythonw?\\.exe$' -and $_.CommandLine -match $widgetPattern) -or ($_.Name -match '^node\\.exe$' -and $_.CommandLine -match $serverPattern) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
    ].join('; ');
    spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], {
      timeout: 5000, windowsHide: true,
      env: {
        ...process.env,
        CLAUDE_OBSERVER_STOP_PATHS: JSON.stringify([...new Set(scripts)]),
        CLAUDE_OBSERVER_STOP_RELEASES: releasesRoot
      }
    });
  }
}

function checkStatus() {
  const pythonsWithoutPySide6 = [];
  const pyInfo = mac ? null : findPythonWithPySide6(pythonsWithoutPySide6);
  const desktopDirs = resolveClaudeDesktopDataDirs();
  const mcpInstalledPaths = [];
  for (const dir of desktopDirs) {
    const fp = path.join(dir, 'claude_desktop_config.json');
    if (fs.existsSync(fp)) {
      try {
        if (isThisMcp(readDesktopConfig(fp).mcpServers?.[MCP_SERVER_KEY])) mcpInstalledPaths.push(fp);
      } catch {}
    }
  }
  const skillPath = path.join(resolveClaudeCodeDir(), 'skills', 'claude-observer', 'SKILL.md');
  const lnk = getStartupShortcutPath();
  const requiredMainFrames = ['idle.png', 'think.png', 'strict.png', 'shy.png', 'proud.png', 'tsundere.png', 'tired.png', 'dizzy.png', 'dead.png', 'revived.png'];
  const saintessOk = requiredMainFrames.every((f) => fs.existsSync(path.join(ASSETS_DIR, 'frames', f)));
  const soundsOk = ['boing_press.wav', 'boing_release.wav', 'nya_press.wav', 'nya_release.wav', 'duck_press.wav', 'duck_release.wav', 'combo_chime.wav', 'review_alert.wav'].every((f) =>
    fs.existsSync(path.join(ASSETS_DIR, 'sounds', f))
  );

  return {
    projectRoot: PROJECT_ROOT,
    nodeVersion: process.version,
    pythonRuntime: pyInfo,
    pythonsWithoutPySide6,
    noticesOk: NOTICE_FILES.every(name => fs.existsSync(path.join(PROJECT_ROOT, name))),
    assets: { saintessOk, soundsOk, logoOk: fs.existsSync(path.join(ASSETS_DIR, 'logo.png')) },
    claudeDesktopDirs: desktopDirs,
    mcpInstalledPaths,
    skillInstalled: fs.existsSync(skillPath),
    skillPath,
    autostartInstalled: Boolean(lnk && fs.existsSync(lnk)),
    autostartPath: lnk,
    serverInfoExists: fs.existsSync(SERVER_INFO_PATH)
  };
}

async function runDoctor() {
  let pass = 0;
  let warn = 0;
  let fail = 0;
  const log = (lvl, id, msg) => {
    if (lvl === 'PASS') pass++;
    else if (lvl === 'WARN') warn++;
    else fail++;
    console.log(`[${lvl}] ${id}: ${msg}`);
  };

  const st = checkStatus();
  if (mac) {
    try {
      macRuntime().checkRuntime('claude');
      log('PASS', 'macos_companion', 'AppKit 原生挂件通过运行时检查');
    } catch (err) {
      log('FAIL', 'macos_companion', err.message);
    }
  } else if (st.pythonRuntime) {
    log('PASS', 'python_pyside6', `PySide6 ${st.pythonRuntime.pysideVersion} + QtWidgets / QJSEngine (${st.pythonRuntime.pythonw})`);
  } else {
    log('FAIL', 'python_pyside6', pyside6InstallHint(st.pythonsWithoutPySide6));
  }

  log(st.noticesOk ? 'PASS' : 'FAIL', 'distribution_notices', '项目、角色与上游许可声明');

  if (st.assets.saintessOk && st.assets.soundsOk && st.assets.logoOk) {
    log('PASS', 'claude_sprites_and_sounds', 'Q版克劳德大小姐 10 帧角色差分 + 8 个离线音效 WAV + logo.png 完整就绪');
  } else {
    log('FAIL', 'claude_sprites_and_sounds', JSON.stringify(st.assets));
  }

  if (st.mcpInstalledPaths.length > 0) {
    log('PASS', 'claude_desktop_mcp', `已注册到 ${st.mcpInstalledPaths.join(', ')}`);
  } else {
    log('WARN', 'claude_desktop_mcp', '尚未注册到 claude_desktop_config.json（运行 node setup.cjs 即可安装）');
  }

  if (st.skillInstalled) {
    log('PASS', 'claude_code_skill', `已安装 ${st.skillPath}`);
  } else {
    log('WARN', 'claude_code_skill', '尚未安装 Claude Code Skill');
  }

  // Test telemetry engine latency & real data
  const eng = new ClaudeTelemetryEngine();
  const t0 = Date.now();
  const data = eng.getStatus({ force: true, noBackfill: true });
  const coldMs = Date.now() - t0;
  const t1 = Date.now();
  eng.getStatus({ force: false, noBackfill: true });
  const warmMs = Date.now() - t1;
  eng.dispose();

  if (data.ok) {
    const convDesc = data.activeConv
      ? `${data.activeConv.projectName} (${data.activeConv.modelLabel}, ctx ${data.activeConv.contextPct}%, cache ${data.activeConv.cacheHitPct}%)`
      : '暂无活跃会话';
    log('PASS', 'telemetry_engine', `cold=${coldMs}ms, warm=${warmMs}ms, quota=${data.quota.available ? 'ok' : 'none'}, active=${convDesc}`);
  } else {
    log('FAIL', 'telemetry_engine', '遥测引擎返回异常');
  }

  // Ephemeral HTTP server auth + API check
  const srv = new ClaudeObserverHttpServer({ port: 0, publishEndpoint: false });
  const { port, token } = await srv.start();
  try {
    const http = require('node:http');
    const reqJson = (p, hdrs = {}) =>
      new Promise((resolve, reject) => {
        const r = http.request({ host: '127.0.0.1', port, path: p, headers: hdrs }, (res) => {
          let b = '';
          res.on('data', (c) => (b += c));
          res.on('end', () => resolve({ status: res.statusCode, body: b }));
        });
        r.on('error', reject);
        r.end();
      });

    const unauth = await reqJson('/api/status');
    const auth = await reqJson('/api/status', { 'X-Observer-Token': token });
    const daily = await reqJson('/api/daily-tokens?days=14', { 'X-Observer-Token': token });
    const ui = await reqJson('/ui.html');
    const rebound = await reqJson('/ui.html', { Host: `observer.example:${port}` });
    const crossSite = await reqJson('/ui.html', { 'Sec-Fetch-Site': 'same-site' });
    const guarded = rebound.status === 403 && crossSite.status === 403 && !crossSite.body.includes(token);

    if (unauth.status === 401 && auth.status === 200 && daily.status === 200 && ui.status === 200 && guarded) {
      log('PASS', 'http_server_security_and_api', `Loopback port=${port}, unauth=401, /api/status=200, /api/daily-tokens=200, /ui.html=200, foreign host/page=403`);
    } else {
      log('FAIL', 'http_server_security_and_api', `unauth=${unauth.status}, auth=${auth.status}, daily=${daily.status}, ui=${ui.status}, rebound=${rebound.status}, crossSite=${crossSite.status}`);
    }
  } finally {
    await srv.stop();
  }

  // Live MCP stdio JSON-RPC handshake + tools/list + resources/list + resources/read + tools/call check
  const mcpProbe = spawnSync(
    process.execPath,
    [MCP_SERVER_PATH, '--no-widget'],
    {
      input:
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }) +
        '\n' +
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) +
        '\n' +
        JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'resources/list', params: {} }) +
        '\n' +
        JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: 'ui://claude-observer/app.html' } }) +
        '\n' +
        JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'claude_observer_status', arguments: { includeRecent: false } } }) +
        '\n',
      encoding: 'utf8',
      timeout: 12000
    }
  );
  if (mcpProbe.status === 0 && mcpProbe.stdout) {
    const msgs = mcpProbe.stdout
      .trim()
      .split(/\r?\n/)
      .map((l) => {
        try { return JSON.parse(l); } catch { return null; }
      })
      .filter(Boolean);
    const initOk = msgs.some((m) => m.id === 1 && m.result?.serverInfo?.name === 'claude-observer');
    const toolsMsg = msgs.find((m) => m.id === 2);
    const resListMsg = msgs.find((m) => m.id === 3);
    const resReadMsg = msgs.find((m) => m.id === 4);
    const callMsg = msgs.find((m) => m.id === 5);
    const toolCount = toolsMsg?.result?.tools?.length || 0;
    const appMime = resListMsg?.result?.resources?.[0]?.mimeType || '';
    const appHtmlLen = resReadMsg?.result?.contents?.[0]?.text?.length || 0;
    const hasStructured = Boolean(callMsg?.result?.structuredContent?.view === 'status');
    const callTextLen = callMsg?.result?.content?.[0]?.text?.length || 0;
    if (initOk && toolCount === 4 && appMime === 'text/html;profile=mcp-app' && appHtmlLen > 1000 && hasStructured && callTextLen > 40) {
      log(
        'PASS',
        'mcp_stdio_and_app_ui',
        `JSON-RPC 2.0 + SEP-1865 MCP App OK (${toolCount} tools, ui:// html=${appHtmlLen}B, structuredContent=ok)`
      );
    } else {
      log(
        'FAIL',
        'mcp_stdio_and_app_ui',
        `initOk=${initOk}, toolCount=${toolCount}, appMime=${appMime}, appHtmlLen=${appHtmlLen}, hasStructured=${hasStructured}`
      );
    }
  } else {
    log('FAIL', 'mcp_stdio_and_app_ui', `MCP exited with ${mcpProbe.status}: ${mcpProbe.stderr || ''}`);
  }

  // Python syntax check on widget scripts
  if (st.pythonRuntime) {
    const pyCheck = spawnSync(
      st.pythonRuntime.python,
      ['-m', 'py_compile', WIDGET_SCRIPT_PATH, path.join(PROJECT_ROOT, 'widget', 'win32_tracker.py'), path.join(PROJECT_ROOT, 'widget', 'dialogue_client.py'), path.join(PROJECT_ROOT, 'widget', 'feedback.py'), path.join(PROJECT_ROOT, 'widget', 'speech_bubble.py')],
      { encoding: 'utf8', timeout: 8000 }
    );
    if (pyCheck.status === 0) {
      log('PASS', 'widget_python_compile', '挂件、窗口跟踪与对白适配器编译校验通过');
    } else {
      log('FAIL', 'widget_python_compile', pyCheck.stderr || 'py_compile failed');
    }
  }

  console.log(`[claude-observer doctor] ${pass} passed, ${warn} warnings, ${fail} failed`);
  process.exit(fail > 0 ? 1 : 0);
}

async function main() {
  const args = new Set(process.argv.slice(2));

  if (args.has('--check')) {
    console.log(JSON.stringify(checkStatus(), null, 2));
    return;
  }

  if (args.has('--status')) {
    const eng = new ClaudeTelemetryEngine();
    const st = eng.getStatus({ force: true, noBackfill: true });
    eng.dispose();
    console.log(JSON.stringify({ quota: st.quota, activeConv: st.activeConv, today: st.today }, null, 2));
    return;
  }

  if (args.has('--doctor')) {
    await runDoctor();
    return;
  }

  if (args.has('--stop')) {
    if (mac) {
      console.log('macOS 挂件由 Claude Desktop 管理，完全退出 Claude Desktop 即会关闭。');
      return;
    }
    stopRunningInstances();
    console.log('[claude-observer] 已停止运行中的 Claude 娘挂件与本地观测服务（重新打开 Claude Desktop 后会再次出现）。');
    return;
  }

  if (args.has('--uninstall')) {
    if (!mac) stopRunningInstances();
    const { cleaned: cleanedMcp, kept: keptMcp } = uninstallMcpConfigs();
    if (mac && keptMcp.length) {
      console.log('已保留其他来源的 Claude MCP 注册及共享运行时：', keptMcp.join(', '));
      return;
    }
    const removedSkill = uninstallSkill();
    const removedState = removeDerivedState();
    const prefsPath = path.join(resolveObserverStateDir(), 'widget_prefs.json');
    const prefsNote = fs.existsSync(prefsPath) ? `；个人设置已保留在 ${prefsPath}` : '';
    if (mac) {
      macRuntime().removeRuntime('claude');
      console.log('已移除 Claude macOS 运行时，已清理的 MCP 注册：', cleanedMcp.length);
      console.log(`已删除本地缓存与日志${prefsNote}。`);
      console.log('重新打开 Claude Desktop 会刷新 MCP 连接。');
      return;
    }
    const lnk = getStartupShortcutPath();
    let removedLnk = false;
    if (lnk && fs.existsSync(lnk)) {
      fs.unlinkSync(lnk);
      removedLnk = true;
    }
    console.log('[claude-observer] 卸载完成：');
    console.log('  - MCP 配置清理:', cleanedMcp.length ? cleanedMcp.join(', ') : '无条目需清理');
    if (keptMcp.length) console.log('  - 已保留其他程序登记的 claude-observer:', keptMcp.join(', '));
    console.log('  - Claude Code Skill:', removedSkill || '未安装');
    console.log('  - 开机自启快捷方式:', removedLnk ? '已移除' : '未配置');
    console.log(`  - 本地缓存与日志: ${removedState.length ? '已删除' : '无'}${prefsNote}`);
    return;
  }

  if (mac) {
    if (!args.has('--no-mcp') && !resolveClaudeDesktopDataDirs().length) {
      throw new Error('请先打开一次 Claude Desktop 生成配置目录，再重新运行安装。');
    }
    if (!args.has('--no-mcp')) installMcpConfigs(true);
    macRuntime().installRuntime('claude');
    const registered = args.has('--no-mcp') ? [] : installMcpConfigs();
    installSkill();
    console.log('已安装 Claude 原生 macOS 挂件。请完全退出并重新打开 Claude Desktop。');
    if (registered.length) console.log('MCP 配置：', registered.join(', '));
    return;
  }

  // Windows uses the Python widget attached to the Claude Desktop MCP lifecycle.
  // Every check runs before anything is written.
  const pythonsWithoutPySide6 = [];
  const pyInfo = findPythonWithPySide6(pythonsWithoutPySide6);
  if (!pyInfo) throw new Error(pyside6InstallHint(pythonsWithoutPySide6));
  const withMcp = !args.has('--no-mcp');
  if (withMcp && !resolveClaudeDesktopDataDirs().length) {
    throw new Error('未找到 Claude Desktop 的配置目录。请先安装并打开一次 Claude Desktop，再重新运行安装。');
  }
  if (withMcp) installMcpConfigs(true);

  // The widget starts and stops with Claude Desktop's MCP connection. Older releases created a
  // Startup shortcut; it is removed unless --with-autostart asks to keep it.
  const oldLnk = getStartupShortcutPath();
  const keepAutostart = args.has('--with-autostart') && Boolean(oldLnk && fs.existsSync(oldLnk));
  if (!args.has('--with-autostart') && oldLnk && fs.existsSync(oldLnk)) {
    try { fs.unlinkSync(oldLnk); } catch {}
  }

  const mcpPaths = withMcp ? installMcpConfigs() : [];
  const skillPath = installSkill();
  const manageLiveWidget = process.env.CLAUDE_OBSERVER_NO_WIDGET !== '1';
  if (args.has('--launch') || (manageLiveWidget && withMcp)) {
    stopRunningInstances({ writeStopMarker: false });
  }
  writeRuntimeRecord(pyInfo);

  console.log('[claude-observer] 安装完成（已配置为随 Claude Desktop 自动启停模式）：');
  console.log('  - Python 宿主:', `${pyInfo.pythonw} (PySide6 ${pyInfo.pysideVersion})`);
  console.log('  - Claude Desktop MCP + 自动托管:', mcpPaths.length ? mcpPaths.join(', ') : '已按 --no-mcp 跳过');
  console.log('  - Claude Code Skill:', skillPath || '已有同名的其他 Skill，未覆盖');
  console.log('  - 独立开机自启项:', keepAutostart ? `保留原有快捷方式 ${oldLnk}` : '已关闭（随 Claude Desktop 启动自动拉起，退出自动回收）');

  if (args.has('--launch') || (manageLiveWidget && withMcp && isClaudeDesktopRunning())) {
    const child = spawn(pyInfo.pythonw, [WIDGET_SCRIPT_PATH], {
      cwd: PROJECT_ROOT,
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, CLAUDE_OBSERVER_NODE_EXE: process.execPath }
    });
    child.unref();
    console.log('[claude-observer] 已后台启动 Claude 娘磁吸挂件！');
  }
}

main().catch((err) => {
  console.error('[claude-observer] 错误：' + (err && err.message ? err.message : String(err)));
  if (process.env.CLAUDE_OBSERVER_DEBUG && err && err.stack) console.error(err.stack);
  process.exit(1);
});
