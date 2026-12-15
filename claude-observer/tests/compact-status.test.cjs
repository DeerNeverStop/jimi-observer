'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {ClaudeTelemetryEngine}=require('../server/telemetry.cjs');

test('compact widget status and dashboard agree on focus, working, approval, expiry, quota and selected chat',t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'jimi-compact-'));
  const engine=new ClaudeTelemetryEngine({stateDir:home,desktopDataDirs:[home],claudeCodeDir:home,readOnly:true});
  t.after(()=>{engine.dispose();fs.rmSync(home,{recursive:true,force:true});});
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  // Isolate projection from disk IO. All other summaries still use real production code.
  engine.refreshIndex=()=>{};
  engine.getDailyTokens=()=>({today:{totalTokens:123}});
  engine.readPlanUsage=()=>({weeklyRemainingPct:0});
  for (let i=0;i<1200;i++) {
    const id='session-'+i;
    engine.fileCache.set(id,{id,totalTokens:i+1,rounds:2,projectDirName:'C--work',lastEventAtMs:now-86400000+i});
  }
  const addDesktop=(id, extra)=>engine.desktopByCliId.set(id,{cliSessionId:id,...extra});
  const original=engine._buildConversationSummary.bind(engine);
  let calls=0;
  engine._buildConversationSummary=(...args)=>{calls++;return original(...args);};
  function check(expected,convId) {
    calls=0;
    const {conversations,...complete}=engine.getStatus({convId});
    assert.ok(calls<=62,'the dashboard should not summarize 1,200 logs to show 60 rows');
    const expectedRecent = [...engine.fileCache.values()].map(entry=>original(entry,now))
      .sort((a,b)=>b.lastActivityAt-a.lastActivityAt).slice(0,60);
    assert.deepEqual(conversations,expectedRecent);
    const mcp=engine.getStatus({convId,recentLimit:8});
    assert.deepEqual(mcp,{...complete,conversations:expectedRecent.slice(0,8)});
    calls=0;
    const compact=engine.getStatus({convId,summaryOnly:true});
    assert.deepEqual(compact,complete);
    assert.equal(compact.totalConversations,1200);
    assert.equal(conversations.length,60);
    assert.equal(compact.activeConv.id,expected);
    assert.ok(calls<=5,'only relevant histories should be projected for the widget');
    return compact;
  }
  check('session-1199');
  addDesktop('session-2',{lastFocusedAt:2});
  addDesktop('session-3',{lastFocusedAt:2});
  addDesktop('session-5',{lastFocusedAt:99,isArchived:true});
  check('session-3');
  addDesktop('session-4',{lastFocusedAt:3,lastActivityAt:now,interruptedAwaitingPerson:true});
  assert.ok(check('session-4').waitingAlerts.length);
  addDesktop('session-9',{lastFocusedAt:5});
  Object.assign(engine.fileCache.get('session-9'),{lastEventType:'user',lastEventAtMs:now});
  assert.equal(check('session-9').watchedTurnId,null);
  check('session-21','session-21');
  engine.desktopByCliId.get('session-4').interruptedAwaitingPerson=false;
  assert.ok(check('session-9').watchedTurnId);
  now+=31*60000;
  assert.equal(check('session-9').isThinking,false);
});
