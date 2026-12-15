'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CHUNK = 64 * 1024;
const MAX_RECORD = 1024 * 1024;
const TAIL_BYTES = 4 * 1024 * 1024;
const MODEL_SCAN_BYTES = 64 * 1024 * 1024;
const RECENT_COUNT = 30;
const HOT_COUNT = 48;
const HOLD_MS = 12_000;
const STALE_MS = 10 * 60_000;
const UUID_PART = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const ROLLOUT = new RegExp('^rollout-.*?(' + UUID_PART + ')(?:_(' + UUID_PART + '))*\\.jsonl$', 'i');
let quotaSeq = 0;

function number(value) {
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function percent(value) {
  // Usage can overshoot a limit by the last request; it still means exhausted.
  return Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : null;
}

function timestamp(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function usage(value) {
  return {
    input: number(value?.input_tokens),
    cached: number(value?.cached_input_tokens),
    output: number(value?.output_tokens),
    reasoning: number(value?.reasoning_output_tokens),
    total: number(value?.total_tokens),
  };
}

function openRead(file, fn) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    return fn(fd);
  } catch (error) {
    // An archived, rotated, or temporarily inaccessible rollout can disappear mid-poll.
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EBUSY'].includes(error.code)) return null;
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function readAt(fd, position, size) {
  const buffer = Buffer.allocUnsafe(size);
  const length = fs.readSync(fd, buffer, 0, size, position);
  return buffer.subarray(0, length);
}

function firstMeta(fd, id) {
  const pieces = [];
  for (let offset = 0; offset < MAX_RECORD; offset += CHUNK) {
    const part = readAt(fd, offset, CHUNK);
    const newline = part.indexOf(10);
    pieces.push(newline < 0 ? part : part.subarray(0, newline));
    if (newline >= 0) {
      try {
        const record = JSON.parse(Buffer.concat(pieces).toString('utf8').replace(/^\uFEFF/, ''));
        const meta = record.payload;
        if (record.type === 'session_meta' && meta?.id?.toLowerCase() === id) {
          return {
            child: meta.thread_source === 'subagent' || !!meta.source?.subagent || !!meta.parent_thread_id,
            startOrdinal: number(meta.subagent_history_start_ordinal),
          };
        }
      } catch { /* Invalid/incomplete header. The ID can still be selected explicitly. */ }
      break;
    }
    if (part.length < CHUNK) break;
  }
  return null;
}

function rolloutEntry(file, name) {
  const match = ROLLOUT.exec(name);
  if (!match) return null;
  try {
    return { id: match[1].toLowerCase(), segmentId: match[2]?.toLowerCase() || null, file, stat: fs.statSync(file) };
  } catch { return null; /* The client may be moving this thread to archived_sessions. */ }
}

function scanAll(root, known) {
  known.clear();
  (function visit(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile()) {
        const item = rolloutEntry(file, entry.name);
        if (item) known.set(file, item);
      }
    }
  })(root);
}

// Between full scans, list only the folders that receive new chats (today's
// date in local time and UTC, plus yesterday's) and re-stat the rollouts that
// were written most recently. A long history then costs nothing per poll.
function scanRecent(root, known, hot, now) {
  const two = value => String(value).padStart(2, '0');
  const dirs = new Set(hot.map(item => path.dirname(item.file)));
  for (const offset of [0, -86_400_000]) {
    const d = new Date(now + offset);
    dirs.add(path.join(root, String(d.getFullYear()), two(d.getMonth() + 1), two(d.getDate())));
    dirs.add(path.join(root, String(d.getUTCFullYear()), two(d.getUTCMonth() + 1), two(d.getUTCDate())));
  }
  for (const dir of dirs) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (!entry.isFile() || known.has(file)) continue;
      const item = rolloutEntry(file, entry.name);
      if (item) known.set(file, item);
    }
  }
  for (const item of hot) {
    if (known.get(item.file) !== item) continue;
    try { item.stat = fs.statSync(item.file); } catch { known.delete(item.file); }
  }
}

function ordered(known) {
  const list = [...known.values()].sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs ||
    (b.segmentId ? 1 : 0) - (a.segmentId ? 1 : 0) || b.file.localeCompare(a.file));
  const seen = new Set();
  return { list, entries: list.filter(item => !seen.has(item.id) && seen.add(item.id)) };
}

function emptyState() {
  return {
    model: null, status: 'unknown', turnId: null, turnStartedAt: null, turnOutcome: null, turnOutcomeAt: null,
    usage: usage(null), perThreadUsage: false, used: null, window: null, quota: null, sampledAt: null,
    cursor: 0, ino: null, mtimeMs: null, anchor: Buffer.alloc(0),
    pieces: [], length: 0, discard: false,
  };
}

function quotaWindows(info, at) {
  const name = info.limit_name || info.limit_id;
  return [info.primary, info.secondary].filter(Boolean).map(window => ({
    name: typeof name === 'string' ? name.slice(0, 100) : 'Codex',
    ...(typeof info.limit_id === 'string' && info.limit_id ? {limitId: info.limit_id.slice(0, 100)} : {}),
    windowMinutes: number(window.window_minutes),
    usedPercent: percent(window.used_percent),
    resetsAt: number(window.resets_at) === null ? null : timestamp(window.resets_at * 1000),
    sampledAt: at,
  }));
}

// Rate limits belong to the account, not to the chat that happened to report them.
function quotaSample(info, at) {
  const credits = info.credits && typeof info.credits === 'object' ? info.credits : null;
  const raw = credits?.balance;
  const balance = typeof raw === 'number' || (typeof raw === 'string' && raw.trim()) ? Number(raw) : NaN;
  const reached = info.rate_limit_reached_type;
  const time = Date.parse(at);
  return {
    at: Number.isFinite(time) ? time : -Infinity, seq: ++quotaSeq, limits: quotaWindows(info, at),
    reached: typeof reached === 'string' && reached ? reached.slice(0, 100) : null,
    credits: credits && { unlimited: credits.unlimited === true, available: credits.has_credits === true,
      balance: Number.isFinite(balance) ? balance : null },
  };
}

function creditsUsable(credits) {
  return !!credits && (credits.unlimited || (credits.available && (credits.balance === null || credits.balance > 0)));
}

function remainingQuota(sample, now) {
  let remaining = null, live = false;
  for (const {usedPercent, resetsAt} of sample?.limits || []) {
    if (!(Date.parse(resetsAt) > now)) continue;
    live = true;
    if (usedPercent !== null) remaining = Math.min(remaining ?? 100, 100 - usedPercent);
  }
  // A reached limit blocks requests until its window resets, unless credits pay for them.
  return live && sample.reached && !creditsUsable(sample.credits) ? 0 : remaining;
}

function acceptRecord(state, raw, entry) {
  // The JSONL envelope puts its type before payload. Skip tool output and message
  // bodies before decoding them, even if they contain an example telemetry record.
  const prefix = raw.subarray(0, 512).toString('utf8');
  if (!/"type"\s*:\s*"(turn_context|event_msg|token_usage_record|compacted)"/.test(prefix)) return;
  let record;
  try { record = JSON.parse(raw.toString('utf8')); } catch { return; }
  const p = record.payload;
  if (!p || (entry.meta?.startOrdinal != null && record.ordinal < entry.meta.startOrdinal)) return;
  const at = timestamp(record.timestamp);
  if (record.type === 'turn_context') {
    if (typeof p.model === 'string') state.model = p.model.slice(0, 128);
    return;
  }
  if (record.type === 'compacted') {
    state.used = null;
    return;
  }
  if (record.type === 'token_usage_record') {
    if (p.thread_id && p.thread_id !== entry.id) return;
    if (p.thread_token_usage) {
      state.usage = usage(p.thread_token_usage);
      state.perThreadUsage = true;
    }
    if (p.usage) state.used = number(p.usage.total_tokens);
    if (p.usage || p.thread_token_usage) state.sampledAt = at;
    return;
  }
  if (record.type !== 'event_msg') return;
  switch (p.type) {
    case 'token_count': {
      if (p.rate_limits && typeof p.rate_limits === 'object') state.quota = quotaSample(p.rate_limits, at);
      if (!p.info) break;
      if (p.info.total_token_usage && !state.perThreadUsage) state.usage = usage(p.info.total_token_usage);
      if (p.info.last_token_usage) state.used = number(p.info.last_token_usage.total_tokens);
      if (number(p.info.model_context_window) !== null) state.window = p.info.model_context_window;
      if (p.info.last_token_usage || p.info.total_token_usage) state.sampledAt = at;
      break;
    }
    case 'task_started':
    case 'turn_started':
      state.status = 'working';
      state.turnId = p.turn_id;
      state.turnStartedAt = at;
      state.turnOutcome = null;
      state.turnOutcomeAt = null;
      if (number(p.model_context_window) !== null) {
        if (state.window !== p.model_context_window) state.used = null;
        state.window = p.model_context_window;
      }
      break;
    case 'task_complete':
    case 'turn_complete':
    case 'turn_aborted':
      if (!state.turnId || !p.turn_id || p.turn_id === state.turnId) {
        state.status = 'idle';
        state.turnOutcome = p.type === 'turn_aborted' ? 'aborted' : 'completed';
        state.turnOutcomeAt = at;
      }
      break;
    case 'context_compacted':
      state.used = null;
      break;
    case 'thread_settings_applied':
      if (typeof p.thread_settings?.model === 'string') state.model = p.thread_settings.model.slice(0, 128);
      break;
  }
}

function consume(state, chunk, entry) {
  let start = 0;
  while (start < chunk.length) {
    const newline = chunk.indexOf(10, start);
    const end = newline < 0 ? chunk.length : newline;
    const piece = chunk.subarray(start, end);
    if (state.length + piece.length > MAX_RECORD) {
      state.pieces = [];
      state.discard = true;
    }
    if (!state.discard) {
      if (newline >= 0 && !state.length) {
        acceptRecord(state, piece, entry);
      } else {
        state.pieces.push(piece);
        state.length += piece.length;
        if (newline >= 0) acceptRecord(state, Buffer.concat(state.pieces, state.length), entry);
      }
    }
    if (newline < 0) return;
    state.length = 0;
    state.pieces = [];
    state.discard = false;
    start = newline + 1;
  }
}

function readLine(fd, start, end) {
  const pieces = [];
  for (let at = start, length = 0; at < end && length <= MAX_RECORD; ) {
    const part = readAt(fd, at, Math.min(CHUNK, end - at));
    if (!part.length) break;
    const newline = part.indexOf(10);
    pieces.push(newline < 0 ? part : part.subarray(0, newline));
    if (newline >= 0) return Buffer.concat(pieces);
    at += part.length;
    length += part.length;
  }
  return null;
}

// A huge rollout's tail can miss its last turn_context. Search backwards for
// one, accepting only a record whose envelope declares that type.
function earlierModel(fd, end, size, entry) {
  const needle = Buffer.from('"turn_context"');
  const stop = Math.max(0, end - MODEL_SCAN_BYTES);
  for (let hi = end; hi > stop; ) {
    const lo = Math.max(stop, hi - 16 * CHUNK);
    // Overlap blocks so a record start or type field on a block edge is still seen.
    const offset = Math.max(0, lo - 512);
    const block = readAt(fd, offset, Math.min(size, hi + needle.length) - offset);
    for (let i = block.lastIndexOf(needle); i >= 0; i = i > 0 ? block.lastIndexOf(needle, i - 1) : -1) {
      const newline = block.lastIndexOf(10, i);
      if (newline < 0 && offset > 0) continue;
      const start = newline + 1;
      if (i - start > 512 || offset + start >= end) continue;
      const line = readLine(fd, offset + start, size);
      if (!line) continue;
      const probe = emptyState();
      acceptRecord(probe, line, entry);
      if (probe.model) return probe.model;
    }
    hi = lo;
  }
  return null;
}

function readSelected(entry, previous) {
  return openRead(entry.file, fd => {
    const stat = fs.fstatSync(fd);
    let state = previous || emptyState();
    if (state.ino === stat.ino && state.mtimeMs === stat.mtimeMs && state.cursor === stat.size) return state;
    // Check bytes preceding the cursor as well as the inode. Windows editors can
    // truncate and regrow the same file between polls.
    if (state.ino !== stat.ino || stat.size < state.cursor ||
        !readAt(fd, state.cursor - state.anchor.length, state.anchor.length).equals(state.anchor) ||
        (state.cursor === stat.size && state.mtimeMs !== stat.mtimeMs)) state = emptyState();
    let skipped = 0;
    if (stat.size - state.cursor > TAIL_BYTES) {
      // Telemetry records carry cumulative totals. Never invent deltas across an omitted range.
      state = emptyState();
      state.cursor = skipped = stat.size - TAIL_BYTES;
      state.discard = readAt(fd, state.cursor - 1, 1)[0] !== 10;
    }
    while (state.cursor < stat.size) {
      const chunk = readAt(fd, state.cursor, Math.min(stat.size - state.cursor, CHUNK));
      if (!chunk.length) break;
      consume(state, chunk, entry);
      state.cursor += chunk.length;
    }
    if (skipped && state.model === null) state.model = earlierModel(fd, skipped, stat.size, entry);
    const anchorSize = Math.min(128, state.cursor);
    state.anchor = readAt(fd, state.cursor - anchorSize, anchorSize);
    state.ino = stat.ino;
    state.mtimeMs = stat.mtimeMs;
    return state;
  });
}

function createTelemetry(options = {}) {
  const root = path.join(options.home || process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions');
  const refreshMs = options.refreshMs ?? 3000;
  // Old rollouts only change when an old chat is resumed; the hot list catches
  // the usual case at once and a periodic full scan catches the rest.
  const fullScanMs = options.fullScanMs ?? (refreshMs > 0 ? Math.max(refreshMs, 30_000) : 0);
  const known = new Map();
  const states = new Map();
  const headers = new Map();
  const changed = new Set();
  let indexedAt = -Infinity, scannedAt = -Infinity, list = [], entries = [], account = null, bound = null;
  function header(entry) {
    const cached = headers.get(entry.file);
    const { ino, size, mtimeMs } = entry.stat;
    if (cached && cached.ino === ino && (cached.mtimeMs === mtimeMs || (cached.meta && size > cached.size))) return cached.meta;
    const meta = openRead(entry.file, fd => firstMeta(fd, entry.id));
    headers.set(entry.file, { ino, size, mtimeMs, meta });
    return meta;
  }
  function refresh(now, full) {
    if (full || now - scannedAt >= fullScanMs) {
      scanAll(root, known);
      scannedAt = now;
    } else scanRecent(root, known, list.slice(0, HOT_COUNT), now);
    indexedAt = now;
    ({ list, entries } = ordered(known));
    for (const file of headers.keys()) if (!known.has(file)) headers.delete(file);
    for (const file of states.keys()) if (!known.has(file)) states.delete(file);
  }
  // Only the visible widget subscribes. Keep a bounded batch of actual file changes so
  // resuming an older thread does not need to wait for the next directory scan.
  function watch(onChange) {
    if (!['win32','darwin'].includes(process.platform)) return null;
    let watcher;
    const close = () => { watcher?.close(); watcher = null; changed.clear(); };
    try {
      watcher = fs.watch(root, {persistent:false, recursive:true}, (_event, relative) => {
        if (!watcher) return;
        if (!relative || changed.size >= 128) {
          changed.clear();
          indexedAt = scannedAt = -Infinity;
        } else {
          const file = path.resolve(root, relative);
          const rel = path.relative(root, file);
          if (rel.startsWith('..') || path.isAbsolute(rel) || !ROLLOUT.test(path.basename(file))) return;
          changed.add(file);
        }
        onChange();
      });
      watcher.on('error', () => { close(); indexedAt = scannedAt = -Infinity; onChange(); });
      // A previously hidden host may have switched to a chat outside the hot set.
      indexedAt = scannedAt = -Infinity;
      return close;
    } catch { close(); return null; }
  }
  function updateChanged() {
    if (!changed.size) return;
    for (const file of changed) {
      const item = rolloutEntry(file, path.basename(file));
      if (item) known.set(file, item);
      else { known.delete(file); states.delete(file); headers.delete(file); }
    }
    changed.clear();
    ({list, entries} = ordered(known));
  }
  function lookup(id, now, rescan = true) {
    let found = entries.find(e => e.id === id);
    if (!found && rescan && now - scannedAt >= refreshMs) {
      refresh(now, true);
      found = entries.find(e => e.id === id);
    }
    return found;
  }
  function stateOf(entry) {
    entry.meta = header(entry);
    const state = readSelected(entry, states.get(entry.file));
    if (!state) return null;
    states.delete(entry.file);
    states.set(entry.file, state);
    if (states.size > 12) states.delete(states.keys().next().value);
    const q = state.quota;
    if (q && (!account || q.at > account.at || (q.at === account.at && q.seq > account.seq))) account = q;
    return state;
  }
  // Concurrent chats write in turn. Stay with the bound chat while its turn
  // runs or has just ended; follow another chat once a newer turn starts there.
  function recentEntry(main, now) {
    const candidate = main[0];
    let held = bound && candidate && bound !== candidate.id ? entries.find(e => e.id === bound) : null;
    if (held && header(held)?.child !== false) held = null;
    if (held) {
      const mine = stateOf(held), next = stateOf(candidate);
      const busy = mine?.status === 'working' && now - mine.mtimeMs <= STALE_MS;
      const settling = Date.parse(mine?.turnOutcomeAt) > now - HOLD_MS;
      const newer = Date.parse(next?.turnStartedAt) > (Date.parse(mine?.turnStartedAt) || -Infinity);
      if (mine && !newer && (busy || settling)) return held;
    }
    bound = candidate?.id ?? null;
    return candidate;
  }
  function snapshot({ sessionId, threadId, recent = false, summaryOnly = false } = {}) {
    const now = Date.now();
    if (now - indexedAt >= refreshMs) refresh(now, false);
    updateChanged();
    const envThread = options.threadId ?? process.env.CODEX_THREAD_ID;
    let selection = 'recent';
    let entry;
    if (sessionId != null) {
      selection = 'requested';
      entry = lookup(sessionId, now);
    } else if (!recent && threadId != null) {
      // The MCP request identifies the calling chat; a long-lived server's
      // environment can belong to a different chat.
      selection = 'thread';
      entry = lookup(threadId, now);
    } else if (!recent && envThread) {
      const match = lookup(envThread, now, false);
      if (match) {
        selection = 'thread';
        entry = match;
      }
    }
    const main = [];
    for (const item of entries) {
      if (summaryOnly && selection !== 'recent') break;
      item.meta = header(item);
      if (item.meta?.child === false) main.push(item);
      if (main.length >= (summaryOnly ? 1 : RECENT_COUNT)) break;
    }
    if (selection === 'recent') entry = recentEntry(main, now);
    const state = entry ? stateOf(entry) : null;
    // The newest rollout carries the latest account-wide quota sample.
    for (const item of entries.slice(0, 3)) {
      if (item !== entry) stateOf(item);
      if (account) break;
    }
    let selected = null;
    if (state) {
      const percent = state.used !== null && state.window > 0 ? Math.round(state.used / state.window * 1000) / 10 : null;
      selected = {
        id: entry.id, updatedAt: timestamp(state.mtimeMs), model: state.model,
        status: state.status === 'working' && now - state.mtimeMs > STALE_MS ? 'unknown' : state.status,
        turnId: (typeof state.turnId === 'string' && state.turnId) || state.turnStartedAt || null,
        turnOutcome: state.turnOutcome, turnOutcomeAt: state.turnOutcomeAt,
        usage: { ...state.usage }, sampledAt: state.sampledAt,
        context: { used: state.used, window: state.window, percent },
        quotaRemainingPercent: remainingQuota(account, now),
        limits: (account?.limits || []).filter(row => !row.resetsAt || Date.parse(row.resetsAt) > now).map(row => ({ ...row })),
        credits: account?.credits ? { ...account.credits } : null,
      };
      if (!main.includes(entry)) main.unshift(entry);
    }
    const sessions = summaryOnly ? [] : main.map(e => {
      const cached = states.get(e.file);
      return { id: e.id, updatedAt: timestamp(Math.max(e.stat.mtimeMs, cached?.mtimeMs ?? 0)), model: cached?.model ?? null };
    });
    return { sessions, selected, selection };
  }
  return { snapshot, watch };
}

module.exports = { createTelemetry };
