'use strict';
const assert = require('node:assert/strict');
const {test} = require('node:test');
const {spawn} = require('node:child_process');
const {createInterface} = require('node:readline');
const {once} = require('node:events');
const {setTimeout:wait} = require('node:timers/promises');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {createTelemetry} = require('../server/telemetry.cjs');
const {createLiveFeed} = require('../server/widget.cjs');
const tick = () => new Promise(resolve => setImmediate(resolve));

test('a hidden feed drops an in-flight read, never duplicates subscriptions and resumes with fresh data', async t => {
  let watches = 0, closed = 0, hint;
  const queue = [], seen = [];
  const feed = createLiveFeed({
    watch(fn) { watches++; hint=fn; return () => { closed++; }; },
    snapshot(options) {
      assert.deepEqual(options,{recent:true,summaryOnly:true});
      return new Promise(resolve=>queue.push(selected=>resolve({selected})));
    }
  }, data=>seen.push(data.state));
  t.after(()=>feed(false));
  feed(true); feed(true);
  assert.equal(watches,1);
  for (let i=0;i<100;i++) hint();
  assert.equal(queue.length,1);
  feed(false); feed(false); feed(true);
  queue.shift()({id:'old',status:'working'});
  await tick();
  assert.equal(queue.length,1);
  assert.deepEqual(seen,[]);
  queue.shift()({id:'new',status:'idle'});
  await tick();
  assert.deepEqual(seen,['idle']);
  for (let i=0;i<100;i++) hint();
  await wait(500);
  assert.equal(queue.length,1);
  queue.shift()({id:'new',status:'idle'});
  await tick();
  assert.deepEqual(seen,['idle']);
  hint();feed(false);
  assert.equal(watches,2);
  assert.equal(closed,2);
  await wait(420);
  assert.deepEqual(queue,[]);
});

test('folder events bring resumed cold threads into the summary before periodic rescans',
  {skip:!['win32','darwin'].includes(process.platform),timeout:10000},async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'jimi-notify-'));
  const dir=path.join(home,'sessions','2025','12','01');
  fs.mkdirSync(dir,{recursive:true});
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const line=(type,payload)=>JSON.stringify({type,payload,timestamp:new Date().toISOString()})+'\n';
  const files=Array.from({length:60},(_,i)=>{
    const id='00000000-1111-2222-3333-'+String(i).padStart(12,'0');
    const file=path.join(dir,'rollout-2025-12-01T00-00-00-'+id+'.jsonl');
    fs.writeFileSync(file,line('session_meta',{id}));
    fs.utimesSync(file,1000+i,1000+i);
    return {id,file};
  });
  const telemetry=createTelemetry({home,threadId:'',refreshMs:60000});
  const cold=files[0];
  let changed,events=0;
  const notification = new Promise(resolve=>{changed=resolve;});
  const stop=telemetry.watch(()=>{
    // FSEvents may first deliver an unrelated file from the initial batch.
    // Only real notifications can trigger a read, well before the 60 s rescan.
    events++;
    const summary=telemetry.snapshot({recent:true,summaryOnly:true});
    if (summary.selected?.id===cold.id) changed(summary);
  });
  assert.equal(typeof stop,'function');
  t.after(stop);
  assert.equal(telemetry.snapshot().selected.id,files.at(-1).id);
  fs.appendFileSync(cold.file,line('event_msg',{type:'task_started',turn_id:'test'}));
  let timeout,summary;
  try {
    summary=await Promise.race([notification,new Promise((_,reject)=>{
      timeout=setTimeout(()=>reject(Error('Cold thread not selected after '+events+' file events')),5000);
    })]);
  } finally {clearTimeout(timeout);}
  assert.equal(summary.selected.id,cold.id);
  assert.equal(summary.selected.status,'working');
  assert.deepEqual(summary.sessions,[]);
  assert.equal(telemetry.snapshot({recent:true}).sessions.length,30);
});

test('the PowerShell UI dispatches pipe input and EOF with no polling timer',
  {skip:process.platform!=='win32',timeout:18000},async t=>{
  const proc=spawn('powershell.exe',['-NoProfile','-NonInteractive','-STA','-ExecutionPolicy','Bypass','-File',path.join(__dirname,'wake-stream.ps1')],{windowsHide:true});
  t.after(()=>{if(proc.exitCode===null)proc.kill();});
  let error='';
  proc.stderr.on('data',data=>{error+=data;});
  const closed=once(proc,'close');
  const ui=createInterface({input:proc.stdout});
  const expected=Array.from({length:32},(_,i)=>'received '+i);
  const lines=[];
  const ms=[];
  let at;
  ui.on('line',line=>{
    if (line==='ready'){at=performance.now();proc.stdin.write('0\n');return;}
    ms.push(performance.now()-at);
    lines.push(line);
    if (lines.length>=expected.length) proc.stdin.end();
    else {at=performance.now();proc.stdin.write(lines.length+'\n');}
  });
  const [status]=await closed;
  assert.equal(status,0,error);
  assert.deepEqual(lines,expected);
  t.diagnostic('32 UI round trips (ms), median '+ms.sort((a,b)=>a-b)[16].toFixed(2)+', max '+ms.at(-1).toFixed(2));
});
