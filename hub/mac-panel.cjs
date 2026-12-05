'use strict';

const path = require('node:path');
const {spawn} = require('node:child_process');
const {createInterface} = require('node:readline');
const {home} = require('./providers.cjs');

function panelText(info) {
  if (info.host === 'gemini') return '请在 Antigravity 的 Settings（设置）→ Models（模型）查看模型额度。';
  const rows = ['模型　' + (info.model || '—'), '上下文　' + (info.context == null ? '—' : info.context + '%'),
    '会话用量　' + (info.total == null ? '—' : info.total.toLocaleString() + ' tokens')];
  for (const window of info.limits) {
    const reset = window.reset ? '　' + new Date(window.reset).toLocaleString() + ' 重置' : '';
    rows.push(window.label + '　剩余 ' + window.remaining + '%' + reset);
  }
  if (!info.limits.length) rows.push('尚无有效额度样本');
  return rows.join('\n');
}
function run({source=process.stdin, sink=process.stdout, spawnPanel=spawn}={}) {
  let child, selected, timer, rendering, seq=0;
  const waiting = new Set();
  const output=message=>sink.write(JSON.stringify(message)+'\n');
  function answer(op) {
    for (const id of waiting) output({op,id});
    waiting.clear();
    rendering=undefined;
  }
  function request() {if (selected) output({op:'read',id:selected.id,seq:++seq});}
  function close() {clearInterval(timer);timer=undefined;answer('notShown');selected=null;if (child) {const p=child;child=null;p.kill();}}
  const input=createInterface({input:source});
  input.on('line', line=>{
    let m;
    try {m=JSON.parse(line);} catch {return;}
    if (m.kind==='close') {close();input.close();source.destroy();return;}
    if (m.kind==='show') {
      if (selected?.host!==m.host) close();
      else if (selected.thread!==m.thread) answer('notShown');
      selected=m;
      waiting.add(m.id);
      if (!child) {
        const proc=spawnPanel(path.join(home,'mac-runtime','panel','JimiWidget'),['--host',m.host,'--panel','--keep-warm'],{stdio:['pipe','pipe','inherit']});
        child=proc;
        proc.stdin.on('error',()=>{});
        createInterface({input:proc.stdout}).on('line',line=>{
          let reply;
          try { reply=JSON.parse(line); } catch { return; }
          if (child!==proc) return;
          if (reply.type==='panel-shown' && rendering===selected?.id && reply.requestId===rendering) answer('shown');
          else if (reply.type==='panel-hidden') { clearInterval(timer); timer=undefined; }
        });
        const done=()=>{if(child===proc){close();input.close();source.destroy();}};
        proc.once('exit',done);proc.once('error',done);
      }
      if (!timer) timer=setInterval(request,5000);
      request();return;
    }
    if (!child || !child.stdin.writable || m.id!==selected?.id || m.seq!==seq) return;
    if (m.kind==='data' || m.kind==='failed') {
      rendering=waiting.size ? m.id : undefined;
      child.stdin.write(JSON.stringify({type:'panel',requestId:rendering,text:m.kind==='data' ? panelText(m.info) : '暂时读不到当前用量'})+'\n');
    }
  });
  input.on('close',close);
}
if(require.main===module)run();
module.exports={panelText,run};
