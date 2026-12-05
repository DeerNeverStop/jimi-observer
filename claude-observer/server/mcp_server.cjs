'use strict';

// Claude Observer MCP Server (JSON-RPC 2.0 over stdio + SEP-1865 MCP Apps + Auto-Managed Mascot Lifecycle)
// When registered in Claude Desktop's claude_desktop_config.json, Claude Desktop automatically launches
// this process on startup and terminates it on exit — giving users a zero-manual-launch native experience!
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { ClaudeTelemetryEngine, resolveClaudeDesktopDataDirs, resolveObserverStateDir } = require('./telemetry.cjs');

const { findPythonWithPySide6 } = require('./python_runtime.cjs');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const WIDGET_SCRIPT = path.join(PROJECT_ROOT, 'widget', 'claude_widget.py');
const MCP_APP_HTML_PATH = path.join(__dirname, 'mcp_app.html');
const LOGO_PNG_PATH = path.join(PROJECT_ROOT, 'assets', 'logo.png');
const STATE_DIR = resolveObserverStateDir();
const RUNTIME_JSON_PATH = path.join(STATE_DIR, 'runtime.json');
const MCP_LOG_PATH = path.join(STATE_DIR, 'mcp.log');
// setup.cjs --stop / --uninstall writes {at}; connections started before that stop relaunching the widget.
const WIDGET_STOP_PATH = path.join(STATE_DIR, 'widget_stop.json');

const SERVER_NAME = 'claude-observer';
const SERVER_VERSION = '1.1.0';
const SUPPORTED_PROTOCOL_VERSION = '2024-11-05';
const KNOWN_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const APP_URI = 'ui://claude-observer/app.html';
const APP_MIME = 'text/html;profile=mcp-app';

const ARGS = new Set(process.argv.slice(2));
const DISABLE_WIDGET = ARGS.has('--no-widget') || process.env.CLAUDE_OBSERVER_NO_WIDGET === '1';

let _engine = null;
function getEngine() {
  if (!_engine) _engine = new ClaudeTelemetryEngine();
  return _engine;
}
const HOST_PPID = Number(process.ppid) || 0;
const PROCESS_STARTED_AT = Date.now();
// Exit code of claude_widget.py when another widget already holds its single-instance mutex.
const WIDGET_EXIT_ALREADY_RUNNING = 3;
const WIDGET_RETRY_MS = Math.max(10, Number(process.env.CLAUDE_OBSERVER_WIDGET_RETRY_MS) || 3000);
const WIDGET_MAX_CRASHES = 5;
let managedWidgetChild = null;
let stopMacWidget = null;
let stopWindowsWidget = null;
let widgetLaunchAttempted = false;
let widgetProblem = '';
let cachedAppHtml = null;

function isPidAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function appendLog(line) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.appendFileSync(MCP_LOG_PATH, `[${new Date().toISOString()}] [pid=${process.pid}] ${line}\n`, 'utf8');
  } catch {
    // never write diagnostics to stdout!
  }
}

function resolvePythonwExe() {
  try {
    if (fs.existsSync(RUNTIME_JSON_PATH)) {
      const rt = JSON.parse(fs.readFileSync(RUNTIME_JSON_PATH, 'utf8'));
      if (rt && typeof rt.pythonw === 'string' && fs.existsSync(rt.pythonw)) {
        return rt.pythonw;
      }
    }
  } catch {
    // ignore
  }
  return findPythonWithPySide6()?.pythonw || '';
}

function widgetStopRequested() {
  try {
    return Number(JSON.parse(fs.readFileSync(WIDGET_STOP_PATH, 'utf8')).at) >= PROCESS_STARTED_AT;
  } catch {
    return false;
  }
}

function samePath(a, b) {
  const norm = (p) => {
    let r = path.resolve(p);
    try { r = fs.realpathSync(r); } catch {}
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  return norm(a) === norm(b);
}

// After setup.cjs --uninstall, or a reinstall from another folder, Claude Desktop no longer lists
// this script. A connection that is still open must not bring the widget back.
function registeredInClaudeDesktop() {
  let readable = 0;
  for (const dir of resolveClaudeDesktopDataDirs()) {
    let cfg;
    try {
      cfg = JSON.parse(fs.readFileSync(path.join(dir, 'claude_desktop_config.json'), 'utf8').replace(/^\uFEFF/, ''));
    } catch {
      continue;
    }
    readable++;
    const servers = cfg && cfg.mcpServers && typeof cfg.mcpServers === 'object' ? Object.values(cfg.mcpServers) : [];
    if (servers.some((e) => Array.isArray(e?.args) && typeof e.args[0] === 'string' && samePath(e.args[0], __filename))) return true;
  }
  return readable === 0;
}

function describeWidgetFailure(code, signal, stderrTail) {
  if (/PySide6/.test(stderrTail) && /Error/.test(stderrTail)) return '挂件启动失败：Python 环境里的 PySide6 无法导入';
  return `挂件意外退出（${signal ? '信号 ' + signal : '代码 ' + code}）`;
}

// Claude Desktop keeps several MCP connections (chat, agent mode, reloads) that each run this
// process. A named pipe works as a lease: one connection owns the widget, the others poll and
// take over when the owner disconnects. Windows releases the pipe even if the owner is killed.
// The owner restarts a crashed widget with backoff; the widget's own mutex still guarantees
// that at most one widget is shown.
function startWindowsWidget() {
  const leaseName = '\\\\.\\pipe\\jimi-claude-widget-' +
    crypto.createHash('sha256').update(os.homedir() + '\0' + STATE_DIR).digest('hex').slice(0, 24);
  let closed = false, lease = null, retry = null, crashes = 0, conflicts = 0;

  function release() {
    const server = lease;
    lease = null;
    if (server) server.close();
  }
  function later(ms) {
    if (closed || retry) return;
    retry = setTimeout(() => { retry = null; elect(); }, ms);
    retry.unref();
  }
  function elect() {
    if (closed) return;
    if (widgetStopRequested()) {
      appendLog('widget launch skipped: stopped by setup');
      release();
      return;
    }
    if (lease) { launch(); return; }
    const server = net.createServer((socket) => socket.destroy());
    server.once('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        later(WIDGET_RETRY_MS * 4);
        return;
      }
      // Without a usable pipe, fall back to the widget's own single-instance mutex.
      appendLog(`widget lease unavailable (${err.message}); launching without it`);
      if (!closed) launch();
    });
    server.listen(leaseName, () => {
      if (closed) { server.close(); return; }
      lease = server;
      launch();
    });
  }
  function launch() {
    if (!registeredInClaudeDesktop()) {
      appendLog('widget launch skipped: this copy is no longer registered in Claude Desktop');
      release();
      return;
    }
    if (!fs.existsSync(WIDGET_SCRIPT)) {
      appendLog(`widget script missing: ${WIDGET_SCRIPT}`);
      release();
      return;
    }
    const pythonw = resolvePythonwExe();
    if (!pythonw) {
      appendLog('pythonw with PySide6 not resolved; skipping auto-launch');
      widgetProblem = '未找到安装了 PySide6 的 Python，挂件无法启动';
      release();
      return;
    }
    const widgetArgs = [WIDGET_SCRIPT, '--managed-by-mcp', '--parent-pid', String(process.pid)];
    if (HOST_PPID > 0) widgetArgs.push('--claude-pid', String(HOST_PPID));
    const startedAt = Date.now();
    let child;
    try {
      // stderr is kept (last 1.5 KB) so an import error reaches mcp.log instead of vanishing.
      child = spawn(pythonw, widgetArgs, {
        cwd: os.tmpdir(),
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
        env: { ...process.env, CLAUDE_OBSERVER_NODE_EXE: process.execPath }
      });
    } catch (err) {
      appendLog(`spawn exception: ${err.message}`);
      afterExit(null, 'spawn', 0, '');
      return;
    }
    managedWidgetChild = child;
    appendLog(`spawned managed widget child pid=${child.pid} via ${pythonw}`);
    let stderrTail = '', done = false;
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderrTail = (stderrTail + chunk).slice(-1500); });
    child.stderr.on('error', () => {});
    const healthy = setTimeout(() => { if (managedWidgetChild === child) widgetProblem = ''; }, 15000);
    healthy.unref();
    const finish = (code, signal) => {
      if (done) return;
      done = true;
      clearTimeout(healthy);
      if (managedWidgetChild === child) managedWidgetChild = null;
      const tail = stderrTail.trim().replace(/\s*\r?\n\s*/g, ' | ');
      appendLog(`managed widget exited code=${code} sig=${signal}${tail ? ` stderr=${tail}` : ''}`);
      afterExit(code, signal, Date.now() - startedAt, stderrTail);
    };
    // 'close' also waits for stderr; the timer covers a grandchild that inherited the pipe.
    child.on('exit', (code, signal) => setTimeout(() => finish(code, signal), 500).unref());
    child.on('close', finish);
    child.on('error', (err) => {
      appendLog(`managed widget spawn error: ${err.message}`);
      finish(null, 'error');
    });
  }
  function afterExit(code, signal, ranMs, stderrTail) {
    if (closed) return;
    // 0: the widget left by itself because Claude Desktop is gone.
    if (code === 0 && !signal) return;
    // Checked now: setup.cjs --uninstall removes the stop file again right after killing the widget.
    if (widgetStopRequested()) {
      appendLog('widget stopped by setup; not restarting');
      release();
      return;
    }
    if (code === WIDGET_EXIT_ALREADY_RUNNING) {
      later(Math.min(WIDGET_RETRY_MS * 20, WIDGET_RETRY_MS * 2 ** Math.min(conflicts++, 5)));
      return;
    }
    conflicts = 0;
    crashes = ranMs >= WIDGET_RETRY_MS * 20 ? 1 : crashes + 1;
    widgetProblem = describeWidgetFailure(code, signal, stderrTail);
    if (crashes > WIDGET_MAX_CRASHES) {
      appendLog('managed widget keeps failing; no more restarts on this connection');
      return;
    }
    later(WIDGET_RETRY_MS * 2 ** (crashes - 1));
  }

  elect();
  return () => {
    closed = true;
    clearTimeout(retry);
    retry = null;
    release();
  };
}

function ensureManagedWidgetRunning() {
  if (DISABLE_WIDGET || widgetLaunchAttempted) return;
  widgetLaunchAttempted = true;
  if (process.platform === 'darwin') {
    const {startMacWidget} = require('./macos_widget.cjs');
    stopMacWidget = startMacWidget(getEngine(), PROJECT_ROOT, {log: appendLog});
    return;
  }
  if (process.platform === 'win32') stopWindowsWidget = startWindowsWidget();
}

function stopManagedWidget() {
  if (stopMacWidget) {
    stopMacWidget();
    stopMacWidget = null;
  }
  if (stopWindowsWidget) {
    stopWindowsWidget();
    stopWindowsWidget = null;
  }
  const child = managedWidgetChild;
  managedWidgetChild = null;
  if (child && child.pid) {
    appendLog(`stopping managed widget pid=${child.pid}`);
    try {
      // Ask local HTTP server to stop cleanly if owned
      const infoPath = path.join(STATE_DIR, 'server_info.json');
      if (fs.existsSync(infoPath)) {
        const info = JSON.parse(fs.readFileSync(infoPath, 'utf8'));
        if (info && info.port && info.token) {
          spawnSync(
            process.execPath,
            [
              '-e',
              `const http=require('http');const req=http.request({host:'127.0.0.1',port:${Number(info.port)},path:'/api/shutdown',method:'POST',headers:{'X-Observer-Token':${JSON.stringify(String(info.token))}}},()=>{});req.on('error',()=>{});req.end();`
            ],
            { timeout: 1500 }
          );
        }
      }
    } catch {
      // ignore
    }
    try {
      child.kill();
    } catch {
      // ignore
    }
  }
}

function buildMcpAppHtml() {
  if (cachedAppHtml !== null) return cachedAppHtml;
  let html = fs.readFileSync(MCP_APP_HTML_PATH, 'utf8');
  let logoUri = '';
  try {
    const b64 = fs.readFileSync(LOGO_PNG_PATH).toString('base64');
    logoUri = `data:image/png;base64,${b64}`;
  } catch {
    logoUri = '';
  }
  html = html.replace('__LOGO_DATA_URI__', logoUri);
  cachedAppHtml = html;
  return cachedAppHtml;
}

const TOOL_UI_META = {
  ui: { resourceUri: APP_URI },
  'ui/resourceUri': APP_URI
};

const TOOLS = [
  {
    name: 'claude_observer_status',
    title: 'Claude 娘实时观察台',
    description:
      '查看当前 Claude Desktop / Claude Code 的实时上下文窗口占用、缓存命中率、tok/s、今日 Token 消耗以及 5 小时 / 7 天（每周）套餐额度使用率，并在对话内渲染交互式观察卡片。',
    inputSchema: {
      type: 'object',
      properties: {
        convId: {
          type: 'string',
          description: '可选，指定要查询的会话 UUID；不传则返回当前最活跃的会话。'
        },
        includeRecent: {
          type: 'boolean',
          description: '可选，是否附带最近 8 个会话的摘要列表，默认为 true。'
        }
      },
      additionalProperties: false
    },
    _meta: TOOL_UI_META
  },
  {
    name: 'claude_observer_daily_tokens',
    title: 'Claude 每日 Token 热力图',
    description:
      '查询最近 N 天（默认 126 天，即 18 周热力图周期；最多 180 天）的每日 Token 消耗、缓存命中率、连续活跃天数与按模型分布统计。',
    inputSchema: {
      type: 'object',
      properties: {
        days: {
          type: 'integer',
          minimum: 1,
          maximum: 180,
          description: '要统计的最近天数（默认 126，常用 7 / 14 / 30 / 126，最多 180）。'
        }
      },
      additionalProperties: false
    },
    _meta: TOOL_UI_META
  },
  {
    name: 'claude_observer_context_breakdown',
    title: 'Claude 上下文占用拆解',
    description:
      '分析指定会话（或最新活跃会话）的上下文占用分桶（用户输入 / Claude 回复 / 深度思考 / 工具调用 / 工具返回）、高频工具统计与已修改文件列表。',
    inputSchema: {
      type: 'object',
      properties: {
        convId: {
          type: 'string',
          description: '可选，会话 UUID；不传则分析最新活跃会话。'
        }
      },
      additionalProperties: false
    },
    _meta: TOOL_UI_META
  },
  {
    name: 'claude_observer_smart_handoff',
    title: 'Smart Handoff 交接提示词',
    description:
      '将当前或指定 Claude 会话自动整理为结构化的「交接提示词（Smart Handoff）」，方便在上下文过高时开新对话无缝继续。',
    inputSchema: {
      type: 'object',
      properties: {
        convId: {
          type: 'string',
          description: '可选，会话 UUID；不传则整理最新活跃会话。'
        }
      },
      additionalProperties: false
    },
    _meta: TOOL_UI_META
  }
];

const RESOURCES = [
  {
    uri: APP_URI,
    name: 'Claude 娘观察台交互面板',
    description: '内嵌于 Claude Desktop 对话中的暖陶土风交互式上下文/额度/热力图观察台。',
    mimeType: APP_MIME,
    _meta: { ui: { prefersBorder: false } }
  }
];

function fmtTokens(n) {
  const v = Number(n) || 0;
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return String(Math.round(v));
}

function handleToolCall(name, args = {}) {
  const engine = getEngine();
  if (name === 'claude_observer_status') {
    const st = engine.getStatus({ force: true, convId: args.convId || '', noBackfill: true });
    const q = st.quota || {};
    const c = st.activeConv;
    const t = st.today || {};
    const lines = ['# Claude 娘实时状态报告', ''];
    if (q.available) {
      const fhStr = q.fiveHourRemainingPct !== null ? `剩余 ${q.fiveHourRemainingPct}%（已用 ${q.fiveHourUsedPct}%）` : '暂无采样';
      const wkStr = q.weeklyRemainingPct !== null ? `剩余 ${q.weeklyRemainingPct}%（已用 ${q.weeklyUsedPct}%）` : '暂无采样';
      lines.push(`- **5 小时额度**：${fhStr}`);
      lines.push(`- **7 天（每周）额度**：${wkStr}`);
    } else {
      lines.push('- **套餐额度**：尚未检测到 `plan-usage-history.json` 采样记录');
    }
    lines.push(
      `- **今日累计**：${fmtTokens(t.totalTokens)} tokens（缓存命中 ${t.cacheHitPct || 0}%，${t.conversations || 0} 个会话 / ${t.rounds || 0} 轮${t.topModel ? `，主力模型 ${t.topModel}` : ''}）`
    );
    if (widgetProblem) {
      lines.push(`- **桌面挂件**：${widgetProblem}。可在插件目录运行 \`node setup.cjs --doctor\` 检查，日志见 ${MCP_LOG_PATH}`);
    }

    if (c) {
      lines.push('');
      lines.push(`## 当前活跃会话：${c.title}`);
      lines.push(`- **项目**：${c.projectName} | **模型**：${c.modelLabel}${c.effort ? ` (${c.effort})` : ''}`);
      lines.push(
        `- **上下文占用**：${c.contextPct}%（${fmtTokens(c.contextTokens)} / ${fmtTokens(c.maxContextTokens)}）`
      );
      lines.push(
        `- **累计 Token**：${fmtTokens(c.totalTokens)}（缓存命中 ${c.cacheHitPct}%${c.tokPerSec ? `，速度 ~${c.tokPerSec} tok/s` : ''}${c.totalCostUSD > 0 ? `，参考费用 $${c.totalCostUSD.toFixed(2)}` : ''}）`
      );
      lines.push(`- **步数**：${c.rounds} 轮 / ${c.steps} 步 / ${c.toolCallCount} 次工具调用`);
      if (c.waitState) {
        lines.push(`- **待确认提醒**：【${c.waitState.projectName}】${c.waitState.label}`);
      }
    }

    if (args.includeRecent !== false && st.conversations.length > 1) {
      lines.push('');
      lines.push('## 最近会话概览');
      for (const item of st.conversations.slice(0, 8)) {
        lines.push(
          `- **${item.projectName}** · ${item.title.slice(0, 40)} — 上下文 ${item.contextPct}% · 累计 ${fmtTokens(item.totalTokens)} · ${item.modelShort}`
        );
      }
    }

    return {
      content: [{ type: 'text', text: lines.join('\n') }],
      structuredContent: {
        view: 'status',
        totalConversations: st.totalConversations,
        isThinking: st.isThinking,
        quota: st.quota,
        activeConv: st.activeConv,
        today: st.today,
        waitingAlerts: st.waitingAlerts
      }
    };
  }

  if (name === 'claude_observer_daily_tokens') {
    const days = Math.max(1, Math.min(180, Number(args.days) || 126));
    const d = engine.getDailyTokens({ days, force: false, noBackfill: true });
    const lines = [
      `# Claude 最近 ${days} 天 Token 统计`,
      '',
      `- **今日总计**：${fmtTokens(d.today.totalTokens)} tokens（缓存命中 ${d.today.cacheHitPct}%，${d.today.rounds} 轮 / ${d.today.steps} 步）`,
      `- **昨日总计**：${fmtTokens(d.yesterday.totalTokens)} tokens`,
      `- **连续活跃**：${d.streakDays} 天 | **历史累计**：${fmtTokens(d.allTime.totalTokens)} tokens（缓存命中 ${d.allTime.cacheHitPct}%）`,
      '',
      '| 日期 | 星期 | 总 Token | 缓存命中 | 轮次 | 主力模型 |',
      '| --- | --- | ---: | ---: | ---: | --- |'
    ];
    for (const day of [...d.days].reverse().slice(0, 30)) {
      if (day.totalTokens === 0 && !day.isToday && !day.isYesterday) continue;
      lines.push(
        `| ${day.date} | ${day.weekday} | ${fmtTokens(day.totalTokens)} | ${day.cacheHitPct}% | ${day.rounds} | ${day.topModel || '-'} |`
      );
    }
    return {
      content: [{ type: 'text', text: lines.join('\n') }],
      structuredContent: { view: 'daily', ...d }
    };
  }

  if (name === 'claude_observer_context_breakdown') {
    const bd = engine.getContextBreakdown(args.convId || '');
    if (!bd.ok) {
      return { isError: true, content: [{ type: 'text', text: bd.error || '查询失败' }] };
    }
    const c = bd.conversation;
    const lines = [
      `# 上下文占用深度拆解：${c.title}`,
      '',
      `- **项目**：${c.projectName} | **模型**：${c.modelLabel}`,
      `- **当前上下文**：${c.contextPct}%（${fmtTokens(c.contextTokens)} / ${fmtTokens(c.maxContextTokens)}）`,
      `- **最新一步 Token**：Input ${fmtTokens(bd.latestStep.inputTokens)} / Cache Read ${fmtTokens(bd.latestStep.cacheReadTokens)} / Cache Create ${fmtTokens(bd.latestStep.cacheCreationTokens)} / Output ${fmtTokens(bd.latestStep.outputTokens)}`,
      '',
      '## 构成占比估算'
    ];
    for (const cat of bd.categories) {
      lines.push(`- **${cat.label}**：${cat.pct}%（约 ${fmtTokens(cat.estTokens)} tokens）`);
    }
    if (bd.topTools.length > 0) {
      lines.push('');
      lines.push('## 高频工具调用');
      lines.push(bd.topTools.map((t) => `\`${t.name}\` ×${t.count}`).join(' · '));
    }
    if (bd.modifiedFiles.length > 0) {
      lines.push('');
      lines.push('## 已修改文件');
      bd.modifiedFiles.forEach((f) => lines.push(`- \`${f}\``));
    }
    return {
      content: [{ type: 'text', text: lines.join('\n') }],
      structuredContent: { view: 'breakdown', ...bd }
    };
  }

  if (name === 'claude_observer_smart_handoff') {
    const res = engine.buildHandoffSummary(args.convId || '');
    if (!res.ok) {
      return { isError: true, content: [{ type: 'text', text: res.error || '生成失败' }] };
    }
    return {
      content: [{ type: 'text', text: res.markdown }],
      structuredContent: { view: 'handoff', ...res }
    };
  }

  return { isError: true, content: [{ type: 'text', text: `Unknown tool: ${name}` }] };
}

function sendMessage(msg) {
  if (shuttingDown) return;
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function handleRpcMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;

  if (id === undefined || id === null) {
    return;
  }

  try {
    if (method === 'initialize') {
      const clientProto =
        params && typeof params.protocolVersion === 'string' ? params.protocolVersion : SUPPORTED_PROTOCOL_VERSION;
      appendLog(`initialize client=${params?.clientInfo?.name || 'unknown'} proto=${clientProto}`);
      ensureManagedWidgetRunning();
      sendMessage({
        jsonrpc: '2.0',
        id,
        result: {
          // Echo a version this server was built against; otherwise offer the newest one it knows.
          protocolVersion: KNOWN_PROTOCOL_VERSIONS.includes(clientProto) ? clientProto : KNOWN_PROTOCOL_VERSIONS[0],
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION }
        }
      });
      return;
    }

    if (method === 'ping') {
      sendMessage({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      sendMessage({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }

    if (method === 'resources/list') {
      sendMessage({ jsonrpc: '2.0', id, result: { resources: RESOURCES } });
      return;
    }

    if (method === 'resources/read') {
      const uri = params?.uri || '';
      if (uri === APP_URI) {
        sendMessage({
          jsonrpc: '2.0',
          id,
          result: {
            contents: [
              {
                uri: APP_URI,
                mimeType: APP_MIME,
                text: buildMcpAppHtml(),
                _meta: { ui: { prefersBorder: false } }
              }
            ]
          }
        });
        return;
      }
      sendMessage({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown resource: ${uri}` } });
      return;
    }

    if (method === 'tools/call') {
      const toolName = params?.name || '';
      const toolArgs = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      const result = handleToolCall(toolName, toolArgs);
      sendMessage({ jsonrpc: '2.0', id, result });
      return;
    }

    sendMessage({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` }
    });
  } catch (err) {
    sendMessage({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: err && err.message ? err.message : 'Internal error' }
    });
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let nl;
  while ((nl = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      handleRpcMessage(parsed);
    } catch {
      // ignore malformed input
    }
  }
});

let shuttingDown = false;
function gracefulShutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  appendLog(`shutdown triggered by ${reason}`);
  stopManagedWidget();
  if (_engine) _engine.dispose();
  // The client can close stdin immediately after sending a request. On macOS
  // and Linux stdout pipes are asynchronous; the embedded card can exceed the
  // pipe buffer. EOF must deliver every queued JSON-RPC response in full.
  process.stdin.destroy();
  if (!process.stdout.destroyed) process.stdout.end();
}

process.stdin.on('end', () => gracefulShutdown('stdin-eof'));
process.stdin.on('close', () => gracefulShutdown('stdin-close'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.stdout.on('error', () => gracefulShutdown('stdout-closed'));

if (HOST_PPID > 0) {
  const hostWatchdog = setInterval(() => {
    if (!isPidAlive(HOST_PPID)) {
      clearInterval(hostWatchdog);
      gracefulShutdown(`host-ppid-dead:${HOST_PPID}`);
    }
  }, 1500);
  if (typeof hostWatchdog.unref === 'function') hostWatchdog.unref();
}
