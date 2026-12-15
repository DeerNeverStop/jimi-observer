'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const readline = require('node:readline');
const {spawn} = require('node:child_process');

function preferences() {
  const config = process.env.ANTIGRAVITY_CONFIG_DIR || path.join(os.homedir(), '.gemini', 'config');
  let prefs = {};
  try { prefs = JSON.parse(fs.readFileSync(path.join(config, 'plugins', 'jimi-observer-sidecar', 'hud_prefs.json'), 'utf8')); } catch {}
  return {soundEnabled:prefs?.soundEnabled !== false, volume:Number.isFinite(prefs?.volume) ? prefs.volume : 0.78,
    soundSet:['nya','duck'].includes(prefs?.soundSet) ? prefs.soundSet : 'boing',
    motionMode:prefs?.motionMode === 'system' ? 'system' : 'full', bubbleScale:Number.isFinite(prefs?.bubbleScale) ? prefs.bubbleScale : 1};
}
// Earlier Claude settings dialogs saved a copy of the default quotes (claude-observer/server/http_server.cjs).
const oldDefaultQuotes = new Set(['1aede2ce39c1dcb71be56d8335a649f18da66e9000e31413fec698dc17e79c60',
  '888d4766585c97668c1dff290d4c9b87aef342a6d7109d150f4babea765b4e0b']);
// Claude's own widget_prefs.json, in the format the Windows settings dialog saves.
function claudePreferences(builtIn=[]) {
  const dir = process.env.CLAUDE_OBSERVER_DATA_DIR?.trim() || path.join(os.homedir(), 'Library', 'Application Support', 'ClaudeObserver');
  let p;
  try { p = JSON.parse(fs.readFileSync(path.join(path.resolve(dir), 'widget_prefs.json'), 'utf8')); } catch {}
  if (!p || typeof p !== 'object') p = {};
  const old = !p.interactionPrefsVersion, size = Number(p.size), hide = Number(p.bubbleAutoHideSec);
  const quotes = Array.isArray(p.customQuotes) ? p.customQuotes.filter(q => typeof q === 'string' && q.trim()).map(q => q.trim()) : [];
  const defaults = !quotes.length || JSON.stringify(quotes) === JSON.stringify(builtIn) ||
    oldDefaultQuotes.has(crypto.createHash('sha256').update(JSON.stringify(p.customQuotes)).digest('hex'));
  const seconds = Number.isFinite(hide) && !(old && hide === 7) ? Math.max(0, Math.min(30, Math.round(hide))) : 8;
  return {soundEnabled:p.soundEnabled !== false,
    size:Number.isFinite(size) && !(old && size === 138) ? Math.max(72, Math.min(220, Math.round(size))) : 116,
    bubbleMs:seconds ? seconds * 1000 : 120000, // 0 means "do not hide"; the bubble keeps the longest time it allows.
    turnEnd:p.turnEndBubbleEnabled !== false, reviewAlert:p.reviewAlertEnabled !== false, quotes:defaults ? [] : quotes};
}
const unit = n => Number.isFinite(n) && n >= 0 && n <= 1;
function savedPlace(file) {
  try {
    const p = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (unit(p?.x) && unit(p?.y)) return {positionX:p.x, positionY:p.y};
  } catch {}
  return {};
}
function assets(root, folder, ext) {
  const dir = path.join(root, 'assets', folder);
  return Object.fromEntries(fs.readdirSync(dir).filter(name => name.endsWith(ext))
    .map(name => [path.basename(name, ext), path.join(dir, name)]));
}
function interact(role, dialogue, send, clock=Date.now, settings=()=>({})) {
  const claude = role === 'claude';
  let current = {}, opened = false, previousBand = '', previousReview = false, revivedUntil=0;
  let watchedTurn=null, nextRageAt=0, rageShown=false;
  function resetWatch() {
    watchedTurn=null;
    nextRageAt=0;
    if (rageShown) send({type:'dismissRage'});
    rageShown=false;
  }
  function band(s) {
    const n = s.quotaRemainingPercent;
    return Number.isFinite(n) && n >= 0 && n <= 100 ? (n === 0 ? 'quotaEmpty' : n < 20 ? 'quotaLow' : 'ok') : '';
  }
  function pose(s) {
    if (s.review && claude) return 'strict';
    if (clock()<revivedUntil && band(s)!=='quotaEmpty') return 'revived';
    const q = band(s);
    if (q === 'quotaEmpty') return 'dead';
    if (q === 'quotaLow') return 'dizzy';
    return s.pose || ({working:'think', done:'proud', interrupted:'shy', focus:'focus'}[s.state]) ||
      (!claude && s.contextPercent >= 85 ? 'focus' : 'idle');
  }
  function say(event, temporaryPose, ms=2000) {
    const {quotes, bubbleMs=8000} = settings();
    // Like the Windows widget, personal quotes replace the built-in poke lines.
    const own = event === 'poke' && quotes?.length ? {extra:quotes, replace:true} : {};
    const text = dialogue.next(event, {values:{project:current.project || 'Claude'}, ...own})[0];
    rageShown = event === 'rage';
    send({type:'say', text, durationMs:rageShown ? Math.min(bubbleMs, 8000) : bubbleMs,
      pose:temporaryPose || pose(current), poseMs:ms, attention:event==='reviewTitle', rage:rageShown});
  }
  function update(s={}, rageEnabled=false) {
    if (s.sessionId !== current.sessionId) {
      previousBand=''; previousReview=false; revivedUntil=0; dialogue.clearReply();
    }
    current=s;
    const q=band(s);
    const turn = rageEnabled && s.state === 'working' && s.sessionId && s.turnId && !s.review &&
      q !== 'quotaEmpty' ? JSON.stringify([s.sessionId,s.turnId]) : null;
    if (turn !== watchedTurn) {
      resetWatch();
      watchedTurn=turn;
      if (turn) nextRageAt=clock()+20000;
    }
    if (s.review || q==='quotaEmpty') revivedUntil=0;
    if (!s.review && s.announceRevival && (q==='ok' || q==='quotaLow')) revivedUntil=clock()+5000;
    // Swift restores this base pose after a timed emote, including recovery to a still-low balance.
    const resting = clock()<revivedUntil ? (q==='quotaLow' ? 'dizzy' : (s.pose==='revived' ? 'idle' : s.pose || 'idle')) : pose(s);
    send({type:'state',pose:resting,enabled:true});
    const {reviewAlert=true, turnEnd=true} = settings();
    if (s.review && !previousReview && claude && reviewAlert) say('reviewTitle');
    else if (!s.review && s.announceRevival && (q==='ok' || q==='quotaLow')) say('quotaRevived','revived',5000);
    else if (!s.review && q && q !== 'ok' && q !== previousBand) say(q);
    else if (!opened) say('opening',q === 'quotaEmpty' || q === 'quotaLow' ? pose(s) : 'proud');
    else if (!s.review && s.announceCompletion && q !== 'quotaEmpty' && turnEnd) say(claude ? 'turnTitle' : 'done');
    else if (watchedTurn && clock() >= nextRageAt) {
      say('rage');
      nextRageAt=clock()+60000;
    }
    if (q) previousBand=q;
    previousReview=!!s.review;
    opened=true;
  }
  function tap(msg) {
    const activePose=pose(current);
    const fixed=['strict','dead','dizzy','revived'].includes(activePose);
    if (msg.combo) {say('playful',fixed ? activePose : (claude ? 'tsundere' : 'playful'),
      activePose==='revived' ? Math.max(1,revivedUntil-clock()) : 2000);return;}
    const reply=dialogue.takeReply();
    if (reply) {send({type:'say',text:reply,durationMs:settings().bubbleMs || 8000});return;}
    if (msg.source === 'bubble') return;
    if (activePose==='revived') {say('poke','revived',Math.max(1,revivedUntil-clock()));return;}
    if (activePose==='strict') {say('poke','strict');return;}
    const q=band(current);
    if (q==='quotaLow' || q==='quotaEmpty') {say(q);return;}
    if (claude) {say('poke','shy');return;}
    const event=current.contextPercent>=85 && current.state!=='working' ? 'focus' : current.state;
    const canUse=['idle','working','done','interrupted','focus','unknown'].includes(event);
    say(canUse && !dialogue.replyState().active ? event : 'poke','shy');
  }
  return {update,tap,resetWatch,hide(){resetWatch();dialogue.clearReply();}};
}
// At most one read may be in flight. A burst of file events schedules one
// fresh sample, and closing both surfaces drops stale completions and timers.
function createObservationLoop(getSnapshot, paint, watch) {
  let wanted=false, epoch=0, reading=false, dirty=false, lastStart=-Infinity;
  let timer, eventTimer, unsubscribe;
  function changed() {
    if (!wanted || eventTimer) return;
    if (reading) { dirty=true; return; }
    eventTimer=setTimeout(read,Math.max(65,350-(performance.now()-lastStart)));
  }
  async function read() {
    clearTimeout(timer); clearTimeout(eventTimer); eventTimer=undefined;
    if (!wanted || reading) return;
    const current=epoch;
    reading=true; dirty=false; lastStart=performance.now();
    let value;
    try {value=await getSnapshot();} catch {value={};}
    reading=false;
    if (!wanted) return;
    if (epoch!==current) { void read(); return; }
    paint(value || {});
    const busy=value?.state==='working' || value?.review;
    timer=setTimeout(read,unsubscribe ? (busy ? 2500 : 6000) : (busy ? 1500 : 4500));
    if (dirty) changed();
  }
  return (active, refresh=false) => {
    if (wanted===active) {
      if (active && refresh && !reading) void read();
      return;
    }
    wanted=active; epoch++;
    clearTimeout(timer); clearTimeout(eventTimer); eventTimer=undefined;
    if (wanted) {
      try {unsubscribe=watch?.(changed);} catch {unsubscribe=null;}
      void read();
    } else {
      unsubscribe?.(); unsubscribe=null;
    }
  };
}

function startWidget({role,root,getSnapshot,onVisibility,onExit,watch}) {
  if (!['claude','codex'].includes(role)) throw new Error('挂件角色无效');
  const executable=path.join(__dirname,'JimiWidget');
  const proc=spawn(executable,['--host',role],{stdio:['pipe','pipe','inherit']});
  const foldFile=path.join(__dirname,'collapsed.json'), placeFile=path.join(__dirname,'position.json');
  let collapsed=false;
  try {collapsed=JSON.parse(fs.readFileSync(foldFile,'utf8'))===true;} catch {}
  const rageFile=path.join(__dirname,'rage.json');
  let rageEnabled=false;
  try {rageEnabled=JSON.parse(fs.readFileSync(rageFile,'utf8'))===true;} catch {}
  let panel, panelVisible=false, lastSampleAt=0, stopped=false, visible=false, prefs='', latest={}, own={};
  function write(child, msg) {
    if (child?.stdin.writable && !child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.write(JSON.stringify(msg)+'\n');
  }
  const send=msg=>write(proc,msg);
  const dialogue=require(path.join(root,'widget','dialogue.js')).createDialogue();
  const builtIn=dialogue.pool('poke').map(([line])=>line);
  const ui=interact(role,dialogue,send,()=>performance.now(),()=>own);
  function configure(full=false) {
    const p=preferences();
    if (role==='claude') {
      own=claudePreferences(builtIn);
      // Either the shared Antigravity switch or Claude's own switch can mute the clicks.
      Object.assign(p,{soundEnabled:p.soundEnabled && own.soundEnabled,size:own.size});
    }
    const key=JSON.stringify(p);
    if (!full && key===prefs) return;
    prefs=key;
    const config=full ? {frames:assets(root,'frames','.png'),sounds:assets(root,'sounds','.wav'),size:116,collapsed,...savedPlace(placeFile)} : {};
    send({type:'configure',...config,...p});
  }
  function closePanel() {
    panelVisible=false;
    if (!panel) return;
    const child=panel; panel=null;
    write(child,{type:'quit'});
    child.stdin.end();
    child.kill();
  }
  function refreshPanel() {
    write(panel,{type:'panel',text:latest.quotaText || '尚无有效额度样本', rageEnabled});
  }
  function showQuota() {
    ui.resetWatch();
    if (!panel) {
      const child=spawn(executable,['--host',role,'--panel','--keep-warm'],{stdio:['pipe','pipe','inherit']});
      panel=child;
      child.stdin.on('error',()=>{});
      readline.createInterface({input:child.stdout}).on('line',line=>{
        let reply;
        try {reply=JSON.parse(line);} catch {return;}
        if (panel===child && panelVisible && reply.type==='setRage' && typeof reply.enabled==='boolean') {
          try {
            fs.writeFileSync(rageFile, JSON.stringify(reply.enabled), {mode:0o600});
            rageEnabled=reply.enabled;
          } catch { /* Return the saved value to the checkbox. */ }
          ui.resetWatch();
          refreshPanel();
        }
        if (panel===child && reply.type==='panel-hidden') {
          panelVisible=false;
          observe(visible);
        }
      });
      const reset=()=>{if(panel===child){panel=null;panelVisible=false;observe(visible);}};
      child.once('error',reset);child.once('exit',reset);
    }
    panelVisible=true;
    refreshPanel();
    observe(true,Date.now()-lastSampleAt>1200);
  }
  let prefsReadAt=0;
  const observe=createObservationLoop(getSnapshot, value=>{
    lastSampleAt=Date.now();
    latest=value;
    if (lastSampleAt-prefsReadAt>=1500) { configure(); prefsReadAt=lastSampleAt; }
    if (visible) ui.update(latest, rageEnabled && !collapsed && !panelVisible);
    if (panel && panelVisible) refreshPanel();
  },watch);
  readline.createInterface({input:proc.stdout}).on('line', line=>{
    if (stopped) return;
    let msg;
    try {msg=JSON.parse(line);} catch {return;}
    if (msg.type==='ready') configure(true);
    if (msg.type==='visibility' && visible!==!!msg.visible) {
      visible=!!msg.visible;
      onVisibility?.(visible);
      if (!visible) ui.hide();
      observe(visible || panelVisible, true);
    }
    if (msg.type==='tap' && visible) ui.tap(msg);
    if (msg.type==='quota') showQuota();
    if (msg.type==='collapse' && typeof msg.collapsed==='boolean') {
      collapsed=msg.collapsed;
      ui.resetWatch();
      try {fs.writeFileSync(foldFile, JSON.stringify(collapsed), {mode:0o600});} catch {}
    }
    if (msg.type==='position' && unit(msg.x) && unit(msg.y)) {
      try {fs.writeFileSync(placeFile, JSON.stringify({x:msg.x,y:msg.y}), {mode:0o600});} catch {}
    }
  });
  proc.stdin.on('error',()=>{});
  function finish() {
    if (stopped) return;
    stopped=true; observe(false); closePanel(); onExit?.();
  }
  proc.once('error',finish); proc.once('exit',finish);
  return ()=>{if(stopped)return;stopped=true;observe(false);closePanel();write(proc,{type:'quit'});proc.stdin.end();};
}
module.exports={interact,startWidget,createObservationLoop,claudePreferences,savedPlace};
