'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {randomBytes} = require('node:crypto');
const {spawn} = require('node:child_process');
const {createInterface} = require('node:readline');

function launchHost(context) {
  const script = path.join(context.extensionPath, 'native', 'widget', 'observer.ps1');
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (!fs.existsSync(script)) throw new Error('缺少浮层组件');
  // An extension host is already running in the editor's own Node runtime.
  // Give the same runtime to the bundled dialogue worker, including in portable installs.
  return spawn(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass',
    '-File', script, '-VSCode', '-NodePath', process.execPath, '-EditorPath', process.execPath,
    '-ExtensionRoot', context.extensionPath], {
    windowsHide: true, cwd: require('node:os').tmpdir(), stdio: ['pipe', 'pipe', 'ignore'],
    env: {...process.env, ELECTRON_RUN_AS_NODE: '1'}
  });
}

function createDomFloating(vscode, context, {onPresentation, onAction}) {
  const {
    checkWorkbenchHud,
    installWorkbenchHud,
    buildRoleAssetsPayload,
    readSharedPrefs,
    createDomBridgeServer
  } = require('./workbench-hud.cjs');

  const appRoot = vscode.env?.appRoot;
  const check = checkWorkbenchHud(appRoot);
  if (!check.supported) return null;
  if (!check.installed) {
    const res = installWorkbenchHud(appRoot);
    if (res.ok && res.changed) {
      vscode.window.showInformationMessage(
        '基米窗内原生组件已写入 VS Code，重载窗口即可切换为 0 延迟无进程模式。',
        '立即重载'
      ).then(choice => {
        if (choice === '立即重载') {
          void vscode.commands.executeCommand('workbench.action.reloadWindow');
        }
      }, () => {});
    }
    // Current renderer booted before injection; fall back for this window until reloaded.
    return null;
  }

  const secret = randomBytes(6).toString('hex').toLowerCase();
  let bridge = null, port = 0, anchorId = null;
  let visible = false, disposed = false, generation = 0;
  let role = 'codex', model = '', quota = '选定模型后显示', quotaAction = false;
  let hudVisible = false, lastAnchor, lastFloating;
  const sentRoles = new Set();

  function present() {
    const eligible = visible && !!role && !disposed;
    const connected = Boolean(bridge && bridge.isConnected());
    const anchor = eligible && !connected && anchorId ? anchorId : null;
    const floating = Boolean(eligible && connected && hudVisible);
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
    pushRoleAssets(role);
    bridge.send({
      type: 'state',
      generation,
      visible: visible && !!role && !disposed,
      role: role || '',
      model,
      quota,
      quotaAction,
      prefs: readSharedPrefs()
    });
  }

  bridge = createDomBridgeServer(secret, {
    onConnect() {
      sentRoles.clear();
      pushState();
      present();
    },
    onMessage(raw) {
      if (disposed || raw.length > 2048) return;
      let event;
      try { event = JSON.parse(raw); } catch { return; }
      if (!event || typeof event !== 'object') return;
      if (event.type === 'hello') {
        pushState();
        present();
      } else if (event.type === 'visibility' && event.generation === generation && typeof event.visible === 'boolean') {
        hudVisible = event.visible;
        present();
      } else if (visible && role && event.generation === generation) {
        if (['menuOpened', 'askSelection', 'pickModel', 'hide'].includes(event.type) ||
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
    anchorId = 'jimi-anchor-' + port.toString(16).padStart(4, '0') + secret;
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
    refreshAnchor() {
      pushState();
      present();
      return Boolean(bridge && bridge.isConnected());
    },
    dispose() {
      disposed = true;
      bridge?.close();
      present();
    }
  };
}

function createFloating(vscode, context, options = {}) {
  const customLaunch = Object.hasOwn(options, 'launch');
  if (!customLaunch && vscode.env?.uiKind === vscode.UIKind?.Desktop && vscode.env?.appRoot) {
    const domFloating = createDomFloating(vscode, context, options);
    if (domFloating) return domFloating;
  }
  const {onPresentation, onAction, launch = launchHost,
    supported = process.platform === 'win32' && vscode.env.uiKind === vscode.UIKind.Desktop} = options;
  // Separate same-process editor windows without changing their titles or reading their contents.
  const itemId = 'jimi-anchor-' + randomBytes(8).toString('hex');
  const anchorId = context.extension.id + '.' + itemId;
  let session, retry, attempts = 0, generation = 0;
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
    if (!disposed && visible && focused && role && attempts < 2) {
      retry = setTimeout(start, 2500);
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
    if (focused) { attempts = 0; start(); }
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
    refreshAnchor() {
      if (!session) { attempts = 0; start(); }
      else if (!session.bound) probe();
      return !!session?.bound;
    },
    dispose() { disposed = true; focusEvents.dispose(); stop(); }
  };
}

module.exports = {createFloating};
