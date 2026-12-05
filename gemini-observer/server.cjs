'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const readline = require('node:readline');

const URI = 'ui://jimi-observer/companion.html';
const MIME = 'text/html;profile=mcp-app';
const poseNames = ['idle', 'xd', 'grin', 'wait', 'eat', 'dizzy', 'dead', 'revived'];
const soundNames = ['boing_press', 'boing_release', 'nya_press', 'nya_release',
  'duck_press', 'duck_release', 'combo_chime', 'review_alert'];
const defaults = {
  soundEnabled: true, volume: 0.78, soundSet: 'boing', skin: 'purple',
  motionMode: 'full', bubbleScale: 1, reviewAlertSound: true, completionSound: false,
};
const choices = {soundSet: ['boing', 'nya', 'duck'], skin: ['purple', 'heterochromia'], motionMode: ['system', 'full']};
const numbers = {volume: [0, 1], bubbleScale: [0.65, 1.6]};
const properties = Object.fromEntries(Object.entries(defaults).map(([key, value]) => {
  if (choices[key]) return [key, {type: 'string', enum: choices[key]}];
  if (numbers[key]) return [key, {type: 'number', minimum: numbers[key][0], maximum: numbers[key][1]}];
  return [key, {type: typeof value}];
}));
const empty = {type: 'object', properties: {}, additionalProperties: false};
const tools = [{
  name: 'open_companion', title: '基米小屋', description: '打开基米的互动侧栏及官方额度入口说明。',
  inputSchema: empty, annotations: {readOnlyHint: true},
  _meta: {ui: {resourceUri: URI}, 'com.google.antigravity/ui': {entrypoints: [{type: 'aux_pane', title: '基米小屋'}]}},
}, {
  name: 'set_preferences', title: '保存挂件偏好', description: '按面板内的选择调整猫娘皮肤、动效或声音。',
  inputSchema: {type: 'object', properties, additionalProperties: false, minProperties: 1},
  _meta: {ui: {visibility: ['app']}}, annotations: {destructiveHint: false},
}];
const resourceMeta = {ui: {csp: {connectDomains: [], resourceDomains: []}}};
const statText = '当前面板无法取得账户额度。请在 Antigravity 的 Settings（设置）→ Models（模型）中查看各模型额度。';
let cachedHtml;

function buildView() {
  if (cachedHtml) return cachedHtml;
  const text = f => fs.readFileSync(path.join(__dirname, f), 'utf8');
  const b64 = f => fs.readFileSync(path.join(__dirname, 'assets', f)).toString('base64');
  const skins = {};
  for (const [skin, dir] of [['purple', 'frames'], ['heterochromia', 'skins/heterochromia']]) {
    skins[skin] = Object.fromEntries(poseNames.map(pose => [pose, b64(dir + '/' + pose + '.webp')]));
  }
  const sounds = Object.fromEntries(soundNames.map(name => [name, b64('sounds/' + name + '.wav')]));
  const replacements = {
    STYLES: text('app/view.css'), DIALOGUE: text('hud/dialogue.js'), SCRIPT: text('app/view.js'),
    ASSETS: JSON.stringify({skins, sounds, defaults}).replace(/</g, '\\u003c'),
  };
  cachedHtml = text('app/view.html').replace(/\/\*\{(STYLES|DIALOGUE|SCRIPT|ASSETS)\}\*\//g, (_, key) => replacements[key]);
  return cachedHtml;
}

function valid(key, value) {
  if (!Object.hasOwn(defaults, key)) return false;
  if (choices[key]) return choices[key].includes(value);
  if (numbers[key]) return Number.isFinite(value) && value >= numbers[key][0] && value <= numbers[key][1];
  return typeof value === 'boolean';
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// A lock left by a killed process is taken over once its owner is gone or it is older than staleMs.
function takeLock(file, staleMs) {
  for (let attempt = 0; ; attempt++) {
    try {
      const fd = fs.openSync(file, 'wx');
      fs.writeSync(fd, String(process.pid));
      return fd;
    } catch (e) {
      if (e.code !== 'EEXIST' || attempt > 1) throw e;
      let stale;
      try {
        const pid = Number(fs.readFileSync(file, 'utf8')), age = Date.now() - fs.statSync(file).mtimeMs;
        stale = age > staleMs || (Number.isInteger(pid) && pid > 0 ? !alive(pid) : age > 5000);
      } catch (err) { if (err.code === 'ENOENT') continue; throw err; }
      if (!stale) throw e;
      fs.rmSync(file, {force: true});
    }
  }
}

// A damaged preference file falls back to the defaults; saving keeps a copy of it before rebuilding.
function readPrefs(dir, backup = false) {
  const file = path.join(dir, 'hud_prefs.json');
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return {}; throw e; }
  try {
    const prefs = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (prefs && typeof prefs === 'object' && !Array.isArray(prefs)) return prefs;
  } catch { /* Rebuilt below. */ }
  if (backup) fs.copyFileSync(file, file + '.bak');
  return {};
}

function output(prefs) {
  return Object.fromEntries(Object.entries(defaults).map(([key, value]) => [key, valid(key, prefs[key]) ? prefs[key] : value]));
}

function updatePrefs(dir, patch) {
  const entries = Object.entries(patch);
  if (!entries.length || entries.some(([key, val]) => !valid(key, val))) throw Object.assign(Error('偏好值无效'), {code: 'EINVAL'});
  const file = path.join(dir, 'hud_prefs.json');
  const lock = file + '.lock';
  const fd = takeLock(lock, 10000);
  const temp = file + '.' + crypto.randomUUID() + '.tmp';
  try {
    const prefs = {...readPrefs(dir, true), ...patch};
    fs.writeFileSync(temp, JSON.stringify(prefs, null, 2) + '\n', {mode: 0o600});
    fs.renameSync(temp, file);
    return output(prefs);
  } finally {
    fs.rmSync(temp, {force: true});
    fs.closeSync(fd);
    fs.unlinkSync(lock);
  }
}

const prefsError = {EINVAL: '偏好值无效，未保存。', EEXIST: '另一项设置正在保存，请稍后重试。'};

function dispatch(message, dir = __dirname) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return {jsonrpc: '2.0', id: null, error: {code: -32600, message: 'Invalid Request'}};
  if (!Object.hasOwn(message, 'id')) return null;
  const {id, method} = message;
  const params = message.params && typeof message.params === 'object' ? message.params : {};
  const reply = result => ({jsonrpc: '2.0', id, result});
  const fail = (code, message) => ({jsonrpc: '2.0', id, error: {code, message}});
  if (message.jsonrpc !== '2.0') return fail(-32600, 'Invalid Request');
  switch (method) {
    case 'initialize': {
      const supported = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
      const protocolVersion = supported.includes(params.protocolVersion) ? params.protocolVersion : supported[0];
      return reply({protocolVersion, capabilities: {tools: {}, resources: {}}, serverInfo: {name: 'jimi-observer-sidecar', version: '1.0.0'}});
    }
    case 'ping': return reply({});
    case 'tools/list': return reply({tools});
    case 'resources/list': return reply({resources: [{uri: URI, name: 'companion', title: '基米小屋', mimeType: MIME, _meta: resourceMeta}]});
    case 'resources/templates/list': return reply({resourceTemplates: []});
    case 'resources/read':
      if (params.uri !== URI) return fail(-32002, 'Unknown resource');
      return reply({contents: [{uri: URI, mimeType: MIME, text: buildView(), _meta: resourceMeta}]});
    case 'tools/call': {
      if (!['open_companion', 'set_preferences'].includes(params.name)) return fail(-32602, 'Unknown tool');
      try {
        const prefs = params.name === 'open_companion' ? output(readPrefs(dir)) : updatePrefs(dir, params.arguments || {});
        return reply({content: [{type: 'text', text: params.name === 'open_companion' ? statText : '已保存挂件偏好。'}], structuredContent: {prefs}});
      } catch (e) {
        const text = prefsError[e.code] || '无法读写挂件偏好，请检查插件目录权限，稍后重试。';
        return reply({isError: true, content: [{type: 'text', text}]});
      }
    }
    default: return fail(-32601, 'Method not found');
  }
}

// Parse failures answer -32700 without an id; failures inside a request keep its id so the host does not wait.
function handle(line, dir = __dirname, log = text => process.stderr.write(text + '\n')) {
  if (!line.trim()) return null;
  let message;
  try { message = JSON.parse(line); } catch { return {jsonrpc: '2.0', id: null, error: {code: -32700, message: 'Parse error'}}; }
  try { return dispatch(message, dir); } catch (e) {
    log('[jimi-observer-sidecar] ' + (e?.stack || e));
    if (!Object.hasOwn(message, 'id')) return null;
    return {jsonrpc: '2.0', id: message.id, error: {code: -32603, message: 'Internal error: ' + (e?.message || e)}};
  }
}

if (require.main === module) {
  readline.createInterface({input: process.stdin, crlfDelay: Infinity}).on('line', line => {
    const reply = handle(line);
    if (reply) process.stdout.write(JSON.stringify(reply) + '\n');
  });
}
module.exports = {buildView, dispatch, handle, takeLock, URI, defaults, poseNames, soundNames};
