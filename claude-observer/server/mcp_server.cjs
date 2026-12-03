'use strict';

// Claude Observer MCP Server (JSON-RPC 2.0 over stdio + SEP-1865 MCP Apps + Auto-Managed Mascot Lifecycle)
// When registered in Claude Desktop's claude_desktop_config.json, Claude Desktop automatically launches
// this process on startup and terminates it on exit — giving users a zero-manual-launch native experience!
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { ClaudeTelemetryEngine, resolveObserverStateDir } = require('./telemetry.cjs');

const { findPythonWithPySide6 } = require('./python_runtime.cjs');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const WIDGET_SCRIPT = path.join(PROJECT_ROOT, 'widget', 'claude_widget.py');
const MCP_APP_HTML_PATH = path.join(__dirname, 'mcp_app.html');
const LOGO_PNG_PATH = path.join(PROJECT_ROOT, 'assets', 'logo.png');
const STATE_DIR = resolveObserverStateDir();
const RUNTIME_JSON_PATH = path.join(STATE_DIR, 'runtime.json');
const MCP_LOG_PATH = path.join(STATE_DIR, 'mcp.log');

const SERVER_NAME = 'claude-observer';
const SERVER_VERSION = '1.1.0';
const SUPPORTED_PROTOCOL_VERSION = '2024-11-05';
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
let managedWidgetChild = null;
let stopMacWidget = null;
let widgetLaunchAttempted = false;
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

function ensureManagedWidgetRunning() {
  if (DISABLE_WIDGET || widgetLaunchAttempted) return;
  widgetLaunchAttempted = true;
  if (process.platform === 'darwin') {
    const {startMacWidget} = require('./macos_widget.cjs');
    stopMacWidget = startMacWidget(getEngine(), PROJECT_ROOT, {log: appendLog});
    return;
  }
  if (process.platform !== 'win32') return;
  if (!fs.existsSync(WIDGET_SCRIPT)) {
    appendLog(`widget script missing: ${WIDGET_SCRIPT}`);
    return;
  }
  const pythonw = resolvePythonwExe();
  if (!pythonw) {
    appendLog('pythonw with PySide6 not resolved; skipping auto-launch');
    return;
  }
  try {
    const widgetArgs = [WIDGET_SCRIPT, '--managed-by-mcp', '--parent-pid', String(process.pid)];
    if (HOST_PPID > 0) {
      widgetArgs.push('--claude-pid', String(HOST_PPID));
    }
    const child = spawn(
      pythonw,
      widgetArgs,
      {
        cwd: require('node:os').tmpdir(),
        stdio: 'ignore',
        windowsHide: true,
        env: {
          ...process.env,
          CLAUDE_OBSERVER_NODE_EXE: process.execPath
        }
      }
    );
    managedWidgetChild = child;
    appendLog(`spawned managed widget child pid=${child.pid} via ${pythonw}`);
    child.on('exit', (code, sig) => {
      appendLog(`managed widget exited code=${code} sig=${sig}`);
      if (managedWidgetChild === child) managedWidgetChild = null;
    });
    child.on('error', (err) => {
      appendLog(`managed widget spawn error: ${err.message}`);
      if (managedWidgetChild === child) managedWidgetChild = null;
    });
  } catch (err) {
    appendLog(`spawn exception: ${err.message}`);
  }
}

function stopManagedWidget() {
  if (stopMacWidget) {
    stopMacWidget();
    stopMacWidget = null;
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
      '查询最近 N 天（默认 14 天，最多 126 天 / 18 周热力图周期）的每日 Token 消耗、缓存命中率、连续活跃天数与按模型分布统计。',
    inputSchema: {
      type: 'object',
      properties: {
        days: {
          type: 'integer',
          minimum: 1,
          maximum: 180,
          description: '要统计的最近天数（默认 14，支持 7 / 14 / 30 / 126）。'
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
          protocolVersion: clientProto,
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
