'use strict';

const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const test=require('node:test');
const {interact,claudePreferences,savedPlace,createObservationLoop}=require('./companion.cjs');
const {panelText}=require('../hub/mac-panel.cjs');
test('Mac observations subscribe only while visible and coalesce changes across interrupted reads',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const pending=[], painted=[], callbacks=[];
  let closed=0;
  const observe=createObservationLoop(()=>new Promise(resolve=>pending.push(resolve)),v=>painted.push(v.id),
    hint=>{callbacks.push(hint);return ()=>{closed++;};});
  t.after(()=>observe(false));
  observe(true);observe(true);
  assert.equal(callbacks.length,1);
  assert.equal(pending.length,1);
  for(let i=0;i<200;i++) callbacks[0]();
  observe(false);observe(true);
  assert.equal(pending.length,1);
  pending.shift()({id:'stale'});
  await Promise.resolve();
  assert.deepEqual(painted,[]);
  assert.equal(pending.length,1);
  pending.shift()({id:'fresh'});
  await Promise.resolve();
  for(let i=0;i<50;i++) callbacks[1]();
  t.mock.timers.tick(400);
  assert.equal(pending.length,1);
  pending.shift()({id:'batch'});
  await Promise.resolve();
  assert.deepEqual(painted,['fresh','batch']);
  callbacks[1]();observe(false);
  assert.equal(closed,2);
  t.mock.timers.tick(60000);
  assert.equal(pending.length,0);
});

test('Mac observations fall back to the timer when filesystem subscriptions are unavailable',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const seen=[];
  const observe=createObservationLoop(()=>({state:'working'}),s=>seen.push(s.state),()=>{throw Error('no watcher');});
  t.after(()=>observe(false));
  observe(true);
  await Promise.resolve();
  t.mock.timers.tick(1510);
  await Promise.resolve();
  assert.deepEqual(seen,['working','working']);
  observe(false);
  t.mock.timers.tick(5000);
  assert.equal(seen.length,2);
});

function tempDir(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'jimi-mac-companion-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}
for (const role of ['claude','codex']) {
  test(role+' rage waits for the same visible running turn and stops on interruption',()=>{
    let now=0;
    const messages=[];
    const dialogue=require('../'+role+'-observer/widget/dialogue.js').createDialogue(()=>now);
    const ui=interact(role,dialogue,m=>messages.push(m),()=>now);
    let state={state:'working',sessionId:'chat',turnId:'first'};
    const check=(time,enabled=true)=>{now=time;ui.update(state,enabled);};
    const lines=()=>messages.filter(m=>m.type==='say' && m.rage);
    check(0,false);check(40000,false);check(50000);check(69999);
    assert.equal(lines().length,0);
    check(70000);check(129999);
    assert.equal(lines().length,1);
    assert.ok(dialogue.pool('rage').some(([line])=>line===lines()[0].text));
    check(130000);
    assert.equal(lines().length,2);
    ui.hide();
    assert.equal(messages.at(-1).type,'dismissRage');
    check(250000);check(269999);
    state.turnId='second';check(270000);check(289999);
    state.review=true;check(290000);
    state.review=false;check(295000);check(314999);
    check(315000,false);
    assert.equal(lines().length,2);
    for (const interrupted of [{turnId:null},{state:'idle'},{quotaRemainingPercent:0}]) {
      const prior=state;
      state={...state,...interrupted};
      check(now+20000);check(now+60000);
      state=prior;
    }
    assert.equal(lines().length,2);
    check(now+1000);check(now+20000);
    assert.equal(lines().length,3);
  });
  test(role+' keeps the exhausted, revived and low poses while accepting clicks',()=>{
    let now=0;
    const messages=[];
    const dialogue=require('../'+role+'-observer/widget/dialogue.js').createDialogue(()=>now);
    const ui=interact(role,dialogue,message=>messages.push(message),()=>now);
    const snapshot={sessionId:'fixture',state:'idle',quotaRemainingPercent:0};
    ui.update(snapshot);
    assert.equal(messages[0].pose,'dead');
    ui.tap({source:'pet',combo:true});
    assert.equal(messages.at(-1).pose,'dead');
    now=1000;
    ui.update({...snapshot,quotaRemainingPercent:12,announceRevival:true});
    assert.equal(messages.at(-1).pose,'revived');
    const lines=dialogue.pool('quotaRevived')[0];
    assert.equal(messages.at(-1).text,lines[0]);
    const before=messages.length;
    ui.tap({source:'bubble'});
    if (lines.length>1) assert.equal(messages.at(-1).text,lines[1]);
    else assert.equal(messages.length,before);
    now=1500;
    dialogue.clearReply();
    ui.tap({source:'pet',combo:false});
    assert.equal(messages.at(-1).pose,'revived');
    assert.equal(messages.at(-1).poseMs,4500);
    now=2600;
    ui.tap({source:'pet',combo:true});
    assert.equal(messages.at(-1).pose,'revived');
    assert.equal(messages.at(-1).poseMs,3400);
    now=6100;
    ui.update({...snapshot,quotaRemainingPercent:12});
    ui.tap({source:'pet',combo:true});
    assert.equal(messages.at(-1).pose,'dizzy');
  });
}
test('the Mac Claude widget reads the personal settings saved for the Windows widget',t=>{
  const dir=tempDir(t), file=path.join(dir,'widget_prefs.json'), previous=process.env.CLAUDE_OBSERVER_DATA_DIR;
  process.env.CLAUDE_OBSERVER_DATA_DIR=dir;
  t.after(()=>{if (previous===undefined) delete process.env.CLAUDE_OBSERVER_DATA_DIR; else process.env.CLAUDE_OBSERVER_DATA_DIR=previous;});
  const defaults={soundEnabled:true,size:116,bubbleMs:8000,turnEnd:true,reviewAlert:true,quotes:[]};
  assert.deepEqual(claudePreferences(['内置']),defaults);
  fs.writeFileSync(file,'{broken');
  assert.deepEqual(claudePreferences(['内置']),defaults);
  fs.writeFileSync(file,JSON.stringify({interactionPrefsVersion:1,size:300,soundEnabled:false,bubbleAutoHideSec:0,
    turnEndBubbleEnabled:false,reviewAlertEnabled:false,customQuotes:[' 自己的话 ','',3]}));
  assert.deepEqual(claudePreferences(['内置']),{soundEnabled:false,size:220,bubbleMs:120000,turnEnd:false,reviewAlert:false,quotes:['自己的话']});
  // Older dialogs stored their defaults (size 138, 7 seconds, the built-in quotes) even for unrelated changes.
  fs.writeFileSync(file,JSON.stringify({size:138,bubbleAutoHideSec:7,customQuotes:['内置']}));
  assert.deepEqual(claudePreferences(['内置']),defaults);
  fs.writeFileSync(file,JSON.stringify({interactionPrefsVersion:1,size:90,bubbleAutoHideSec:12.4}));
  assert.deepEqual(claudePreferences(['内置']),{...defaults,size:90,bubbleMs:12000});
});
test('Claude personal quotes, bubble time and announcement switches drive the Mac bubbles',()=>{
  const messages=[];
  let settings={quotes:['自己的话'],bubbleMs:12000,turnEnd:false,reviewAlert:false};
  const dialogue=require('../claude-observer/widget/dialogue.js').createDialogue(()=>0);
  const ui=interact('claude',dialogue,message=>messages.push(message),()=>0,()=>settings);
  const idle={sessionId:'fixture',state:'idle',quotaRemainingPercent:80};
  ui.update(idle);
  assert.equal(messages.at(-1).durationMs,12000);
  dialogue.clearReply();
  ui.tap({source:'pet',combo:false});
  assert.deepEqual([messages.at(-1).text,messages.at(-1).durationMs],['自己的话',12000]);
  const before=messages.length;
  ui.update({...idle,announceCompletion:true});
  ui.update({...idle,review:true});
  assert.ok(messages.slice(before).every(m=>m.type==='state'),'switched-off announcements stay silent');
  settings={};
  ui.update({...idle,review:false});
  ui.update({...idle,review:true});
  assert.equal(messages.at(-1).attention,true);
  assert.equal(messages.at(-1).durationMs,8000);
});
test('a dragged position is restored only when it is a valid fraction',t=>{
  const file=path.join(tempDir(t),'position.json');
  assert.deepEqual(savedPlace(file),{});
  fs.writeFileSync(file,JSON.stringify({x:0.25,y:1}));
  assert.deepEqual(savedPlace(file),{positionX:0.25,positionY:1});
  for (const bad of ['{"x":2,"y":0}','{"x":"0.5","y":0.5}','null','not json']) {
    fs.writeFileSync(file,bad);
    assert.deepEqual(savedPlace(file),{});
  }
});
test('the panel preserves real zero values and each host shows only its own quota',()=>{
  assert.match(panelText({host:'gemini'}),/Settings.*→.*Models/);
  const text=panelText({host:'claude',model:'example',context:0,total:0,limits:[{label:'每周',remaining:0}]});
  for (const visible of ['example','0 tokens','每周　剩余 0%']) assert.ok(text.includes(visible));
});
