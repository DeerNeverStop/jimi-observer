'use strict';

const os = require('node:os');
const { createInterface } = require('node:readline');
try { process.chdir(os.tmpdir()); } catch {}
const { createTelemetry } = require('./telemetry.cjs');
const { openSharedOverview } = require('./overview.cjs');
const { ensureWidgetDaemon } = require('./widget.cjs');
const manifest = require('../.codex-plugin/plugin.json');

const statusSchema = {
  type: 'object', additionalProperties: false,
  properties: { sessionId: { type: 'string', minLength: 1, maxLength: 128, description: '可选，指定本机会话 ID。' } }
};
const tools = [
  { name: 'get_status', description: '读取当前 Codex 聊天的上下文、累计 Token 和最近上报的额度。可指定其他本机会话 ID。', inputSchema: statusSchema },
  { name: 'open_dashboard', description: '打开本机观察面板的 Codex 页。单独安装时直接返回当前聊天的用量摘要。', inputSchema: { type: 'object', additionalProperties: false, properties: {} } }
].map(tool => ({ ...tool, annotations: { readOnlyHint: true, openWorldHint: false } }));
const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const telemetry = createTelemetry();
let widgetEnsured = false, closing = false;

function reply(id, body) {
  if (!closing) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...body }) + '\n');
}

async function receive(line) {
  let msg;
  try { msg = JSON.parse(line); }
  catch { return reply(null, {error: {code: -32700, message: 'Parse error'}}); }
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return reply(msg?.id ?? null, {error: {code: -32600, message: 'Invalid request'}});
  }
  if (msg.id === undefined) return; // Notifications do not receive responses.
  const result = value => reply(msg.id, {result: value});
  const fail = (code, message) => reply(msg.id, {error: {code, message}});
  try {
    switch (msg.method) {
      case 'initialize': {
        const requested = msg.params?.protocolVersion;
        result({
          protocolVersion: versions.includes(requested) ? requested : versions[0],
          capabilities: {tools: {}},
          serverInfo: {name: manifest.name, version: manifest.version}
        });
        if (!widgetEnsured) {
          widgetEnsured = true;
          ensureWidgetDaemon();
        }
        return;
      }
      case 'ping': return result({});
      case 'tools/list': return result({ tools });
      case 'tools/call': {
        const {name, arguments: args = {}} = msg.params || {};
        const caller = msg.params?._meta?.threadId;
        const threadId = typeof caller === 'string' && caller.length > 0 && caller.length <= 128 ? caller : undefined;
        if (!args || Array.isArray(args) || typeof args !== 'object') return fail(-32602, 'Invalid arguments');
        if (name === 'get_status') {
          if (Object.keys(args).some(key => key !== 'sessionId') ||
              ('sessionId' in args && (typeof args.sessionId !== 'string' || !args.sessionId.length || args.sessionId.length > 128))) return fail(-32602, 'Invalid sessionId');
          const {selection, selected} = await telemetry.snapshot({sessionId: args.sessionId, threadId});
          return result({content: [{type: 'text', text: JSON.stringify({selection, selected})}]});
        }
        if (name === 'open_dashboard' && !Object.keys(args).length) {
          if (await openSharedOverview(threadId)) return result({content: [{type: 'text', text: '已打开本机观察面板。'}]});
          const {selected} = await telemetry.snapshot(threadId ? {threadId} : {recent: true});
          const sampled = value => Number.isFinite(value) ? value + '%' : '暂无采样';
          const text = selected ? [
            '模型 ' + (selected.model || '暂无采样'),
            '累计 Token ' + (selected.usage?.total ?? '暂无采样'),
            '上下文 ' + sampled(selected.context?.percent),
            '剩余额度 ' + sampled(selected.quotaRemainingPercent),
          ].join(' · ') : '当前聊天暂无用量采样。';
          return result({content: [{type: 'text', text}]});
        }
        return fail(-32602, 'Unknown tool or invalid arguments');
      }
      default: return fail(-32601, 'Method not found');
    }
  } catch {
    return result({isError: true, content: [{type: 'text', text: '观察台暂时无法读取本机状态。'}]});
  }
}

async function close() {
  if (closing) return;
  closing = true;
}

const input = createInterface({input: process.stdin, crlfDelay: Infinity});
input.on('line', line => { if (line.trim()) void receive(line); });
input.once('close', close);
process.stdout.on('error', () => { input.close(); process.stdin.destroy(); });
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
  input.close();
  process.stdin.destroy();
});
