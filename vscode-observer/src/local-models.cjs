'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const { createInterface } = require('node:readline');

const PROVIDER_DEFS = Object.freeze([
  { id: 'chatgpt', label: 'ChatGPT', badge: 'GPT / Codex', persona: 'codex', host: 'codex' },
  { id: 'claude', label: 'Claude', badge: 'Anthropic', persona: 'claude', host: 'claude' },
  { id: 'gemini', label: 'Gemini', badge: 'Google', persona: 'gemini', host: 'gemini' },
  { id: 'other', label: '其他模型', badge: 'VS Code', persona: 'codex', host: null }
]);

function providerForModel(model) {
  if (!model) return 'chatgpt';
  if (model.providerGroup && ['chatgpt', 'claude', 'gemini', 'other'].includes(model.providerGroup)) {
    return model.providerGroup;
  }
  if (model.vendor === 'codex-cli') return 'chatgpt';
  if (model.vendor === 'claude-cli') return 'claude';
  if (model.vendor === 'gemini-cli') return 'gemini';
  const fields = [model.family, model.id, model.name, model.vendor].filter(Boolean).join(' ');
  if (/(?:^|[^a-z0-9])(?:claude|anthropic|opus|sonnet|haiku|fable)(?=$|[^a-z])/i.test(fields)) return 'claude';
  if (/(?:^|[^a-z0-9])gemini(?=$|[^a-z])/i.test(fields)) return 'gemini';
  if (/(?:^|[^a-z0-9])(?:codex|(?:chat)?gpt|openai|o[134]|astra|sol)(?=$|[^a-z])/i.test(fields)) return 'chatgpt';
  return 'other';
}

function parseCmdShim(cmdFile) {
  try {
    const raw = fs.readFileSync(cmdFile, 'utf8');
    const dir = path.dirname(cmdFile);
    const m = /"%_prog%"\s+"%dp0%\\([^"]+)"/i.exec(raw) || /"%dp0%\\([^"]+\.(?:c?js|mjs))"/i.exec(raw);
    if (!m) return null;
    const scriptPath = path.resolve(dir, m[1]);
    if (!fs.existsSync(scriptPath)) return null;
    const localNode = path.join(dir, 'node.exe');
    if (fs.existsSync(localNode)) {
      return { command: localNode, prefixArgs: [scriptPath], useElectronNode: false };
    }
    return { command: process.execPath, prefixArgs: [scriptPath], useElectronNode: true };
  } catch {
    return null;
  }
}

function splitPathEnv(env = process.env) {
  const raw = env.PATH || env.Path || '';
  const dirs = raw.split(path.delimiter).map(s => s.trim()).filter(Boolean);
  const home = os.homedir();
  if (process.platform === 'win32') {
    const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
    dirs.push(path.join(appData, 'npm'), path.join(home, '.local', 'bin'));
  } else {
    dirs.push(path.join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin');
  }
  return [...new Set(dirs)];
}

function findExecutableInDirs(baseName, dirs) {
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', ''] : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const full = path.join(dir, baseName + ext);
      try {
        if (!fs.existsSync(full) || !fs.statSync(full).isFile()) continue;
        if (ext.toLowerCase() === '.cmd') {
          const parsed = parseCmdShim(full);
          if (parsed) return parsed;
          continue;
        }
        return { command: full, prefixArgs: [], useElectronNode: false };
      } catch {}
    }
  }
  return null;
}

function resolveCodexHome(env = process.env, homeDir = os.homedir()) {
  const custom = env.CODEX_HOME && env.CODEX_HOME.trim();
  if (custom && fs.existsSync(custom)) return custom;
  return path.join(homeDir, '.codex');
}

function resolveCodexRunner(env = process.env, homeDir = os.homedir()) {
  const dirs = splitPathEnv(env);
  if (process.platform === 'darwin') {
    for (const appRoot of [path.join(homeDir, 'Applications'), '/Applications']) {
      for (const appName of ['Codex.app', 'ChatGPT.app']) {
        dirs.push(path.join(appRoot, appName, 'Contents', 'Resources'));
      }
    }
  }
  const codexHome = resolveCodexHome(env, homeDir);
  dirs.push(path.join(codexHome, 'plugins', '.plugin-appserver'));
  const fromPath = findExecutableInDirs('codex', dirs);
  if (fromPath) return fromPath;
  const cfgFile = path.join(codexHome, 'config.toml');
  try {
    if (fs.existsSync(cfgFile)) {
      const raw = fs.readFileSync(cfgFile, 'utf8');
      const m = /^\s*CODEX_CLI_PATH\s*=\s*['"]([^'"]+)['"]/m.exec(raw);
      if (m && fs.existsSync(m[1])) {
        return { command: m[1], prefixArgs: [], useElectronNode: false };
      }
    }
  } catch {}
  return null;
}

function resolveClaudeRunner(extensionPath = '', env = process.env, homeDir = os.homedir()) {
  const dirs = splitPathEnv(env);
  const fromPath = findExecutableInDirs('claude', dirs);
  if (fromPath) return fromPath;

  const extRoots = new Set([
    path.join(homeDir, '.vscode', 'extensions'),
    path.join(homeDir, '.cursor', 'extensions'),
    path.join(homeDir, '.antigravity', 'extensions'),
    path.join(homeDir, '.windsurf', 'extensions')
  ]);
  if (extensionPath) extRoots.add(path.dirname(extensionPath));
  const binName = process.platform === 'win32' ? 'claude.exe' : 'claude';
  const found = [];
  for (const root of extRoots) {
    try {
      if (!fs.existsSync(root)) continue;
      for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
        if (!ent.isDirectory() || !/^anthropic\.claude-code-/i.test(ent.name)) continue;
        const bin = path.join(root, ent.name, 'resources', 'native-binary', binName);
        if (fs.existsSync(bin)) {
          const mtime = fs.statSync(bin).mtimeMs;
          found.push({ bin, mtime });
        }
      }
    } catch {}
  }
  found.sort((a, b) => b.mtime - a.mtime);
  return found.length ? { command: found[0].bin, prefixArgs: [], useElectronNode: false } : null;
}

function resolveGeminiRunner(env = process.env) {
  return findExecutableInDirs('gemini', splitPathEnv(env));
}

function formatClaudeDisplayName(id) {
  const clean = String(id || '').trim();
  if (!clean) return clean;
  if (clean === 'opus') return 'Claude Opus (默认最新)';
  if (clean === 'sonnet') return 'Claude Sonnet (默认最新)';
  if (clean === 'haiku') return 'Claude Haiku (快速)';
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d+))?(?:-\d{8})?$/i.exec(clean);
  if (m) {
    const tier = m[1].charAt(0).toUpperCase() + m[1].slice(1).toLowerCase();
    const ver = m[3] ? `${m[2]}.${m[3]}` : m[2];
    return `Claude ${tier} ${ver}`;
  }
  return clean;
}

function formatCodexDisplayName(slug, displayName) {
  if (displayName && typeof displayName === 'string' && displayName.trim()) return displayName.trim();
  return String(slug || '').replace(/^gpt-/i, 'GPT-');
}

function formatGeminiDisplayName(id) {
  const s = String(id || '').trim();
  if (s === 'auto') return 'Gemini Auto';
  return s.replace(/^gemini-/i, 'Gemini ').replace(/-/g, ' ').replace(/\b([a-z])/g, c => c.toUpperCase());
}

function killProcessTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32' && child.pid) {
    try {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.unref?.();
      return;
    } catch {}
  }
  try { child.kill('SIGTERM'); } catch {}
}

function buildConversationPrompt(messages) {
  const header = [
    '你是 VS Code 中的编程搭档「基米」。',
    '请直接阅读用户给出的代码选区与对话记录，用简体中文给出准确、清晰的分析或解答。',
    '注意：当前处于窗口只读对话模式，请直接输出文字与代码建议，不要尝试修改本地文件或运行外部命令。'
  ].join('\n');
  const turns = messages.map(msg => {
    const speaker = msg.role === 'assistant' ? '基米' : '用户';
    return `【${speaker}】\n${msg.text}`;
  });
  return `${header}\n\n${turns.join('\n\n')}\n\n请直接回复最后一条【用户】提问：`;
}

function spawnCliStream(runner, cliArgs, stdinText, token, parseLine, finalizeFallback) {
  const env = { ...process.env };
  if (runner.useElectronNode) env.ELECTRON_RUN_AS_NODE = '1';
  else delete env.ELECTRON_RUN_AS_NODE;

  const child = spawn(runner.command, [...runner.prefixArgs, ...cliArgs], {
    cwd: os.tmpdir(),
    env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe']
  });

  const queue = [];
  let notify = null;
  let finished = false;
  let streamError = null;
  let stderrBuf = '';
  let emittedAny = false;

  const push = chunk => {
    if (!chunk) return;
    emittedAny = true;
    queue.push(chunk);
    if (notify) {
      const fn = notify;
      notify = null;
      fn();
    }
  };

  const wake = () => {
    if (notify) {
      const fn = notify;
      notify = null;
      fn();
    }
  };

  let cancelSub = null;
  let cancelPoll = null;
  const onCancel = () => killProcessTree(child);
  if (token) {
    if (token.isCancellationRequested) onCancel();
    else if (typeof token.onCancellationRequested === 'function') {
      cancelSub = token.onCancellationRequested(onCancel);
    } else {
      cancelPoll = setInterval(() => {
        if (token.isCancellationRequested) onCancel();
      }, 100);
      cancelPoll.unref?.();
    }
  }

  child.stderr.on('data', chunk => {
    if (stderrBuf.length < 8192) stderrBuf += chunk.toString('utf8');
  });

  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', line => {
    try {
      parseLine(line, push, errMsg => { if (errMsg) streamError = new Error(errMsg); });
    } catch {}
  });

  child.once('error', err => {
    streamError = err;
    finished = true;
    wake();
  });

  child.once('close', code => {
    rl.close();
    if (cancelSub?.dispose) cancelSub.dispose();
    if (cancelPoll) clearInterval(cancelPoll);
    if (!emittedAny && finalizeFallback) {
      try {
        const fb = finalizeFallback();
        if (fb) push(fb);
      } catch {}
    }
    if (!emittedAny && !streamError && code !== 0 && !token?.isCancellationRequested) {
      const cleanErr = stderrBuf.trim().split(/\r?\n/).slice(-4).join(' ').slice(0, 260);
      streamError = new Error(cleanErr || `模型命令退出（状态码 ${code}）`);
    }
    finished = true;
    wake();
  });

  try {
    child.stdin.write(stdinText, 'utf8');
    child.stdin.end();
  } catch {}

  return (async function* () {
    while (true) {
      while (queue.length) yield queue.shift();
      if (finished) break;
      await new Promise(r => { notify = r; });
    }
    while (queue.length) yield queue.shift();
    if (streamError && !token?.isCancellationRequested) throw streamError;
  })();
}

function createCliModelHandle({ id, name, kind, runner, maxInputTokens }) {
  const meta = {
    codex: { vendor: 'codex-cli', providerLabel: 'ChatGPT', persona: 'codex', providerGroup: 'chatgpt' },
    claude: { vendor: 'claude-cli', providerLabel: 'Claude', persona: 'claude', providerGroup: 'claude' },
    gemini: { vendor: 'gemini-cli', providerLabel: 'Gemini', persona: 'gemini', providerGroup: 'gemini' }
  }[kind];

  return {
    id,
    name,
    vendor: meta.vendor,
    providerLabel: meta.providerLabel,
    family: id,
    version: 'cli',
    persona: meta.persona,
    providerGroup: meta.providerGroup,
    isLocalCli: true,
    maxInputTokens: maxInputTokens || 200000,
    async countTokens(message) {
      const text = typeof message === 'string' ? message : (message?.text || '');
      return Math.max(1, Math.ceil(Buffer.byteLength(text, 'utf8') / 3.2));
    },
    async sendRequest(messages, _options, token) {
      const prompt = buildConversationPrompt(messages);
      if (kind === 'codex') {
        const outTmp = path.join(os.tmpdir(), `jimi-codex-${process.pid}-${crypto.randomBytes(6).toString('hex')}.txt`);
        const seenLengths = new Map();
        const args = [
          'exec', '-m', id, '-s', 'read-only',
          '--skip-git-repo-check', '--ephemeral', '--color', 'never',
          '--json', '-o', outTmp, '-'
        ];
        const text = spawnCliStream(
          runner,
          args,
          prompt,
          token,
          (line, push, onError) => {
            if (!line.trim().startsWith('{')) return;
            const ev = JSON.parse(line);
            if (ev.type === 'error' && ev.message) {
              onError(ev.message);
              return;
            }
            if ((ev.type === 'item.updated' || ev.type === 'item.completed') &&
                ev.item?.type === 'agent_message' && typeof ev.item.text === 'string') {
              const itemId = ev.item.id || 'default';
              const prev = seenLengths.get(itemId) || 0;
              if (ev.item.text.length > prev) {
                push(ev.item.text.slice(prev));
                seenLengths.set(itemId, ev.item.text.length);
              }
            } else if (ev.msg?.type === 'agent_message_delta' && typeof ev.msg.delta === 'string') {
              push(ev.msg.delta);
            }
          },
          () => {
            try {
              if (!fs.existsSync(outTmp)) return '';
              const content = fs.readFileSync(outTmp, 'utf8');
              return content;
            } finally {
              fs.rmSync(outTmp, { force: true });
            }
          }
        );
        return {
          text: (async function* () {
            try {
              for await (const chunk of text) yield chunk;
            } finally {
              fs.rmSync(outTmp, { force: true });
            }
          })()
        };
      }

      if (kind === 'claude') {
        let sawDelta = false;
        let resultText = '';
        const args = [
          '-p', '--model', id, '--tools', '',
          '--no-session-persistence', '--output-format', 'stream-json',
          '--verbose', '--include-partial-messages'
        ];
        const text = spawnCliStream(
          runner,
          args,
          prompt,
          token,
          (line, push, onError) => {
            if (!line.trim().startsWith('{')) return;
            const ev = JSON.parse(line);
            if (ev.type === 'stream_event' && ev.event?.type === 'content_block_delta' &&
                ev.event.delta?.type === 'text_delta' && typeof ev.event.delta.text === 'string') {
              sawDelta = true;
              push(ev.event.delta.text);
            } else if (ev.type === 'result') {
              if (ev.is_error && ev.result) onError(String(ev.result));
              else if (typeof ev.result === 'string') resultText = ev.result;
            }
          },
          () => (!sawDelta ? resultText : '')
        );
        return { text };
      }

      // gemini
      let plainFallback = '';
      const args = [
        '-m', id, '--approval-mode', 'plan', '-e', 'none',
        '-o', 'stream-json',
        '-p', '请根据标准输入中的代码与对话上下文直接用简体中文回答最后一条提问，不要调用工具。'
      ];
      const text = spawnCliStream(
        runner,
        args,
        prompt,
        token,
        (line, push, onError) => {
          const trimmed = line.trim();
          if (!trimmed) return;
          if (!trimmed.startsWith('{')) {
            if (!/^Loaded cached credentials/i.test(trimmed)) plainFallback += (plainFallback ? '\n' : '') + line;
            return;
          }
          const ev = JSON.parse(trimmed);
          if (ev.type === 'error' && (ev.message || ev.error?.message)) {
            onError(ev.message || ev.error.message);
          } else if (ev.type === 'message' && ev.role === 'assistant' && typeof ev.content === 'string') {
            push(ev.content);
          }
        },
        () => plainFallback
      );
      return { text };
    }
  };
}

function readCodexModelEntries(codexHome) {
  const entries = [];
  const seen = new Set();
  const add = (id, name) => {
    const slug = String(id || '').trim();
    if (!slug || seen.has(slug) || /auto-review/i.test(slug)) return;
    seen.add(slug);
    entries.push({ id: slug, name: formatCodexDisplayName(slug, name) });
  };

  let configuredModel = '';
  try {
    const cfgPath = path.join(codexHome, 'config.toml');
    if (fs.existsSync(cfgPath)) {
      const m = /^\s*model\s*=\s*['"]([^'"]+)['"]/m.exec(fs.readFileSync(cfgPath, 'utf8'));
      if (m) configuredModel = m[1].trim();
    }
  } catch {}

  const rawList = [];
  try {
    const cachePath = path.join(codexHome, 'models_cache.json');
    if (fs.existsSync(cachePath)) {
      const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      if (Array.isArray(parsed?.models)) {
        for (const item of parsed.models) {
          if (item?.slug) rawList.push({ id: item.slug, name: item.display_name || item.slug });
        }
      }
    }
  } catch {}

  // Prioritize flagship 6.2 Astra / Sol and user's configured default first
  const priorityIds = ['gpt-6.2-astra', 'gpt-6.2-sol', configuredModel].filter(Boolean);
  for (const pid of priorityIds) {
    const hit = rawList.find(m => m.id === pid);
    if (hit) add(hit.id, hit.name);
    else if (pid === configuredModel) add(pid, formatCodexDisplayName(pid));
  }
  for (const item of rawList) add(item.id, item.name);
  if (!entries.length) {
    add('gpt-6.2-astra', 'GPT-6.2-Astra');
    add('gpt-6.2-sol', 'GPT-6.2-Sol');
    add('gpt-6.1-sol', 'GPT-6.1-Sol');
  }
  return entries;
}

function readClaudeModelEntries(homeDir = os.homedir(), env = process.env) {
  const entries = [];
  const seen = new Set();
  const add = (id, label) => {
    const slug = String(id || '').trim();
    if (!slug || seen.has(slug)) return;
    seen.add(slug);
    entries.push({ id: slug, name: label || formatClaudeDisplayName(slug) });
  };

  let settingsModel = '';
  const fromSettings = [];
  try {
    const settingsPath = path.join(homeDir, '.claude', 'settings.json');
    if (fs.existsSync(settingsPath)) {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      if (typeof parsed?.model === 'string') settingsModel = parsed.model.trim();
      if (parsed?.modelSettings && typeof parsed.modelSettings === 'object') {
        fromSettings.push(...Object.keys(parsed.modelSettings));
      }
    }
  } catch {}

  const observed = [];
  try {
    const stateDir = env.CLAUDE_OBSERVER_DATA_DIR || (process.platform === 'darwin'
      ? path.join(homeDir, 'Library', 'Application Support', 'claude-observer')
      : path.join(env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local'), 'claude-observer'));
    const cacheFile = path.join(stateDir, 'index_cache.json');
    if (fs.existsSync(cacheFile)) {
      const raw = fs.readFileSync(cacheFile, 'utf8').slice(0, 512 * 1024);
      const matches = raw.match(/"claude-[a-z0-9.-]{2,40}"/gi) || [];
      for (const token of matches) observed.push(token.slice(1, -1));
    }
  } catch {}

  for (const id of fromSettings) add(id);
  for (const id of observed) add(id);
  for (const [id, name] of [
    ['claude-opus-5-5', 'Claude Opus 5.5'],
    ['claude-sonnet-5-5', 'Claude Sonnet 5.5'],
    ['claude-sonnet-4-6', 'Claude Sonnet 4.6'],
    ['claude-haiku-4-5', 'Claude Haiku 4.5'],
    ['opus', 'Claude Opus (默认最新)'],
    ['sonnet', 'Claude Sonnet (默认最新)'],
    ['haiku', 'Claude Haiku (快速)']
  ]) {
    add(id, name);
  }
  if (settingsModel && !seen.has(settingsModel)) add(settingsModel);
  return entries;
}

let geminiCachedList = null;
let geminiRefreshing = false;

function refreshGeminiModelsInBackground(runner) {
  if (geminiRefreshing || !runner) return;
  geminiRefreshing = true;
  const env = { ...process.env };
  if (runner.useElectronNode) env.ELECTRON_RUN_AS_NODE = '1';
  else delete env.ELECTRON_RUN_AS_NODE;
  execFile(runner.command, [...runner.prefixArgs, '--list-models'], {
    env,
    windowsHide: true,
    timeout: 8000
  }, (err, stdout) => {
    geminiRefreshing = false;
    if (err || typeof stdout !== 'string') return;
    const parsed = [];
    const seen = new Set();
    for (const line of stdout.split(/\r?\n/)) {
      const m = /^([a-z0-9][a-z0-9._-]+)\s+\(([^)]+)\)\s*$/i.exec(line.trim());
      if (!m) continue;
      const id = m[1].trim();
      if (seen.has(id)) continue;
      seen.add(id);
      parsed.push({ id, name: id === 'auto' ? 'Gemini Auto' : formatGeminiDisplayName(id) });
    }
    if (parsed.length) {
      // Put explicit concrete models ahead of 'auto' so the user immediately sees versioned models
      parsed.sort((a, b) => (a.id === 'auto') - (b.id === 'auto'));
      geminiCachedList = parsed;
    }
  });
}

function readGeminiModelEntries(runner) {
  refreshGeminiModelsInBackground(runner);
  if (geminiCachedList && geminiCachedList.length) return geminiCachedList;
  return [
    { id: 'gemini-3.5-flash', name: 'Gemini 3.5 Flash' },
    { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
    { id: 'gemini-3.1-flash-lite', name: 'Gemini 3.1 Flash Lite' },
    { id: 'auto', name: 'Gemini Auto' }
  ];
}

let discoveryCache = { until: 0, key: '', handles: [] };

function discoverLocalCliModels({ extensionPath = '', homeDir = os.homedir(), env = process.env } = {}) {
  const cacheKey = `${extensionPath}|${homeDir}`;
  const now = Date.now();
  if (discoveryCache.key === cacheKey && now < discoveryCache.until) {
    return discoveryCache.handles;
  }

  const handles = [];
  const codexRunner = resolveCodexRunner(env, homeDir);
  if (codexRunner) {
    const codexHome = resolveCodexHome(env, homeDir);
    for (const item of readCodexModelEntries(codexHome)) {
      handles.push(createCliModelHandle({
        id: item.id,
        name: item.name,
        kind: 'codex',
        runner: codexRunner,
        maxInputTokens: 258000
      }));
    }
  }

  const claudeRunner = resolveClaudeRunner(extensionPath, env, homeDir);
  if (claudeRunner) {
    for (const item of readClaudeModelEntries(homeDir, env)) {
      handles.push(createCliModelHandle({
        id: item.id,
        name: item.name,
        kind: 'claude',
        runner: claudeRunner,
        maxInputTokens: 200000
      }));
    }
  }

  const geminiRunner = resolveGeminiRunner(env);
  if (geminiRunner) {
    for (const item of readGeminiModelEntries(geminiRunner)) {
      handles.push(createCliModelHandle({
        id: item.id,
        name: item.name,
        kind: 'gemini',
        runner: geminiRunner,
        maxInputTokens: 1000000
      }));
    }
  }

  discoveryCache = { until: now + 10000, key: cacheKey, handles };
  return handles;
}

const localQuotaCache = new Map();

function formatObserverLimits(limits) {
  if (!Array.isArray(limits) || !limits.length) return '';
  const parts = [];
  for (const item of limits) {
    if (!item || typeof item.remaining !== 'number' || !Number.isFinite(item.remaining)) continue;
    const pct = Math.round(item.remaining * 10) / 10;
    parts.push(`${item.label || '当前窗口'}剩余 ${pct}%`);
  }
  return parts.join('\n');
}

function readGeminiSummaryFallback(home) {
  try {
    const file = path.join(home, 'gemini-summary.json');
    if (!fs.existsSync(file)) return '';
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    const groups = saved?.quota?.groups;
    if (!Array.isArray(groups) || !groups.length) return '';
    const gemGroup = groups.find(g => g.key === 'gemini' || g.family === 'gemini') || groups[0];
    const buckets = Array.isArray(gemGroup?.buckets) ? gemGroup.buckets : [];
    const names = { '5h': '5 小时', weekly: '每周', daily: '每日', monthly: '每月' };
    const lines = [];
    for (const b of buckets) {
      if (b.disabled) continue;
      if (b.resetMs && b.resetMs <= Date.now()) continue;
      const pct = typeof b.remainingPct === 'number' ? Math.round(b.remainingPct * 10) / 10 : null;
      if (pct === null) continue;
      lines.push(`${names[b.windowKind] || b.windowKind || '额度'}剩余 ${pct}%`);
    }
    return lines.join('\n');
  } catch {
    return '';
  }
}

async function readLocalObserverQuota(vendor, { env = process.env, homeDir = os.homedir() } = {}) {
  const hostMap = { 'codex-cli': 'codex', 'claude-cli': 'claude', 'gemini-cli': 'gemini' };
  const host = hostMap[vendor];
  if (!host) return null;

  const cached = localQuotaCache.get(host);
  if (cached && Date.now() < cached.until) return cached.result;

  const base = process.platform === 'darwin'
    ? path.join(homeDir, 'Library', 'Application Support')
    : (env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local'));
  const home = env.JIMI_OBSERVER_HOME || path.join(base, 'JimiObserver');
  const launcher = path.join(home, 'overview.cjs');

  if (!fs.existsSync(launcher)) {
    return { text: '本地 CLI 直连（安装桌面观察台可显示额度）' };
  }

  const result = await new Promise(resolve => {
    execFile(
      process.execPath,
      [launcher, '--status', host],
      {
        cwd: home,
        env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
        windowsHide: true,
        timeout: 10000
      },
      (err, stdout) => {
        if (!err && stdout) {
          try {
            const info = JSON.parse(stdout.trim());
            const formatted = formatObserverLimits(info?.limits);
            if (formatted) {
              resolve({ text: formatted });
              return;
            }
          } catch {}
        }
        if (host === 'gemini') {
          const fb = readGeminiSummaryFallback(home);
          if (fb) {
            resolve({ text: fb });
            return;
          }
        }
        resolve({ text: '本地账户已就绪 · 尚无有效额度样本' });
      }
    );
  });

  localQuotaCache.set(host, { until: Date.now() + 15000, result });
  return result;
}

module.exports = {
  PROVIDER_DEFS,
  providerForModel,
  parseCmdShim,
  createCliModelHandle,
  discoverLocalCliModels,
  readCodexModelEntries,
  readClaudeModelEntries,
  readLocalObserverQuota
};
