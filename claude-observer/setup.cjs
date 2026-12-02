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

const { findPythonWithPySide6 } = require('./server/python_runtime.cjs');

const PROJECT_ROOT = __dirname;
const ASSETS_DIR = path.join(PROJECT_ROOT, 'assets');
const MCP_SERVER_PATH = path.join(PROJECT_ROOT, 'server', 'mcp_server.cjs');
const WIDGET_SCRIPT_PATH = path.join(PROJECT_ROOT, 'widget', 'claude_widget.py');
const SKILL_SRC_PATH = path.join(PROJECT_ROOT, 'skills', 'claude-observer', 'SKILL.md');
const MCP_SERVER_KEY = 'claude-observer';
const NOTICE_FILES = ['LICENSE', 'ASSET-NOTICES.md', 'LICENSES/antigravity-observer-MIT.txt'];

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

function installMcpConfigs() {
  const dirs = resolveClaudeDesktopDataDirs();
  const updated = [];
  for (const dir of dirs) {
    const cfgPath = path.join(dir, 'claude_desktop_config.json');
    let cfg = {};
    if (fs.existsSync(cfgPath)) {
      try {
        cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        if (!cfg || typeof cfg !== 'object') cfg = {};
      } catch {
        // Backup corrupt file before touching
        const bak = `${cfgPath}.bak.${Date.now()}`;
        fs.copyFileSync(cfgPath, bak);
        cfg = {};
      }
      // Keep a one-time clean backup if not already present
      const cleanBak = `${cfgPath}.claude-observer.bak`;
      if (!fs.existsSync(cleanBak)) {
        try { fs.copyFileSync(cfgPath, cleanBak); } catch {}
      }
    }
    if (!cfg.mcpServers || typeof cfg.mcpServers !== 'object') {
      cfg.mcpServers = {};
    }
    cfg.mcpServers[MCP_SERVER_KEY] = {
      command: process.execPath,
      args: [MCP_SERVER_PATH]
    };
    writeJsonAtomic(cfgPath, cfg);
    updated.push(cfgPath);
  }
  return updated;
}

function uninstallMcpConfigs() {
  const dirs = resolveClaudeDesktopDataDirs();
  const cleaned = [];
  for (const dir of dirs) {
    const cfgPath = path.join(dir, 'claude_desktop_config.json');
    if (!fs.existsSync(cfgPath)) continue;
    try {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (cfg && cfg.mcpServers && Object.prototype.hasOwnProperty.call(cfg.mcpServers, MCP_SERVER_KEY)) {
        delete cfg.mcpServers[MCP_SERVER_KEY];
        writeJsonAtomic(cfgPath, cfg);
        cleaned.push(cfgPath);
      }
    } catch {
      // ignore
    }
  }
  return cleaned;
}

function installSkill() {
  const claudeDir = resolveClaudeCodeDir();
  const dstDir = path.join(claudeDir, 'skills', 'claude-observer');
  const dstPath = path.join(dstDir, 'SKILL.md');
  fs.mkdirSync(dstDir, { recursive: true });
  fs.copyFileSync(SKILL_SRC_PATH, dstPath);
  return dstPath;
}

function uninstallSkill() {
  const claudeDir = resolveClaudeCodeDir();
  const dstDir = path.join(claudeDir, 'skills', 'claude-observer');
  const skill = path.join(dstDir, 'SKILL.md');
  if (!fs.existsSync(skill)) return '';
  fs.unlinkSync(skill);
  if (fs.readdirSync(dstDir).length === 0) fs.rmdirSync(dstDir);
  return skill;
}

function installLaunchers(pyInfo) {
  const stateDir = resolveObserverStateDir();
  fs.mkdirSync(stateDir, { recursive: true });

  writeJsonAtomic(path.join(stateDir, 'runtime.json'), {
    python: pyInfo.python,
    pythonw: pyInfo.pythonw,
    node: process.execPath,
    projectRoot: PROJECT_ROOT
  });
  return '';
}

function stopRunningInstances() {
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

  // Limit process cleanup to this installed widget. Other copies may serve a different profile.
  if (process.platform === 'win32') {
    const scripts = [WIDGET_SCRIPT_PATH];
    try {
      const runtime = JSON.parse(fs.readFileSync(path.join(resolveObserverStateDir(), 'runtime.json'), 'utf8'));
      if (typeof runtime.projectRoot === 'string' && path.isAbsolute(runtime.projectRoot)) {
        scripts.push(path.join(runtime.projectRoot, 'widget', 'claude_widget.py'));
      }
    } catch {}
    const ps = [
      "$paths = ConvertFrom-Json $env:CLAUDE_OBSERVER_STOP_PATHS",
      "$alternatives = ($paths | ForEach-Object { [regex]::Escape($_) }) -join '|'",
      "$pattern = '(?:^|\\s)\"?(?:' + $alternatives + ')\"?(?=\\s|$)'",
      "Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^pythonw?\\.exe$' -and $_.CommandLine -match $pattern } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
    ].join('; ');
    spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], {
      timeout: 5000, windowsHide: true,
      env: { ...process.env, CLAUDE_OBSERVER_STOP_PATHS: JSON.stringify([...new Set(scripts)]) }
    });
  }
}

function checkStatus() {
  const pyInfo = findPythonWithPySide6();
  const desktopDirs = resolveClaudeDesktopDataDirs();
  const mcpInstalledPaths = [];
  for (const dir of desktopDirs) {
    const fp = path.join(dir, 'claude_desktop_config.json');
    if (fs.existsSync(fp)) {
      try {
        const j = JSON.parse(fs.readFileSync(fp, 'utf8'));
        if (j?.mcpServers?.[MCP_SERVER_KEY]) mcpInstalledPaths.push(fp);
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
  if (st.pythonRuntime) {
    log('PASS', 'python_pyside6', `PySide6 ${st.pythonRuntime.pysideVersion} + QtWidgets / QJSEngine (${st.pythonRuntime.pythonw})`);
  } else {
    log('FAIL', 'python_pyside6', '未找到包含 PySide6 QtWidgets 和 QJSEngine 的 Python 环境');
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

    if (unauth.status === 401 && auth.status === 200 && daily.status === 200 && ui.status === 200) {
      log('PASS', 'http_server_security_and_api', `Loopback port=${port}, unauth=401, /api/status=200, /api/daily-tokens=200, /ui.html=200`);
    } else {
      log('FAIL', 'http_server_security_and_api', `unauth=${unauth.status}, auth=${auth.status}, daily=${daily.status}, ui=${ui.status}`);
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
    stopRunningInstances();
    console.log('[claude-observer] 已停止运行中的 Claude 娘挂件与本地观测服务。');
    return;
  }

  if (args.has('--uninstall')) {
    stopRunningInstances();
    const cleanedMcp = uninstallMcpConfigs();
    const removedSkill = uninstallSkill();
    const lnk = getStartupShortcutPath();
    let removedLnk = false;
    if (lnk && fs.existsSync(lnk)) {
      fs.unlinkSync(lnk);
      removedLnk = true;
    }
    console.log('[claude-observer] 卸载完成：');
    console.log('  - MCP 配置清理:', cleanedMcp.length ? cleanedMcp.join(', ') : '无条目需清理');
    console.log('  - Claude Code Skill:', removedSkill || '未安装');
    console.log('  - 开机自启快捷方式:', removedLnk ? '已移除' : '未配置');
    return;
  }

  // Default: Install MCP + Skill + Launchers (+ Autostart unless --no-autostart)
  const pyInfo = findPythonWithPySide6();
  if (!pyInfo) {
    console.error('[claude-observer] 错误：未找到已安装 PySide6 的 Python 环境，请先运行 pip install PySide6。');
    process.exit(1);
  }

  // Default: Zero-extra-startup mode (Claude Desktop MCP lifecycle automatically launches & stops widget!)
  // Remove legacy Windows Startup shortcut unless user explicitly asks for --with-autostart
  const enableAutostart = args.has('--with-autostart');
  if (!enableAutostart) {
    const oldLnk = getStartupShortcutPath();
    if (oldLnk && fs.existsSync(oldLnk)) {
      try { fs.unlinkSync(oldLnk); } catch {}
    }
  }

  const mcpPaths = args.has('--no-mcp') ? [] : installMcpConfigs();
  const skillPath = installSkill();
  const shortcut = installLaunchers(pyInfo, enableAutostart);

  console.log('[claude-observer] 安装完成（已配置为随 Claude Desktop 自动启停模式）：');
  console.log('  - Python 宿主:', `${pyInfo.pythonw} (PySide6 ${pyInfo.pysideVersion})`);
  console.log('  - Claude Desktop MCP + 自动托管:', mcpPaths.length ? mcpPaths.join(', ') : '未检测到或已跳过');
  console.log('  - Claude Code Skill:', skillPath);
  console.log('  - 独立开机自启项:', shortcut || '已关闭（随 Claude Desktop 启动自动拉起，退出自动回收）');

  if (args.has('--launch')) {
    stopRunningInstances();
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
  console.error('[claude-observer] Fatal:', err);
  process.exit(1);
});
