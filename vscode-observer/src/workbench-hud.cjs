'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

const HUD_FILENAME = 'jimi-companion-hud.js';
const HUD_BEGIN = '<!-- JIMI_COMPANION_HUD_BEGIN -->';
const HUD_END = '<!-- JIMI_COMPANION_HUD_END -->';
const ROLE_POSES = {
  codex: { idle: 'idle', poke: 'shy', combo: 'playful' },
  claude: { idle: 'idle', poke: 'shy', combo: 'tsundere' },
  gemini: { idle: 'idle', poke: 'xd', combo: 'grin' }
};

function computeVscodeChecksum(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('base64').replace(/=+$/, '');
}

function writeAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, filePath);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function findWorkbenchTargets(appRoot) {
  if (!appRoot || typeof appRoot !== 'string') return null;
  const productPath = path.join(appRoot, 'product.json');
  if (!fs.existsSync(productPath)) return null;
  const candidates = [
    'vs/code/electron-browser/workbench/workbench.html',
    'vs/code/electron-sandbox/workbench/workbench.html',
    'vs/code/electron-browser/workbench/workbench.esm.html',
    'vs/code/electron-sandbox/workbench/workbench.esm.html'
  ];
  for (const checksumKey of candidates) {
    const htmlPath = path.join(appRoot, 'out', ...checksumKey.split('/'));
    if (fs.existsSync(htmlPath)) {
      return {
        appRoot,
        productPath,
        checksumKey,
        htmlPath,
        hudPath: path.join(path.dirname(htmlPath), HUD_FILENAME)
      };
    }
  }
  return null;
}

const HUD_CLIENT_SOURCE = `(function () {
  'use strict';
  if (window.__JIMI_VSCODE_HUD_ACTIVE__) return;
  window.__JIMI_VSCODE_HUD_ACTIVE__ = true;

  const ROOT_ID = 'jimi-vscode-companion-root';
  const STYLE_ID = 'jimi-vscode-companion-style';

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function createDialogueEngine(catalog) {
    const cursors = new Map();
    let expires = -Infinity;
    let pending = [];
    let taps = [];
    function resetTaps() { taps = []; }
    function registerTap() {
      const now = Date.now();
      taps = taps.filter(t => t <= now && now - t <= 1500);
      taps.push(now);
      if (taps.length < 3) return false;
      taps = [];
      return true;
    }
    function clearReply() { expires = -Infinity; pending = []; }
    function takeReply() {
      if (Date.now() >= expires) clearReply();
      const reply = pending.length ? pending.shift() : null;
      if (reply !== null) expires = Date.now() + 8000;
      return reply;
    }
    function hasReply() {
      if (Date.now() >= expires) clearReply();
      return expires !== -Infinity;
    }
    function next(event) {
      const choices = catalog && Array.isArray(catalog[event]) && catalog[event].length
        ? catalog[event]
        : (catalog && Array.isArray(catalog.poke) ? catalog.poke : [['……']]);
      const prev = cursors.get(event);
      let idx = prev ? (prev.idx + 1) % choices.length : 0;
      const same = g => prev && g.length === prev.group.length && g.every((s, i) => s === prev.group[i]);
      if (same(choices[idx])) {
        for (let off = 1; off < choices.length; off++) {
          const cand = (idx + off) % choices.length;
          if (!same(choices[cand])) { idx = cand; break; }
        }
      }
      cursors.set(event, { idx, group: choices[idx] });
      const lines = choices[idx].slice();
      pending = lines.slice(1);
      expires = Date.now() + 8000;
      return lines;
    }
    return { registerTap, resetTaps, clearReply, takeReply, hasReply, next };
  }

  // Web Audio lightweight voice player
  let audioCtx = null;
  const decodedBuffers = new Map();
  const rawSounds = new Map();
  let soundPrefs = { enabled: true, volume: 0.78, motion: 'system', bubbleScale: 1, bubbleSeconds: 8 };
  let pressStartedAt = 0;
  let pressDurationMs = 95;

  function ensureAudioCtx() {
    if (!audioCtx && typeof AudioContext !== 'undefined') {
      try { audioCtx = new AudioContext(); } catch {}
    }
    if (audioCtx && audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    return audioCtx;
  }

  function b64ToArrayBuffer(b64) {
    if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(b64).buffer;
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
  }

  function releaseAudio() {
    const ctx = audioCtx;
    audioCtx = null;
    decodedBuffers.clear();
    if (ctx) ctx.close()?.catch(() => {});
  }

  async function playSoundKey(key, delayMs) {
    if (!soundPrefs.enabled || soundPrefs.volume <= 0.001) return;
    const b64 = rawSounds.get(key);
    if (!b64) return;
    const ctx = ensureAudioCtx();
    if (!ctx) return;
    let buffer = decodedBuffers.get(b64);
    if (!buffer) {
      try {
        buffer = await ctx.decodeAudioData(b64ToArrayBuffer(b64));
        if (ctx !== audioCtx) return;
        decodedBuffers.set(b64, buffer);
      } catch { return; }
    }
    if (key === 'press') pressDurationMs = buffer.duration * 1000;
    const src = ctx.createBufferSource();
    const gain = ctx.createGain();
    gain.gain.value = Math.max(0, Math.min(1, soundPrefs.volume));
    src.buffer = buffer;
    src.connect(gain);
    gain.connect(ctx.destination);
    const startAt = ctx.currentTime + Math.max(0, (delayMs || 0) / 1000);
    src.start(startAt);
  }

  function fullMotionEnabled() {
    if (soundPrefs.motion === 'full') return true;
    return !window.matchMedia || !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  function injectStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = el('style');
    style.id = STYLE_ID;
    style.textContent = [
      '#' + ROOT_ID + ' { position: fixed; right: 0px; bottom: 22px; z-index: 120; pointer-events: none; user-select: none; -webkit-user-select: none; font-family: var(--vscode-font-family, "Microsoft YaHei UI", "Segoe UI", sans-serif); transition: opacity 0.18s ease; }',
      '#' + ROOT_ID + '.menu-open { z-index: 2560; }',
      '#' + ROOT_ID + '.is-hidden { display: none !important; }',
      '#' + ROOT_ID + '.is-yielding { opacity: 0; pointer-events: none !important; }',
      '#' + ROOT_ID + '.is-yielding * { pointer-events: none !important; }',
      '#' + ROOT_ID + '.is-toast-dim { opacity: 0.22; }',
      '#' + ROOT_ID + '.is-toast-dim .jm-hit, #' + ROOT_ID + '.is-toast-dim .jm-bubble-ellipse, #' + ROOT_ID + '.is-toast-dim .jm-tab { pointer-events: none !important; }',
      '#' + ROOT_ID + ' .jm-stage { position: relative; width: 116px; height: 116px; pointer-events: none; }',
      '#' + ROOT_ID + ' .jm-hit { position: absolute; inset: 0; pointer-events: auto; cursor: pointer; clip-path: inset(-48px 0px 0px -48px); }',
      '#' + ROOT_ID + '.is-collapsed .jm-hit, #' + ROOT_ID + '.is-collapsed .jm-bubble { display: none !important; }',
      '#' + ROOT_ID + ' .jm-press { width: 100%; height: 100%; transform-origin: 100% 100%; transition: transform 0.24s cubic-bezier(0.34, 1.56, 0.64, 1); }',
      '#' + ROOT_ID + ' .jm-hit.is-pressed .jm-press { transform: scaleX(1.06) scaleY(0.87) !important; transition: transform 0.07s ease-out !important; }',
      '#' + ROOT_ID + ' .jm-anim { width: 100%; height: 100%; position: relative; transform-origin: 100% 100%; filter: drop-shadow(0 4px 12px rgba(15, 13, 38, 0.28)); transition: filter 0.2s ease; animation: jmFloat 4.4s ease-in-out infinite; will-change: transform; }',
      '#' + ROOT_ID + ' .jm-hit:hover .jm-anim { filter: drop-shadow(0 6px 16px rgba(109, 40, 217, 0.34)); }',
      '#' + ROOT_ID + '.is-unfocused .jm-anim, #' + ROOT_ID + '.no-motion .jm-anim { animation: none !important; }',
      '#' + ROOT_ID + '[data-motion="poke"] .jm-anim { animation: jmPoke 0.38s ease-out !important; }',
      '#' + ROOT_ID + '[data-motion="combo"] .jm-anim { animation: jmCombo 0.55s ease-in-out 4 !important; }',
      '@keyframes jmFloat { 0%, 100% { transform: scaleY(1); } 50% { transform: scaleY(1.022); } }',
      '@keyframes jmPoke { 0% { transform: translate(4%, 0) scale(1.04, 0.94) rotate(-2deg); } 45% { transform: translate(0, 4%) scale(0.97, 1.04) rotate(2deg); } 100% { transform: translate(0, 0) scale(1, 1) rotate(0deg); } }',
      '@keyframes jmCombo { 0%, 100% { transform: translate(2%, 0) rotate(-1deg); } 50% { transform: translate(0, 3%) rotate(1.5deg) scaleY(1.03); } }',
      '#' + ROOT_ID + ' .jm-sprite { position: absolute; right: -1px; bottom: -1px; width: calc(100% + 1px); height: calc(100% + 1px); object-fit: contain; object-position: bottom right; display: block; pointer-events: none; -webkit-user-drag: none; }',
      '#' + ROOT_ID + ' .jm-tab { display: none; position: absolute; right: 4px; bottom: 4px; width: 30px; height: 30px; border-radius: 9px; pointer-events: auto; cursor: pointer; align-items: center; justify-content: center; font-size: 14px; font-weight: 700; color: var(--vscode-button-foreground, #fff); background: var(--vscode-statusBarItem-prominentBackground, rgba(84, 65, 136, 0.88)); border: 1px solid var(--vscode-contrastBorder, rgba(169, 153, 203, 0.55)); box-shadow: 0 3px 10px rgba(0, 0, 0, 0.26); opacity: 0.82; transition: opacity 0.15s ease, transform 0.15s ease; }',
      '#' + ROOT_ID + ' .jm-tab:hover { opacity: 1; transform: scale(1.06); }',
      '#' + ROOT_ID + '.is-collapsed .jm-tab { display: flex; }',
      '#' + ROOT_ID + ' .jm-bubble { position: absolute; right: 8px; bottom: 112px; width: 222px; height: 152px; pointer-events: none; transform-origin: 76% 96%; transform: scale(var(--jm-bscale, 1)); }',
      '#' + ROOT_ID + ' .jm-bubble.is-hidden { display: none !important; }',
      '#' + ROOT_ID + ' .jm-bubble-pop { animation: jmBubbleIn 0.2s cubic-bezier(0.34, 1.4, 0.64, 1); }',
      '@keyframes jmBubbleIn { 0% { opacity: 0; transform: scale(calc(var(--jm-bscale, 1) * 0.92)) translateY(8px); } 100% { opacity: 1; transform: scale(var(--jm-bscale, 1)) translateY(0); } }',
      '#' + ROOT_ID + ' .jm-bubble-ellipse { position: absolute; left: 11px; top: 8px; width: 200px; height: 98px; border-radius: 50%; background: #FFFFFF; border: 1.8px solid #2A3568; box-shadow: 0 6px 18px rgba(18, 23, 46, 0.18); pointer-events: auto; cursor: pointer; display: flex; align-items: center; justify-content: center; padding: 14px 22px; box-sizing: border-box; }',
      '#' + ROOT_ID + ' .jm-bubble-text { color: #1E2952; font-size: 12.5px; font-weight: 600; line-height: 1.42; text-align: center; white-space: pre-wrap; word-break: break-word; overflow: hidden; max-height: 72px; }',
      '#' + ROOT_ID + ' .jm-dot-lg { position: absolute; right: 54px; top: 112px; width: 16px; height: 11px; border-radius: 50%; background: #FFFFFF; border: 1.7px solid #2A3568; }',
      '#' + ROOT_ID + ' .jm-dot-sm { position: absolute; right: 42px; top: 128px; width: 10px; height: 7px; border-radius: 50%; background: #FFFFFF; border: 1.6px solid #2A3568; }',
      '#' + ROOT_ID + ' .jm-particles { position: absolute; inset: 0; pointer-events: none; overflow: visible; }',
      '#' + ROOT_ID + ' .jm-particle { position: absolute; font-size: 14px; font-weight: 700; pointer-events: none; animation: jmParticle 0.9s cubic-bezier(0.22, 1, 0.36, 1) forwards; }',
      '@keyframes jmParticle { 0% { opacity: 0; transform: translateY(0) scale(0.6); } 20% { opacity: 1; transform: translateY(-10px) scale(1.12); } 100% { opacity: 0; transform: translateY(-48px) scale(0.88); } }',
      '#' + ROOT_ID + ' .jm-menu { position: absolute; right: 98px; bottom: 24px; width: 242px; pointer-events: auto; background: var(--vscode-menu-background, #1f2230); color: var(--vscode-menu-foreground, #f3f4f6); border: 1px solid var(--vscode-menu-border, rgba(169, 153, 203, 0.38)); border-radius: 10px; box-shadow: 0 10px 28px rgba(0, 0, 0, 0.38); padding: 10px; box-sizing: border-box; z-index: 2565; }',
      '#' + ROOT_ID + ' .jm-menu.is-hidden { display: none !important; }',
      '#' + ROOT_ID + ' .jm-meta-row { display: flex; align-items: baseline; gap: 8px; font-size: 12px; line-height: 1.45; margin-bottom: 4px; }',
      '#' + ROOT_ID + ' .jm-meta-key { color: var(--vscode-descriptionForeground, #9ca3af); flex-shrink: 0; }',
      '#' + ROOT_ID + ' .jm-meta-val { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: pre-line; word-break: break-word; }',
      '#' + ROOT_ID + ' .jm-quota-btn { background: none; border: 0; padding: 0; color: var(--vscode-textLink-foreground, #60a5fa); font: inherit; font-weight: 600; text-align: left; cursor: pointer; text-decoration: underline; }',
      '#' + ROOT_ID + ' .jm-divider { height: 1px; background: var(--vscode-menu-separatorBackground, rgba(148, 163, 184, 0.24)); margin: 7px 0 5px; }',
      '#' + ROOT_ID + ' .jm-item { display: flex; align-items: center; justify-content: space-between; width: 100%; text-align: left; background: transparent; color: inherit; border: 0; border-radius: 6px; padding: 6px 9px; font: inherit; font-size: 12.5px; cursor: pointer; box-sizing: border-box; }',
      '#' + ROOT_ID + ' .jm-item:hover, #' + ROOT_ID + ' .jm-item.is-open { background: var(--vscode-menu-selectionBackground, rgba(109, 40, 217, 0.35)); color: var(--vscode-menu-selectionForeground, inherit); }',
      '#' + ROOT_ID + ' .jm-arrow { opacity: 0.72; font-size: 11px; margin-left: 8px; }',
      '#' + ROOT_ID + ' .jm-cascade { position: absolute; right: calc(100% + 6px); bottom: 0; height: min(268px, calc(100vh - 64px)); display: flex; align-items: stretch; background: var(--vscode-menu-background, #1f2230); color: var(--vscode-menu-foreground, #f3f4f6); border: 1px solid var(--vscode-menu-border, rgba(169, 153, 203, 0.38)); border-radius: 10px; box-shadow: 0 12px 32px rgba(0, 0, 0, 0.42); z-index: 2570; }',
      '#' + ROOT_ID + ' .jm-cascade::after { content: ""; position: absolute; top: 0; bottom: 0; right: -10px; width: 12px; }',
      '#' + ROOT_ID + ' .jm-cascade.is-hidden { display: none !important; }',
      '#' + ROOT_ID + ' .jm-cascade.is-stacked { right: 0; bottom: calc(100% + 6px); }',
      '#' + ROOT_ID + ' .jm-cascade.is-stacked::after { top: auto; left: 0; right: 0; bottom: -10px; width: auto; height: 12px; }',
      '#' + ROOT_ID + ' .jm-providers { width: 126px; height: 100%; overflow-y: auto; flex-shrink: 0; padding: 6px; border-right: 1px solid var(--vscode-menu-separatorBackground, rgba(148, 163, 184, 0.22)); border-radius: 9px 0 0 9px; display: flex; flex-direction: column; gap: 2px; box-sizing: border-box; }',
      '#' + ROOT_ID + ' .jm-prov-btn { display: flex; align-items: center; justify-content: space-between; width: 100%; border: 0; border-radius: 6px; padding: 6px 8px; background: transparent; color: inherit; font: inherit; font-size: 12px; font-weight: 600; cursor: pointer; text-align: left; }',
      '#' + ROOT_ID + ' .jm-prov-btn:hover, #' + ROOT_ID + ' .jm-prov-btn.is-active { background: var(--vscode-menu-selectionBackground, rgba(109, 40, 217, 0.35)); color: var(--vscode-menu-selectionForeground, inherit); }',
      '#' + ROOT_ID + ' .jm-prov-dot { width: 6px; height: 6px; border-radius: 50%; background: #a78bfa; margin-right: 6px; flex-shrink: 0; opacity: 0; }',
      '#' + ROOT_ID + ' .jm-prov-btn.is-current .jm-prov-dot { opacity: 1; }',
      '#' + ROOT_ID + ' .jm-prov-label { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
      '#' + ROOT_ID + ' .jm-models { width: 214px; height: 100%; overflow-y: auto; flex-shrink: 0; padding: 6px; border-radius: 0 9px 9px 0; display: flex; flex-direction: column; gap: 2px; box-sizing: border-box; }',
      '#' + ROOT_ID + ' .jm-model-btn { display: flex; flex-direction: column; align-items: flex-start; width: 100%; border: 0; border-radius: 6px; padding: 5px 8px; background: transparent; color: inherit; font: inherit; cursor: pointer; text-align: left; }',
      '#' + ROOT_ID + ' .jm-model-btn:hover, #' + ROOT_ID + ' .jm-model-btn.is-current { background: var(--vscode-menu-selectionBackground, rgba(109, 40, 217, 0.32)); color: var(--vscode-menu-selectionForeground, inherit); }',
      '#' + ROOT_ID + ' .jm-model-top { display: flex; align-items: center; width: 100%; gap: 5px; font-size: 12px; font-weight: 600; }',
      '#' + ROOT_ID + ' .jm-model-name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
      '#' + ROOT_ID + ' .jm-model-check { font-size: 11px; color: #a78bfa; flex-shrink: 0; }',
      '#' + ROOT_ID + ' .jm-model-sub { font-size: 10.5px; color: var(--vscode-descriptionForeground, #9ca3af); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; margin-top: 1px; }'
    ].join('\\n');
    document.head.appendChild(style);
  }

  function boot() {
    injectStyles();
    document.body.appendChild(root);
    observer = new MutationObserver(records => {
      // The companion's own sprite, bubble and menu updates must never wake it up again.
      if (records.every(record => root.contains(record.target))) return;
      if (records.some(record => record.type === 'childList')) resizeTargetsDirty = true;
      if (domTimer) return;
      domTimer = setTimeout(() => {
        domTimer = null;
        if (resizeTargetsDirty) {
          resizeTargetsDirty = false;
          refreshResizeTargets();
        }
        syncVisibility();
      }, 35);
    });
    if (typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver(() => {
        if (observing) syncDockPosition();
      });
    }
    wakeScan();
    syncVisibility();
  }

  // Follow workbench changes (notifications, status bar, sidebars) only while a character is on screen.
  // Disconnected or hidden, the page stays idle apart from a slow search for the editor's anchor.
  function refreshResizeTargets() {
    if (!resizeObserver || !observing) return;
    resizeObserver.disconnect();
    for (const sel of [
      '.monaco-workbench .part.editor',
      '.monaco-workbench .part.panel',
      '.monaco-workbench .part.auxiliarybar',
      '.monaco-workbench .part.sidebar',
      '.monaco-workbench .part.statusbar'
    ]) {
      const node = document.querySelector(sel);
      if (node) resizeObserver.observe(node);
    }
  }

  function setObserving(on) {
    if (!observer || on === observing) return;
    observing = on;
    if (on) {
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['id', 'class', 'style']
      });
      refreshResizeTargets();
    } else {
      observer.disconnect();
      if (resizeObserver) resizeObserver.disconnect();
      clearTimeout(domTimer);
      domTimer = null;
    }
  }

  const root = el('div', 'is-hidden');
  root.id = ROOT_ID;
  const stage = el('div', 'jm-stage');
  const bubble = el('div', 'jm-bubble is-hidden');
  const bubbleEllipse = el('div', 'jm-bubble-ellipse');
  const bubbleText = el('div', 'jm-bubble-text');
  bubbleEllipse.appendChild(bubbleText);
  bubble.append(bubbleEllipse, el('div', 'jm-dot-lg'), el('div', 'jm-dot-sm'));

  const particles = el('div', 'jm-particles');
  const hit = el('div', 'jm-hit');
  hit.title = '左键听对白（8 秒内可接话）· 三连戳看反应 · 右键菜单 · 中键折叠 · 悬停按 Shift 临时避让';
  const pressWrap = el('div', 'jm-press');
  const animWrap = el('div', 'jm-anim');
  const sprite = el('img', 'jm-sprite');
  sprite.alt = '';
  sprite.draggable = false;
  animWrap.appendChild(sprite);
  pressWrap.appendChild(animWrap);
  hit.appendChild(pressWrap);

  const tab = el('div', 'jm-tab', '✿');
  tab.title = '展开基米编程搭档（悬停按 Shift 临时避让）';

  const menu = el('div', 'jm-menu is-hidden');
  const modelRow = el('div', 'jm-meta-row');
  const modelVal = el('span', 'jm-meta-val', '由 VS Code 决定');
  modelRow.append(el('span', 'jm-meta-key', '模型'), modelVal);

  const quotaRow = el('div', 'jm-meta-row');
  const quotaVal = el('span', 'jm-meta-val', '选定模型后显示');
  const quotaBtn = el('button', 'jm-quota-btn', '');
  quotaBtn.type = 'button';
  quotaBtn.hidden = true;
  quotaRow.append(el('span', 'jm-meta-key', '额度'), quotaVal, quotaBtn);

  const btnAsk = el('button', 'jm-item');
  btnAsk.type = 'button';
  btnAsk.appendChild(el('span', '', '帮我看看'));

  const btnPick = el('button', 'jm-item');
  btnPick.type = 'button';
  btnPick.append(el('span', '', '切换模型'), el('span', 'jm-arrow', '▸'));

  const btnHide = el('button', 'jm-item');
  btnHide.type = 'button';
  btnHide.appendChild(el('span', '', '隐藏'));

  const cascade = el('div', 'jm-cascade is-hidden');
  const providersCol = el('div', 'jm-providers');
  const modelsCol = el('div', 'jm-models');
  cascade.append(providersCol, modelsCol);

  menu.append(modelRow, quotaRow, el('div', 'jm-divider'), btnAsk, btnPick, btnHide, cascade);

  stage.append(bubble, particles, hit, tab, menu);
  root.appendChild(stage);

  let domTimer = null;
  let observer = null;
  let resizeObserver = null;
  let resizeTargetsDirty = false;
  let observing = false;
  let dockRightInset = 0;
  let dockBottomInset = 22;
  let toastTimer = null;
  let scanTimer = null;
  let fastScanUntil = 0;
  const anchorFailures = new Map();
  let ws = null;
  let connected = false;
  let state = {
    generation: 0,
    visible: false,
    role: '',
    model: '',
    quota: '选定模型后显示',
    quotaAction: false,
    modelGroups: []
  };
  let activeProviderId = '';
  let renderedGroupsSig = '';
  let cascadeCloseTimer = null;
  let provHoverTimer = null;
  const roleAssets = new Map();
  let dialogue = createDialogueEngine(null);
  let openedRoleGreeting = '';
  let pose = 'idle';
  let poseTimer = null;
  let motionTimer = null;
  let bubbleTimer = null;
  let hoverBubble = false;
  let topic = '';
  let collapsed = false;
  let hoveredTarget = false;
  let shiftHeld = false;
  let yieldUntil = 0;
  let yieldTimer = null;
  let toastOverlaps = false;
  let lastReportedVis = null;
  let lastReportedGen = -1;

  function sendEvent(payload) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  function updateSpriteSrc() {
    const assets = roleAssets.get(state.role);
    if (!assets || !assets.frames) return;
    const src = assets.frames[pose] || assets.frames.idle || '';
    if (src && sprite.getAttribute('src') !== src) {
      sprite.setAttribute('src', src);
    }
  }

  function setTempPose(nextPose, ms) {
    clearTimeout(poseTimer);
    pose = nextPose;
    updateSpriteSrc();
    if (ms > 0) {
      poseTimer = setTimeout(() => {
        pose = 'idle';
        updateSpriteSrc();
      }, ms);
    }
  }

  function setMotion(kind, ms) {
    clearTimeout(motionTimer);
    if (!fullMotionEnabled() || !kind) {
      root.removeAttribute('data-motion');
      return;
    }
    root.removeAttribute('data-motion');
    void animWrap.offsetWidth;
    root.setAttribute('data-motion', kind);
    motionTimer = setTimeout(() => root.removeAttribute('data-motion'), ms);
  }

  function spawnParticles(atX, atY, combo) {
    if (!fullMotionEnabled()) return;
    const glyphs = combo ? ['✦', '♥', '✨', '♪', '★'] : ['><', '✦', '♥'];
    const colors = ['#a78bfa', '#f472b6', '#60a5fa', '#fbbf24'];
    const count = combo ? 6 : 3;
    for (let i = 0; i < count; i++) {
      const p = el('span', 'jm-particle', glyphs[Math.floor(Math.random() * glyphs.length)]);
      p.style.color = colors[i % colors.length];
      p.style.left = Math.round(atX - 7 + Math.random() * 44 - 22) + 'px';
      p.style.top = Math.round(atY - 12 + Math.random() * 20 - 10) + 'px';
      particles.appendChild(p);
      p.addEventListener('animationend', () => p.remove(), { once: true });
    }
  }

  // toggle(name, force) writes the attribute only when it changes; add/remove always write
  // and would feed every idle "close" back into the MutationObserver.
  function closeBubble() {
    clearTimeout(bubbleTimer);
    bubble.classList.toggle('is-hidden', true);
    bubble.classList.toggle('jm-bubble-pop', false);
    topic = '';
    dialogue.clearReply();
  }

  function showBubbleLine(line, tempPose, tempMs) {
    clearTimeout(bubbleTimer);
    const wasHidden = bubble.classList.contains('is-hidden');
    bubbleText.textContent = line;
    bubble.classList.remove('is-hidden');
    if (wasHidden && fullMotionEnabled()) {
      bubble.classList.remove('jm-bubble-pop');
      void bubble.offsetWidth;
      bubble.classList.add('jm-bubble-pop');
    }
    if (tempPose) setTempPose(tempPose, tempMs || 1600);
    if (!hoverBubble && soundPrefs.bubbleSeconds > 0) {
      bubbleTimer = setTimeout(() => {
        bubble.classList.add('is-hidden');
      }, soundPrefs.bubbleSeconds * 1000);
    }
  }

  function cancelCloseCascade() {
    clearTimeout(cascadeCloseTimer);
    cascadeCloseTimer = null;
  }

  function scheduleCloseCascade() {
    cancelCloseCascade();
    if (cascade.classList.contains('is-hidden')) return;
    cascadeCloseTimer = setTimeout(() => {
      cascadeCloseTimer = null;
      closeCascade();
    }, 220);
  }

  function closeCascade() {
    cancelCloseCascade();
    clearTimeout(provHoverTimer);
    provHoverTimer = null;
    cascade.classList.toggle('is-hidden', true);
    btnPick.classList.toggle('is-open', false);
  }

  function closeMenu() {
    closeCascade();
    menu.classList.toggle('is-hidden', true);
    root.classList.toggle('menu-open', false);
  }

  function renderCascadeModels(group) {
    modelsCol.replaceChildren();
    modelsCol.scrollTop = 0;
    if (!group || !Array.isArray(group.models) || !group.models.length) {
      const empty = el('div', 'jm-model-sub', '暂无可用模型');
      empty.style.padding = '8px';
      modelsCol.appendChild(empty);
      return;
    }
    for (const m of group.models) {
      const btn = el('button', 'jm-model-btn' + (m.active ? ' is-current' : ''));
      btn.type = 'button';
      const top = el('div', 'jm-model-top');
      top.append(
        el('span', 'jm-model-name', m.label || m.id),
        el('span', 'jm-model-check', m.active ? '✓' : '')
      );
      const subText = [m.vendor, m.detail && m.detail !== m.label ? m.detail : ''].filter(Boolean).join(' · ');
      btn.appendChild(top);
      if (subText) btn.appendChild(el('div', 'jm-model-sub', subText));
      btn.title = (m.label || m.id) + (subText ? ' (' + subText + ')' : '');
      btn.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        closeMenu();
        sendEvent({ type: 'selectModel', key: m.key, generation: state.generation });
      });
      modelsCol.appendChild(btn);
    }
  }

  function renderCascade(opts) {
    const preserveScroll = Boolean(opts && opts.preserveScroll);
    const prevModelsScroll = preserveScroll ? modelsCol.scrollTop : 0;
    const prevProvScroll = preserveScroll ? providersCol.scrollTop : 0;
    clearTimeout(provHoverTimer);
    provHoverTimer = null;
    const groups = Array.isArray(state.modelGroups) ? state.modelGroups : [];
    renderedGroupsSig = JSON.stringify(groups);
    providersCol.replaceChildren();
    modelsCol.replaceChildren();
    if (!groups.length) return false;

    const currentGroup = groups.find(g => g.active) || groups.find(g => g.persona === state.role) || groups[0];
    if (!activeProviderId || !groups.some(g => g.id === activeProviderId)) {
      activeProviderId = currentGroup.id;
    }

    const selectProvider = gid => {
      activeProviderId = gid;
      for (const child of providersCol.children) {
        if (child.dataset && child.dataset.gid) {
          child.classList.toggle('is-active', child.dataset.gid === gid);
        }
      }
      const target = groups.find(g => g.id === gid) || groups[0];
      renderCascadeModels(target);
    };

    for (const g of groups) {
      const pbtn = el('button', 'jm-prov-btn' + (g.active ? ' is-current' : '') + (g.id === activeProviderId ? ' is-active' : ''));
      pbtn.type = 'button';
      pbtn.dataset.gid = g.id;
      pbtn.append(el('span', 'jm-prov-dot'), el('span', 'jm-prov-label', g.label), el('span', 'jm-arrow', '▸'));
      pbtn.addEventListener('mouseenter', () => {
        clearTimeout(provHoverTimer);
        provHoverTimer = setTimeout(() => {
          provHoverTimer = null;
          if (activeProviderId !== g.id) selectProvider(g.id);
        }, 75);
      });
      pbtn.addEventListener('mouseleave', () => {
        clearTimeout(provHoverTimer);
        provHoverTimer = null;
      });
      pbtn.addEventListener('pointerdown', e => {
        if (e.button !== 0) return;
        clearTimeout(provHoverTimer);
        provHoverTimer = null;
        if (activeProviderId !== g.id) selectProvider(g.id);
      });
      pbtn.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        clearTimeout(provHoverTimer);
        provHoverTimer = null;
        selectProvider(g.id);
      });
      providersCol.appendChild(pbtn);
    }

    providersCol.appendChild(el('div', 'jm-divider'));
    const followBtn = el('button', 'jm-prov-btn');
    followBtn.type = 'button';
    followBtn.append(el('span', 'jm-prov-dot'), el('span', 'jm-prov-label', '跟随默认'));
    followBtn.title = '沿用 VS Code 记住的模型';
    followBtn.addEventListener('mouseenter', () => {
      clearTimeout(provHoverTimer);
      provHoverTimer = null;
    });
    followBtn.addEventListener('click', e => {
      e.preventDefault();
      e.stopPropagation();
      closeMenu();
      sendEvent({ type: 'selectModel', key: '__follow_native__', generation: state.generation });
    });
    providersCol.appendChild(followBtn);

    selectProvider(activeProviderId);
    if (preserveScroll) {
      modelsCol.scrollTop = prevModelsScroll;
      providersCol.scrollTop = prevProvScroll;
    }
    cascade.classList.toggle('is-stacked', (window.innerWidth - dockRightInset) < 720);
    return true;
  }

  function openCascade() {
    cancelCloseCascade();
    if (!renderCascade()) return false;
    cascade.classList.remove('is-hidden');
    btnPick.classList.add('is-open');
    return true;
  }

  function resetInteraction() {
    hit.classList.toggle('is-pressed', false);
    pressState = null;
    dialogue.resetTaps();
    if (particles.firstChild) particles.replaceChildren();
    closeBubble();
    setTempPose('idle', 0);
    setMotion('', 0);
  }

  function syncMenuDetails(opts) {
    const groupsChanged = Boolean(opts && opts.groupsChanged);
    const modelStr = state.model && state.model.trim() ? state.model.trim() : '由 VS Code 决定';
    const active = Boolean(state.quotaAction);
    const quotaStr = state.quota && state.quota.trim()
      ? state.quota.trim()
      : (active ? '点击授权查看额度' : '暂无可用额度数据');
    modelVal.textContent = modelStr;
    modelVal.title = modelStr;
    if (active) {
      quotaVal.hidden = true;
      quotaBtn.hidden = false;
      quotaBtn.textContent = quotaStr;
      quotaBtn.title = quotaStr;
    } else {
      quotaBtn.hidden = true;
      quotaVal.hidden = false;
      quotaVal.textContent = quotaStr;
      quotaVal.title = quotaStr;
    }
    if (!cascade.classList.contains('is-hidden') && groupsChanged) {
      renderCascade({ preserveScroll: true });
    }
  }

  function visiblePart(selector) {
    const node = document.querySelector(selector);
    if (!node) return null;
    const cs = window.getComputedStyle(node);
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') < 0.05) return null;
    const rect = node.getBoundingClientRect();
    return rect.width > 2 && rect.height > 2 ? { node, rect, cs } : null;
  }

  // Dock flush (0px seam) into the bottom-right corner of the active editor/panel column:
  // right against the left divider of any right-hand AI chat / auxiliary / side bar (or window right edge when closed),
  // and bottom against the top divider of the status bar.
  function syncDockPosition() {
    const vw = window.innerWidth || 0;
    const vh = window.innerHeight || 0;
    if (vw <= 0 || vh <= 0) return;
    const dpr = Math.max(1, Number(window.devicePixelRatio) || 1);

    let rightEdge = vw;
    let bottomEdge = vh;

    const sb = visiblePart('.monaco-workbench .part.statusbar');
    if (sb && sb.rect.top >= vh * 0.5) {
      bottomEdge = Math.min(bottomEdge, sb.rect.top);
    } else if (sb && sb.rect.top === 0 && sb.rect.height > 2 && sb.rect.height < 64 && vh > 100) {
      bottomEdge = Math.min(bottomEdge, vh - sb.rect.height);
    }

    const ed = visiblePart('.monaco-workbench .part.editor');
    const panel = visiblePart('.monaco-workbench .part.panel');
    const bottomPanelOpen = Boolean(
      panel && (!ed || (panel.rect.top >= ed.rect.bottom - 8 && panel.rect.left <= ed.rect.left + 48))
    );
    const hostPane = bottomPanelOpen ? panel : ed;

    if (hostPane && hostPane.rect.width > 80) {
      const br = parseFloat(hostPane.cs.borderRightWidth) || 0;
      const bb = parseFloat(hostPane.cs.borderBottomWidth) || 0;
      rightEdge = Math.min(rightEdge, hostPane.rect.right - br);
      bottomEdge = Math.min(bottomEdge, hostPane.rect.bottom - bb);

      if (!bottomPanelOpen && ed && typeof ed.node.querySelectorAll === 'function') {
        const groups = ed.node.querySelectorAll('.editor-group-container');
        if (groups.length >= 2) {
          let rightmost = null;
          for (const g of groups) {
            const gr = g.getBoundingClientRect();
            if (gr.width > 80 && gr.height > 80 && (!rightmost || gr.right > rightmost.rect.right)) {
              rightmost = { node: g, rect: gr };
            }
          }
          if (
            rightmost &&
            rightmost.rect.left > ed.rect.left + 120 &&
            Math.abs(rightmost.rect.right - ed.rect.right) < 8 &&
            rightmost.node.querySelector('[id="workbench.editor.webviewEditor"]')
          ) {
            let splitWrap = rightmost.node;
            for (let p = splitWrap.parentNode; p && p !== ed.node; p = p.parentNode) {
              if (p.classList && p.classList.contains('split-view-view')) {
                splitWrap = p;
                break;
              }
            }
            rightEdge = Math.min(rightEdge, splitWrap.getBoundingClientRect().left);
          }
        }
      }
    }

    for (const sel of [
      '.monaco-workbench .part.auxiliarybar',
      '.monaco-workbench .part.sidebar',
      '.monaco-workbench .part.activitybar'
    ]) {
      const bar = visiblePart(sel);
      if (bar && bar.rect.left >= vw * 0.35 && bar.rect.bottom >= bottomEdge - 60) {
        rightEdge = Math.min(rightEdge, bar.rect.left);
      }
    }

    let nextRight = Math.max(0, Math.round((vw - rightEdge) * dpr) / dpr);
    if (vw > 160) nextRight = Math.min(vw - 120, nextRight);
    const nextBottom = Math.max(0, Math.round((vh - bottomEdge) * dpr) / dpr);

    dockRightInset = nextRight;
    dockBottomInset = nextBottom;

    const rightCss = nextRight + 'px';
    const bottomCss = nextBottom + 'px';
    if (root.style.right !== rightCss) root.style.right = rightCss;
    if (root.style.bottom !== bottomCss) root.style.bottom = bottomCss;
    if (!cascade.classList.contains('is-hidden')) {
      cascade.classList.toggle('is-stacked', (vw - dockRightInset) < 720);
    }
  }

  function checkToastOverlap() {
    const toasts = document.querySelector('.monaco-workbench .notifications-toasts.visible, .monaco-workbench .notifications-center.visible');
    if (!toasts) {
      toastOverlaps = false;
      return;
    }
    const cs = window.getComputedStyle(toasts);
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') < 0.05) {
      toastOverlaps = false;
      return;
    }
    const r = toasts.getBoundingClientRect();
    if (r.width < 10 || r.height < 10) {
      toastOverlaps = false;
      return;
    }
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const petRight = vw - dockRightInset;
    const petLeft = petRight - 116;
    const petBottom = vh - dockBottomInset;
    const petTop = petBottom - 116;
    toastOverlaps = r.right > petLeft - 8 && r.left < petRight + 8 && r.bottom > petTop - 8 && r.top < petBottom + 8;
  }

  function releaseAssets() {
    roleAssets.clear();
    rawSounds.clear();
    sprite.removeAttribute('src');
    openedRoleGreeting = '';
    dialogue = createDialogueEngine(null);
  }

  function syncVisibility() {
    const yielding = shiftHeld || Date.now() < yieldUntil;
    const logicalReady = connected && state.visible && !document.hidden && Boolean(state.role) && roleAssets.has(state.role);
    if (logicalReady) {
      syncDockPosition();
      checkToastOverlap();
    } else {
      toastOverlaps = false;
    }
    root.classList.toggle('is-hidden', !logicalReady);
    root.classList.toggle('is-yielding', logicalReady && yielding);
    root.classList.toggle('is-toast-dim', logicalReady && !yielding && toastOverlaps && menu.classList.contains('is-hidden'));
    root.classList.toggle('is-collapsed', collapsed);
    root.classList.toggle('no-motion', !fullMotionEnabled());
    root.classList.toggle('is-unfocused', !document.hasFocus());
    const bubbleScale = String(soundPrefs.bubbleScale || 1);
    if (root.style.getPropertyValue('--jm-bscale') !== bubbleScale) root.style.setProperty('--jm-bscale', bubbleScale);
    setObserving(logicalReady);
    clearTimeout(toastTimer);
    // A fading notification does not always change an attribute; re-check while it overlaps.
    if (logicalReady && toastOverlaps) toastTimer = setTimeout(syncVisibility, 800);

    if (!logicalReady || yielding) {
      closeMenu();
      resetInteraction();
      if (!logicalReady && audioCtx) releaseAudio();
    } else if (!collapsed && openedRoleGreeting !== state.role) {
      openedRoleGreeting = state.role;
      const lines = dialogue.next('opening');
      topic = 'opening';
      showBubbleLine(lines[0], '', 0);
    }

    if (connected && state.generation >= 0 && (lastReportedGen !== state.generation || lastReportedVis !== logicalReady)) {
      lastReportedGen = state.generation;
      lastReportedVis = logicalReady;
      sendEvent({ type: 'visibility', visible: logicalReady, generation: state.generation });
    }
  }

  // Pointer & Tap Handling
  let pressState = null;
  function attachHoverYield(node) {
    node.addEventListener('mouseenter', () => { hoveredTarget = true; });
    node.addEventListener('mouseleave', () => { hoveredTarget = false; });
  }
  attachHoverYield(hit);
  attachHoverYield(bubbleEllipse);
  attachHoverYield(tab);

  window.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !menu.classList.contains('is-hidden')) {
      e.stopPropagation();
      if (!cascade.classList.contains('is-hidden')) closeCascade();
      else closeMenu();
      return;
    }
    if (e.key === 'Shift' && !e.repeat && hoveredTarget && !e.ctrlKey && !e.altKey && !e.metaKey && !pressState) {
      shiftHeld = true;
      syncVisibility();
    }
  }, true);

  window.addEventListener('keyup', e => {
    if (e.key === 'Shift' && shiftHeld) {
      shiftHeld = false;
      yieldUntil = Date.now() + 4000;
      clearTimeout(yieldTimer);
      yieldTimer = setTimeout(syncVisibility, 4050);
      syncVisibility();
    }
  }, true);

  hit.addEventListener('pointerdown', e => {
    if (e.button === 1) {
      e.preventDefault();
      e.stopPropagation();
      collapsed = true;
      closeMenu();
      resetInteraction();
      syncVisibility();
      return;
    }
    if (e.button === 2) {
      e.preventDefault();
      e.stopPropagation();
      resetInteraction();
      syncMenuDetails();
      const wasOpen = !menu.classList.contains('is-hidden');
      closeCascade();
      menu.classList.remove('is-hidden');
      root.classList.add('menu-open');
      if (!wasOpen) sendEvent({ type: 'menuOpened', generation: state.generation });
      return;
    }
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    closeMenu();
    const combo = dialogue.registerTap();
    pressStartedAt = performance.now();
    pressState = { id: e.pointerId, x: e.clientX, y: e.clientY, combo };
    hit.classList.add('is-pressed');
    try { hit.setPointerCapture(e.pointerId); } catch {}
    void playSoundKey('press', 0);
  });

  hit.addEventListener('pointermove', e => {
    if (!pressState || e.pointerId !== pressState.id) return;
    const dx = e.clientX - pressState.x;
    const dy = e.clientY - pressState.y;
    if (dx * dx + dy * dy >= 81) {
      hit.classList.remove('is-pressed');
      pressState = null;
      dialogue.resetTaps();
    }
  });

  hit.addEventListener('pointerup', e => {
    if (!pressState || e.pointerId !== pressState.id) return;
    const current = pressState;
    pressState = null;
    hit.classList.remove('is-pressed');
    const elapsed = performance.now() - pressStartedAt;
    if (elapsed >= 750) {
      dialogue.resetTaps();
      return;
    }
    const rect = stage.getBoundingClientRect();
    const lx = e.clientX - rect.left;
    const ly = e.clientY - rect.top;
    if (current.combo) {
      void playSoundKey('combo', 20);
      spawnParticles(lx, ly, true);
      setMotion('combo', 2200);
      const lines = dialogue.next('playful');
      topic = 'playful';
      showBubbleLine(lines[0], 'combo', 2200);
    } else {
      const lead = Math.max(0, pressDurationMs - elapsed - 28);
      void playSoundKey('release', lead);
      spawnParticles(lx, ly, false);
      setMotion('poke', 380);
      const reply = topic ? dialogue.takeReply() : null;
      if (reply !== null) {
        showBubbleLine(reply, 'poke', 1150);
      } else {
        const lines = dialogue.next('poke');
        topic = 'poke';
        showBubbleLine(lines[0], 'poke', 1150);
      }
    }
  });

  hit.addEventListener('contextmenu', e => { e.preventDefault(); e.stopPropagation(); });
  tab.addEventListener('click', e => {
    e.preventDefault();
    e.stopPropagation();
    collapsed = false;
    syncVisibility();
  });

  bubbleEllipse.addEventListener('mouseenter', () => {
    hoverBubble = true;
    clearTimeout(bubbleTimer);
  });
  bubbleEllipse.addEventListener('mouseleave', () => {
    hoverBubble = false;
    if (!bubble.classList.contains('is-hidden') && soundPrefs.bubbleSeconds > 0) {
      bubbleTimer = setTimeout(() => bubble.classList.add('is-hidden'), soundPrefs.bubbleSeconds * 1000);
    }
  });
  bubbleEllipse.addEventListener('click', e => {
    e.preventDefault();
    e.stopPropagation();
    const reply = dialogue.takeReply();
    if (reply !== null) {
      showBubbleLine(reply, 'poke', 1150);
    } else {
      const lines = dialogue.next('poke');
      topic = 'poke';
      showBubbleLine(lines[0], 'poke', 1150);
    }
  });

  function chooseMenu(action) {
    if (menu.classList.contains('is-hidden')) return;
    closeMenu();
    sendEvent({ type: action, generation: state.generation });
  }
  menu.addEventListener('contextmenu', e => { e.preventDefault(); e.stopPropagation(); });
  menu.addEventListener('pointerdown', e => { e.stopPropagation(); });
  cascade.addEventListener('mouseenter', cancelCloseCascade);
  btnAsk.addEventListener('mouseenter', scheduleCloseCascade);
  btnHide.addEventListener('mouseenter', scheduleCloseCascade);
  btnAsk.addEventListener('click', () => chooseMenu('askSelection'));
  btnPick.addEventListener('mouseenter', () => {
    cancelCloseCascade();
    if (Array.isArray(state.modelGroups) && state.modelGroups.length > 0) {
      if (cascade.classList.contains('is-hidden')) openCascade();
    }
  });
  btnPick.addEventListener('click', e => {
    e.preventDefault();
    e.stopPropagation();
    if (Array.isArray(state.modelGroups) && state.modelGroups.length > 0) {
      if (cascade.classList.contains('is-hidden')) openCascade();
      else closeCascade();
    } else {
      chooseMenu('pickModel');
    }
  });
  btnHide.addEventListener('click', () => chooseMenu('hide'));
  quotaBtn.addEventListener('click', () => {
    if (!quotaBtn.hidden) chooseMenu('quotaDetails');
  });

  document.addEventListener('pointerdown', e => {
    if (!menu.classList.contains('is-hidden') && !menu.contains(e.target) && !hit.contains(e.target)) {
      closeMenu();
    }
  }, true);

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      clearTimeout(scanTimer);
      scanTimer = null;
      shiftHeld = false;
    } else if (!connected) wakeScan();
    syncVisibility();
  });
  window.addEventListener('focus', () => {
    if (!connected) wakeScan();
    syncVisibility();
  });
  window.addEventListener('blur', () => {
    shiftHeld = false;
    closeMenu();
    if (pressState) {
      hit.classList.remove('is-pressed');
      pressState = null;
    }
    syncVisibility();
  });
  window.addEventListener('resize', () => {
    syncVisibility();
  });

  function scheduleScan(delay) {
    clearTimeout(scanTimer);
    if (document.hidden) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      scanAnchorAndConnect();
    }, delay);
  }

  // Look quickly for a while after boot, focus or a lost connection, then settle into a slow poll.
  function wakeScan() {
    fastScanUntil = Date.now() + 30000;
    scanAnchorAndConnect();
  }

  // The editor publishes "<extension>.jimi-dom-<port:4 hex><secret:12 hex>" as a status bar item id.
  // The separate Windows widget uses a different prefix, so the two can never be mistaken for each other.
  function scanAnchorAndConnect() {
    if (connected || ws || document.hidden) return;
    const idle = () => scheduleScan(Date.now() < fastScanUntil ? 800 : 5000);
    const bar = document.querySelector('.monaco-workbench .part.statusbar');
    const node = (bar || document).querySelector('[id*=".jimi-dom-"]');
    const m = node && node.id ? node.id.match(/\\.jimi-dom-([0-9a-f]{4})([0-9a-f]{12})$/) : null;
    const port = m ? parseInt(m[1], 16) : 0;
    if (!m || port < 1024) { idle(); return; }
    const anchorKey = m[0];
    const failed = anchorFailures.get(anchorKey);
    if (failed && failed.count >= 6) { idle(); return; }
    if (failed && Date.now() < failed.until) { scheduleScan(failed.until - Date.now()); return; }
    const refused = () => {
      // Back off on an anchor that keeps refusing, and give up on it after a few tries.
      const count = (anchorFailures.get(anchorKey)?.count || 0) + 1;
      if (anchorFailures.size > 32) anchorFailures.clear();
      const delay = Math.min(30000, 1000 * Math.pow(2, count - 1));
      anchorFailures.set(anchorKey, { count, until: Date.now() + delay });
      scheduleScan(count >= 6 ? 5000 : delay);
    };
    let socket;
    try {
      socket = new WebSocket('ws://127.0.0.1:' + port + '/' + m[2]);
    } catch {
      refused();
      return;
    }
    ws = socket;
    socket.addEventListener('open', () => {
      if (ws !== socket) return;
      connected = true;
      anchorFailures.delete(anchorKey);
      sendEvent({ type: 'hello' });
    });
    socket.addEventListener('message', ev => {
      if (ws !== socket || typeof ev.data !== 'string') return;
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'assets' && msg.role) {
        roleAssets.set(msg.role, { frames: msg.frames || {}, catalog: msg.catalog || {} });
        if (msg.sounds) {
          rawSounds.clear();
          for (const [k, v] of Object.entries(msg.sounds)) {
            if (v) rawSounds.set(k, v);
          }
        }
        if (msg.prefs) soundPrefs = { ...soundPrefs, ...msg.prefs };
        if (state.role === msg.role) {
          dialogue = createDialogueEngine(msg.catalog);
          updateSpriteSrc();
        }
        // The first assets message precedes its state, including when waking a manually hidden HUD.
        if (state.visible) syncVisibility();
      } else if (msg.type === 'state') {
        const prevRole = state.role;
        const nextGroups = Array.isArray(msg.modelGroups) ? msg.modelGroups : state.modelGroups;
        const groupsChanged = JSON.stringify(nextGroups || []) !== renderedGroupsSig;
        state = {
          generation: typeof msg.generation === 'number' ? msg.generation : state.generation,
          visible: Boolean(msg.visible),
          role: msg.role || '',
          model: msg.model || '',
          quota: msg.quota || '',
          quotaAction: Boolean(msg.quotaAction),
          modelGroups: nextGroups
        };
        if (msg.prefs) soundPrefs = { ...soundPrefs, ...msg.prefs };
        if (prevRole !== state.role) {
          closeMenu();
          resetInteraction();
          const cached = roleAssets.get(state.role);
          dialogue = createDialogueEngine(cached ? cached.catalog : null);
          pose = 'idle';
          updateSpriteSrc();
        }
        syncMenuDetails({ groupsChanged });
        syncVisibility();
        if (!state.visible && msg.discardAssets) releaseAssets();
      } else if (msg.type === 'modelGroups' && Array.isArray(msg.groups)) {
        const groupsChanged = JSON.stringify(msg.groups) !== renderedGroupsSig;
        state.modelGroups = msg.groups;
        syncMenuDetails({ groupsChanged });
      }
    });
    const onDisconnect = () => {
      if (ws !== socket) return;
      ws = null;
      if (!connected) { refused(); return; }
      connected = false;
      releaseAssets();
      lastReportedVis = null;
      closeMenu();
      syncVisibility();
      fastScanUntil = Date.now() + 30000;
      scheduleScan(350);
    };
    socket.addEventListener('close', onDisconnect);
    socket.addEventListener('error', onDisconnect);
  }

  if (document.body) boot();
  else window.addEventListener('DOMContentLoaded', boot, { once: true });
})();
`;

function injectMarkup(html) {
  const cleaned = stripMarkup(html);
  const eol = cleaned.includes('\r\n') ? '\r\n' : '\n';
  const block = `\t${HUD_BEGIN}${eol}\t<script src="./${HUD_FILENAME}" defer></script>${eol}\t${HUD_END}${eol}`;
  const bgIdx = cleaned.indexOf('<!-- vscode-background-start');
  const idx = bgIdx !== -1 ? bgIdx : cleaned.lastIndexOf('</html>');
  if (idx === -1) return `${cleaned}${cleaned.endsWith('\n') ? '' : eol}${block}`;
  return `${cleaned.slice(0, idx)}${block}${cleaned.slice(idx)}`;
}

function stripMarkup(html) {
  const re = new RegExp(`[ \\t]*${HUD_BEGIN}[\\s\\S]*?${HUD_END}(?:\\r?\\n)?`, 'g');
  return html.replace(re, '');
}

function isSignedMacAppBundle(appRoot) {
  if (!appRoot) return false;
  // .../Visual Studio Code.app/Contents/Resources/app -> Contents/_CodeSignature/CodeResources
  const sig = path.resolve(appRoot, '..', '..', '_CodeSignature', 'CodeResources');
  return fs.existsSync(sig);
}

// fs.access(W_OK) ignores Windows ACLs and calls Program Files writable. Opening for
// writing (without truncating or touching the content) gets the real answer.
function canOpenForWriting(...files) {
  try {
    for (const file of files) fs.closeSync(fs.openSync(file, 'r+'));
    return true;
  } catch {
    return false;
  }
}

function probeDirectories(...dirs) {
  for (const dir of new Set(dirs)) {
    const probe = path.join(dir, `.jimi-probe.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
    fs.writeFileSync(probe, '');
    fs.rmSync(probe, { force: true });
  }
}

const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

// Follow only our own edit of workbench.html. A checksum that already disagreed (another
// tool changed the page) is left alone, so VS Code can still report that change.
function followChecksum(target, beforeHtml, afterHtml) {
  const raw = fs.readFileSync(target.productPath, 'utf8');
  const product = JSON.parse(raw);
  const before = computeVscodeChecksum(Buffer.from(beforeHtml, 'utf8'));
  const after = computeVscodeChecksum(Buffer.from(afterHtml, 'utf8'));
  if (!product.checksums || product.checksums[target.checksumKey] !== before || before === after) return false;
  // Replace just the value so the rest of product.json stays byte-for-byte as shipped.
  const exact = new RegExp(`("${escapeRegExp(target.checksumKey)}"\\s*:\\s*")${escapeRegExp(before)}"`);
  let next = exact.test(raw) ? raw.replace(exact, (_m, head) => `${head}${after}"`) : null;
  if (next === null) {
    product.checksums[target.checksumKey] = after;
    const indent = /^([ \t]+)"/m.exec(raw)?.[1] || '\t';
    const eol = raw.includes('\r\n') ? '\r\n' : '\n';
    next = JSON.stringify(product, null, indent).replace(/\n/g, eol) + (/\n$/.test(raw) ? eol : '');
  }
  writeAtomic(target.productPath, next);
  return true;
}

const failureReason = error => ['EPERM', 'EACCES', 'EROFS', 'EBUSY'].includes(error?.code) ? 'readonly' : 'error';

function checkWorkbenchHud(appRoot) {
  const target = findWorkbenchTargets(appRoot);
  if (!target) return { supported: false, installed: false };
  try {
    const htmlBytes = fs.readFileSync(target.htmlPath);
    const html = htmlBytes.toString('utf8');
    const hudPresent = fs.existsSync(target.hudPath);
    const hudCurrent = hudPresent && fs.readFileSync(target.hudPath, 'utf8') === HUD_CLIENT_SOURCE;
    const htmlPatched = html.includes(HUD_BEGIN) && html.includes(HUD_FILENAME);
    const product = JSON.parse(fs.readFileSync(target.productPath, 'utf8'));
    const expectedSum = computeVscodeChecksum(htmlBytes);
    const checksumAligned = !product.checksums || product.checksums[target.checksumKey] === expectedSum;
    const signedMacBundle = isSignedMacAppBundle(appRoot);
    return {
      supported: true,
      writable: canOpenForWriting(target.htmlPath, target.productPath),
      signedMacBundle,
      // The checksum is informational: whether it matches is VS Code's business, not a reason to rewrite it.
      installed: hudCurrent && htmlPatched,
      hudPresent,
      hudCurrent,
      htmlPatched,
      checksumAligned,
      target
    };
  } catch {
    return { supported: false, installed: false };
  }
}

function installWorkbenchHud(appRoot, { allowSignedMacBundle = false } = {}) {
  const status = checkWorkbenchHud(appRoot);
  if (!status.supported) return { ok: false, reason: 'unsupported' };
  if (status.installed) return { ok: true, changed: false, target: status.target };
  if (status.signedMacBundle && !allowSignedMacBundle) return { ok: false, reason: 'signed-mac-bundle' };
  if (!status.writable) return { ok: false, reason: 'readonly' };

  const { target } = status;
  let restoreHtml = null, createdHud = false;
  try {
    probeDirectories(path.dirname(target.htmlPath), path.dirname(target.productPath));
    const origHtml = fs.readFileSync(target.htmlPath, 'utf8');
    const nextHtml = injectMarkup(origHtml);
    if (!status.hudCurrent) {
      writeAtomic(target.hudPath, HUD_CLIENT_SOURCE);
      createdHud = !status.hudPresent;
    }
    if (nextHtml !== origHtml) {
      restoreHtml = origHtml;
      writeAtomic(target.htmlPath, Buffer.from(nextHtml, 'utf8'));
      followChecksum(target, origHtml, nextHtml);
    }
    return { ok: true, changed: true, target };
  } catch (error) {
    // Leave VS Code as found: a patched page whose checksum was not updated reads as a corrupt install.
    try { if (restoreHtml !== null) writeAtomic(target.htmlPath, Buffer.from(restoreHtml, 'utf8')); } catch {}
    try { if (createdHud) fs.rmSync(target.hudPath, { force: true }); } catch {}
    return { ok: false, reason: failureReason(error), message: error?.message || '' };
  }
}

function uninstallWorkbenchHud(appRoot) {
  const target = findWorkbenchTargets(appRoot);
  if (!target) return { ok: false, reason: 'unsupported' };
  try {
    const origHtml = fs.readFileSync(target.htmlPath, 'utf8');
    const nextHtml = stripMarkup(origHtml);
    const hudPresent = fs.existsSync(target.hudPath);
    if (nextHtml !== origHtml) {
      writeAtomic(target.htmlPath, Buffer.from(nextHtml, 'utf8'));
      try {
        followChecksum(target, origHtml, nextHtml);
      } catch (error) {
        try { writeAtomic(target.htmlPath, Buffer.from(origHtml, 'utf8')); } catch {}
        throw error;
      }
    }
    if (hudPresent) fs.rmSync(target.hudPath, { force: true });
    return { ok: true, changed: hudPresent || nextHtml !== origHtml };
  } catch (error) {
    return { ok: false, reason: failureReason(error), message: error?.message || '' };
  }
}

function parseDialogueCatalog(dialogueFilePath) {
  try {
    const src = fs.readFileSync(dialogueFilePath, 'utf8');
    const m = /const\s+catalog\s*=\s*(\{[\s\S]*?\});\s*const\s+hasKey\b/.exec(src);
    if (!m) return {};
    return JSON.parse(m[1]);
  } catch {
    return {};
  }
}

// Some shared lines quote desktop telemetry ({quota_5h}, {ctx_pct}, {tokens}) that an editor
// window never has. Drop those groups instead of showing their raw placeholders.
const UNFILLED_PLACEHOLDER = /\{[a-zA-Z_]\w*\}/;
function usableCatalog(catalog) {
  const usable = {};
  for (const [event, groups] of Object.entries(catalog || {})) {
    if (!Array.isArray(groups)) continue;
    const kept = groups.filter(group => Array.isArray(group) && group.length &&
      group.every(line => typeof line === 'string' && !UNFILLED_PLACEHOLDER.test(line)));
    if (kept.length) usable[event] = kept;
  }
  return usable;
}

function readSharedPrefs() {
  const configDir = process.env.ANTIGRAVITY_CONFIG_DIR || path.join(os.homedir(), '.gemini', 'config');
  const sidecarPrefs = path.join(configDir, 'plugins', 'jimi-observer-sidecar', 'hud_prefs.json');
  const legacyPrefs = path.join(configDir, 'plugins', 'gemini-neko-cockpit', 'hud_prefs.json');
  const prefsFile = fs.existsSync(sidecarPrefs) ? sidecarPrefs : legacyPrefs;
  const defaults = { enabled: true, volume: 0.78, set: 'boing', motion: 'full', bubbleScale: 1, bubbleSeconds: 8 };
  try {
    if (!fs.existsSync(prefsFile)) return defaults;
    const raw = JSON.parse(fs.readFileSync(prefsFile, 'utf8'));
    const clamp = (v, fb, min, max) => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fb;
    };
    return {
      enabled: raw.soundEnabled !== false,
      volume: clamp(raw.volume, 0.78, 0, 1),
      set: ['boing', 'nya', 'duck'].includes(raw.soundSet) ? raw.soundSet : 'boing',
      motion: raw.motionMode === 'system' ? 'system' : 'full',
      bubbleScale: clamp(raw.bubbleScale, 1, 0.65, 1.6),
      bubbleSeconds: clamp(raw.bubbleAutoHideSec, 8, 0, 120)
    };
  } catch {
    return defaults;
  }
}

function buildRoleAssetsPayload(extensionPath, role) {
  const poses = ROLE_POSES[role];
  if (!poses) return null;
  const charDir = path.join(extensionPath, 'characters', role);
  const frames = {};
  for (const [slot, frameName] of Object.entries(poses)) {
    const file = path.join(charDir, 'frames', `${frameName}.png`);
    if (fs.existsSync(file)) {
      frames[slot] = 'data:image/png;base64,' + fs.readFileSync(file).toString('base64');
    }
  }
  const catalog = usableCatalog(parseDialogueCatalog(path.join(charDir, 'dialogue.js')));
  const prefs = readSharedPrefs();
  let soundDir = path.join(extensionPath, 'native', 'assets', 'sounds');
  if (!fs.existsSync(soundDir)) {
    soundDir = path.join(path.dirname(extensionPath), 'gemini-observer', 'assets', 'sounds');
  }
  const readWav = name => {
    const fp = path.join(soundDir, name);
    return fs.existsSync(fp) ? fs.readFileSync(fp).toString('base64') : '';
  };
  const sounds = {
    press: readWav(`${prefs.set}_press.wav`),
    release: readWav(`${prefs.set}_release.wav`),
    combo: readWav('combo_chime.wav')
  };
  return { type: 'assets', role, frames, catalog, sounds, prefs };
}

// Zero-dependency RFC 6455 loopback WebSocket server for extension <-> workbench HUD IPC
function encodeWsText(str) {
  const payload = Buffer.from(str, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x81;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function createDomBridgeServer(secret, { onConnect, onMessage, onClose }) {
  let activeSocket = null;
  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });

  server.on('upgrade', (req, socket) => {
    const reqPath = (req.url || '').replace(/^\/+/, '').toLowerCase();
    const key = req.headers['sec-websocket-key'];
    if (reqPath !== secret || typeof key !== 'string' || !key) {
      socket.destroy();
      return;
    }
    const accept = crypto
      .createHash('sha1')
      .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    socket.setNoDelay(true);
    if (activeSocket && activeSocket !== socket) {
      try { activeSocket.destroy(); } catch {}
    }
    activeSocket = socket;
    let buf = Buffer.alloc(0);

    socket.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > 65536) {
        socket.destroy();
        return;
      }
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let offset = 2;
        if (!masked) { socket.destroy(); return; }
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          socket.destroy();
          return;
        }
        if (buf.length < offset + 4 + len) return;
        const mask = buf.subarray(offset, offset + 4);
        const data = Buffer.from(buf.subarray(offset + 4, offset + 4 + len));
        buf = buf.subarray(offset + 4 + len);
        if (opcode === 0x8) {
          socket.end();
          return;
        }
        if (opcode === 0x9) {
          const pong = Buffer.allocUnsafe(2);
          pong[0] = 0x8a;
          pong[1] = 0;
          socket.write(pong);
          continue;
        }
        if (opcode === 0x1) {
          for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
          onMessage(data.toString('utf8'));
        }
      }
    });

    const cleanup = () => {
      if (activeSocket === socket) {
        activeSocket = null;
        onClose();
      }
    };
    socket.on('close', cleanup);
    socket.on('error', cleanup);
    onConnect();
  });

  return {
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          const addr = server.address();
          resolve(addr && typeof addr === 'object' ? addr.port : 0);
        });
      });
    },
    send(obj) {
      if (activeSocket && !activeSocket.destroyed && activeSocket.writable) {
        activeSocket.write(encodeWsText(JSON.stringify(obj)));
      }
    },
    isConnected() {
      return Boolean(activeSocket && !activeSocket.destroyed);
    },
    close() {
      if (activeSocket) {
        try { activeSocket.destroy(); } catch {}
        activeSocket = null;
      }
      try { server.close(); } catch {}
    }
  };
}

module.exports = {
  HUD_FILENAME,
  HUD_BEGIN,
  HUD_END,
  HUD_CLIENT_SOURCE,
  computeVscodeChecksum,
  findWorkbenchTargets,
  checkWorkbenchHud,
  installWorkbenchHud,
  uninstallWorkbenchHud,
  usableCatalog,
  buildRoleAssetsPayload,
  readSharedPrefs,
  createDomBridgeServer
};
