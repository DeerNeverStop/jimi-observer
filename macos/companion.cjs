'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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
function assets(root, folder, ext) {
  const dir = path.join(root, 'assets', folder);
  return Object.fromEntries(fs.readdirSync(dir).filter(name => name.endsWith(ext))
    .map(name => [path.basename(name, ext), path.join(dir, name)]));
}
function interact(role, dialogue, send, clock=Date.now) {
  const claude = role === 'claude';
  let current = {}, opened = false, previousBand = '', previousReview = false, revivedUntil=0;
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
    const text = dialogue.next(event, {values:{project:current.project || 'Claude'}})[0];
    send({type:'say', text, durationMs:8000, pose:temporaryPose || pose(current), poseMs:ms, attention:event==='reviewTitle'});
  }
  function update(s={}) {
    if (s.sessionId !== current.sessionId) {
      previousBand=''; previousReview=false; revivedUntil=0; dialogue.clearReply();
    }
    current=s;
    const q=band(s);
    if (s.review || q==='quotaEmpty') revivedUntil=0;
    if (!s.review && s.announceRevival && (q==='ok' || q==='quotaLow')) revivedUntil=clock()+5000;
    // Swift restores this base pose after a timed emote, including recovery to a still-low balance.
    const resting = clock()<revivedUntil ? (q==='quotaLow' ? 'dizzy' : (s.pose==='revived' ? 'idle' : s.pose || 'idle')) : pose(s);
    send({type:'state',pose:resting,enabled:true});
    if (s.review && !previousReview && claude) say('reviewTitle');
    else if (!s.review && s.announceRevival && (q==='ok' || q==='quotaLow')) say('quotaRevived','revived',5000);
    else if (!s.review && q && q !== 'ok' && q !== previousBand) say(q);
    else if (!opened) say('opening',q === 'quotaEmpty' || q === 'quotaLow' ? pose(s) : 'proud');
    else if (!s.review && s.announceCompletion && q !== 'quotaEmpty') say(claude ? 'turnTitle' : 'done');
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
    if (reply) {send({type:'say',text:reply,durationMs:8000});return;}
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
  return {update,tap,hide(){dialogue.clearReply();}};
}
function startWidget({role,root,getSnapshot,onVisibility,onExit}) {
  if (!['claude','codex'].includes(role)) throw new Error('挂件角色无效');
  const executable=path.join(__dirname,'JimiWidget');
  const proc=spawn(executable,['--host',role],{stdio:['pipe','pipe','inherit']});
  const foldFile=path.join(__dirname,'collapsed.json');
  let collapsed=false;
  try {collapsed=JSON.parse(fs.readFileSync(foldFile,'utf8'))===true;} catch {}
  let panel, panelVisible=false, lastSampleAt=0, stopped=false, visible=false, seq=0, timer, prefs='', latest={};
  function write(child, msg) {
    if (child?.stdin.writable && !child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.write(JSON.stringify(msg)+'\n');
  }
  const send=msg=>write(proc,msg);
  const ui=interact(role,require(path.join(root,'widget','dialogue.js')).createDialogue(),send);
  function configure(full=false) {
    const p=preferences(), key=JSON.stringify(p);
    if (!full && key===prefs) return;
    prefs=key;
    const config=full ? {frames:assets(root,'frames','.png'),sounds:assets(root,'sounds','.wav'),size:116,collapsed} : {};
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
  function showQuota() {
    if (!panel) {
      const child=spawn(executable,['--host',role,'--panel','--keep-warm'],{stdio:['pipe','pipe','inherit']});
      panel=child;
      child.stdin.on('error',()=>{});
      readline.createInterface({input:child.stdout}).on('line',line=>{
        let reply;
        try {reply=JSON.parse(line);} catch {return;}
        if (panel===child && reply.type==='panel-hidden') {
          panelVisible=false;
          if (!visible) clearTimeout(timer);
        }
      });
      const reset=()=>{if(panel===child){panel=null;panelVisible=false;}};
      child.once('error',reset);child.once('exit',reset);
    }
    panelVisible=true;
    write(panel,{type:'panel',text:latest.quotaText || '尚无有效额度样本'});
    if (Date.now()-lastSampleAt>1200) { ++seq; clearTimeout(timer); void sample(seq); }
  }
  async function sample(epoch) {
    let value;
    try {value=await getSnapshot();} catch {value={};}
    if ((!visible && !panelVisible) || epoch!==seq || stopped) return;
    lastSampleAt=Date.now();
    latest=value || {};
    configure();
    if (visible) ui.update(latest);
    if (panel && panelVisible) write(panel,{type:'panel',text:latest.quotaText || '尚无有效额度样本'});
    const nextMs=(latest.state==='working' || latest.review) ? 1500 : 4500;
    timer=setTimeout(()=>sample(epoch),nextMs);
  }
  readline.createInterface({input:proc.stdout}).on('line', line=>{
    let msg;
    try {msg=JSON.parse(line);} catch {return;}
    if (msg.type==='ready') configure(true);
    if (msg.type==='visibility' && visible!==!!msg.visible) {
      visible=!!msg.visible; ++seq; clearTimeout(timer);
      onVisibility?.(visible);
      if (!visible) ui.hide();
      if (visible || panelVisible) void sample(seq);
    }
    if (msg.type==='tap' && visible) ui.tap(msg);
    if (msg.type==='quota') showQuota();
    if (msg.type==='collapse' && typeof msg.collapsed==='boolean') {
      collapsed=msg.collapsed;
      try {fs.writeFileSync(foldFile, JSON.stringify(collapsed), {mode:0o600});} catch {}
    }
  });
  proc.stdin.on('error',()=>{});
  function finish() {
    if (stopped) return;
    stopped=true; clearTimeout(timer); closePanel(); onExit?.();
  }
  proc.once('error',finish); proc.once('exit',finish);
  return ()=>{if(stopped)return;stopped=true;clearTimeout(timer);closePanel();write(proc,{type:'quit'});proc.stdin.end();};
}
module.exports={interact,startWidget};
