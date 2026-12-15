'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createHash, randomBytes} = require('node:crypto');
const {execFile, spawn} = require('node:child_process');
const {createInterface} = require('node:readline');

const UNFILLED_PLACEHOLDER = /\{[a-zA-Z_]\w*\}/;
const MAC_ROLE_FRAMES = {
  codex: {idle: 'idle.png', shy: 'shy.png', playful: 'playful.png'},
  claude: {idle: 'idle.png', shy: 'shy.png', playful: 'tsundere.png'},
  gemini: {idle: 'idle.png', shy: 'xd.png', playful: 'grin.png'}
};

function launchHost(context) {
  const script = path.join(context.extensionPath, 'native', 'widget', 'observer.ps1');
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (!fs.existsSync(script)) throw new Error('缺少浮层组件');
  // An extension host is already running in the editor's own Node runtime.
  // Give the same runtime to the bundled dialogue worker, including in portable installs.
  return spawn(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass',
    '-File', script, '-VSCode', '-NodePath', process.execPath, '-EditorPath', process.execPath,
    '-ExtensionRoot', context.extensionPath], {
    windowsHide: true, cwd: os.tmpdir(), stdio: ['pipe', 'pipe', 'ignore'],
    env: {...process.env, ELECTRON_RUN_AS_NODE: '1'}
  });
}

function createDomFloating(vscode, context, {onPresentation, onAction, onSelectModel, onUnavailable, domConnectTimeoutMs = 15000}) {
  const {
    checkWorkbenchHud,
    buildRoleAssetsPayload,
    readSharedPrefs,
    createDomBridgeServer
  } = require('./workbench-hud.cjs');

  const check = checkWorkbenchHud(vscode.env?.appRoot);
  if (!check.supported) return null;
  const consent = require('./workbench-consent.cjs');
  // VS Code's own files change only after an explicit opt-in (never on signed macOS bundles), and a
  // remembered "暂不" wins over a script still on disk (another window wrote it first, or a restore
  // lacked permission), which is removed again. Either way this window uses the separate widget.
  if (!check.installed || context.globalState?.get?.(consent.CONSENT_KEY) === 'declined') {
    void consent.syncWorkbenchHud(vscode, context, check).catch(() => {});
    return null;
  }

  const secret = randomBytes(6).toString('hex').toLowerCase();
  let bridge = null, port = 0, anchorId = null;
  let visible = false, disposed = false, generation = 0;
  let role = 'codex', model = '', quota = '选定模型后显示', quotaAction = false;
  let modelGroups = [];
  let hudVisible = false, lastAnchor, lastFloating, everConnected = false, connectTimer;
  const sentRoles = new Set();

  function present() {
    const eligible = visible && !!role && !disposed;
    const connected = Boolean(bridge && bridge.isConnected());
    const anchor = eligible && !connected && anchorId ? anchorId : null;
    const floating = Boolean(eligible && connected && hudVisible);
    // A window that opened before the page script was written (other windows during the first
    // enable, or after a VS Code update) never answers. Hand it to the separate widget instead.
    if (anchor && !everConnected && !connectTimer && onUnavailable) {
      connectTimer = setTimeout(() => { if (!disposed && !everConnected) onUnavailable(); }, domConnectTimeoutMs);
      connectTimer.unref?.();
    } else if (!anchor && connectTimer) {
      clearTimeout(connectTimer);
      connectTimer = undefined;
    }
    if (anchor !== lastAnchor || floating !== lastFloating) {
      lastAnchor = anchor;
      lastFloating = floating;
      onPresentation({anchor, floating});
    }
  }

  function pushRoleAssets(targetRole) {
    if (!bridge || !bridge.isConnected() || !targetRole || sentRoles.has(targetRole)) return;
    const payload = buildRoleAssetsPayload(context.extensionPath, targetRole);
    if (payload) {
      sentRoles.add(targetRole);
      bridge.send(payload);
    }
  }

  function pushState() {
    if (!bridge || !bridge.isConnected()) return;
    if (visible && !disposed) pushRoleAssets(role);
    else sentRoles.clear();
    bridge.send({
      type: 'state',
      generation,
      visible: visible && !!role && !disposed,
      discardAssets: !visible,
      role: role || '',
      model,
      quota,
      quotaAction,
      modelGroups,
      prefs: readSharedPrefs()
    });
  }

  bridge = createDomBridgeServer(secret, {
    onConnect() {
      everConnected = true;
      sentRoles.clear();
      pushState();
      present();
    },
    onMessage(raw) {
      if (disposed || raw.length > 2048) return;
      let event;
      try { event = JSON.parse(raw); } catch { return; }
      if (!event || typeof event !== 'object') return;
      // onConnect has already sent the initial state, including for older HUDs that send hello.
      if (event.type === 'visibility' && event.generation === generation && typeof event.visible === 'boolean') {
        hudVisible = event.visible;
        present();
      } else if (visible && role && event.generation === generation) {
        if (event.type === 'selectModel' && typeof event.key === 'string' && event.key.length <= 512) {
          onSelectModel?.(event.key);
        } else if (['menuOpened', 'askSelection', 'pickModel', 'hide'].includes(event.type) ||
            (event.type === 'quotaDetails' && quotaAction)) {
          onAction(event.type);
        }
      }
    },
    onClose() {
      hudVisible = false;
      sentRoles.clear();
      present();
    }
  });

  bridge.listen().then(assignedPort => {
    if (disposed || !assignedPort) return;
    port = assignedPort;
    // Distinct from the Windows widget's "jimi-anchor-" ids, which carry no port or secret.
    anchorId = 'jimi-dom-' + port.toString(16).padStart(4, '0') + secret;
    present();
  }).catch(() => {});

  return {
    setVisible(next) {
      if (disposed || visible === next) return;
      visible = next;
      generation++;
      if (!next) hudVisible = false;
      pushState();
      present();
    },
    setRole(nextRole, nextModel = '', nextQuota = '选定模型后显示') {
      const next = ['codex', 'claude', 'gemini'].includes(nextRole) ? nextRole : null;
      if (disposed || (role === next && nextModel === model && nextQuota === quota && !quotaAction)) return;
      role = next;
      model = String(nextModel).slice(0, 300);
      quota = String(nextQuota).slice(0, 300);
      quotaAction = false;
      pushState();
      present();
    },
    setQuota(text, actionable = false) {
      if (disposed || (quota === text && quotaAction === actionable)) return;
      quota = String(text).slice(0, 300);
      quotaAction = actionable;
      pushState();
    },
    setModelGroups(groups) {
      if (disposed || !Array.isArray(groups)) return;
      modelGroups = groups;
      if (bridge && bridge.isConnected()) {
        bridge.send({ type: 'modelGroups', groups: modelGroups });
      }
    },
    refreshAnchor() {
      pushState();
      present();
      return Boolean(bridge && bridge.isConnected());
    },
    dispose() {
      disposed = true;
      clearTimeout(connectTimer);
      bridge?.close();
      present();
    }
  };
}

function resolveMacEditorBundleIds(vscode) {
  const ids = new Set(['com.microsoft.vscode', 'com.microsoft.vscodeinsiders', 'com.vscodium']);
  const appRoot = vscode.env?.appRoot;
  if (appRoot) {
    const plist = path.resolve(appRoot, '..', '..', 'Info.plist');
    try {
      const xml = fs.readFileSync(plist, 'utf8');
      const m = /<key>CFBundleIdentifier<\/key>\s*<string>([^<\s]+)<\/string>/.exec(xml);
      if (m && m[1]) ids.add(m[1].toLowerCase());
    } catch {}
  }
  return [...ids];
}

const macBuildFailures = new Set();
const MAC_BUILD_FAILED_KEY = 'jimiMacBuildFailed';

function ensureMacWidgetBinary(extensionPath, {
  globalState, failures = macBuildFailures, home = os.homedir(), run = execFile, exists = fs.existsSync
} = {}) {
  const observerHome = process.env.JIMI_OBSERVER_HOME || path.join(home, 'Library', 'Application Support', 'JimiObserver');
  for (const slot of ['panel', 'codex', 'claude']) {
    const candidate = path.join(observerHome, 'mac-runtime', slot, 'JimiWidget');
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.readFileSync(candidate).includes('menuOpened')) return Promise.resolve(candidate);
    } catch {}
  }
  let swiftSrc = path.join(extensionPath, 'native', 'macos', 'Companion.swift');
  if (!fs.existsSync(swiftSrc)) {
    swiftSrc = path.join(path.dirname(extensionPath), 'macos', 'Companion.swift');
  }
  if (!fs.existsSync(swiftSrc)) return Promise.resolve(null);
  const hash = createHash('sha256').update(fs.readFileSync(swiftSrc)).digest('hex').slice(0, 16);
  const cacheDir = path.join(home, 'Library', 'Caches', 'jimi-companion');
  const cachedBin = path.join(cacheDir, 'JimiWidget-' + hash);
  try {
    fs.accessSync(cachedBin, fs.constants.X_OK);
    return Promise.resolve(cachedBin);
  } catch {}
  const arch = {arm64: 'arm64', x64: 'x86_64'}[process.arch];
  // Try one build per source version: never rerun the compiler (or the tools installer that
  // the /usr/bin/xcrun shim offers) on every focus change after it has failed once.
  if (!arch || failures.has(hash) || globalState?.get?.(MAC_BUILD_FAILED_KEY) === hash) return Promise.resolve(null);
  const fail = remember => {
    failures.add(hash);
    if (remember) void Promise.resolve(globalState?.update?.(MAC_BUILD_FAILED_KEY, hash)).catch(() => {});
    return null;
  };
  return new Promise(resolve => {
    // `xcode-select -p` only prints the developer directory and never offers to install anything.
    run('/usr/bin/xcode-select', ['-p'], {timeout: 5000}, (selectErr, stdout) => {
      const devDir = String(stdout || '').trim();
      const hasSwift = Boolean(devDir) && [
        path.join(devDir, 'usr', 'bin', 'swiftc'),
        path.join(devDir, 'Toolchains', 'XcodeDefault.xctoolchain', 'usr', 'bin', 'swiftc')
      ].some(file => exists(file));
      // No Command Line Tools: stay on the status bar portrait for this session, without any prompt.
      if (selectErr || !hasSwift) { resolve(fail(false)); return; }
      try { fs.mkdirSync(cacheDir, {recursive: true, mode: 0o700}); } catch { resolve(fail(false)); return; }
      const tmp = `${cachedBin}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
      run('/usr/bin/xcrun', [
        'swiftc', '-swift-version', '5', '-O', '-target', `${arch}-apple-macos14.0`, swiftSrc, '-o', tmp
      ], {timeout: 90000}, err => {
        if (err) {
          fs.rmSync(tmp, {force: true});
          resolve(fail(true));
          return;
        }
        try {
          fs.chmodSync(tmp, 0o755);
          fs.renameSync(tmp, cachedBin);
          resolve(cachedBin);
        } catch {
          fs.rmSync(tmp, {force: true});
          resolve(fs.existsSync(cachedBin) ? cachedBin : null);
        }
      });
    });
  });
}

function createMacAppKitFloating(vscode, context, options = {}) {
  const {
    onPresentation,
    onAction,
    onSelectModel,
    resolveBinary = () => ensureMacWidgetBinary(context.extensionPath, {globalState: context.globalState}),
    spawnWidget = bin => spawn(bin, ['--host', 'vscode'], {cwd: os.tmpdir(), stdio: ['pipe', 'pipe', 'ignore']})
  } = options;
  const {readSharedPrefs} = require('./workbench-hud.cjs');
  const bundleIds = resolveMacEditorBundleIds(vscode);

  let child = null, reader = null, compiling = false;
  let visible = false, disposed = false, focused = vscode.window.state.focused;
  let role = 'codex', model = '', quota = '选定模型后显示', quotaAction = false;
  let modelGroups = [];
  let widgetReady = false, widgetShown = false, lastFloating, configuredRole = '';
  let dialogue = null;

  function loadDialogue(targetRole) {
    if (!targetRole) { dialogue = null; return; }
    try {
      const mod = require(path.join(context.extensionPath, 'characters', targetRole, 'dialogue.js'));
      dialogue = mod.createDialogue();
    } catch {
      dialogue = null;
    }
  }

  function soundFiles() {
    let soundDir = path.join(context.extensionPath, 'native', 'assets', 'sounds');
    if (!fs.existsSync(soundDir)) {
      soundDir = path.join(path.dirname(context.extensionPath), 'gemini-observer', 'assets', 'sounds');
    }
    if (!fs.existsSync(soundDir)) return {};
    return Object.fromEntries(
      fs.readdirSync(soundDir)
        .filter(n => n.endsWith('.wav'))
        .map(n => [path.basename(n, '.wav'), path.join(soundDir, n)])
    );
  }

  function frameFiles(targetRole) {
    const map = MAC_ROLE_FRAMES[targetRole];
    if (!map) return {};
    const dir = path.join(context.extensionPath, 'characters', targetRole, 'frames');
    const out = {};
    for (const [slot, file] of Object.entries(map)) {
      const full = path.join(dir, file);
      if (fs.existsSync(full)) out[slot] = full;
    }
    return out;
  }

  function statusInset() {
    const shown = vscode.workspace?.getConfiguration?.('workbench.statusBar')?.get?.('visible', true) !== false;
    return shown ? 22 : 0;
  }

  function send(msg) {
    if (child?.stdin?.writable && !child.stdin.destroyed && !child.stdin.writableEnded) {
      child.stdin.write(JSON.stringify(msg) + '\n');
    }
  }

  function present() {
    const eligible = visible && focused && !!role && !disposed;
    const floating = Boolean(eligible && widgetShown);
    if (floating !== lastFloating) {
      lastFloating = floating;
      onPresentation({anchor: null, floating});
    }
  }

  function syncWidget(forceConfig = false) {
    if (!child || !widgetReady) return;
    const eligible = visible && focused && !!role && !disposed;
    if (role && (forceConfig || configuredRole !== role)) {
      configuredRole = role;
      const prefs = readSharedPrefs();
      send({
        type: 'configure',
        bundleIds,
        size: 116,
        rightInset: 14,
        bottomInset: statusInset(),
        shiftYield: true,
        soundEnabled: prefs.enabled,
        volume: prefs.volume,
        soundSet: prefs.set,
        motionMode: prefs.motion,
        bubbleScale: prefs.bubbleScale,
        frames: frameFiles(role),
        sounds: forceConfig ? soundFiles() : undefined,
        menu: {model, quota, quotaAction, ...(modelGroups.length ? {modelGroups} : {})}
      });
    } else if (forceConfig) {
      send({type: 'configure', rightInset: 14, bottomInset: statusInset(), menu: {model, quota, quotaAction, ...(modelGroups.length ? {modelGroups} : {})}});
    }
    send({type: 'state', enabled: eligible, pose: 'idle', menu: {model, quota, quotaAction}});
  }

  // The editor has no 5h quota, context or token readings to fill the shared lines that quote them.
  function nextLines(event) {
    try {
      for (let left = dialogue.pool(event).length; left > 0; left--) {
        const lines = dialogue.next(event);
        if (!lines.some(line => UNFILLED_PLACEHOLDER.test(line))) return lines;
      }
    } catch {}
    dialogue.clearReply();
    return ['……'];
  }

  function handleTap(msg) {
    if (!dialogue || !visible || !focused || !role) return;
    const prefs = readSharedPrefs();
    const durationMs = Math.max(1000, (prefs.bubbleSeconds || 8) * 1000);
    if (msg.combo) {
      const lines = nextLines('playful');
      send({type: 'say', text: lines[0], pose: 'playful', poseMs: 2200, durationMs});
      return;
    }
    const reply = dialogue.takeReply();
    if (reply !== null) {
      send({type: 'say', text: reply, pose: 'shy', poseMs: 1150, durationMs});
      return;
    }
    if (msg.source === 'bubble') return;
    const lines = nextLines('poke');
    send({type: 'say', text: lines[0], pose: 'shy', poseMs: 1150, durationMs});
  }

  function stopChild() {
    const proc = child;
    child = null;
    widgetReady = false;
    widgetShown = false;
    configuredRole = '';
    reader?.close();
    reader = null;
    if (proc) {
      send({type: 'quit'});
      try { proc.stdin.end(); } catch {}
      if (proc.exitCode == null && proc.signalCode == null) {
        const t = setTimeout(() => { try { proc.kill(); } catch {} }, 1500);
        t.unref?.();
        proc.once('close', () => clearTimeout(t));
      }
    }
    present();
  }

  function ensureStarted() {
    if (child || compiling || disposed || !visible || !focused || !role) return;
    compiling = true;
    Promise.resolve(resolveBinary()).then(bin => {
      compiling = false;
      if (!bin || disposed || child || !visible || !focused || !role) return;
      let proc;
      try { proc = spawnWidget(bin); } catch { return; }
      child = proc;
      reader = createInterface({input: proc.stdout, terminal: false});
      reader.on('line', line => {
        if (child !== proc || line.length > 2048) return;
        let ev;
        try { ev = JSON.parse(line); } catch { return; }
        if (!ev || typeof ev !== 'object') return;
        if (ev.type === 'ready') {
          widgetReady = true;
          syncWidget(true);
        } else if (ev.type === 'visibility') {
          widgetShown = Boolean(ev.visible);
          if (!widgetShown) dialogue?.clearReply();
          present();
        } else if (ev.type === 'tap') {
          handleTap(ev);
        } else if (ev.type === 'menuOpened' && visible && focused && role) {
          onAction('menuOpened');
        } else if (ev.type === 'menuAction' && visible && focused && role) {
          const act = ev.action;
          if (act === 'selectModel' && typeof ev.key === 'string' && ev.key.length <= 512) {
            onSelectModel?.(ev.key);
          } else if (['askSelection', 'pickModel', 'hide'].includes(act) || (act === 'quotaDetails' && quotaAction)) {
            onAction(act);
          }
        }
      });
      const reset = () => {
        if (child === proc) {
          child = null;
          widgetReady = false;
          widgetShown = false;
          configuredRole = '';
          present();
        }
      };
      proc.stdin.on('error', reset);
      proc.once('error', reset);
      proc.once('close', reset);
    }).catch(() => { compiling = false; });
  }

  const focusEvents = vscode.window.onDidChangeWindowState(next => {
    if (focused === next.focused) return;
    focused = next.focused;
    if (!focused) {
      widgetShown = false;
      dialogue?.clearReply();
    } else {
      ensureStarted();
    }
    syncWidget(false);
    present();
  });

  loadDialogue(role);

  return {
    setVisible(next) {
      if (disposed || visible === next) return;
      visible = next;
      if (!next) {
        stopChild();
        return;
      }
      ensureStarted();
      syncWidget(false);
      present();
    },
    setRole(nextRole, nextModel = '', nextQuota = '选定模型后显示') {
      const next = ['codex', 'claude', 'gemini'].includes(nextRole) ? nextRole : null;
      if (disposed || (role === next && nextModel === model && nextQuota === quota && !quotaAction)) return;
      const roleChanged = role !== next;
      role = next;
      model = String(nextModel).slice(0, 300);
      quota = String(nextQuota).slice(0, 300);
      quotaAction = false;
      if (roleChanged) loadDialogue(role);
      if (role) ensureStarted();
      syncWidget(roleChanged);
      present();
    },
    setQuota(text, actionable = false) {
      if (disposed || (quota === text && quotaAction === actionable)) return;
      quota = String(text).slice(0, 300);
      quotaAction = actionable;
      if (child && widgetReady) {
        send({type: 'menu', model, quota, quotaAction});
      }
    },
    setModelGroups(groups) {
      if (disposed || !Array.isArray(groups)) return;
      modelGroups = groups;
      if (child && widgetReady) {
        send({type: 'menu', model, quota, quotaAction, modelGroups});
      }
    },
    refreshAnchor() {
      ensureStarted();
      syncWidget(true);
      present();
      return Boolean(child && widgetShown);
    },
    dispose() {
      disposed = true;
      focusEvents.dispose();
      stopChild();
    }
  };
}

function createFloating(vscode, context, options = {}) {
  const customLaunch = Object.hasOwn(options, 'launch');
  const desktop = vscode.env?.uiKind === vscode.UIKind?.Desktop;
  const fallback = () => !customLaunch && process.platform === 'darwin' && desktop
    ? createMacAppKitFloating(vscode, context, options)
    : createWindowsFloating(vscode, context, options);
  if (!(options.dom ?? (!customLaunch && desktop && vscode.env?.appRoot))) return fallback();

  // The in-window mode is optional: whatever goes wrong there (for example a read-only
  // install), activation continues with the separate widget.
  const calls = new Map();
  let impl = null, disposed = false;
  try {
    impl = createDomFloating(vscode, context, {...options, onUnavailable() {
      if (disposed || !impl) return;
      impl.dispose();
      impl = fallback();
      // Replay the latest state in the order it was last set (setRole resets the quota text).
      for (const [name, args] of calls) impl[name](...args);
    }});
  } catch {
    impl = null;
  }
  if (!impl) return fallback();
  const floating = {
    refreshAnchor: () => impl.refreshAnchor(),
    dispose() { disposed = true; impl.dispose(); }
  };
  for (const name of ['setModelGroups', 'setRole', 'setQuota', 'setVisible']) {
    floating[name] = (...args) => {
      calls.delete(name);
      calls.set(name, args);
      return impl[name](...args);
    };
  }
  return floating;
}

function createWindowsFloating(vscode, context, options) {
  const {onPresentation, onAction, launch = launchHost, idleMs = 45000,
    supported = process.platform === 'win32' && vscode.env.uiKind === vscode.UIKind.Desktop} = options;
  // Separate same-process editor windows without changing their titles or reading their contents.
  // 32 hex digits: never the 16 that the in-window page script reads as a port and secret.
  const itemId = 'jimi-anchor-' + randomBytes(16).toString('hex');
  const anchorId = context.extension.id + '.' + itemId;
  let session, retry, idle, attempts = 0, generation = 0;
  let visible = false, disposed = false, focused = vscode.window.state.focused;
  let role = 'codex', model = '', quota = '选定模型后显示', quotaAction = false, lastAnchor, lastFloating;

  function present() {
    const eligible = visible && focused && !!role && !disposed;
    const anchor = eligible && session?.probing ? itemId : null;
    const floating = !!(eligible && session?.bound && session.shownGeneration === generation);
    if (anchor !== lastAnchor || floating !== lastFloating) {
      lastAnchor = anchor;
      lastFloating = floating;
      onPresentation({anchor, floating});
    }
  }

  function stop() {
    clearTimeout(retry);
    retry = undefined;
    const host = session;
    session = undefined;
    if (host) {
      clearTimeout(host.probeTimer);
      clearTimeout(host.startupTimer);
      host.reader.close();
      // EOF lets WPF remove its window and shut down the dialogue worker.
      host.child.stdin.end();
      if (host.child.exitCode == null && host.child.signalCode == null) {
        const timeout = setTimeout(() => host.child.kill(), 2500);
        timeout.unref();
        host.child.once('close', () => clearTimeout(timeout));
      }
    }
    present();
  }

  function failed(host) {
    if (session !== host) return;
    stop();
    if (!disposed && visible && focused && role && attempts < 5) {
      retry = setTimeout(start, 2000);
      retry.unref();
    }
  }

  function write(host, data) {
    if (!host.child.stdin.writable) { failed(host); return; }
    host.child.stdin.write(JSON.stringify(data) + '\n', error => { if (error) failed(host); });
  }

  function state() {
    if (session?.ready) write(session, {type: 'state', generation, focused, role, model, quota, quotaAction,
      anchorId: session.probing ? anchorId : ''});
  }

  function probe() {
    const host = session;
    if (!host?.ready) return;
    clearTimeout(host.probeTimer);
    host.probing = !host.bound && visible && focused && !!role;
    if (host.probing) {
      // If the user hid the entire status bar, restore the normal fallback and
      // offer a fresh binding on refocus or when that setting changes.
      host.probeTimer = setTimeout(() => { host.probing = false; present(); state(); }, 12000);
      host.probeTimer.unref();
    }
    present();
    state();
  }

  function receive(host, line) {
    if (session !== host || line.length > 2048) return;
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (!event || typeof event !== 'object') return;
    if (event.type === 'ready' && !host.ready) {
      clearTimeout(host.startupTimer);
      host.ready = true;
      probe();
    } else if (event.type === 'bound' && host.confirmed !== undefined && event.generation === host.confirmed) {
      host.confirmed = undefined;
      host.bound = true;
      host.probing = false;
      clearTimeout(host.probeTimer);
      present();
    } else if (event.type === 'anchor' && host.bound) {
      host.bound = false;
      host.confirmed = undefined;
      host.shownGeneration = undefined;
      probe();
    } else if (event.type === 'visibility' && event.generation === generation && typeof event.visible === 'boolean') {
      host.shownGeneration = event.visible && host.bound ? generation : undefined;
      present();
    } else if (visible && focused && vscode.window.state.focused && event.generation === generation) {
      if (event.type === 'challenge' && host.probing && typeof event.token === 'string' &&
          /^[a-z\d-]{1,128}$/i.test(event.token)) {
        host.confirmed = generation;
        write(host, {type: 'confirm', generation, token: event.token});
      } else if ((['menuOpened', 'askSelection', 'pickModel', 'hide'].includes(event.type) ||
          (event.type === 'quotaDetails' && quotaAction)) &&
          host.bound && host.shownGeneration === generation && role) {
        onAction(event.type);
      }
    }
  }

  function start() {
    clearTimeout(retry);
    retry = undefined;
    if (session || disposed || !supported || !visible || !focused || !role) return;
    attempts++;
    let child;
    try { child = launch(context); } catch { present(); return; }
    const host = {child, reader: createInterface({input: child.stdout, terminal: false})};
    session = host;
    host.startupTimer = setTimeout(() => failed(host), 20000);
    host.startupTimer.unref();
    host.reader.on('line', line => receive(host, line));
    child.stdin.on('error', () => failed(host));
    child.stdout.on('error', () => failed(host));
    child.on('error', () => failed(host));
    child.once('close', () => failed(host));
  }

  const focusEvents = vscode.window.onDidChangeWindowState(next => {
    if (focused === next.focused) return;
    focused = next.focused;
    generation++;
    clearTimeout(idle);
    if (focused) { attempts = 0; start(); }
    else {
      // Each window has its own host process. Release it when the window stays in the background.
      idle = setTimeout(() => { if (!focused) stop(); }, idleMs);
      idle.unref?.();
    }
    probe();
    present();
  });
  return {
    setVisible(next) {
      if (disposed || visible === next) return;
      visible = next;
      generation++;
      if (!next) { stop(); return; }
      attempts = 0;
      start();
      present();
    },
    setRole(nextRole, nextModel = '', nextQuota = '选定模型后显示') {
      const next = ['codex','claude','gemini'].includes(nextRole) ? nextRole : null;
      if (disposed || (role === next && nextModel === model && nextQuota === quota && !quotaAction)) return;
      const changed = role !== next;
      role = next;
      model = String(nextModel).slice(0, 300);
      quota = String(nextQuota).slice(0, 300);
      quotaAction = false;
      if (role) start();
      if (changed) probe(); else state();
      present();
    },
    setQuota(text, actionable = false) {
      if (disposed || (quota === text && quotaAction === actionable)) return;
      quota = String(text).slice(0, 300);
      quotaAction = actionable;
      state();
    },
    setModelGroups() {},
    refreshAnchor() {
      if (!session) { attempts = 0; start(); }
      else if (!session.bound) probe();
      return !!session?.bound;
    },
    dispose() { disposed = true; clearTimeout(idle); focusEvents.dispose(); stop(); }
  };
}

module.exports = {createFloating, createMacAppKitFloating, ensureMacWidgetBinary};
