'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CHUNK = 64 * 1024;
const MAX_RECORD = 1024 * 1024;
const TAIL_BYTES = 4 * 1024 * 1024;
const RECENT_COUNT = 30;
const UUID_PART = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const ROLLOUT = new RegExp('^rollout-.*?(' + UUID_PART + ')(?:_(' + UUID_PART + '))*\\.jsonl$', 'i');

function number(value) {
  return Number.isFinite(value) && value >= 0 ? value : null;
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

function fileIndex(root) {
  const list = [];
  function visit(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(file);
        continue;
      }
      const match = entry.isFile() && ROLLOUT.exec(entry.name);
      if (!match) continue;
      try {
        const stat = fs.statSync(file);
        list.push({ id: match[1].toLowerCase(), segmentId: match[2]?.toLowerCase() || null, file, stat });
      } catch { /* The client may be moving this thread to archived_sessions. */ }
    }
  }
  visit(root);
  list.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs || (b.segmentId ? 1 : 0) - (a.segmentId ? 1 : 0) || b.file.localeCompare(a.file));
  const seen = new Set();
  const deduped = [];
  for (const item of list) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    deduped.push(item);
  }
  return deduped;
}

function emptyState() {
  return {
    model: null, status: 'unknown', turnId: null, turnOutcome: null, turnOutcomeAt: null, usage: usage(null), perThreadUsage: false,
    used: null, window: null, limits: [], sampledAt: null,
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
    usedPercent: number(window.used_percent),
    resetsAt: number(window.resets_at) === null ? null : timestamp(window.resets_at * 1000),
    sampledAt: at,
  }));
}

function remainingQuota(limits, now) {
  let remaining = null;
  for (const {usedPercent, resetsAt} of limits) {
    if (!Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100) continue;
    if (!(Date.parse(resetsAt) > now)) continue;
    const available = 100 - usedPercent;
    remaining = remaining === null ? available : Math.min(remaining, available);
  }
  return remaining;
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
      if (p.rate_limits && typeof p.rate_limits === 'object') state.limits = quotaWindows(p.rate_limits, at);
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
    if (stat.size - state.cursor > TAIL_BYTES) {
      // Telemetry records carry cumulative totals. Never invent deltas across an omitted range.
      state = emptyState();
      state.cursor = stat.size - TAIL_BYTES;
      state.discard = readAt(fd, state.cursor - 1, 1)[0] !== 10;
    }
    while (state.cursor < stat.size) {
      const chunk = readAt(fd, state.cursor, Math.min(stat.size - state.cursor, CHUNK));
      if (!chunk.length) break;
      consume(state, chunk, entry);
      state.cursor += chunk.length;
    }
    const anchorSize = Math.min(128, state.cursor);
    state.anchor = readAt(fd, state.cursor - anchorSize, anchorSize);
    state.ino = stat.ino;
    state.mtimeMs = stat.mtimeMs;
    return state;
  });
}

function createTelemetry(options = {}) {
  const root = path.join(options.home || process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions');
  const states = new Map();
  const headers = new Map();
  let indexedAt = -Infinity;
  let entries = [];
  function header(entry) {
    const cached = headers.get(entry.file);
    const { ino, size, mtimeMs } = entry.stat;
    if (cached && cached.ino === ino && (cached.mtimeMs === mtimeMs || (cached.meta && size > cached.size))) return cached.meta;
    const meta = openRead(entry.file, fd => firstMeta(fd, entry.id));
    headers.set(entry.file, { ino, size, mtimeMs, meta });
    return meta;
  }
  function snapshot({ sessionId, threadId, recent = false } = {}) {
    const now = Date.now();
    if (now - indexedAt >= (options.refreshMs ?? 3000)) {
      entries = fileIndex(root);
      indexedAt = now;
      const files = new Set(entries.map(e => e.file));
      for (const file of headers.keys()) if (!files.has(file)) headers.delete(file);
      for (const file of states.keys()) if (!files.has(file)) states.delete(file);
    }
    const main = [];
    for (const entry of entries) {
      entry.meta = header(entry);
      if (entry.meta?.child === false) main.push(entry);
      if (main.length >= RECENT_COUNT) break;
    }
    const envThread = options.threadId ?? process.env.CODEX_THREAD_ID;
    let selection = 'recent';
    let entry = main[0];
    if (sessionId != null) {
      selection = 'requested';
      entry = entries.find(e => e.id === sessionId);
    } else if (!recent && threadId != null) {
      // The MCP request identifies the calling chat; a long-lived server's
      // environment can belong to a different chat.
      selection = 'thread';
      entry = entries.find(e => e.id === threadId);
    } else if (!recent && envThread) {
      const match = entries.find(e => e.id === envThread);
      if (match) {
        selection = 'thread';
        entry = match;
      }
    }
    let selected = null;
    if (entry) {
      entry.meta = header(entry);
      const state = readSelected(entry, states.get(entry.file));
      if (state) {
        states.delete(entry.file);
        states.set(entry.file, state);
        if (states.size > 8) states.delete(states.keys().next().value);
        const percent = state.used !== null && state.window > 0 ? Math.round(state.used / state.window * 1000) / 10 : null;
        selected = {
          id: entry.id, updatedAt: timestamp(state.mtimeMs), model: state.model,
          status: state.status === 'working' && now - state.mtimeMs > 10 * 60_000 ? 'unknown' : state.status,
          turnOutcome: state.turnOutcome, turnOutcomeAt: state.turnOutcomeAt,
          usage: { ...state.usage }, sampledAt: state.sampledAt,
          context: { used: state.used, window: state.window, percent },
          quotaRemainingPercent: remainingQuota(state.limits, now),
          limits: state.limits.filter(row => !row.resetsAt || Date.parse(row.resetsAt) > now).map(row => ({ ...row })),
        };
        if (!main.includes(entry)) main.unshift(entry);
      }
    }
    const sessions = main.map(e => {
      const state = states.get(e.file);
      return { id: e.id, updatedAt: timestamp(Math.max(e.stat.mtimeMs, state?.mtimeMs ?? 0)), model: state?.model ?? null };
    });
    return { sessions, selected, selection };
  }
  return { snapshot };
}

module.exports = { createTelemetry };
