'use strict';

const assert=require('node:assert/strict');
const test=require('node:test');
const {interact}=require('./companion.cjs');
const {panelText}=require('../hub/mac-panel.cjs');
for (const role of ['claude','codex']) {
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
test('the panel preserves real zero values and each host shows only its own quota',()=>{
  assert.match(panelText({host:'gemini'}),/Settings → Models/);
  const text=panelText({host:'claude',model:'example',context:0,total:0,limits:[{label:'每周',remaining:0}]});
  for (const visible of ['example','0 tokens','每周　剩余 0%']) assert.ok(text.includes(visible));
});
