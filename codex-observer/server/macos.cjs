'use strict';

const {execFileSync} = require('node:child_process');
const {createHash} = require('node:crypto');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const {createQuotaRevivalTracker} = require('./quota-revival.js');

function companionHome() {
  return process.env.JIMI_OBSERVER_HOME || path.join(os.homedir(), 'Library', 'Application Support', 'JimiObserver');
}

function parentProcess(pid) {
  // comm excludes the chat text, environment and other process arguments.
  return execFileSync('/bin/ps', ['-ww', '-p', String(pid), '-o', 'ppid=', '-o', 'comm='],
    {encoding:'utf8', timeout:1000, stdio:['ignore','pipe','ignore']}).trim();
}

function bundleInfo(bundle) {
  const file = path.join(bundle,'Contents','Info.plist');
  return JSON.parse(execFileSync('/usr/bin/plutil',['-convert','json','-o','-',file],
    {encoding:'utf8',timeout:1000,stdio:['ignore','pipe','ignore']}));
}

function isDesktopHost(pid = process.ppid, read = parentProcess, info = bundleInfo) {
  const visited = new Set();
  while (pid > 1 && visited.size < 24 && !visited.has(pid)) {
    visited.add(pid);
    let row;
    try { row = /^\s*(\d+)\s+(.+?)\s*$/.exec(read(pid)); } catch { return false; }
    if (!row) return false;
    // The bundled CLI can also run from Terminal. Only the GUI executable
    // itself proves that this MCP process belongs to a desktop host.
    const app = /^(\/.*\.app)\/Contents\/MacOS\/([^/]+)$/i.exec(row[2]);
    if (app) {
      try {
        const metadata = info(app[1]);
        if (metadata.CFBundleExecutable === app[2]) {
          if (metadata.CFBundleIdentifier === 'com.openai.codex') return true;
          if (metadata.CFBundleIdentifier === 'com.openai.chat') return false;
        }
      } catch { /* The process or its bundle can disappear during an update. */ }
    }
    if (/(?:^|\/)(?:Terminal|iTerm2|zsh|bash|fish|tcsh|nu|pwsh|login)$/i.test(row[2])) return false;
    pid = Number(row[1]);
  }
  return false;
}

function quotaText(selected, now = Date.now()) {
  if (!selected) return 'Codex · 当前会话暂无用量采样。';
  const pct = value => Number.isFinite(value) ? value + '%' : '待采样';
  const lines = ['Codex · ' + (selected.model || '模型待采样'),
    '上下文 ' + pct(selected.context?.percent) + ' · 总 Token ' + (selected.usage?.total ?? '待采样')];
  const limits = (selected.limits || []).filter(w => Number.isFinite(w.usedPercent) && w.usedPercent >= 0 &&
    w.usedPercent <= 100 && Date.parse(w.resetsAt) > now);
  for (const w of limits) {
    const minutes = w.windowMinutes;
    const duration = minutes === 10080 ? '7 天' : minutes > 0 && minutes % 60 === 0 ? minutes / 60 + ' 小时' : minutes > 0 ? minutes + ' 分钟' : '额度';
    const label = w.name && w.name !== 'Codex' ? w.name + ' ' + duration : duration;
    lines.push(label + '剩余 ' + pct(100 - w.usedPercent) + ' · ' + new Date(w.resetsAt).toLocaleString() + ' 重置');
  }
  if (!limits.length) lines.push('额度待采样');
  return lines.join('\n');
}

function startMacWidget(telemetry, createSampler, {
  desktop = isDesktopHost,
  launch = options => require(path.join(companionHome(), 'mac-runtime', 'codex', 'companion.cjs')).startWidget(options),
  address, retryDelay = 5000
} = {}) {
  if (!desktop()) return () => {};
  // A loopback listener has kernel-controlled lifetime, including SIGKILL.
  // Nothing is served over the socket. Every chat in one login competes for
  // the same address, independently of which project or chat was opened.
  const key = createHash('sha256').update('jimi-codex-widget:' + os.homedir()).digest().readUInt32BE();
  const listen = address || {host:'127.0.0.1', port:25000 + key % 16000, exclusive:true};
  let stopped = false, owner, stopView, timer;

  function release() {
    clearTimeout(timer);
    const view = stopView;
    stopView = undefined;
    const lock = owner;
    owner = undefined;
    try { view?.(); } finally { if (lock?.listening) lock.close(); }
  }

  function retry(lock) {
    if (owner !== lock) return;
    release();
    if (!stopped) {
      timer = setTimeout(elect, retryDelay);
      timer.unref();
    }
  }

  function elect() {
    if (stopped) return;
    const lock = net.createServer(socket => socket.destroy());
    owner = lock;
    lock.once('error', () => retry(lock));
    lock.listen(listen, () => {
      if (stopped || owner !== lock) { lock.close(); return; }
      const observeQuota = createQuotaRevivalTracker();
      let sample = createSampler(observeQuota), generation = 0;
      try {
        const stop = launch({role:'codex', root:path.resolve(__dirname,'..'),
          getSnapshot:async () => {
            const epoch = generation;
            const selected = (await telemetry.snapshot({recent:true})).selected;
            if (epoch !== generation || owner !== lock) return {};
            return {...sample(selected), quotaText:quotaText(selected)};
          },
          onVisibility:visible => { if (!visible) { generation++; sample = createSampler(observeQuota); } },
          onExit:() => retry(lock)
        });
        if (owner === lock) stopView = stop;
        else stop?.();
      } catch { retry(lock); }
    });
  }
  elect();
  return () => { stopped = true; release(); };
}

module.exports = {companionHome, isDesktopHost, quotaText, startMacWidget};
