'use strict';
const el = id => document.getElementById(id);
const pet = el('pet'), canvas = pet.querySelector('canvas'), bubble = el('bubble');
const painter = canvas.getContext('2d');
const dialogue = window.ObserverDialogue.createDialogue();
const pictures = new Map(), audioBuffers = new Map(), requests = new Map();
const prefs = {...art.defaults};
let frame = 0, seq = 0, poseTimeout, lineTimeout, audio, interaction = 0, pressEnd = 0;
let held = null, saving = Promise.resolve(), revision = 0;
let painted = '', offscreen = false, paused = document.hidden, destroyed = false;
function bytes(str) {
  if (Uint8Array.fromBase64) return Uint8Array.fromBase64(str);
  const raw = atob(str), result = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) result[i] = raw.charCodeAt(i);
  return result;
}
const openEvent = {idle:'opening', eat:'statusWorking', wait:'review', xd:'statusPoke',
  grin:'playful', dizzy:'quotaLow', dead:'quotaEmpty', revived:'quotaRevived'};

function discardFrame(key) {
  const bitmap = pictures.get(key);
  pictures.delete(key);
  bitmap?.then(image => image.close(), () => {});
}

async function redraw() {
  const code = ++frame;
  if (paused || destroyed) return;
  const pose = pet.dataset.pose, skin = prefs.skin;
  const key = skin + '/' + pose;
  if (painted === key) return;
  let bitmap = pictures.get(key);
  try {
    if (!bitmap) {
      const blob = new Blob([bytes(art.skins[skin][pose])], {type:'image/webp'});
      bitmap = createImageBitmap(blob);
    } else pictures.delete(key);
    pictures.set(key, bitmap);
    // The canvas keeps the pixels it has drawn. Avoid retaining all 16 decoded frames.
    if (pictures.size > 4) discardFrame(pictures.keys().next().value);
    const image = await bitmap;
    if (code !== frame || paused || destroyed) return;
    painter.clearRect(0,0,canvas.width,canvas.height);
    painter.drawImage(image,0,0,canvas.width,canvas.height);
    painted = key;
  } catch {
    if (pictures.get(key) === bitmap) pictures.delete(key);
    if (code === frame) show('图片暂时没加载好，点我重试。');
  }
}

function updateVisibility() {
  const next = destroyed || document.hidden || offscreen;
  document.documentElement.classList.toggle('paused', next);
  if (paused === next && !destroyed) return;
  paused = next;
  if (!paused) { void redraw(); return; }
  cancel();
  ++frame;
  ++interaction;
  for (const key of pictures.keys()) discardFrame(key);
  audioBuffers.clear();
  if (audio) {
    void audio.close().catch(() => {});
    audio = null;
  }
}
document.addEventListener('visibilitychange', updateVisibility);
// Hosts can keep a hidden side pane mounted with display:none.
const observer = window.IntersectionObserver && new IntersectionObserver(([entry]) => {
  offscreen = !entry.isIntersecting;
  updateVisibility();
});
observer?.observe(document.querySelector('main'));
updateVisibility();

function setPose(pose, duration = 0) {
  clearTimeout(poseTimeout);
  pet.dataset.pose = pose;
  for (const motion of canvas.getAnimations()) motion.currentTime = 0;
  void redraw();
  if (duration) poseTimeout = setTimeout(() => setPose('idle'),duration);
}
function show(line) {
  clearTimeout(lineTimeout);
  el('line').textContent = line;
  bubble.hidden = false;
  lineTimeout = setTimeout(() => { bubble.hidden = true; },8000);
}
function nextLine(event) {
  if (event !== 'poke') return dialogue.next(event)[0];
  // The public panel has no quota or token source. Skip lines requiring missing numbers.
  const safe = dialogue.pool('poke').flat().filter(line => !/\{\w+\}/.test(line));
  return dialogue.next('poke', {replace:true, extra:safe})[0];
}

async function note(key, generation, timing) {
  if (paused || !prefs.soundEnabled || !window.AudioContext) return;
  try {
    const ctx = audio ??= new AudioContext();
    // Request playback inside the input event. A cached sound can decode before
    // the output device has finished resuming, especially after an idle period.
    if (!audioBuffers.has(key)) audioBuffers.set(key, ctx.decodeAudioData(bytes(art.sounds[key]).buffer));
    const [decoded] = await Promise.all([audioBuffers.get(key), ctx.state === 'running' || ctx.resume()]);
    if (ctx !== audio || generation !== interaction || paused || !prefs.soundEnabled || ctx.state !== 'running') return;
    if (timing === 'press' && held === null) return;
    const src = ctx.createBufferSource(), gain = ctx.createGain();
    src.buffer = decoded;
    gain.gain.value = prefs.volume;
    src.connect(gain).connect(ctx.destination);
    const start = timing === 'release' ? Math.max(ctx.currentTime,pressEnd - .028) :
      ctx.currentTime + (timing === 'combo' ? .02 : 0);
    if (timing === 'press') pressEnd = start + decoded.duration;
    src.start(start);
  } catch { /* Some hosts disable Web Audio. Pointer feedback still works. */ }
}
function press(id) {
  if (held !== null) return;
  held = id;
  pressEnd = 0;
  interaction++;
  pet.classList.add('pressed');
  void note(prefs.soundSet + '_press', interaction,'press');
}
function clearPress() {
  held = null;
  pet.classList.remove('pressed');
}
function cancel() {
  if (held === null) return;
  clearPress();
  interaction++;
}
function tap() {
  clearPress();
  el('preview').value = 'idle';
  const combo = dialogue.registerTap();
  const reply = !combo && dialogue.takeReply();
  show(reply || nextLine(combo ? 'playful' : 'poke'));
  setPose(combo ? 'grin' : 'xd',combo ? 2200 : 400);
  void note(combo ? 'combo_chime' : prefs.soundSet + '_release',interaction,combo ? 'combo' : 'release');
}
pet.addEventListener('pointerdown', e => {
  if (e.button !== 0 || !e.isPrimary || held !== null) return;
  press(e.pointerId);
  pet.setPointerCapture(e.pointerId);
});
pet.addEventListener('pointerup', e => {
  if (held !== e.pointerId) return;
  const r = pet.getBoundingClientRect();
  if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) tap();
  else cancel();
});
pet.addEventListener('pointercancel', cancel);
pet.addEventListener('lostpointercapture', cancel);
pet.addEventListener('keydown', e => {
  if ((e.key === 'Enter' || e.key === ' ') && !e.repeat) { e.preventDefault(); press('key'); }
});
pet.addEventListener('keyup', e => {
  if ((e.key === 'Enter' || e.key === ' ') && held === 'key') { e.preventDefault(); tap(); }
});
pet.addEventListener('click', e => { if (e.detail === 0 && held === null) tap(); });
pet.addEventListener('blur', cancel);
bubble.addEventListener('click', () => show(dialogue.takeReply() || nextLine('poke')));
function toggle(id, other) {
  const button = el(id), section = el(id+'Panel');
  section.hidden = !section.hidden;
  if (!section.hidden) cancel();
  button.setAttribute('aria-expanded',String(!section.hidden));
  el(other+'Panel').hidden = true;
  el(other).setAttribute('aria-expanded','false');
}
el('quota').onclick = () => toggle('quota','settings');
el('settings').onclick = () => toggle('settings','quota');
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  for (const name of ['quota','settings']) if (!el(name+'Panel').hidden) {
    el(name).click();
    el(name).focus();
    break;
  }
});
pet.addEventListener('contextmenu',e => { e.preventDefault(); el('quota').click(); });
el('preview').addEventListener('change', e => {
  const pose = e.target.value;
  dialogue.resetTaps();
  setPose(pose);
  show(nextLine(openEvent[pose]));
  if (pose === 'wait' && prefs.reviewAlertSound) {
    void note('review_alert',++interaction,'release');
  }
});

function send(message) { window.parent.postMessage({jsonrpc:'2.0',...message},'*'); }
function request(method, params) {
  const id = ++seq;
  return new Promise((resolve,reject) => {
    const timer = setTimeout(() => { requests.delete(id); reject(Error('host unavailable')); },5000);
    requests.set(id,{resolve,reject,timer});
    send({id,method,params});
  });
}
function renderScale(key, value) {
  el(key+'Value').textContent = Math.round(value*100) + '%';
  if (key === 'bubbleScale') document.documentElement.style.setProperty('--bubble-scale',String(value));
}
for (const key of ['volume','bubbleScale']) el(key).addEventListener('input',e=>renderScale(key,Number(e.target.value)));
function renderPrefs() {
  for (const key of ['skin','soundSet','motionMode','volume','bubbleScale']) el(key).value = prefs[key];
  el('soundEnabled').checked = prefs.soundEnabled;
  document.documentElement.classList.toggle('full-motion',prefs.motionMode === 'full');
  for (const key of ['volume','bubbleScale']) renderScale(key,prefs[key]);
  el('volume').disabled = el('soundSet').disabled = !prefs.soundEnabled;
  void redraw();
}
function adopt(result) {
  if (result?.structuredContent?.prefs && revision === 0) {
    Object.assign(prefs,result.structuredContent.prefs);
    renderPrefs();
  }
}
function theme(ctx) {
  if (ctx?.theme === 'light' || ctx?.theme === 'dark') document.documentElement.style.colorScheme = ctx.theme;
}
window.addEventListener('message', e => {
  const m = e.data;
  if (e.source !== window.parent || !m || m.jsonrpc !== '2.0') return;
  if (m.method === 'ui/notifications/tool-result') return adopt(m.params);
  if (m.method === 'ui/notifications/host-context-changed') return theme(m.params);
  if (m.method === 'ui/resource-teardown') {
    destroyed = true;
    observer?.disconnect();
    updateVisibility();
    clearTimeout(lineTimeout);
    clearTimeout(poseTimeout);
    send({id:m.id,result:{}});
    return;
  }
  const p = requests.get(m.id);
  if (!p) return;
  clearTimeout(p.timer);
  requests.delete(m.id);
  if (m.error) p.reject(Error('host error')); else p.resolve(m.result);
});
for (const key of ['skin','soundSet','soundEnabled','volume','motionMode','bubbleScale']) {
  el(key).addEventListener('change',e => {
    const target = e.target;
    const value = target.type === 'checkbox' ? target.checked : target.type === 'range' ? Number(target.value) : target.value;
    prefs[key] = value;
    if (key === 'soundSet') audioBuffers.clear();
    const current = ++revision;
    renderPrefs();
    if (window.parent === window) return;
    saving = saving.then(async () => {
      try {
        const result = await request('tools/call',{name:'set_preferences',arguments:{[key]:value}});
        if (result.isError) throw Error('save failed');
        if (current === revision) el('saveState').textContent = '';
      } catch { el('saveState').textContent = '本次设置仅在当前面板生效。'; }
    });
  });
}
renderPrefs();
show(nextLine('opening'));
if (window.parent !== window) {
  void request('ui/initialize',{appInfo:{name:'jimi-observer-sidecar',version:art.version},
    appCapabilities:{},protocolVersion:'2026-01-26'}).then(result => {
    theme(result.hostContext);
    send({method:'ui/notifications/initialized',params:{}});
  }).catch(() => { el('saveState').textContent = '未连接宿主，设置仅在当前面板生效。'; });
}
