'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const hosts = ['gemini', 'claude', 'codex'];
const base = process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support') :
  process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const home = path.resolve(process.env.JIMI_OBSERVER_HOME || path.join(base, 'JimiObserver'));
const num = value => Number.isFinite(value) && value >= 0 ? value : null;
const pct = value => num(value) !== null && value <= 100 ? value : null;
const clean = value => typeof value === 'string' ? value.trim().slice(0, 120) || null : null;
function date(value) {
  if (!value) return null;
  const d = new Date(value);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}
function project(host, raw, now = Date.now()) {
  const info = { host, model: null, activity: 'unknown', updated: null, total: null, context: null, used: null, capacity: null, limits: [] };
  function limit(label, remaining, reset) {
    const end = date(reset);
    const value = pct(remaining);
    if (value === null || (end && Date.parse(end) <= now)) return;
    info.limits.push({ label, remaining: value, reset: end });
  }
  if (host === 'codex') {
    const c = raw?.selected;
    if (!c) return info;
    Object.assign(info, { model: clean(c.model), activity: ['idle','working'].includes(c.status) ? c.status : 'unknown',
      updated: date(c.updatedAt), total: num(c.usage?.total), context: pct(c.context?.percent),
      used: num(c.context?.used), capacity: num(c.context?.window) });
    for (const b of c.limits || []) {
      if (!date(b.resetsAt) || (b.sampledAt && Date.parse(b.sampledAt) > now)) continue;
      const minutes = num(b.windowMinutes);
      const label = minutes === 10080 ? '每周' : minutes && minutes % 60 === 0 ? (minutes / 60) + ' 小时' : minutes ? minutes + ' 分钟' : clean(b.name) || '额度窗口';
      limit(label, pct(b.usedPercent) === null ? null : 100 - b.usedPercent, b.resetsAt);
    }
  } else if (host === 'claude') {
    const c = raw?.activeConv;
    if (c) Object.assign(info, { model: clean(c.modelLabel), activity: c.waitState ? 'waiting' : c.isThinking ? 'working' : 'idle',
      updated: date(c.lastActivityAt), total: num(c.totalTokens), context: pct(c.contextPct),
      used: num(c.contextTokens), capacity: num(c.maxContextTokens) });
    const q = raw?.quota;
    if (q) {
      for (const [prefix, label] of [['fiveHour','5 小时'],['weekly','每周']]) {
        if (q[prefix + 'ValidUntilMs'] && q[prefix + 'ValidUntilMs'] <= now) continue;
        limit(label, q[prefix + 'RemainingPct'], q[prefix + 'ResetEstMs']);
      }
    }
  }
  return info;
}

function read(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; }
}
async function localStatus(info, route, header) {
  if (!info || !Number.isInteger(+info.port) || +info.port < 1 || +info.port > 65535) return null;
  if (!['127.0.0.1','localhost','::1'].includes(info.host || '127.0.0.1')) return null;
  try {
    const addr = info.host === '::1' ? '[::1]' : '127.0.0.1';
    const res = await fetch('http://' + addr + ':' + info.port + route, {headers: info.token ? {[header]: info.token} : {},
      signal: AbortSignal.timeout(1600), redirect: 'error' });
    if (!res.ok) return null;
    const data = await res.json();
    return data?.ok ? data : null;
  } catch { return null; }
}
function engine(host) {
  const installed = path.join(__dirname, 'engines', host + '.cjs');
  if (fs.existsSync(installed)) return require(installed);
  const bundled = path.join(__dirname, host, 'server', 'telemetry.cjs');
  return require(fs.existsSync(bundled) ? bundled : path.join(__dirname, '..', host + '-observer', 'server', 'telemetry.cjs'));
}
function createProviders() {
  let codex, claude;
  async function snapshot(host, thread) {
    let raw;
    if (host === 'codex') {
      codex ||= engine('codex').createTelemetry({home: process.env.CODEX_HOME || path.join(os.homedir(), '.codex')});
      raw = codex.snapshot({summaryOnly:true, ...(thread ? {threadId:thread} : {recent:true})});
    } else if (host === 'claude') {
      const lib = engine('claude');
      raw = await localStatus(read(path.join(lib.resolveObserverStateDir(), 'server_info.json')), '/api/status?summary=1', 'X-Observer-Token');
      if (!raw) {
        claude ||= new lib.ClaudeTelemetryEngine({readOnly:true});
        raw = claude.getStatus({noBackfill:true, summaryOnly:true});
      }
    } else if (host !== 'gemini') {
      throw new Error('未知宿主');
    }
    return project(host, raw);
  }
  return {snapshot, close() { claude?.dispose(); }};
}
module.exports = {hosts, home, project, createProviders};
