'use strict';
const el = id => document.getElementById(id);
const pet = el('pet'), canvas = pet.querySelector('canvas'), bubble = el('bubble');
const painter = canvas.getContext('2d');
const dialogue = window.ObserverDialogue.createDialogue();
const pictures = new Map(), audioBuffers = new Map(), requests = new Map();
const prefs = {...art.defaults};
let frame = 0, seq = 0, poseTimeout, lineTimeout, audio, interaction = 0, pressEnd = 0;
let held = null, saving = Promise.resolve(), revision = 0;
const bytes = str => Uint8Array.from(atob(str), c => c.charCodeAt(0));
const openEvent = {idle:'opening', eat:'statusWorking', wait:'review', xd:'statusPoke',
  grin:'playful', dizzy:'quotaLow', dead:'quotaEmpty', revived:'quotaRevived'};

async function redraw() {
  const code = ++frame;
  const pose = pet.dataset.pose, skin = prefs.skin;
  const key = skin + '/' + pose;
  if (!pictures.has(key)) {
    const blob = new Blob([bytes(art.skins[skin][pose])], {type:'image/webp'});
    pictures.set(key, createImageBitmap(blob));
  }
  const image = await pictures.get(key);
  if (code !== frame) return;
  painter.clearRect(0,0,canvas.width,canvas.height);
  painter.drawImage(image,0,0,canvas.width,canvas.height);
}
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

function buffer(key) {
  if (!audioBuffers.has(key)) audioBuffers.set(key, audio.decodeAudioData(bytes(art.sounds[key]).buffer));
  return audioBuffers.get(key);
}
function startAudio() {
  if (!prefs.soundEnabled || !window.AudioContext) return;
  if (!audio) audio = new AudioContext();
  if (audio.state !== 'running') void audio.resume().catch(() => {});
}
function note(key, generation, timing) {
  if (!audio || !prefs.soundEnabled) return;
  void buffer(key).then(decoded => {
    if (generation !== interaction || !prefs.soundEnabled || audio.state !== 'running') return;
    const src = audio.createBufferSource(), gain = audio.createGain();
    src.buffer = decoded;
    gain.gain.value = prefs.volume;
    src.connect(gain).connect(audio.destination);
    const start = timing === 'release' ? Math.max(audio.currentTime,pressEnd - .028) :
      audio.currentTime + (timing === 'combo' ? .02 : 0);
    if (timing === 'press') {
      if (held === null) return;
      pressEnd = start + decoded.duration;
    }
    src.start(start);
  }).catch(() => {});
}
function press(id) {
  if (held !== null) return;
  held = id;
  pressEnd = 0;
  interaction++;
  pet.classList.add('pressed');
  startAudio();
  note(prefs.soundSet + '_press', interaction,'press');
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
  startAudio();
  note(combo ? 'combo_chime' : prefs.soundSet + '_release',interaction,combo ? 'combo' : 'release');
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
  button.setAttribute('aria-expanded',String(!section.hidden));
  el(other+'Panel').hidden = true;
  el(other).setAttribute('aria-expanded','false');
}
el('quota').onclick = () => toggle('quota','settings');
el('settings').onclick = () => toggle('settings','quota');
pet.addEventListener('contextmenu',e => { e.preventDefault(); el('quota').click(); });
el('preview').addEventListener('change', e => {
  const pose = e.target.value;
  dialogue.resetTaps();
  setPose(pose);
  show(nextLine(openEvent[pose]));
  if (pose === 'wait' && prefs.reviewAlertSound) {
    startAudio();
    note('review_alert',++interaction,'release');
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
function renderPrefs() {
  for (const key of ['skin','soundSet','motionMode','volume','bubbleScale']) el(key).value = prefs[key];
  el('soundEnabled').checked = prefs.soundEnabled;
  document.documentElement.classList.toggle('full-motion',prefs.motionMode === 'full');
  document.documentElement.style.setProperty('--bubble-scale',String(prefs.bubbleScale));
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
  if (m.method === 'ui/resource-teardown') { send({id:m.id,result:{}}); return; }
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
  void request('ui/initialize',{appInfo:{name:'jimi-observer-sidecar',version:'1.0.0'},
    appCapabilities:{},protocolVersion:'2026-01-26'}).then(result => {
    theme(result.hostContext);
    send({method:'ui/notifications/initialized',params:{}});
  }).catch(() => { el('saveState').textContent = '未连接宿主，设置仅在当前面板生效。'; });
}
