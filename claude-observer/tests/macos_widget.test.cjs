'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {once} = require('node:events');
const {setTimeout: delay} = require('node:timers/promises');
const net = require('node:net');
const {createClaudeSampler, startMacWidget} = require('../server/macos_widget.cjs');
const {ClaudeTelemetryEngine} = require('../server/telemetry.cjs');

const now = 1736230000000;
const zero = [0, now - 3000, now + 60000];
const low = [12, now - 1000, now + 66000];
const high = [68, now - 1000, now + 66000];

function status(fiveHour, weekly, {id='chat', source='profile/history.json', working=false, review=false, ended}={}) {
  const quota = {sourcePath:source};
  for (const [key, row] of [['fiveHour',fiveHour],['weekly',weekly]]) {
    if (row) [quota[key+'RemainingPct'],quota[key+'SampleAt'],quota[key+'ValidUntilMs']] = row;
  }
  return {activeConv:{id, modelLabel:'Claude', contextPct:0, totalTokens:4096, isThinking:working, turnEndedAt:ended}, quota,
    waitingAlerts:review ? [{projectName:'测试项目',label:'等待审批'}] : []};
}

test('macOS Claude panel reads each fresh window and honours exact portrait boundaries', () => {
  const s = createClaudeSampler();
  const get = (...args) => s.snapshot(status(...args), now);
  const lowState = get(low, high);
  assert.equal(lowState.pose, 'dizzy');
  assert.match(lowState.quotaText, /5 小时额度 剩余 12%\n7 天额度 剩余 68%/);
  assert.equal(lowState.contextPercent, 0);
  assert.equal(get([20,low[1],low[2]], null, {working:true}).pose, 'think');
  assert.equal(get([0,now-1000,now], [0,now+2000,now+3000]).quotaRemainingPercent, null);
  assert.equal(get(zero, null).pose, 'dead');
  const review = get(zero, high, {review:true});
  assert.equal(review.review,true);
  assert.equal(review.pose,'strict');
  assert.equal(review.project,'测试项目');
});

test('Claude revives only after every depleted limiter reports a newer positive window from the same profile and chat', () => {
  const s = createClaudeSampler();
  const get = (...args) => s.snapshot(status(...args), now);
  assert.equal(get(high, high).announceRevival,false);
  get(zero,zero,{id:'B'});
  assert.equal(get(high,null,{id:'B'}).announceRevival,false);
  assert.equal(get(high,zero,{id:'B'}).announceRevival,false);
  assert.equal(get(high,low,{id:'B',review:true}).announceRevival,false);
  const restored = get(high,low,{id:'B'});
  assert.deepEqual([restored.pose,restored.quotaRemainingPercent,restored.announceRevival],['revived',12,true]);
  assert.equal(get(high,low,{id:'B'}).pose,'dizzy');
  assert.equal(get(zero,null,{id:'B'}).announceRevival,false);
  assert.equal(get(high,low,{id:'B'}).announceRevival,false);
  get(zero,null,{id:'C'});
  assert.equal(get(high,null,{id:'D'}).announceRevival,false);
  get(zero,null,{id:'E'});
  assert.equal(get(high,null,{id:'E',source:'other'}).announceRevival,false);
  get(zero,null,{id:'F'});
  assert.equal(get([33,now-20,zero[2]],null,{id:'F'}).announceRevival,false);
  get(zero,null,{id:'G',review:true});
  assert.equal(get(high,null,{id:'G'}).announceRevival,false);
});

test('Claude announces a visible terminal assistant event once, and clears the turn edge when hidden', () => {
  const s = createClaudeSampler();
  const get = (t,options) => s.snapshot(status(null,null,options),t);
  get(now,{working:true,ended:now-10000});
  assert.equal(get(now+1000,{ended:now+400}).announceCompletion,true);
  assert.equal(get(now+1400,{ended:now+400}).announceCompletion,false);
  get(now+2000,{working:true,ended:now+400});
  assert.equal(get(now+3000,{ended:now+400}).announceCompletion,false);
  get(now+4000,{working:true});
  s.onVisibility(false);
  assert.equal(get(now+5000,{ended:now+4500}).announceCompletion,false);
});

test('the real telemetry status drives the macOS turn-complete announcement', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-mac-turn-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const dir = path.join(root, 'projects', 'D--work-demo');
  fs.mkdirSync(dir, {recursive:true});
  const file = path.join(dir, 'turn.jsonl');
  const usage = {input_tokens:3, cache_creation_input_tokens:0, cache_read_input_tokens:50, output_tokens:4};
  const line = (type, t0, message, extra={}) => JSON.stringify({type, timestamp:new Date(t0).toISOString(), ...extra, message}) + '\n';
  const start = Date.now() - 2000;
  fs.writeFileSync(file, line('user', start, {role:'user', content:'跑一下构建'}, {permissionMode:'auto'}) +
    line('assistant', start + 500, {id:'m1', role:'assistant', stop_reason:'tool_use', usage,
      content:[{type:'tool_use', id:'tu1', name:'Bash', input:{command:'npm run build'}}]}, {requestId:'r1'}));
  const engine = new ClaudeTelemetryEngine({claudeCodeDir:root, desktopDataDirs:[], stateDir:root, readOnly:true});
  const sampler = createClaudeSampler();
  const working = sampler.snapshot(engine.getStatus({force:true, noBackfill:true}), Date.now());
  assert.equal(working.state, 'working');
  fs.appendFileSync(file, line('user', Date.now(), {role:'user', content:[{type:'tool_result', tool_use_id:'tu1', content:'ok'}]}) +
    line('assistant', Date.now(), {id:'m2', role:'assistant', stop_reason:'end_turn', usage, content:[{type:'text', text:'构建通过'}]}, {requestId:'r2'}));
  const status = engine.getStatus({force:true, noBackfill:true});
  assert.ok(Number.isFinite(status.activeConv.turnEndedAt) && status.activeConv.turnEndedAt > 0);
  const done = sampler.snapshot(status, Date.now());
  assert.deepEqual([done.state, done.pose, done.announceCompletion], ['done', 'proud', true]);
  assert.equal(sampler.snapshot(engine.getStatus({force:true, noBackfill:true}), Date.now()).announceCompletion, false);
});

test('simultaneous Claude connections elect one widget and release ownership to the waiting connection', async t => {
  const probe = net.createServer();
  probe.listen(0,'127.0.0.1');
  await once(probe,'listening');
  const listenPort = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  let starts=0, active=0;
  const options = {listenPort,retryMs:20,startWidget:({role,getSnapshot}) => {
    starts++; active++; assert.equal(active,1); assert.equal(role,'claude');
    assert.equal(getSnapshot().quotaRemainingPercent,12);
    return () => {active--;};
  }};
  const engine = {getStatus: () => status([12,Date.now()-1,Date.now()+600000],null)};
  const a = startMacWidget(engine,__dirname,options);
  const b = startMacWidget(engine,__dirname,options);
  t.after(a); t.after(b);
  await delay(120);
  assert.equal(starts,1);
  a();
  await delay(120);
  assert.equal(starts,2);
  assert.equal(active,1);
  b();
  assert.equal(active,0);
});
