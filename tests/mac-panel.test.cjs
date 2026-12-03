'use strict';

const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {createInterface}=require('node:readline');
const {PassThrough}=require('node:stream');
const test=require('node:test');
const {run}=require('../hub/mac-panel.cjs');

function transport(t) {
  const source=new PassThrough(), sink=new PassThrough(), children=[], output=[];
  const line=(stream,msg)=>stream.write(JSON.stringify(msg)+'\n');
  createInterface({input:sink}).on('line',text=>output.push(JSON.parse(text)));
  run({source,sink,spawnPanel(_command,_args,options){
    assert.equal(options.stdio[1],'pipe');
    const proc=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),frames:[],kill(){}});
    createInterface({input:proc.stdin}).on('line',text=>proc.frames.push(JSON.parse(text)));
    children.push(proc);
    return proc;
  }});
  t.after(()=>source.end());
  function call(m){line(source,m);}
  function show(id,host='codex',thread){call({kind:'show',id,host,thread});}
  function data() {
    const read=output.findLast(m=>m.op==='read');
    call({kind:'data',id:read.id,seq:read.seq,info:{host:'codex',limits:[]}});
  }
  function ack(proc,id){line(proc.stdout,{type:'panel-shown',requestId:id});}
  function hide(proc){line(proc.stdout,{type:'panel-hidden'});}
  const replies=()=>output.filter(m=>m.op!=='read');
  const reads=()=>output.filter(m=>m.op==='read');
  return {show,data,ack,hide,replies,reads,children};
}

test('open waits for AppKit to show the requested contents and coalesces requests for the same view',t=>{
  const {show,data,ack,replies,children}=transport(t);
  show(1); const [codex]=children;
  assert.deepEqual(replies(),[]);
  ack(codex,1); assert.deepEqual(replies(),[]);
  data(); assert.equal(codex.frames[0].requestId,1);
  show(2); ack(codex,1); assert.deepEqual(replies(),[]);
  data(); ack(codex,2);
  assert.deepEqual(replies(),[{op:'shown',id:1},{op:'shown',id:2}]);
  ack(codex,2); assert.equal(replies().length,2);
});

test('superseded requests and native startup failures report failure, and stale windows cannot confirm a new one',t=>{
  const {show,data,ack,replies,children}=transport(t);
  show(1,'codex','fixture-a'); data();
  show(2,'codex','fixture-b'); data();
  ack(children[0],1);
  assert.deepEqual(replies(),[{op:'notShown',id:1}]);
  show(3,'claude'); data();
  ack(children[0],3);
  children[1].emit('error',new Error('native panel could not launch'));
  assert.deepEqual(replies(),[1,2,3].map(id=>({op:'notShown',id})));
});

test('warm-standby panel pauses refresh polling on panel-hidden and reuses the same AppKit process on reopen',async t=>{
  const {show,data,ack,hide,replies,reads,children}=transport(t);
  show(1,'codex'); data(); ack(children[0],1);
  assert.equal(children.length,1);
  assert.deepEqual(replies(),[{op:'shown',id:1}]);
  hide(children[0]);
  await new Promise(r=>setTimeout(r,25));
  const readsWhileHidden=reads().length;
  show(2,'codex'); data(); ack(children[0],2);
  assert.equal(children.length,1);
  assert.equal(reads().length,readsWhileHidden+1);
  assert.deepEqual(replies(),[{op:'shown',id:1},{op:'shown',id:2}]);
});
