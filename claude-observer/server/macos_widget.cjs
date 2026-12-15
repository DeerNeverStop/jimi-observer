'use strict';

const os = require('node:os');
const net = require('node:net');
const fs = require('node:fs');
const {createHash} = require('node:crypto');
const path = require('node:path');

const windows = [['fiveHour', '5 小时'], ['weekly', '7 天']];

function observedWindows(quota, now) {
  const samples = new Map();
  for (const [key] of windows) {
    const remaining = quota?.[key + 'RemainingPct'];
    const time = quota?.[key + 'SampleAt'];
    const end = quota?.[key + 'ValidUntilMs'];
    if ([remaining, time, end].every(Number.isFinite) && remaining >= 0 && remaining <= 100 &&
        time > 0 && time <= now && now < end) samples.set(key, {remaining, time, end});
  }
  return samples;
}

// Desktop usage observations have no guaranteed reset timestamp. Like the Qt widget,
// require a new positive reading and an advanced window end from every depleted limiter.
function createClaudeSampler() {
  let context;
  let previousTurn;
  let recoverySince;
  const seen = new Map();
  const spent = new Map();

  function snapshot(status, now = Date.now()) {
    const active = status?.activeConv;
    const sessionId = active?.id || null;
    const reviewItem = status?.waitingAlerts?.[0];
    const review = Boolean(reviewItem);
    const quota = status?.quota;
    const source = quota?.sourcePath;
    const identity = sessionId && source ? JSON.stringify([sessionId,source]) : null;
    if (identity !== context) {
      context = identity;
      seen.clear();
      spent.clear();
      recoverySince = undefined;
    }
    const samples = observedWindows(quota, now);
    const quotaRemainingPercent = samples.size ? Math.min(...[...samples.values()].map(x => x.remaining)) : null;
    let announceRevival = false;
    if (identity) {
      const stale = [...samples].some(([key, row]) => {
        const prior = seen.get(key);
        return prior && (row.time < prior.time || (row.time === prior.time &&
          (row.remaining !== prior.remaining || row.end !== prior.end)));
      });
      if (stale) {
        recoverySince = undefined;
      } else {
        for (const [key, row] of samples) seen.set(key, row);
        if (quotaRemainingPercent === 0) {
          recoverySince = undefined;
          for (const [key, row] of samples) {
            if (row.remaining === 0 && (!review || spent.size)) spent.set(key, row);
          }
        } else if (spent.size) {
          const restored = [...spent].every(([key, zero]) => {
            const row = samples.get(key);
            return row && row.remaining > 0 && row.time > zero.time && row.end > zero.end;
          });
          if (!restored) {
            if (recoverySince !== undefined) spent.clear();
            recoverySince = undefined;
          } else {
            recoverySince ??= now;
            if (!review || now - recoverySince >= 8000) {
              announceRevival = !review && now - recoverySince < 8000;
              spent.clear();
              recoverySince = undefined;
            }
          }
        }
      }
    }

    const working = Boolean(active?.isThinking);
    const ended = active?.turnEndedAt;
    const announceCompletion = Boolean(sessionId && !working && !review && previousTurn?.working &&
      previousTurn.id === sessionId && Number.isFinite(ended) && ended > previousTurn.ended &&
      ended >= previousTurn.at - 1000 && ended <= now && now - previousTurn.at <= 12000);
    previousTurn = sessionId ? {id: sessionId, working, at: now, ended: ended || 0} : null;
    const state = review ? 'review' : working ? 'working' : announceCompletion ? 'done' : sessionId ? 'idle' : 'unknown';
    const contextPercent = Number.isFinite(active?.contextPct) ? active.contextPct : null;
    const model = active?.modelLabel || active?.modelId || null;
    const hour = new Date(now).getHours();
    const tired = hour < 6 || (contextPercent !== null && contextPercent >= 80);
    let pose = working ? 'think' : tired ? 'tired' : 'idle';
    if (announceCompletion) pose = 'proud';
    if (quotaRemainingPercent !== null && quotaRemainingPercent < 20) pose = quotaRemainingPercent === 0 ? 'dead' : 'dizzy';
    if (announceRevival) pose = 'revived';
    if (review) pose = 'strict';

    const summary = [];
    if (model) summary.push('模型 ' + model);
    if (contextPercent !== null) summary.push('上下文 ' + contextPercent + '%');
    if (Number.isFinite(active?.totalTokens)) summary.push('会话 Token ' + active.totalTokens.toLocaleString('zh-CN'));
    for (const [key, label] of windows) {
      const row = samples.get(key);
      summary.push(label + '额度 ' + (row ? '剩余 ' + row.remaining + '%' : '待采样'));
    }
    if (review) summary.push(reviewItem.label || '有请求待确认');
    return {state, sessionId, turnId: status?.watchedTurnId ?? null, model, contextPercent, quotaRemainingPercent, announceRevival, announceCompletion,
      review, project: reviewItem?.projectName || active?.projectName || 'Claude', pose, quotaText: summary.join('\n')};
  }
  return {snapshot, onVisibility(visible) { if (!visible) previousTurn = null; }};
}

function installedBridge() {
  const home = process.env.JIMI_OBSERVER_HOME || path.join(os.homedir(), 'Library', 'Application Support', 'JimiObserver');
  return path.join(home, 'mac-runtime', 'claude', 'companion.cjs');
}

// Claude Desktop can overlap two MCP connections during a reload. A loopback ownership
// socket carries no data and the kernel releases it even when the owner is killed.
function startMacWidget(engine, root, {startWidget, listenPort, retryMs = 10000, log = () => {}} = {}) {
  const identity = 'jimi-observer:claude:' + os.homedir() + ':' + (process.getuid?.() ?? '');
  const port = listenPort ?? (27000 + createHash('sha256').update(identity).digest().readUInt16BE(0) % 18000);
  const bridgeFile = installedBridge();
  let closed = false, lease, retry, presence, stopWidget;

  function release() {
    const stop = stopWidget;
    stopWidget = null;
    clearInterval(presence);
    const server = lease;
    lease = null;
    try { if (stop) stop(); } finally { if (server?.listening) server.close(); }
  }
  function retryLater() {
    release();
    if (!closed && !retry) {
      retry = setTimeout(() => { retry = null; elect(); }, retryMs);
      retry.unref();
    }
  }
  function elect() {
    if (closed) return;
    if (!startWidget && !fs.existsSync(bridgeFile)) {
      log('macOS companion is not installed');
      return;
    }
    const server = net.createServer(connection => connection.destroy());
    lease = server;
    server.once('error', err => {
      if (lease !== server) return;
      if (err.code !== 'EADDRINUSE') log('macOS ownership socket: ' + err.message);
      retryLater();
    });
    server.listen({host: '127.0.0.1', port, exclusive: true}, () => {
      if (closed || lease !== server) { server.close(); return; }
      try {
        const sampler = createClaudeSampler();
        const start = startWidget || require(bridgeFile).startWidget;
        stopWidget = start({role: 'claude', root,
          getSnapshot: () => sampler.snapshot(engine.getStatus({noBackfill: true, summaryOnly: true})),
          onVisibility: sampler.onVisibility,
          onExit: () => { if (lease === server) retryLater(); }
        });
        if (!startWidget) {
          presence = setInterval(() => { if (!fs.existsSync(bridgeFile)) release(); }, 5000);
          presence.unref();
        }
      } catch (err) {
        log('macOS companion: ' + err.message);
        retryLater();
      }
    });
  }
  elect();
  return () => { closed = true; clearTimeout(retry); release(); };
}

module.exports = {createClaudeSampler, installedBridge, startMacWidget};
