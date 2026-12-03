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

test('in-window DOM floating bridge handshakes via 16-hex statusbar anchor without spawning powershell', async t => {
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
  assert.match(anchor, /^jimi-anchor-[0-9a-f]{16}$/);
  const hex = anchor.slice('jimi-anchor-'.length);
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
