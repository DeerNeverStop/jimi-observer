'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const INDEX_CACHE_VERSION = 3; // v3: usage counted once per API response, across files
const DEFAULT_CONTEXT_WINDOW = 200000;
const LONG_CONTEXT_WINDOW = 1000000;
const MAX_SYNC_COLD_BYTES = 18 * 1024 * 1024; // Keep cold start < 150ms even on 33GB corpora
const BACKFILL_SLICE_BYTES = 8 * 1024 * 1024; // Per background tick, so huge logs never block the HTTP listener
const MAX_LINE_JSON_PARSE = 2 * 1024 * 1024;
// A turn only ends with an assistant end_turn; until then silence means a long generation or a running tool.
const MODEL_REPLY_GRACE_MS = 3 * 60 * 1000;
const RUNNING_TOOL_GRACE_MS = 10 * 60 * 1000;
const INTERRUPTED_GRACE_MS = 30 * 60 * 1000;
const ACTIVE_WINDOW_MS = Math.max(INTERRUPTED_GRACE_MS, RUNNING_TOOL_GRACE_MS, MODEL_REPLY_GRACE_MS);

function activityTime(entry, desktop) {
  return Math.max(entry.lastEventAtMs || 0, entry.mtimeMs || 0, desktop?.lastActivityAt || 0);
}
const INTERACTIVE_TOOL_RE = /^(AskUserQuestion|ExitPlanMode|EnterPlanMode)$/i;
// Built-in tools that never show a permission prompt, whatever the permission mode.
const NO_PROMPT_TOOL_RE = /^(Agent|Task|TaskOutput|TaskStop|TaskCreate|TaskGet|TaskList|TaskUpdate|BashOutput|KillShell|KillBash|Read|Glob|Grep|LS|NotebookRead|TodoRead|TodoWrite|ToolSearch|ListMcpResourcesTool|ReadMcpResourceTool|SendMessage|Monitor|LSP)$/i;
const EDIT_TOOL_RE = /^(Edit|MultiEdit|Write|NotebookEdit)$/i;

function safeStat(p) {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

function readJsonSafe(p, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return fallback;
  }
}

function clamp(v, lo, hi) {
  const n = Number(v);
  if (!Number.isFinite(n)) return lo;
  return Math.max(lo, Math.min(hi, n));
}

function formatLocalDateKey(tsMs) {
  const d = new Date(tsMs);
  if (Number.isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function getWeekdayZh(dateStr) {
  const d = new Date(`${dateStr}T12:00:00`);
  if (Number.isNaN(d.getTime())) return '';
  return ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getDay()] || '';
}

function resolveClaudeCodeDir() {
  const envDir = process.env.CLAUDE_CONFIG_DIR && process.env.CLAUDE_CONFIG_DIR.trim();
  if (envDir && fs.existsSync(envDir)) return path.resolve(envDir);
  return path.join(os.homedir(), '.claude');
}

function resolveClaudeDesktopDataDirs() {
  const dirs = [];
  const pushIfExists = (p) => {
    if (!p) return;
    const resolved = path.resolve(p);
    if (!dirs.includes(resolved) && fs.existsSync(resolved)) {
      dirs.push(resolved);
    }
  };

  if (process.env.CLAUDE_DESKTOP_DATA_DIR) {
    pushIfExists(process.env.CLAUDE_DESKTOP_DATA_DIR.trim());
    if (process.platform === 'darwin') return dirs;
  }

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const pkgRoot = path.join(localAppData, 'Packages');
    try {
      if (fs.existsSync(pkgRoot)) {
        for (const ent of fs.readdirSync(pkgRoot, { withFileTypes: true })) {
          if (ent.isDirectory() && /^Claude_/i.test(ent.name)) {
            pushIfExists(path.join(pkgRoot, ent.name, 'LocalCache', 'Roaming', 'Claude'));
          }
        }
      }
    } catch {
      // ignore
    }
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    pushIfExists(path.join(appData, 'Claude'));
  } else if (process.platform === 'darwin') {
    pushIfExists(path.join(os.homedir(), 'Library', 'Application Support', 'Claude'));
  } else {
    const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
    pushIfExists(path.join(xdg, 'Claude'));
  }

  return dirs;
}

function resolveObserverStateDir() {
  const envDir = process.env.CLAUDE_OBSERVER_DATA_DIR && process.env.CLAUDE_OBSERVER_DATA_DIR.trim();
  if (envDir) return path.resolve(envDir);
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(localAppData, 'claude-observer');
  }
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'ClaudeObserver');
  return path.join(os.homedir(), '.claude-observer');
}

function decodeProjectFolderName(folderName, cwdHint = '') {
  if (cwdHint && typeof cwdHint === 'string') {
    const cleaned = cwdHint.replace(/[\\/]+$/, '');
    const base = path.basename(cleaned);
    if (base && base !== '.' && base !== path.sep) return base;
  }
  if (!folderName) return 'Claude';
  const clean = String(folderName).replace(/^[A-Za-z]--/, '');
  if (clean.toLowerCase().includes('scratch-workspaces')) {
    return 'Claude 临时工作区';
  }
  const parts = clean.split(/-+/).filter(Boolean);
  return parts[parts.length - 1] || folderName;
}

function fallbackModelMeta(modelId) {
  const raw = String(modelId || '').trim();
  if (!raw) {
    return {
      id: '',
      name: 'Claude',
      shortName: 'Claude',
      family: 'claude',
      maxInputTokens: DEFAULT_CONTEXT_WINDOW,
      maxOutputTokens: 64000
    };
  }
  const lower = raw.toLowerCase();
  let name = raw;
  let family = 'claude';
  let maxInput = DEFAULT_CONTEXT_WINDOW;
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d+))?/i.exec(lower);
  if (m) {
    family = m[1];
    const famTitle = m[1].charAt(0).toUpperCase() + m[1].slice(1);
    const maj = parseInt(m[2], 10);
    const min = m[3] ? `.${m[3]}` : '';
    name = `Claude ${famTitle} ${maj}${min}`;
    if (maj >= 5 || (maj === 4 && Number(m[3] || 0) >= 6)) {
      maxInput = LONG_CONTEXT_WINDOW;
    }
  } else {
    const mOld = /^claude-(\d+)(?:-(\d+))?-([a-z]+)/i.exec(lower);
    if (mOld) {
      family = mOld[3];
      const famTitle = mOld[3].charAt(0).toUpperCase() + mOld[3].slice(1);
      const ver = mOld[2] ? `${mOld[1]}.${mOld[2]}` : mOld[1];
      name = `Claude ${famTitle} ${ver}`;
    }
  }
  return {
    id: raw,
    name,
    shortName: name.replace(/^Claude\s+/i, ''),
    family,
    maxInputTokens: maxInput,
    maxOutputTokens: 64000
  };
}

function summarizeText(raw, maxLen = 96) {
  if (!raw || typeof raw !== 'string') return '';
  let s = raw
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (s.length > maxLen) s = `${s.slice(0, maxLen - 1)}…`;
  return s;
}

function classifyToolWaitKind(toolName) {
  const n = String(toolName || '').toLowerCase();
  if (!n) return { kind: 'permission', label: '权限/确认待处理' };
  if (n.includes('askuserquestion') || n.includes('question')) {
    return { kind: 'question', label: '提问等待主人回答' };
  }
  if (n.includes('plan') || n.includes('review')) {
    return { kind: 'review', label: '方案审查待确认' };
  }
  if (n.includes('bash') || n.includes('command') || n.includes('shell') || n.includes('terminal')) {
    return { kind: 'command', label: '终端命令待授权' };
  }
  if (n.includes('browser') || n.includes('chrome') || n.includes('playwright')) {
    return { kind: 'browser', label: '浏览器操作待确认' };
  }
  return { kind: 'permission', label: `${toolName} 操作待确认` };
}

// A pending tool_use is written before the tool runs, so only calls the session would actually
// stop and ask about may be reported as waiting. auto lets the classifier allow/deny without asking.
function mayAwaitApproval(toolName, mode, autoApproved) {
  const name = String(toolName || '');
  if (NO_PROMPT_TOOL_RE.test(name) || autoApproved?.[name]) return false;
  if (mode === 'bypassPermissions' || mode === 'dontAsk' || mode === 'auto') return false;
  return !(mode === 'acceptEdits' && EDIT_TOOL_RE.test(name));
}

// Claude Code writes one API response as several lines (thinking/text/tool_use) repeating the same
// usage, and resumed/forked sessions copy earlier responses into the new file. Key each response once;
// the usage numbers are part of the key so a proxy that reuses message ids cannot merge real requests.
function usageKey(obj, msg, inp, cc, cr, out) {
  const id = typeof msg.id === 'string' ? msg.id : '';
  const req = typeof obj.requestId === 'string' ? obj.requestId : '';
  if (!id && !req) return '';
  return shortKey(`${id}|${req}|${inp},${cc},${cr},${out}`);
}

function shortKey(raw) {
  return crypto.createHash('sha1').update(raw).digest('base64url').slice(0, 12);
}

// row: [dayKey] for a user prompt, or [dayKey, model, input, cacheCreate, cacheRead, output] for a response.
function addDailyUsage(entry, dayKey, model, inp, cc, cr, out) {
  if (!dayKey) return;
  const d = (entry.dailyUsage[dayKey] ||= {
    input: 0,
    cacheCreate: 0,
    cacheRead: 0,
    output: 0,
    total: 0,
    rounds: 0,
    steps: 0,
    models: {}
  });
  if (model === undefined) {
    d.rounds += 1;
    return;
  }
  const total = inp + cc + cr + out;
  d.input += inp;
  d.cacheCreate += cc;
  d.cacheRead += cr;
  d.output += out;
  d.total += total;
  d.steps += 1;
  d.models[model] = (d.models[model] || 0) + total;
}

// Fast raw line filter: skips ~85% of bytes (data-flow-records, api-request-blob, queue-operation, etc.) before JSON.parse
function isInterestingJsonlLine(line) {
  if (!line || line.length < 20 || line.charCodeAt(0) !== 123) return false;
  if (line.includes('"type":"assistant"')) return true;
  if (line.includes('"type":"cost-state"')) return true;
  if (line.includes('"type":"custom-title"')) return true;
  if (line.includes('"type":"api-request"')) return true;
  if (line.includes('"type":"user"')) return true;
  return false;
}

function validUsage(value) {
  return Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
}

function readUsageWindow(samples, key, durationMs) {
  const last = samples.findLastIndex(s => s[key] !== null);
  if (last < 0) return null;
  const sample = samples[last];
  let start = sample.t;
  let newerUsage = sample[key];
  for (let i = last - 1; newerUsage > 0 && i >= 0; i--) {
    const prior = samples[i];
    if (sample.t - prior.t >= durationMs) break;
    if (prior[key] === null) continue;
    if (prior[key] === 0 || prior[key] > newerUsage) break;
    start = prior.t;
    newerUsage = prior[key];
  }
  // Desktop stores usage observations, not guaranteed reset times. Once the
  // estimated window ends, wait for another observation before claiming a balance.
  return { used: sample[key], sampleAt: sample.t, validUntilMs: start + durationMs };
}

class ClaudeTelemetryEngine {
  constructor(options = {}) {
    this.claudeCodeDir = options.claudeCodeDir || resolveClaudeCodeDir();
    this.desktopDataDirs = options.desktopDataDirs || resolveClaudeDesktopDataDirs();
    this.stateDir = options.stateDir || resolveObserverStateDir();
    this.indexCachePath = path.join(this.stateDir, 'index_cache.json');
    this.readOnly = options.readOnly === true;

    this.modelCatalogCache = {
      path: '',
      mtimeMs: 0,
      size: 0,
      byId: new Map(),
      defaultModel: '',
      defaultEffort: '',
      models: []
    };
    this.planUsageCache = null;
    this.planUsageVersionKey = '';
    this.desktopSessionsCache = new Map();
    this.desktopByCliId = new Map();

    this.fileCache = new Map(); // filePath -> parsed entry
    this.usageOwners = new Map(); // usage key -> filePath whose dailyUsage counts that response
    this.backfillQueue = []; // older main files hydrated incrementally without blocking
    this.backfillTimer = null;

    this.stateVersion = 1;
    this.lastScanAt = 0;
    this.lastFullFileScanAt = 0;
    this.lastCatalogCheckAt = 0;
    this.lastDesktopScanAt = 0;
    this.projectDirCache = new Map();
    this.hotFiles = new Set();
    this.dailyCache = { key: '', data: null };
    this.dirtyCache = false;
    this.saveTimer = null;

    this._loadIndexCache();
  }

  _loadIndexCache() {
    const raw = readJsonSafe(this.indexCachePath, null);
    if (!raw || raw.version !== INDEX_CACHE_VERSION || !raw.files || typeof raw.files !== 'object') {
      return;
    }
    for (const [fp, entry] of Object.entries(raw.files)) {
      if (!entry || typeof entry !== 'object' || !entry.id) continue;
      const keys = Object.keys(entry.usageIds || {});
      if (keys.some((k) => this.usageOwners.has(k))) continue; // inconsistent cache: re-parse this file
      for (const k of keys) this.usageOwners.set(k, fp);
      this.fileCache.set(fp, entry);
    }
    this._adoptOrphanUsage();
    this._rebuildHotFiles();
  }

  // Daily/heatmap totals count a response or prompt in one file only; a session's own totals keep its copies.
  _countDaily(entry, key, row, claims) {
    const owner = key ? this.usageOwners.get(key) : '';
    if (owner && owner !== entry.filePath && this.fileCache.has(owner)) {
      entry.sharedUsage[key] = row;
      return;
    }
    if (key) {
      entry.usageIds[key] = 1;
      if (claims) claims.push(key);
    }
    addDailyUsage(entry, ...row);
  }

  _releaseUsage(filePath, usageIds, keep = null) {
    let released = false;
    for (const key of Object.keys(usageIds || {})) {
      if (keep?.[key] || this.usageOwners.get(key) !== filePath) continue;
      this.usageOwners.delete(key);
      released = true;
    }
    return released;
  }

  // A response skipped as a copy is counted by its holder once the owning file vanishes or no longer has it.
  _adoptOrphanUsage() {
    for (const entry of this.fileCache.values()) {
      for (const [key, row] of Object.entries(entry.sharedUsage || {})) {
        const owner = this.usageOwners.get(key);
        if (owner && owner !== entry.filePath && this.fileCache.has(owner)) continue;
        delete entry.sharedUsage[key];
        entry.usageIds[key] = 1;
        this.usageOwners.set(key, entry.filePath);
        addDailyUsage(entry, ...row);
      }
    }
  }

  _rebuildHotFiles() {
    this.hotFiles.clear();
    const cutoff = Date.now() - 30 * 60 * 1000;
    const recent = [];
    for (const [fp, entry] of this.fileCache.entries()) {
      const ts = Number(entry.mtimeMs || entry.lastTimestampMs || 0);
      if (ts >= cutoff) this.hotFiles.add(fp);
      recent.push([fp, ts]);
    }
    recent.sort((a, b) => b[1] - a[1]);
    for (let i = 0; i < Math.min(8, recent.length); i++) {
      this.hotFiles.add(recent[i][0]);
    }
  }

  _scheduleSaveIndexCache() {
    if (this.readOnly) return;
    this.dirtyCache = true;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveIndexCacheSync();
    }, 18000);
    if (typeof this.saveTimer.unref === 'function') this.saveTimer.unref();
  }

  saveIndexCacheSync() {
    if (!this.dirtyCache) return;
    this.dirtyCache = false;
    try {
      fs.mkdirSync(this.stateDir, { recursive: true });
      const files = {};
      for (const [fp, entry] of this.fileCache.entries()) {
        files[fp] = entry;
      }
      const payload = JSON.stringify({ version: INDEX_CACHE_VERSION, savedAt: Date.now(), files });
      const tmp = `${this.indexCachePath}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, payload, 'utf8');
      try {
        fs.renameSync(tmp, this.indexCachePath);
      } catch {
        fs.copyFileSync(tmp, this.indexCachePath);
        try { fs.unlinkSync(tmp); } catch {}
      }
    } catch {
      // ignore
    }
  }

  dispose() {
    if (this.backfillTimer) {
      clearTimeout(this.backfillTimer);
      this.backfillTimer = null;
    }
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.saveIndexCacheSync();
  }

  refreshModelCatalog() {
    const now = Date.now();
    if (this.modelCatalogCache.path && now - this.lastCatalogCheckAt < 15000) {
      return this.modelCatalogCache;
    }
    this.lastCatalogCheckAt = now;
    const dir = path.join(this.claudeCodeDir, 'cache', 'model-catalog');
    if (!fs.existsSync(dir)) return this.modelCatalogCache;
    let newest = null;
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith('.json')) continue;
        const fp = path.join(dir, name);
        const st = safeStat(fp);
        if (st && st.isFile() && (!newest || st.mtimeMs > newest.mtimeMs)) {
          newest = { fp, mtimeMs: st.mtimeMs, size: st.size };
        }
      }
    } catch {
      return this.modelCatalogCache;
    }
    if (!newest) return this.modelCatalogCache;
    if (
      this.modelCatalogCache.path === newest.fp &&
      this.modelCatalogCache.mtimeMs === newest.mtimeMs &&
      this.modelCatalogCache.size === newest.size
    ) {
      return this.modelCatalogCache;
    }

    const parsed = readJsonSafe(newest.fp, null);
    const models = [];
    const byId = new Map();
    const rawModels = parsed?.catalog?.config?.models || [];
    for (const m of rawModels) {
      if (!m || !m.id) continue;
      const entry = {
        id: String(m.id),
        name: String(m.name || m.id),
        shortName: String(m.short_name || m.name || m.id),
        family: String(m.runtime?.family || ''),
        maxInputTokens: Number(m.runtime?.max_input_tokens) || DEFAULT_CONTEXT_WINDOW,
        maxOutputTokens: Number(m.runtime?.max_output_tokens) || 64000,
        defaultEffort: String(m.runtime?.default_effort || '')
      };
      models.push(entry);
      byId.set(entry.id.toLowerCase(), entry);
    }

    this.modelCatalogCache = {
      path: newest.fp,
      mtimeMs: newest.mtimeMs,
      size: newest.size,
      byId,
      defaultModel: String(parsed?.catalog?.state?.model || ''),
      defaultEffort: String(parsed?.catalog?.state?.thinking?.effort || ''),
      models
    };
    return this.modelCatalogCache;
  }

  lookupModel(modelId) {
    const cat = this.refreshModelCatalog();
    const key = String(modelId || '').trim().toLowerCase();
    if (!key) {
      if (cat.defaultModel && cat.byId.has(cat.defaultModel.toLowerCase())) {
        return cat.byId.get(cat.defaultModel.toLowerCase());
      }
      return fallbackModelMeta('');
    }
    if (cat.byId.has(key)) return cat.byId.get(key);
    for (const [k, v] of cat.byId.entries()) {
      if (key.startsWith(k) || k.startsWith(key)) return v;
    }
    return fallbackModelMeta(modelId);
  }

  readPlanUsage() {
    let bestFile = null;
    for (const dir of this.desktopDataDirs) {
      const fp = path.join(dir, 'plan-usage-history.json');
      const st = safeStat(fp);
      if (st && st.isFile() && (!bestFile || st.mtimeMs > bestFile.mtimeMs)) {
        bestFile = { fp, mtimeMs: st.mtimeMs, size: st.size };
      }
    }
    const now = Date.now();
    if (!bestFile) {
      this.planUsageCache = null;
    } else if (!this.planUsageCache || this.planUsageCache.fp !== bestFile.fp ||
               this.planUsageCache.mtimeMs !== bestFile.mtimeMs || this.planUsageCache.size !== bestFile.size) {
      const parsed = readJsonSafe(bestFile.fp, null);
      const samples = Array.isArray(parsed?.samples) ? parsed.samples
        .filter(s => Number.isFinite(s?.t) && s.t > 0 && s.t <= now && s.u)
        .map(s => ({ t: s.t, fh: validUsage(s.u.fh), sd: validUsage(s.u.sd) }))
        .filter(s => s.fh !== null || s.sd !== null)
        .sort((a, b) => a.t - b.t) : [];
      this.planUsageCache = {
        ...bestFile,
        fiveHour: readUsageWindow(samples, 'fh', 5 * 3600000),
        weekly: readUsageWindow(samples, 'sd', 7 * 24 * 3600000),
        history: samples.slice(-24)
      };
    }
    const cache = this.planUsageCache;
    const history = cache?.history || [];
    const latestSampleAt = history.length ? history[history.length - 1].t : null;
    const data = {
      sourcePath: bestFile?.fp || null,
      lastSampleAt: latestSampleAt,
      sampleAgeHours: latestSampleAt ? Math.round(((now - latestSampleAt) / 3600000) * 10) / 10 : null,
      history
    };
    for (const key of ['fiveHour', 'weekly']) {
      const w = cache?.[key];
      const fresh = w && w.sampleAt <= now && now < w.validUntilMs;
      data[key + 'UsedPct'] = fresh ? w.used : null;
      data[key + 'RemainingPct'] = fresh ? 100 - w.used : null;
      data[key + 'ResetEstMs'] = fresh && w.used > 0 ? w.validUntilMs : null;
      data[key + 'SampleAt'] = w?.sampleAt ?? null;
      data[key + 'ValidUntilMs'] = w?.validUntilMs ?? null;
    }
    data.available = data.fiveHourRemainingPct !== null || data.weeklyRemainingPct !== null;
    // sinceVersion clients must receive quota-only changes, including expiry without a disk write.
    const versionKey = JSON.stringify([data.sourcePath, latestSampleAt, data.fiveHourRemainingPct,
      data.fiveHourValidUntilMs, data.weeklyRemainingPct, data.weeklyValidUntilMs]);
    if (this.planUsageVersionKey !== versionKey) {
      this.planUsageVersionKey = versionKey;
      this.stateVersion += 1;
    }
    return data;
  }

  refreshDesktopSessions(force = false) {
    const now = Date.now();
    if (!force && now - this.lastDesktopScanAt < 4500) return this.desktopByCliId;
    this.lastDesktopScanAt = now;

    const seen = new Set();
    const byCli = new Map();

    for (const dir of this.desktopDataDirs) {
      const root = path.join(dir, 'claude-code-sessions');
      if (!fs.existsSync(root)) continue;
      const walk = (d, depth = 0) => {
        if (depth > 4) return;
        let entries;
        try {
          entries = fs.readdirSync(d, { withFileTypes: true });
        } catch {
          return;
        }
        for (const ent of entries) {
          const fp = path.join(d, ent.name);
          if (ent.isDirectory()) {
            walk(fp, depth + 1);
          } else if (ent.isFile() && ent.name.endsWith('.json') && ent.name.startsWith('local_')) {
            seen.add(fp);
            const st = safeStat(fp);
            if (!st) continue;
            let cached = this.desktopSessionsCache.get(fp);
            if (!cached || cached.mtimeMs !== st.mtimeMs || cached.size !== st.size) {
              const j = readJsonSafe(fp, null);
              if (j && typeof j === 'object') {
                cached = {
                  mtimeMs: st.mtimeMs,
                  size: st.size,
                  data: {
                    sessionId: String(j.sessionId || ''),
                    cliSessionId: String(j.cliSessionId || ''),
                    cwd: String(j.cwd || j.originCwd || ''),
                    title: String(j.title || ''),
                    model: String(j.model || ''),
                    effort: String(j.effort || ''),
                    isArchived: Boolean(j.isArchived),
                    lastFocusedAt: Number(j.lastFocusedAt) || 0,
                    lastActivityAt: Number(j.lastActivityAt) || 0,
                    lastTurnEdgeAt: Number(j.lastTurnEdgeAt) || 0,
                    completedTurns: Number(j.completedTurns) || 0,
                    interruptedAwaitingPerson: Boolean(j.interruptedAwaitingPerson),
                    permissionMode: String(j.permissionMode || ''),
                    postTurnSummary: typeof j.postTurnSummary === 'string' ? j.postTurnSummary : ''
                  }
                };
                this.desktopSessionsCache.set(fp, cached);
              }
            }
            if (cached?.data?.cliSessionId) {
              const prev = byCli.get(cached.data.cliSessionId);
              if (!prev || cached.data.lastActivityAt > prev.lastActivityAt) {
                byCli.set(cached.data.cliSessionId, cached.data);
              }
            }
          }
        }
      };
      walk(root, 0);
    }

    for (const fp of this.desktopSessionsCache.keys()) {
      if (!seen.has(fp)) this.desktopSessionsCache.delete(fp);
    }
    this.desktopByCliId = byCli;
    return byCli;
  }

  _createEmptyEntry(filePath, projectDirName) {
    return {
      id: path.basename(filePath, '.jsonl'),
      filePath,
      projectDirName,
      offset: 0,
      size: 0,
      mtimeMs: 0,
      createdAtMs: 0,
      lastEventAtMs: 0,
      customTitle: '',
      cwd: '',
      firstUserPrompt: '',
      model: '',
      permissionMode: '',
      hydrating: false,
      lastStopReason: '',
      lastEventType: '',
      lastUserAtMs: 0,
      lastAssistantAtMs: 0,
      lastApiReqAtMs: 0,
      turnEndedAtMs: 0,
      pendingToolCalls: {},
      autoApprovedTools: {},
      usageIds: {}, // keys of this file's unique responses/prompts that it counts in dailyUsage
      sharedUsage: {}, // key -> daily row (see addDailyUsage) of a copy counted by another file
      recentUserPrompts: [],
      modifiedFiles: [],
      recentCommands: [],
      lastAssistantSnippet: '',
      rounds: 0,
      steps: 0,
      toolCallCount: 0,
      toolCounts: {},
      latestContextTokens: 0,
      latestInputTokens: 0,
      latestCacheCreationTokens: 0,
      latestCacheReadTokens: 0,
      latestOutputTokens: 0,
      latestThinkingTokens: 0,
      totalInputTokens: 0,
      totalCacheCreationTokens: 0,
      totalCacheReadTokens: 0,
      totalOutputTokens: 0,
      totalThinkingTokens: 0,
      totalTokens: 0,
      totalCostUSD: 0,
      totalAPIDurationMs: 0,
      linesAdded: 0,
      linesRemoved: 0,
      breakdownBytes: {
        userText: 0,
        assistantText: 0,
        thinking: 0,
        toolCalls: 0,
        toolResults: 0
      },
      lastTokPerSec: null,
      tokPerSecSamples: [],
      dailyUsage: {}
    };
  }

  _processJsonlLine(entry, line, claims = null) {
    if (!isInterestingJsonlLine(line)) return;

    // Fast path for huge user tool_result lines (> 64KB): clear pending tools & count bytes without full parse overhead
    if (line.length > MAX_LINE_JSON_PARSE) {
      if (line.includes('"type":"tool_result"')) {
        entry.breakdownBytes.toolResults += line.length;
        entry.pendingToolCalls = {};
        entry.lastEventType = 'tool_result';
      }
      return;
    }

    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      return;
    }
    if (!obj || typeof obj !== 'object') return;
    if (typeof obj.cwd === 'string' && obj.cwd.trim() && !entry.cwd) {
      entry.cwd = obj.cwd.trim();
    }

    const tsMs = obj.timestamp ? Date.parse(obj.timestamp) : 0;
    const validTs = Number.isFinite(tsMs) && tsMs > 0 ? tsMs : entry.lastEventAtMs || Date.now();
    if (!entry.createdAtMs || (validTs && validTs < entry.createdAtMs)) {
      entry.createdAtMs = validTs;
    }
    if (validTs > entry.lastEventAtMs) {
      entry.lastEventAtMs = validTs;
    }

    const type = String(obj.type || '');
    if (type === 'custom-title' && typeof obj.customTitle === 'string' && obj.customTitle.trim()) {
      entry.customTitle = obj.customTitle.trim();
      return;
    }
    if (type === 'api-request') {
      entry.lastApiReqAtMs = validTs;
      entry.lastEventType = 'api-request';
      return;
    }
    if (type === 'cost-state') {
      if (Number.isFinite(Number(obj.totalCostUSD))) entry.totalCostUSD = Number(obj.totalCostUSD);
      if (Number.isFinite(Number(obj.totalAPIDuration))) entry.totalAPIDurationMs = Number(obj.totalAPIDuration);
      if (Number.isFinite(Number(obj.totalLinesAdded))) entry.linesAdded = Number(obj.totalLinesAdded);
      if (Number.isFinite(Number(obj.totalLinesRemoved))) entry.linesRemoved = Number(obj.totalLinesRemoved);
      return;
    }

    const msg = obj.message;
    if (!msg || typeof msg !== 'object') return;
    const role = msg.role || type;

    if (role === 'user' && type === 'user') {
      if (typeof obj.permissionMode === 'string' && obj.permissionMode) entry.permissionMode = obj.permissionMode;
      const content = msg.content;
      const decision = obj.permissionDecision;
      let hasToolResult = false;
      let hasRealUserText = false;
      let textJoined = '';

      if (typeof content === 'string') {
        textJoined = content;
        hasRealUserText = Boolean(summarizeText(content, 16));
        entry.breakdownBytes.userText += Buffer.byteLength(content, 'utf8');
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || typeof block !== 'object') continue;
          if (block.type === 'tool_result') {
            hasToolResult = true;
            const pending = block.tool_use_id && entry.pendingToolCalls[block.tool_use_id];
            if (pending) {
              // An MCP tool or WebSearch allowed by a saved rule runs unprompted from then on.
              if (decision?.decision === 'accept' && decision.source === 'config' && decision.reasonType === 'rule' &&
                  /^(mcp__|WebSearch$)/.test(pending.name)) {
                (entry.autoApprovedTools ||= {})[pending.name] = 1;
              }
              delete entry.pendingToolCalls[block.tool_use_id];
            }
            const resLen =
              typeof block.content === 'string'
                ? block.content.length
                : Array.isArray(block.content)
                  ? block.content.reduce((acc, x) => acc + (typeof x?.text === 'string' ? x.text.length : 120), 0)
                  : 120;
            entry.breakdownBytes.toolResults += resLen;
          } else if (block.type === 'text' && typeof block.text === 'string') {
            textJoined += `${block.text}\n`;
            if (summarizeText(block.text, 16)) hasRealUserText = true;
            entry.breakdownBytes.userText += Buffer.byteLength(block.text, 'utf8');
          }
        }
      }

      const lead = textJoined.trimStart();
      const interrupted = lead.startsWith('[Request interrupted by user');
      // Local slash commands (/model, /cost…) and their output get no model reply.
      const localCommand = /^<(command-name|local-command-[a-z-]+)>/i.test(lead);
      // Text Claude Code adds on the user's behalf: skills, hooks, peer/task notifications, compaction summaries.
      const injected = obj.isMeta === true || obj.isCompactSummary === true || obj.promptSource === 'system' ||
        /^(task-notification|peer)$/.test(obj.origin?.kind || '') || /^<task-notification>/i.test(lead);

      entry.lastUserAtMs = validTs;
      if (interrupted) entry.pendingToolCalls = {};
      entry.lastEventType = interrupted ? 'interrupted' : localCommand ? 'local-command'
        : hasToolResult && !hasRealUserText ? 'tool_result' : 'user';

      if (hasRealUserText && !interrupted && !localCommand && !injected) {
        const snippet = summarizeText(textJoined, 120);
        if (snippet) {
          entry.rounds += 1;
          if (!entry.firstUserPrompt) entry.firstUserPrompt = snippet;
          entry.recentUserPrompts.push(snippet);
          if (entry.recentUserPrompts.length > 8) entry.recentUserPrompts.shift();
          // Resumed sessions copy earlier prompts with their uuid.
          const key = typeof obj.uuid === 'string' && obj.uuid ? shortKey(`prompt|${obj.uuid}`) : '';
          if (!key || !(entry.usageIds[key] || entry.sharedUsage[key])) {
            this._countDaily(entry, key, [formatLocalDateKey(validTs)], claims);
          }
        }
      }
      return;
    }

    if (role === 'assistant' && type === 'assistant') {
      const modelId = typeof msg.model === 'string' ? msg.model.trim() : '';
      if (modelId && modelId !== '<synthetic>') {
        entry.model = modelId;
      }
      if (typeof msg.stop_reason === 'string') {
        entry.lastStopReason = msg.stop_reason;
        if (msg.stop_reason === 'end_turn') entry.turnEndedAtMs = validTs;
      }

      const content = Array.isArray(msg.content) ? msg.content : [];
      let assistantSnippet = '';
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text' && typeof block.text === 'string') {
          entry.breakdownBytes.assistantText += Buffer.byteLength(block.text, 'utf8');
          const clean = summarizeText(block.text, 160);
          if (clean) assistantSnippet = clean;
        } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
          entry.breakdownBytes.thinking += Buffer.byteLength(block.thinking, 'utf8');
        } else if (block.type === 'tool_use') {
          entry.toolCallCount += 1;
          const tName = String(block.name || 'Tool');
          entry.toolCounts[tName] = (entry.toolCounts[tName] || 0) + 1;
          const inp = block.input && typeof block.input === 'object' ? block.input : {};
          entry.breakdownBytes.toolCalls += JSON.stringify(inp).length;

          if (block.id) {
            entry.pendingToolCalls[block.id] = {
              name: tName,
              tsMs: validTs,
              summary: summarizeText(inp.command || inp.file_path || inp.path || inp.question || inp.description || '', 80)
            };
          }
          if ((tName === 'Edit' || tName === 'Write' || tName === 'MultiEdit') && typeof inp.file_path === 'string') {
            if (!entry.modifiedFiles.includes(inp.file_path)) {
              entry.modifiedFiles.push(inp.file_path);
              if (entry.modifiedFiles.length > 24) entry.modifiedFiles.shift();
            }
          }
          if (tName === 'Bash' && typeof inp.command === 'string') {
            const cmd = summarizeText(inp.command, 80);
            if (cmd) {
              entry.recentCommands.push(cmd);
              if (entry.recentCommands.length > 10) entry.recentCommands.shift();
            }
          }
        }
      }
      if (assistantSnippet) entry.lastAssistantSnippet = assistantSnippet;

      const u = msg.usage;
      if (u && typeof u === 'object') {
        const inp = Math.max(0, Number(u.input_tokens) || 0);
        const cc = Math.max(0, Number(u.cache_creation_input_tokens) || 0);
        const cr = Math.max(0, Number(u.cache_read_input_tokens) || 0);
        const out = Math.max(0, Number(u.output_tokens) || 0);
        const think = Math.max(0, Number(u.output_tokens_details?.thinking_tokens) || 0);
        const stepTotal = inp + cc + cr + out;
        const key = stepTotal > 0 ? usageKey(obj, msg, inp, cc, cr, out) : '';
        const repeat = Boolean(key && (entry.usageIds[key] || entry.sharedUsage[key]));

        if (stepTotal > 0 && !repeat) {
          entry.steps += 1;
          entry.latestInputTokens = inp;
          entry.latestCacheCreationTokens = cc;
          entry.latestCacheReadTokens = cr;
          entry.latestOutputTokens = out;
          entry.latestThinkingTokens = think;
          entry.latestContextTokens = inp + cc + cr + out;

          entry.totalInputTokens += inp;
          entry.totalCacheCreationTokens += cc;
          entry.totalCacheReadTokens += cr;
          entry.totalOutputTokens += out;
          entry.totalThinkingTokens += think;
          entry.totalTokens += stepTotal;

          const refStart = Math.max(entry.lastApiReqAtMs || 0, entry.lastUserAtMs || 0, entry.lastAssistantAtMs || 0);
          const durMs = validTs > refStart && refStart > 0 ? validTs - refStart : 0;
          const totalOut = out + think;
          if (totalOut >= 25 && durMs >= 500 && durMs <= 240000) {
            const tps = Math.round(((totalOut * 1000) / durMs) * 10) / 10;
            if (tps >= 1 && tps <= 600) {
              entry.lastTokPerSec = tps;
              entry.tokPerSecSamples.push(tps);
              if (entry.tokPerSecSamples.length > 16) entry.tokPerSecSamples.shift();
            }
          }

          this._countDaily(entry, key, [formatLocalDateKey(validTs), entry.model || 'unknown', inp, cc, cr, out], claims);
        }
      }

      if (entry.lastStopReason === 'end_turn') {
        entry.pendingToolCalls = {};
      }
      entry.lastAssistantAtMs = validTs;
      entry.lastEventType = 'assistant';
    }
  }

  // maxBytes > 0 reads one slice and leaves the entry `hydrating` until a later call reaches the end.
  _updateFileIncremental(filePath, projectDirName, st, maxBytes = 0) {
    const prev = this.fileCache.get(filePath);
    if (prev && !prev.hydrating && prev.size === st.size && prev.mtimeMs === st.mtimeMs) {
      return { changed: false, bytesRead: 0 };
    }
    const reset = !prev || st.size < prev.offset;
    // Parse a copy and commit only after the read succeeds, so an I/O error mid-file cannot count lines twice.
    const entry = reset ? this._createEmptyEntry(filePath, projectDirName) : structuredClone(prev);
    const claims = [];

    let fd = null;
    let totalRead = 0;
    try {
      fd = fs.openSync(filePath, 'r');
      const CHUNK_SIZE = 512 * 1024;
      const buf = Buffer.allocUnsafe(CHUNK_SIZE);
      const start = entry.offset;
      const stopAt = maxBytes > 0 ? start + maxBytes : Infinity;
      let pos = start;
      let carry = '';

      while (pos < st.size) {
        // Stop at a line boundary past the cap; a single line longer than the cap still completes.
        if (pos >= stopAt && pos - Buffer.byteLength(carry, 'utf8') > start) break;
        const toRead = Math.min(CHUNK_SIZE, st.size - pos);
        const bytesRead = fs.readSync(fd, buf, 0, toRead, pos);
        if (bytesRead <= 0) break;
        pos += bytesRead;
        totalRead += bytesRead;
        const text = carry + buf.toString('utf8', 0, bytesRead);
        const lines = text.split('\n');
        carry = lines.pop() || '';
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (line) this._processJsonlLine(entry, line, claims);
        }
      }

      const atEnd = pos >= st.size;
      const tailTrim = carry.trim();
      let consumedOffset = pos - Buffer.byteLength(carry, 'utf8');
      if (tailTrim && atEnd) {
        if (!isInterestingJsonlLine(tailTrim)) {
          consumedOffset = pos;
        } else {
          try {
            JSON.parse(tailTrim);
            this._processJsonlLine(entry, tailTrim, claims);
            consumedOffset = pos;
          } catch {
            // Partial write in progress; retry on next poll
          }
        }
      }

      entry.offset = consumedOffset;
      entry.size = st.size;
      entry.mtimeMs = st.mtimeMs;
      entry.hydrating = !atEnd;
      if (!entry.lastEventAtMs) entry.lastEventAtMs = st.mtimeMs;
      if (!entry.createdAtMs) entry.createdAtMs = st.birthtimeMs || st.mtimeMs;
      const released = reset && prev ? this._releaseUsage(filePath, prev.usageIds, entry.usageIds) : false;
      for (const key of claims) this.usageOwners.set(key, filePath);
      this.fileCache.set(filePath, entry);
      if (released) this._adoptOrphanUsage();
      return { changed: true, bytesRead: totalRead };
    } catch {
      return { changed: false, bytesRead: totalRead };
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
      }
    }
  }

  _scheduleBackfill() {
    if (this.backfillTimer || this.backfillQueue.length === 0) return;
    this.backfillTimer = setTimeout(() => {
      this.backfillTimer = null;
      const item = this.backfillQueue[0];
      const st = item ? safeStat(item.fp) : null;
      const res = st ? this._updateFileIncremental(item.fp, item.projectDirName, st, BACKFILL_SLICE_BYTES) : null;
      // A huge log stays at the head of the queue and is read one slice per tick.
      if (!res?.changed || !this.fileCache.get(item.fp)?.hydrating) this.backfillQueue.shift();
      if (res?.changed) {
        this.stateVersion += 1;
        this.dailyCache = { key: '', data: null };
        this._scheduleSaveIndexCache();
      }
      if (this.backfillQueue.length > 0) {
        this._scheduleBackfill();
      }
    }, 35);
    if (typeof this.backfillTimer.unref === 'function') this.backfillTimer.unref();
  }

  refreshIndex(force = false, options = {}) {
    const now = Date.now();
    if (!force && now - this.lastScanAt < (options.summaryOnly ? 850 : 1200)) return false;
    this.lastScanAt = now;

    this.refreshModelCatalog();
    this.refreshDesktopSessions(force);

    const projectsRoot = path.join(this.claudeCodeDir, 'projects');
    if (!fs.existsSync(projectsRoot)) return false;

    const fullFileScan = force || now - this.lastFullFileScanAt >= 20000 || this.projectDirCache.size === 0;
    if (fullFileScan) this.lastFullFileScanAt = now;

    const candidates = [];
    const seen = fullFileScan ? new Set() : null;
    const seenProjectDirs = new Set();

    let projectDirs;
    try {
      projectDirs = fs.readdirSync(projectsRoot, { withFileTypes: true });
    } catch {
      return false;
    }

    // Scan ONLY top-level main conversation JSONLs (<project>/<uuid>.jsonl) — keeps 33GB subagent workflow logs from stalling I/O!
    for (const pEnt of projectDirs) {
      if (!pEnt.isDirectory()) continue;
      const pDir = path.join(projectsRoot, pEnt.name);
      seenProjectDirs.add(pDir);
      const dirStat = safeStat(pDir);
      const cachedDir = this.projectDirCache.get(pDir);
      let fileNames;
      let dirChanged = false;
      if (!force && cachedDir && dirStat && cachedDir.mtimeMs === dirStat.mtimeMs) {
        fileNames = cachedDir.files;
      } else {
        dirChanged = true;
        let items;
        try {
          items = fs.readdirSync(pDir, { withFileTypes: true });
        } catch {
          continue;
        }
        fileNames = [];
        for (const it of items) {
          if (it.isFile() && it.name.endsWith('.jsonl')) fileNames.push(it.name);
        }
        this.projectDirCache.set(pDir, { mtimeMs: dirStat ? dirStat.mtimeMs : 0, files: fileNames });
      }
      for (const name of fileNames) {
        const fp = path.join(pDir, name);
        if (seen) seen.add(fp);
        const cached = this.fileCache.get(fp);
        if (!fullFileScan && !dirChanged && cached && !this.hotFiles.has(fp)) continue;
        const st = safeStat(fp);
        if (!st || st.size === 0) continue;
        const needsRead = !cached || cached.hydrating || cached.size !== st.size || cached.mtimeMs !== st.mtimeMs;
        if (needsRead) {
          this.hotFiles.add(fp);
          const deltaBytes = cached && st.size >= cached.offset ? st.size - cached.offset : st.size;
          candidates.push({ fp, projectDirName: pEnt.name, st, deltaBytes });
        }
      }
    }

    for (const pDir of this.projectDirCache.keys()) {
      if (!seenProjectDirs.has(pDir)) this.projectDirCache.delete(pDir);
    }

    // Prioritize most recently modified conversations first
    candidates.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs);

    let changed = false;
    let syncBytes = 0;
    const syncBudget = options.fullSync ? Number.MAX_SAFE_INTEGER : MAX_SYNC_COLD_BYTES;
    const queuedSet = new Set(this.backfillQueue.map((q) => q.fp));

    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i];
      // Stay within the byte budget so a cold start never blocks the HTTP listener on a huge log; the
      // background slices hydrate the rest hottest-first. Callers without backfill need the top 3 now.
      if ((options.noBackfill && i < 3) || syncBytes + c.deltaBytes <= syncBudget) {
        const res = this._updateFileIncremental(c.fp, c.projectDirName, c.st);
        syncBytes += res.bytesRead;
        if (res.changed) changed = true;
      } else if (!queuedSet.has(c.fp)) {
        this.backfillQueue.push({ fp: c.fp, projectDirName: c.projectDirName });
        queuedSet.add(c.fp);
      }
    }

    if (this.backfillQueue.length > 0 && !options.noBackfill) {
      this._scheduleBackfill();
    }

    if (seen) {
      let released = false;
      for (const [fp, entry] of this.fileCache) {
        if (!seen.has(fp)) {
          this.fileCache.delete(fp);
          this.hotFiles.delete(fp);
          released = this._releaseUsage(fp, entry.usageIds) || released;
          changed = true;
        }
      }
      if (released) this._adoptOrphanUsage();
      this._rebuildHotFiles();
    }

    if (changed) {
      this.stateVersion += 1;
      this.dailyCache = { key: '', data: null };
      this._scheduleSaveIndexCache();
    }
    return changed;
  }

  _buildConversationSummary(entry, now) {
    const desktopMeta = this.desktopByCliId.get(entry.id) || null;
    const modelId = entry.model || desktopMeta?.model || '';
    const modelMeta = this.lookupModel(modelId);
    const projectName = decodeProjectFolderName(entry.projectDirName, desktopMeta?.cwd || entry.cwd || '');
    const title = entry.customTitle || desktopMeta?.title || entry.firstUserPrompt || projectName;

    const maxContextTokens = modelMeta.maxInputTokens || DEFAULT_CONTEXT_WINDOW;
    const contextTokens = entry.latestContextTokens || 0;
    const contextPct = Math.round(clamp((contextTokens / maxContextTokens) * 100, 0, 100) * 10) / 10;

    const totalPrompt = entry.totalInputTokens + entry.totalCacheCreationTokens + entry.totalCacheReadTokens;
    const cacheHitPct =
      totalPrompt > 0 ? Math.round((entry.totalCacheReadTokens / totalPrompt) * 1000) / 10 : 0;

    const latestPrompt =
      entry.latestInputTokens + entry.latestCacheCreationTokens + entry.latestCacheReadTokens;
    const latestCacheHitPct =
      latestPrompt > 0 ? Math.round((entry.latestCacheReadTokens / latestPrompt) * 1000) / 10 : cacheHitPct;

    const lastActivityAt = activityTime(entry, desktopMeta);
    const ageMs = now - lastActivityAt;

    let waitState = null;
    const pendingList = Object.values(entry.pendingToolCalls || {});
    if (desktopMeta?.interruptedAwaitingPerson && ageMs < INTERRUPTED_GRACE_MS) {
      const topTool = pendingList.length ? pendingList[pendingList.length - 1] : null;
      const cls = classifyToolWaitKind(topTool?.name || '');
      waitState = {
        kind: cls.kind,
        label: cls.label,
        toolName: topTool?.name || '',
        summary: topTool?.summary || '',
        projectName,
        convId: entry.id,
        title
      };
    } else if (!entry.hydrating && pendingList.length > 0 && ageMs < RUNNING_TOOL_GRACE_MS) {
      // The JSONL has no live prompt marker: report only tools the current mode would stop and ask about.
      const mode = desktopMeta?.permissionMode || entry.permissionMode || '';
      const topTool = pendingList.findLast((t) => INTERACTIVE_TOOL_RE.test(t.name || '') ||
        (now - (t.tsMs || lastActivityAt) >= 5000 && mayAwaitApproval(t.name, mode, entry.autoApprovedTools)));
      if (topTool) {
        const cls = classifyToolWaitKind(topTool.name);
        waitState = {
          kind: cls.kind,
          label: cls.label,
          toolName: topTool.name,
          summary: topTool.summary || '',
          projectName,
          convId: entry.id,
          title
        };
      }
    }

    const isThinking =
      !waitState &&
      !entry.hydrating &&
      ageMs < (pendingList.length ? RUNNING_TOOL_GRACE_MS : MODEL_REPLY_GRACE_MS) &&
      (entry.lastEventType === 'user' ||
        entry.lastEventType === 'api-request' ||
        entry.lastEventType === 'tool_result' ||
        (entry.lastEventType === 'assistant' && entry.lastStopReason === 'tool_use'));

    let tokPerSec = entry.lastTokPerSec;
    if (Array.isArray(entry.tokPerSecSamples) && entry.tokPerSecSamples.length >= 3) {
      const sorted = [...entry.tokPerSecSamples.slice(-5)].sort((a, b) => a - b);
      tokPerSec = sorted[Math.floor(sorted.length / 2)];
    } else if (!tokPerSec && entry.totalAPIDurationMs >= 1000 && entry.totalOutputTokens >= 30) {
      const avg = Math.round((((entry.totalOutputTokens + entry.totalThinkingTokens) * 1000) / entry.totalAPIDurationMs) * 10) / 10;
      if (avg >= 1 && avg <= 600) tokPerSec = avg;
    }

    return {
      id: entry.id,
      title,
      projectName,
      cwd: desktopMeta?.cwd || '',
      modelId,
      modelLabel: modelMeta.name,
      modelShort: modelMeta.shortName,
      effort: desktopMeta?.effort || this.modelCatalogCache.defaultEffort || '',
      maxContextTokens,
      contextTokens,
      contextPct,
      totalTokens: entry.totalTokens,
      totalInputTokens: entry.totalInputTokens,
      totalCacheCreationTokens: entry.totalCacheCreationTokens,
      totalCacheReadTokens: entry.totalCacheReadTokens,
      totalOutputTokens: entry.totalOutputTokens,
      totalThinkingTokens: entry.totalThinkingTokens,
      totalCostUSD: Math.round((entry.totalCostUSD || 0) * 10000) / 10000,
      cacheHitPct,
      latestCacheHitPct,
      rounds: entry.rounds,
      steps: entry.steps,
      toolCallCount: entry.toolCallCount,
      tokPerSec,
      isThinking,
      turnEndedAt: entry.turnEndedAtMs || 0,
      waitState,
      isArchived: Boolean(desktopMeta?.isArchived),
      lastFocusedAt: desktopMeta?.lastFocusedAt || 0,
      lastActivityAt,
      createdAtMs: entry.createdAtMs || lastActivityAt
    };
  }

  getStatus(options = {}) {
    this.refreshIndex(Boolean(options.force), { noBackfill: Boolean(options.noBackfill), summaryOnly:options.summaryOnly });
    const now = Date.now();
    const quota = this.readPlanUsage();
    const convs = [];
    const waitingAlerts = [];
    let count = 0, latest = null, focused = null, lastActivity = -Infinity, lastFocus = 0, focusedActivity = -Infinity;
    const recentLimit = options.summaryOnly ? 0 : Number.isSafeInteger(options.recentLimit)
      ? clamp(options.recentLimit,0,60) : 60;
    const candidates = [], older = [];
    let requested = null;
    for (const entry of this.fileCache.values()) {
      if (entry.totalTokens === 0 && entry.rounds === 0) continue;
      count++;
      // Only a recent turn can be thinking or waiting. Rank older chats with
      // timestamps before constructing summaries that the UI would discard.
      const desktop = this.desktopByCliId.get(entry.id);
      const at = activityTime(entry, desktop);
      if (at > lastActivity) { latest = entry; lastActivity = at; }
      const focus = !desktop?.isArchived && desktop?.lastFocusedAt;
      if (focus > 0 && (focus > lastFocus || (focus === lastFocus && at > focusedActivity))) {
        focused = entry;
        lastFocus = focus;
        focusedActivity = at;
      }
      if (now - at < ACTIVE_WINDOW_MS) candidates.push(entry);
      else if (recentLimit) older.push({entry,at});
      if (options.convId && options.convId === entry.id) requested = entry;
    }
    if (candidates.length < recentLimit) {
      older.sort((a,b) => b.at-a.at);
      for (const {entry} of older.slice(0,recentLimit-candidates.length)) candidates.push(entry);
    }
    // These three can win even if their log isn't in the visible history.
    for (const item of [latest, focused, requested]) if (item && !candidates.includes(item)) candidates.push(item);
    for (const entry of candidates) {
      const summary = this._buildConversationSummary(entry, now);
      convs.push(summary);
      if (summary.waitState) waitingAlerts.push(summary.waitState);
    }

    convs.sort((a, b) => b.lastActivityAt - a.lastActivityAt);

    let activeConv = null;
    if (options.convId) {
      activeConv = convs.find((c) => c.id === options.convId) || null;
    }
    if (!activeConv) {
      activeConv =
        convs.find((c) => c.isThinking) ||
        convs.find((c) => c.waitState) ||
        convs
          .filter((c) => !c.isArchived && c.lastFocusedAt > 0)
          .sort((a, b) => b.lastFocusedAt - a.lastFocusedAt)[0] ||
        convs[0] ||
        null;
    }

    const daily = this.getDailyTokens({ days: 14, noRefresh: true });

    // activeConv can point at a busy CLI or a background conversation. Only the
    // desktop's most recently focused chat can start a foreground reminder.
    let watchedTurnId = null;
    const isThinking = convs.some(c => c.isThinking);
    if (!waitingAlerts.length && isThinking) {
      const desktop = [...this.desktopByCliId.values()].filter(c => !c.isArchived)
        .sort((a, b) => b.lastFocusedAt - a.lastFocusedAt);
      if (desktop.length === 1 || (desktop.length > 1 && desktop[0].lastFocusedAt > desktop[1].lastFocusedAt)) {
        const chat = convs.find(c => c.id === desktop[0].cliSessionId);
        if (chat?.isThinking) watchedTurnId = JSON.stringify([chat.id, chat.rounds, chat.turnEndedAt || 0]);
      }
    }

    return {
      ok: true,
      ts: now,
      version: this.stateVersion,
      hydratingRemaining: this.backfillQueue.length,
      claudeDesktopDirs: this.desktopDataDirs,
      claudeCodeDir: this.claudeCodeDir,
      defaultModel: this.lookupModel(this.modelCatalogCache.defaultModel),
      quota,
      activeConv,
      watchedTurnId,
      isThinking,
      waitingAlerts,
      today: daily.today,
      ...(options.summaryOnly ? {} : {conversations: convs.slice(0, recentLimit)}),
      totalConversations: count
    };
  }

  getDailyTokens(options = {}) {
    if (!options.noRefresh) {
      this.refreshIndex(Boolean(options.force), { noBackfill: Boolean(options.noBackfill) });
    }
    const reqDays = clamp(parseInt(String(options.days || '126'), 10) || 126, 1, 366);
    const now = new Date();
    const todayKey = formatLocalDateKey(now.getTime());
    const cacheKey = `${this.stateVersion}|${todayKey}|${reqDays}`;
    if (!options.force && this.dailyCache.key === cacheKey && this.dailyCache.data) {
      return { ...this.dailyCache.data, ts: Date.now() };
    }

    const byDate = new Map();
    const getBucket = (dateKey) => {
      let b = byDate.get(dateKey);
      if (!b) {
        b = {
          date: dateKey,
          inputTokens: 0,
          cacheCreateTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          conversations: new Set(),
          rounds: 0,
          steps: 0,
          models: new Map()
        };
        byDate.set(dateKey, b);
      }
      return b;
    };

    let allTimeTotal = 0;
    let allTimeInput = 0;
    let allTimeCacheCreate = 0;
    let allTimeCacheRead = 0;
    let allTimeOutput = 0;

    for (const entry of this.fileCache.values()) {
      for (const [dateKey, d] of Object.entries(entry.dailyUsage || {})) {
        if (!d || (!d.total && !d.rounds)) continue;
        const b = getBucket(dateKey);
        b.inputTokens += d.input || 0;
        b.cacheCreateTokens += d.cacheCreate || 0;
        b.cacheReadTokens += d.cacheRead || 0;
        b.outputTokens += d.output || 0;
        b.totalTokens += d.total || 0;
        b.rounds += d.rounds || 0;
        b.steps += d.steps || 0;
        b.conversations.add(entry.id);
        for (const [mId, tok] of Object.entries(d.models || {})) {
          const label = this.lookupModel(mId).name || mId;
          b.models.set(label, (b.models.get(label) || 0) + tok);
        }

        allTimeTotal += d.total || 0;
        allTimeInput += d.input || 0;
        allTimeCacheCreate += d.cacheCreate || 0;
        allTimeCacheRead += d.cacheRead || 0;
        allTimeOutput += d.output || 0;
      }
    }

    const yesterdayKey = formatLocalDateKey(now.getTime() - 86400000);
    const serializeDay = (dateKey) => {
      const b = byDate.get(dateKey);
      if (!b) {
        return {
          date: dateKey,
          shortDate: dateKey.slice(5),
          weekday: getWeekdayZh(dateKey),
          isToday: dateKey === todayKey,
          isYesterday: dateKey === yesterdayKey,
          totalTokens: 0,
          inputTokens: 0,
          cacheCreateTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          cacheHitPct: 0,
          conversations: 0,
          rounds: 0,
          steps: 0,
          topModel: '',
          models: []
        };
      }
      const promptTok = b.inputTokens + b.cacheCreateTokens + b.cacheReadTokens;
      const cacheHitPct = promptTok > 0 ? Math.round((b.cacheReadTokens / promptTok) * 1000) / 10 : 0;
      const models = [...b.models.entries()]
        .map(([model, tokens]) => ({ model, tokens }))
        .sort((a, b2) => b2.tokens - a.tokens);
      return {
        date: dateKey,
        shortDate: dateKey.slice(5),
        weekday: getWeekdayZh(dateKey),
        isToday: dateKey === todayKey,
        isYesterday: dateKey === yesterdayKey,
        totalTokens: b.totalTokens,
        inputTokens: b.inputTokens,
        cacheCreateTokens: b.cacheCreateTokens,
        cacheReadTokens: b.cacheReadTokens,
        outputTokens: b.outputTokens,
        cacheHitPct,
        conversations: b.conversations.size,
        rounds: b.rounds,
        steps: b.steps,
        topModel: models[0]?.model || '',
        models
      };
    };

    const days = [];
    for (let i = reqDays - 1; i >= 0; i--) {
      const dt = new Date(now.getTime() - i * 86400000);
      days.push(serializeDay(formatLocalDateKey(dt.getTime())));
    }

    let streakDays = 0;
    for (let i = 0; i < 365; i++) {
      const key = formatLocalDateKey(now.getTime() - i * 86400000);
      const b = byDate.get(key);
      if (b && b.totalTokens > 0) streakDays += 1;
      else if (i > 0) break;
    }

    const allPrompt = allTimeInput + allTimeCacheCreate + allTimeCacheRead;
    const payload = {
      ok: true,
      ts: Date.now(),
      hydratingRemaining: this.backfillQueue.length,
      days,
      today: serializeDay(todayKey),
      yesterday: serializeDay(yesterdayKey),
      streakDays,
      allTime: {
        totalTokens: allTimeTotal,
        inputTokens: allTimeInput,
        cacheCreateTokens: allTimeCacheCreate,
        cacheReadTokens: allTimeCacheRead,
        outputTokens: allTimeOutput,
        cacheHitPct: allPrompt > 0 ? Math.round((allTimeCacheRead / allPrompt) * 1000) / 10 : 0,
        activeDays: byDate.size
      }
    };
    this.dailyCache = { key: cacheKey, data: payload };
    return payload;
  }

  // Read a log to its end now and commit it like a background slice would.
  _readToEnd(fp, projectDirName, st = safeStat(fp)) {
    if (!st || !st.size || !this._updateFileIncremental(fp, projectDirName, st).changed) return;
    if (!this.fileCache.get(fp)?.hydrating) this.backfillQueue = this.backfillQueue.filter((q) => q.fp !== fp);
    this.stateVersion += 1;
    this.dailyCache = { key: '', data: null };
    this._scheduleSaveIndexCache();
  }

  // Handoff and breakdown are one-off user requests about a whole session, and the live session is often the
  // log too big for the cold sync budget: read the chosen log to its end now instead of waiting for backfill.
  _requestTarget(convId) {
    this.refreshIndex(false);
    // Without convId: the newest fully read session; a part-read one only if nothing else is (e.g. reads keep failing).
    const pick = () => {
      let best = null;
      for (const e of this.fileCache.values()) {
        if (convId) {
          if (e.id === convId) return e;
        } else if (!best || (best.hydrating && !e.hydrating) ||
            (!e.hydrating === !best.hydrating && e.lastEventAtMs > best.lastEventAtMs)) {
          best = e;
        }
      }
      return best;
    };
    let target = pick();
    if (convId && !target) {
      const q = this.backfillQueue.find((x) => path.basename(x.fp, '.jsonl') === convId);
      if (q) this._readToEnd(q.fp, q.projectDirName);
      target = pick();
    } else if (!convId) {
      // Unread or part-read logs rank by file mtime; finish the newest ones that could beat the best parsed session.
      const unread = new Map(this.backfillQueue.map((q) => [q.fp, q.projectDirName]));
      for (const e of this.fileCache.values()) if (e.hydrating) unread.set(e.filePath, e.projectDirName);
      const ranked = [...unread].map(([fp, dir]) => ({ fp, dir, st: safeStat(fp) })).filter((x) => x.st)
        .sort((a, b) => b.st.mtimeMs - a.st.mtimeMs);
      for (const x of ranked.slice(0, 3)) {
        if (target && !target.hydrating && x.st.mtimeMs <= target.lastEventAtMs) break;
        this._readToEnd(x.fp, x.dir, x.st);
        target = pick();
      }
    }
    if (!target) return null;
    this._readToEnd(target.filePath, target.projectDirName); // lines appended since the last (throttled) scan
    return this.fileCache.get(target.filePath) || target;
  }

  getContextBreakdown(convId) {
    const target = this._requestTarget(convId);
    if (!target) {
      return { ok: false, error: '未找到匹配的 Claude 会话记录' };
    }

    const summary = this._buildConversationSummary(target, Date.now());
    const bb = target.breakdownBytes || {};
    const totalBytes = Math.max(
      1,
      (bb.userText || 0) +
        (bb.assistantText || 0) +
        (bb.thinking || 0) +
        (bb.toolCalls || 0) +
        (bb.toolResults || 0)
    );

    const categories = [
      { key: 'userText', label: '用户输入', bytes: bb.userText || 0 },
      { key: 'assistantText', label: 'Claude 回复', bytes: bb.assistantText || 0 },
      { key: 'thinking', label: '深度思考', bytes: bb.thinking || 0 },
      { key: 'toolCalls', label: '工具调用参数', bytes: bb.toolCalls || 0 },
      { key: 'toolResults', label: '工具返回结果', bytes: bb.toolResults || 0 }
    ].map((c) => ({
      ...c,
      pct: Math.round((c.bytes / totalBytes) * 1000) / 10,
      estTokens: Math.round((summary.contextTokens * c.bytes) / totalBytes)
    }));

    const topTools = Object.entries(target.toolCounts || {})
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10);

    return {
      ok: true,
      conversation: summary,
      latestStep: {
        inputTokens: target.latestInputTokens,
        cacheCreationTokens: target.latestCacheCreationTokens,
        cacheReadTokens: target.latestCacheReadTokens,
        outputTokens: target.latestOutputTokens,
        thinkingTokens: target.latestThinkingTokens,
        contextTokens: target.latestContextTokens
      },
      categories,
      topTools,
      modifiedFiles: target.modifiedFiles.slice(-15)
    };
  }

  buildHandoffSummary(convId) {
    const target = this._requestTarget(convId);
    if (!target) {
      return { ok: false, error: '暂无可生成交接提示词的 Claude 会话' };
    }

    const summary = this._buildConversationSummary(target, Date.now());
    const lines = [
      `# Claude 会话交接上下文（${summary.projectName}）`,
      '',
      `- **原会话主题**：${summary.title}`,
      `- **工作目录**：\`${summary.cwd || target.projectDirName}\``,
      `- **原使用模型**：${summary.modelLabel}${summary.effort ? ` (${summary.effort})` : ''}`,
      `- **当前上下文占用**：${summary.contextPct}%（${summary.contextTokens.toLocaleString()} / ${summary.maxContextTokens.toLocaleString()} tokens，累计缓存命中 ${summary.cacheHitPct}%）`,
      ''
    ];

    if (target.recentUserPrompts.length > 0) {
      lines.push('## 最近核心需求');
      target.recentUserPrompts.slice(-5).forEach((p, idx) => lines.push(`${idx + 1}. ${p}`));
      lines.push('');
    }
    if (target.modifiedFiles.length > 0) {
      lines.push('## 已修改的关键文件');
      target.modifiedFiles.slice(-12).forEach((f) => lines.push(`- \`${f}\``));
      lines.push('');
    }
    if (target.recentCommands.length > 0) {
      lines.push('## 最近执行命令');
      target.recentCommands.slice(-5).forEach((c) => lines.push(`- \`${c}\``));
      lines.push('');
    }
    if (target.lastAssistantSnippet) {
      lines.push('## 上一轮最新进展');
      lines.push(target.lastAssistantSnippet);
      lines.push('');
    }
    lines.push('## 交接要求');
    lines.push('请基于以上进度继续完成当前任务，先核对关键文件现状，不要重复已完成的工作。');

    return {
      ok: true,
      convId: summary.id,
      title: summary.title,
      projectName: summary.projectName,
      markdown: lines.join('\n')
    };
  }
}

module.exports = {
  ClaudeTelemetryEngine,
  resolveClaudeCodeDir,
  resolveClaudeDesktopDataDirs,
  resolveObserverStateDir,
  decodeProjectFolderName,
  fallbackModelMeta,
  formatLocalDateKey
};
