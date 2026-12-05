'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');

const {
  HUD_FILENAME,
  computeVscodeChecksum,
  checkWorkbenchHud,
  installWorkbenchHud,
  uninstallWorkbenchHud,
  buildRoleAssetsPayload
} = require('../src/workbench-hud.cjs');
const { createFloating, createMacAppKitFloating } = require('../src/floating.cjs');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createInterface } = require('node:readline');

const EXTENSION_ROOT = path.resolve(__dirname, '..');

function makeTempAppRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimi-vscode-hud-'));
  const wbDir = path.join(dir, 'out', 'vs', 'code', 'electron-browser', 'workbench');
  fs.mkdirSync(wbDir, { recursive: true });
  const origHtml = [
    '<!-- Copyright (C) Microsoft Corporation. All rights reserved. -->',
    '<!DOCTYPE html>',
    '<html>',
    '\t<head><meta charset="utf-8" /></head>',
    '\t<body aria-label=""></body>',
    '\t<script src="./workbench.js" type="module"></script>',
    '</html>',
    ''
  ].join('\r\n');
  const htmlPath = path.join(wbDir, 'workbench.html');
  fs.writeFileSync(htmlPath, origHtml, 'utf8');
  const origSum = computeVscodeChecksum(fs.readFileSync(htmlPath));
  const product = {
    nameShort: 'Code',
    checksums: {
      'vs/code/electron-browser/workbench/workbench.html': origSum
    }
  };
  fs.writeFileSync(path.join(dir, 'product.json'), JSON.stringify(product, null, '\t') + '\n', 'utf8');
  return { dir, wbDir, htmlPath, origHtml, origSum };
}

function encodeClientWsFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const mask = crypto.randomBytes(4);
  const header = payload.length < 126
    ? Buffer.from([0x81, 0x80 | payload.length])
    : Buffer.from([0x81, 0x80 | 126, (payload.length >> 8) & 0xff, payload.length & 0xff]);
  const masked = Buffer.allocUnsafe(payload.length);
  for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([header, mask, masked]);
}

function connectWsClient(port, reqPath) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const socket = net.connect(port, '127.0.0.1');
    const messages = [];
    const waiters = [];
    let upgraded = false;
    let buf = Buffer.alloc(0);

    function pushMsg(obj) {
      if (waiters.length) waiters.shift()(obj);
      else messages.push(obj);
    }

    function drainFrames() {
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          offset = 10;
        }
        if (buf.length < offset + len) return;
        const body = buf.subarray(offset, offset + len);
        buf = buf.subarray(offset + len);
        if (opcode === 0x1) {
          pushMsg(JSON.parse(body.toString('utf8')));
        }
      }
    }

    socket.once('error', reject);
    socket.on('connect', () => {
      socket.write(
        `GET /${reqPath} HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${port}\r\n` +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Key: ${key}\r\n` +
        'Sec-WebSocket-Version: 13\r\n\r\n'
      );
    });
    socket.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const sep = buf.indexOf('\r\n\r\n');
        if (sep === -1) return;
        const head = buf.subarray(0, sep).toString('utf8');
        buf = buf.subarray(sep + 4);
        if (!head.startsWith('HTTP/1.1 101')) {
          reject(new Error('Unexpected upgrade header: ' + head));
          socket.destroy();
          return;
        }
        upgraded = true;
        resolve({
          send(obj) {
            socket.write(encodeClientWsFrame(JSON.stringify(obj)));
          },
          nextMessage(timeoutMs = 2000) {
            if (messages.length) return Promise.resolve(messages.shift());
            return new Promise((res, rej) => {
              const t = setTimeout(() => rej(new Error('Timed out waiting for WS message')), timeoutMs);
              waiters.push(msg => { clearTimeout(t); res(msg); });
            });
          },
          close() {
            socket.destroy();
          }
        });
      }
      drainFrames();
    });
  });
}

test('workbench HUD installer aligns product.json checksums and restores byte-for-byte on uninstall', t => {
  const { dir, wbDir, htmlPath, origHtml, origSum } = makeTempAppRoot();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const before = checkWorkbenchHud(dir);
  assert.equal(before.supported, true);
  assert.equal(before.installed, false);
  assert.equal(before.checksumAligned, true);

  const res1 = installWorkbenchHud(dir);
  assert.equal(res1.ok, true);
  assert.equal(res1.changed, true);
  assert.equal(fs.existsSync(path.join(wbDir, HUD_FILENAME)), true);

  const afterInstall = checkWorkbenchHud(dir);
  assert.equal(afterInstall.installed, true);
  assert.equal(afterInstall.checksumAligned, true);
  const patchedBytes = fs.readFileSync(htmlPath);
  const productAfter = JSON.parse(fs.readFileSync(path.join(dir, 'product.json'), 'utf8'));
  assert.equal(
    productAfter.checksums['vs/code/electron-browser/workbench/workbench.html'],
    computeVscodeChecksum(patchedBytes)
  );
  assert.equal(productAfter.checksums['vs/code/electron-browser/workbench/workbench.html'].includes('='), false);

  // Idempotent second install
  const res2 = installWorkbenchHud(dir);
  assert.equal(res2.ok, true);
  assert.equal(res2.changed, false);

  // Byte-for-byte restoration on uninstall
  const un = uninstallWorkbenchHud(dir);
  assert.equal(un.ok, true);
  assert.equal(fs.existsSync(path.join(wbDir, HUD_FILENAME)), false);
  assert.equal(fs.readFileSync(htmlPath, 'utf8'), origHtml);
  const productRestored = JSON.parse(fs.readFileSync(path.join(dir, 'product.json'), 'utf8'));
  assert.equal(productRestored.checksums['vs/code/electron-browser/workbench/workbench.html'], origSum);
});

test('role asset payload packs frames, dialogue catalogs, and wav sounds for all three personas', () => {
  for (const role of ['codex', 'claude', 'gemini']) {
    const payload = buildRoleAssetsPayload(EXTENSION_ROOT, role);
    assert.ok(payload, `payload missing for ${role}`);
    assert.equal(payload.type, 'assets');
    assert.equal(payload.role, role);
    assert.match(payload.frames.idle || '', /^data:image\/png;base64,/);
    assert.match(payload.frames.poke || '', /^data:image\/png;base64,/);
    assert.match(payload.frames.combo || '', /^data:image\/png;base64,/);
    assert.ok(Array.isArray(payload.catalog.poke) && payload.catalog.poke.length > 0);
    assert.ok(Array.isArray(payload.catalog.opening) && payload.catalog.opening.length > 0);
    assert.ok(payload.sounds.press.length > 100);
    assert.ok(payload.sounds.combo.length > 100);
  }
});

test('in-window DOM floating bridge handshakes via its own jimi-dom statusbar anchor without spawning powershell', async t => {
  const { dir } = makeTempAppRoot();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  installWorkbenchHud(dir);

  const presentations = [];
  const actions = [];
  let waitAnchorResolve;
  const waitAnchor = new Promise(r => { waitAnchorResolve = r; });

  const vscode = {
    UIKind: { Desktop: 1, Web: 2 },
    env: { uiKind: 1, appRoot: dir },
    window: {
      state: { focused: true },
      onDidChangeWindowState: () => ({ dispose() {} }),
      showInformationMessage: async () => undefined
    }
  };
  const context = {
    extensionPath: EXTENSION_ROOT,
    extension: { id: 'jimi-observer.jimi-companion' }
  };

  const floating = createFloating(vscode, context, {
    onPresentation(p) {
      presentations.push(p);
      if (p.anchor && waitAnchorResolve) {
        const fn = waitAnchorResolve;
        waitAnchorResolve = null;
        fn(p.anchor);
      }
    },
    onAction(act) {
      actions.push(act);
    }
  });
  t.after(() => floating.dispose());

  floating.setRole('claude', 'Claude Sonnet 4.5', '剩余 80%');
  floating.setVisible(true);

  const anchor = await waitAnchor;
  assert.match(anchor, /^jimi-dom-[0-9a-f]{16}$/);
  const hex = anchor.slice('jimi-dom-'.length);
  const port = parseInt(hex.slice(0, 4), 16);
  const secret = hex.slice(4);

  const client = await connectWsClient(port, secret);
  t.after(() => client.close());

  const msg1 = await client.nextMessage();
  const msg2 = await client.nextMessage();
  assert.equal(msg1.type, 'assets');
  assert.equal(msg1.role, 'claude');
  assert.equal(msg2.type, 'state');
  assert.equal(msg2.visible, true);
  assert.equal(msg2.role, 'claude');
  assert.equal(msg2.model, 'Claude Sonnet 4.5');

  // Anchor is cleared once connected; floating becomes true once HUD reports visibility
  assert.equal(presentations.at(-1).anchor, null);
  assert.equal(presentations.at(-1).floating, false);

  client.send({ type: 'visibility', visible: true, generation: msg2.generation });
  await new Promise(r => setTimeout(r, 25));
  assert.equal(presentations.at(-1).floating, true);

  floating.setQuota('点击授权读取', true);
  const quotaState = await client.nextMessage();
  assert.equal(quotaState.type, 'state');
  assert.equal(quotaState.quotaAction, true);

  client.send({ type: 'menuOpened', generation: msg2.generation });
  client.send({ type: 'askSelection', generation: msg2.generation });
  client.send({ type: 'quotaDetails', generation: msg2.generation });
  await new Promise(r => setTimeout(r, 25));
  assert.deepEqual(actions, ['menuOpened', 'askSelection', 'quotaDetails']);
});

test('signed macOS .app bundles are detected and protected from workbench.html modification', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jimi-mac-signed-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const contents = path.join(root, 'Visual Studio Code.app', 'Contents');
  const appRoot = path.join(contents, 'Resources', 'app');
  const wbDir = path.join(appRoot, 'out', 'vs', 'code', 'electron-browser', 'workbench');
  fs.mkdirSync(wbDir, { recursive: true });
  fs.mkdirSync(path.join(contents, '_CodeSignature'), { recursive: true });
  fs.writeFileSync(path.join(contents, '_CodeSignature', 'CodeResources'), '<plist/>', 'utf8');
  const origHtml = '<!DOCTYPE html>\n<html>\n\t<body></body>\n</html>\n';
  fs.writeFileSync(path.join(wbDir, 'workbench.html'), origHtml, 'utf8');
  fs.writeFileSync(path.join(appRoot, 'product.json'), JSON.stringify({ nameShort: 'Code', checksums: {} }), 'utf8');

  const status = checkWorkbenchHud(appRoot);
  assert.equal(status.supported, true);
  assert.equal(status.signedMacBundle, true);

  const res = installWorkbenchHud(appRoot);
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'signed-mac-bundle');
  assert.equal(fs.readFileSync(path.join(wbDir, 'workbench.html'), 'utf8'), origHtml);
});

test('macOS AppKit floating companion drives JimiWidget with statusbar insets, dialogue replies, and live NSMenu updates', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jimi-mac-vscode-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const contents = path.join(root, 'Cursor.app', 'Contents');
  const appRoot = path.join(contents, 'Resources', 'app');
  fs.mkdirSync(appRoot, { recursive: true });
  fs.writeFileSync(
    path.join(contents, 'Info.plist'),
    '<?xml version="1.0"?><plist><dict><key>CFBundleIdentifier</key><string>com.todesktop.custom.editor</string></dict></plist>',
    'utf8'
  );

  const inbound = [];
  const waiters = [];
  const proc = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    exitCode: null,
    signalCode: null,
    kill() { this.exitCode = 0; this.emit('close', 0); }
  });
  createInterface({ input: proc.stdin }).on('line', line => {
    const msg = JSON.parse(line);
    if (waiters.length) waiters.shift()(msg);
    else inbound.push(msg);
  });
  const nextInbound = (timeoutMs = 2000) => {
    if (inbound.length) return Promise.resolve(inbound.shift());
    return new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error('Timed out waiting for widget stdin message')), timeoutMs);
      waiters.push(m => { clearTimeout(timer); res(m); });
    });
  };
  const emitWidget = obj => proc.stdout.write(JSON.stringify(obj) + '\n');

  let focusListener = null;
  const presentations = [];
  const actions = [];
  const vscode = {
    UIKind: { Desktop: 1 },
    env: { uiKind: 1, appRoot },
    workspace: { getConfiguration: () => ({ get: (_k, fb) => fb }) },
    window: {
      state: { focused: true },
      onDidChangeWindowState(fn) { focusListener = fn; return { dispose() {} }; }
    }
  };
  const context = {
    extensionPath: EXTENSION_ROOT,
    extension: { id: 'jimi-observer.jimi-companion' }
  };

  const floating = createMacAppKitFloating(vscode, context, {
    onPresentation: p => presentations.push(p),
    onAction: a => actions.push(a),
    resolveBinary: async () => '/mock/JimiWidget',
    spawnWidget: bin => {
      assert.equal(bin, '/mock/JimiWidget');
      return proc;
    }
  });
  t.after(() => floating.dispose());

  floating.setRole('codex', 'GPT-5.4', '剩余 92%');
  floating.setVisible(true);

  await new Promise(r => setTimeout(r, 15));
  emitWidget({ type: 'ready' });

  const cfg = await nextInbound();
  const st = await nextInbound();
  assert.equal(cfg.type, 'configure');
  assert.equal(cfg.rightInset, 14);
  assert.equal(cfg.bottomInset, 22);
  assert.equal(cfg.shiftYield, true);
  assert.ok(cfg.bundleIds.includes('com.todesktop.custom.editor'));
  assert.ok(cfg.frames.idle.endsWith('idle.png'));
  assert.equal(st.type, 'state');
  assert.equal(st.enabled, true);

  emitWidget({ type: 'visibility', visible: true });
  await new Promise(r => setTimeout(r, 15));
  assert.deepEqual(presentations.at(-1), { anchor: null, floating: true });

  // Single tap -> poke line 1; second tap -> reply or next poke; combo -> playful
  emitWidget({ type: 'tap', combo: false, source: 'pet' });
  const say1 = await nextInbound();
  assert.equal(say1.type, 'say');
  assert.equal(say1.pose, 'shy');
  assert.ok(say1.text.length > 0);

  emitWidget({ type: 'tap', combo: true, source: 'pet' });
  const sayCombo = await nextInbound();
  assert.equal(sayCombo.type, 'say');
  assert.equal(sayCombo.pose, 'playful');

  // Right-click native NSMenu lifecycle
  emitWidget({ type: 'menuOpened' });
  await new Promise(r => setTimeout(r, 15));
  assert.deepEqual(actions, ['menuOpened']);

  floating.setQuota('点击授权查看额度', true);
  const menuUpd = await nextInbound();
  assert.equal(menuUpd.type, 'menu');
  assert.equal(menuUpd.quotaAction, true);

  emitWidget({ type: 'menuAction', action: 'quotaDetails' });
  emitWidget({ type: 'menuAction', action: 'askSelection' });
  await new Promise(r => setTimeout(r, 15));
  assert.deepEqual(actions, ['menuOpened', 'quotaDetails', 'askSelection']);

  // Focus loss disables overlay immediately
  focusListener({ focused: false });
  const blurState = await nextInbound();
  assert.equal(blurState.type, 'state');
  assert.equal(blurState.enabled, false);
  assert.deepEqual(presentations.at(-1), { anchor: null, floating: false });
});

test('an install the user cannot write is reported as read-only and left exactly as found', t => {
  const { dir, wbDir, htmlPath, origHtml } = makeTempAppRoot();
  t.after(() => {
    for (const file of [htmlPath, path.join(dir, 'product.json')]) fs.chmodSync(file, 0o666);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const productBefore = fs.readFileSync(path.join(dir, 'product.json'));
  fs.chmodSync(htmlPath, 0o444);
  assert.equal(checkWorkbenchHud(dir).writable, false);
  assert.deepEqual(installWorkbenchHud(dir), { ok: false, reason: 'readonly' });
  fs.chmodSync(htmlPath, 0o666);

  // A failure half-way (here: product.json cannot be replaced) rolls the page back.
  const rename = fs.renameSync;
  t.after(() => { fs.renameSync = rename; });
  fs.renameSync = (from, to) => {
    if (path.basename(to) === 'product.json') throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    return rename(from, to);
  };
  const res = installWorkbenchHud(dir);
  fs.renameSync = rename;
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'readonly');
  assert.equal(fs.readFileSync(htmlPath, 'utf8'), origHtml);
  assert.equal(fs.existsSync(path.join(wbDir, HUD_FILENAME)), false);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'product.json')), productBefore);
  assert.deepEqual(fs.readdirSync(wbDir).filter(name => name.endsWith('.tmp')), []);
});

test('activation survives a read-only install and keeps the separate widget without prompting', async t => {
  const { dir, htmlPath, origHtml } = makeTempAppRoot();
  t.after(() => { fs.chmodSync(htmlPath, 0o666); fs.rmSync(dir, { recursive: true, force: true }); });
  fs.chmodSync(htmlPath, 0o444);
  const prompts = [];
  const vscode = {
    UIKind: { Desktop: 1 },
    env: { uiKind: 1, appRoot: dir },
    window: {
      state: { focused: true },
      onDidChangeWindowState: () => ({ dispose() {} }),
      showInformationMessage: async (...args) => { prompts.push(args); }
    }
  };
  const context = { extensionPath: EXTENSION_ROOT, extension: { id: 'jimi-observer.jimi-companion' }, globalState: { get() {}, update() {} } };
  const launched = [];
  const floating = createFloating(vscode, context, { dom: true, launch: () => { launched.push(1); throw new Error('no host in tests'); }, onPresentation() {}, onAction() {} });
  t.after(() => floating.dispose());
  assert.equal(typeof floating.setVisible, 'function');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(prompts, []);
  assert.equal(fs.readFileSync(htmlPath, 'utf8'), origHtml);
});

test('the checksum only follows our own markup and product.json keeps its original formatting', t => {
  const { dir, htmlPath, origSum } = makeTempAppRoot();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const productPath = path.join(dir, 'product.json');
  const key = 'vs/code/electron-browser/workbench/workbench.html';
  const shipped = '{\r\n    "nameShort": "Code",\r\n    "checksums": {\r\n        "' + key + '": "' + origSum + '",\r\n        "other": "keep"\r\n    }\r\n}';
  fs.writeFileSync(productPath, shipped);

  assert.equal(installWorkbenchHud(dir).ok, true);
  const patchedSum = computeVscodeChecksum(fs.readFileSync(htmlPath));
  // Only the value changes: indentation, CRLF and the missing final newline stay as shipped.
  assert.equal(fs.readFileSync(productPath, 'utf8'), shipped.replace(origSum, patchedSum));
  assert.equal(uninstallWorkbenchHud(dir).changed, true);
  assert.equal(fs.readFileSync(productPath, 'utf8'), shipped);

  // Restoring an untouched install writes nothing at all.
  const stamp = fs.statSync(productPath).mtimeMs;
  assert.deepEqual(uninstallWorkbenchHud(dir), { ok: true, changed: false });
  assert.equal(fs.statSync(productPath).mtimeMs, stamp);

  // Another tool changed workbench.html without fixing the checksum: adding and removing our line
  // must not make that change look shipped.
  fs.writeFileSync(htmlPath, fs.readFileSync(htmlPath, 'utf8').replace('</html>', '<style>/* theme */</style>\r\n</html>'));
  assert.equal(installWorkbenchHud(dir).ok, true);
  assert.equal(JSON.parse(fs.readFileSync(productPath, 'utf8')).checksums[key], origSum);
  assert.equal(checkWorkbenchHud(dir).installed, true, 'a mismatched checksum alone is no reason to rewrite anything');
  assert.equal(installWorkbenchHud(dir).changed, false);
  uninstallWorkbenchHud(dir);
  assert.equal(JSON.parse(fs.readFileSync(productPath, 'utf8')).checksums[key], origSum);
});

test('product.json is re-serialized with its own indentation when the value cannot be patched in place', t => {
  const { dir, origSum } = makeTempAppRoot();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const productPath = path.join(dir, 'product.json');
  // Escaped slashes defeat the in-place replacement; the fallback must still keep two-space indentation.
  fs.writeFileSync(productPath, '{\n  "nameShort": "Code",\n  "checksums": {\n    "vs\\/code\\/electron-browser\\/workbench\\/workbench.html": "' + origSum + '"\n  }\n}\n');
  assert.equal(installWorkbenchHud(dir).ok, true);
  const raw = fs.readFileSync(productPath, 'utf8');
  assert.match(raw, /^\{\n  "nameShort": "Code",\n  "checksums": \{\n    "vs\/code/);
  assert.ok(raw.endsWith('}\n'));
  assert.notEqual(JSON.parse(raw).checksums['vs/code/electron-browser/workbench/workbench.html'], origSum);
});

test('the vscode:uninstall hook strips the page script from the editor running it and never throws', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jimi-uninstall-hook-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { dir, htmlPath, origHtml, origSum } = makeTempAppRoot();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const installRoot = path.join(root, 'Microsoft VS Code');
  fs.mkdirSync(path.join(installRoot, 'resources'), { recursive: true });
  fs.renameSync(dir, path.join(installRoot, 'resources', 'app'));
  const appRoot = path.join(installRoot, 'resources', 'app');
  installWorkbenchHud(appRoot);
  const { runUninstallHook, appRootsFromExecPath } = require('../src/uninstall.cjs');

  const results = runUninstallHook({ execPath: path.join(installRoot, 'Code.exe'), discover: () => assert.fail('the running editor was found') });
  assert.deepEqual(results.map(r => [r.appRoot, r.ok, r.changed]), [[appRoot, true, true]]);
  assert.equal(fs.readFileSync(path.join(appRoot, path.relative(dir, htmlPath)), 'utf8'), origHtml);
  assert.equal(JSON.parse(fs.readFileSync(path.join(appRoot, 'product.json'), 'utf8')).checksums['vs/code/electron-browser/workbench/workbench.html'], origSum);

  // macOS helpers run from inside the app bundle.
  const bundle = path.join(root, 'Visual Studio Code.app', 'Contents');
  fs.mkdirSync(path.join(bundle, 'Resources'), { recursive: true });
  fs.cpSync(appRoot, path.join(bundle, 'Resources', 'app'), { recursive: true });
  const helper = path.join(bundle, 'Frameworks', 'Code Helper.app', 'Contents', 'MacOS', 'Code Helper');
  assert.deepEqual(appRootsFromExecPath(helper), [path.join(bundle, 'Resources', 'app')]);

  assert.deepEqual(runUninstallHook({ execPath: path.join(root, 'nowhere', 'node.exe'), discover: () => [] }), []);
  assert.doesNotThrow(() => runUninstallHook({ execPath: '', discover: () => { throw new Error('boom'); } }));

  const pkg = JSON.parse(fs.readFileSync(path.join(EXTENSION_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['vscode:uninstall'], 'node ./src/uninstall.cjs');
  assert.ok(pkg.files.includes('src/*.cjs'));
  const palette = Object.fromEntries(pkg.contributes.menus.commandPalette.map(m => [m.command, m.when]));
  assert.equal(palette['jimi.restoreWorkbench'], 'isWindows');
  assert.equal(palette['jimi.enableWorkbench'], 'isWindows');
});

test('role assets drop dialogue lines whose telemetry placeholders an editor cannot fill', () => {
  const payload = buildRoleAssetsPayload(EXTENSION_ROOT, 'gemini');
  const lines = Object.values(payload.catalog).flat(2);
  assert.ok(payload.catalog.poke.length >= 3);
  assert.equal(lines.some(line => /\{[a-zA-Z_]\w*\}/.test(line)), false);
  const { usableCatalog } = require('../src/workbench-hud.cjs');
  assert.deepEqual(usableCatalog({ poke: [['a {tokens}'], ['b', 'c']], status: [['{quota_5h}%']] }), { poke: [['b', 'c']] });
});
