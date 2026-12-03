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
const { createFloating } = require('../src/floating.cjs');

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
