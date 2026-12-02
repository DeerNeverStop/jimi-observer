'use strict';

const path = require('node:path');
const {spawn} = require('node:child_process');
const {createInterface} = require('node:readline');
const {home} = require('./providers.cjs');

function panelText(info) {
  if (info.host === 'gemini') return '请在 Antigravity 的 Settings → Models 查看模型额度。';
  const rows = ['模型　' + (info.model || '—'), '上下文　' + (info.context == null ? '—' : info.context + '%'),
    '会话用量　' + (info.total == null ? '—' : info.total.toLocaleString() + ' tokens')];
  for (const window of info.limits) {
    const reset = window.reset ? '　' + new Date(window.reset).toLocaleString() + ' 重置' : '';
    rows.push(window.label + '　剩余 ' + window.remaining + '%' + reset);
  }
  if (!info.limits.length) rows.push('尚无有效额度样本');
  return rows.join('\n');
}
function run() {
  let child, selected, timer, seq=0;
  const output=message=>process.stdout.write(JSON.stringify(message)+'\n');
  function request() {if (selected) output({op:'read',id:selected.id,seq:++seq});}
  function close() {clearInterval(timer);selected=null;if (child) {const p=child;child=null;p.kill();}}
  const input=createInterface({input:process.stdin});
  input.on('line', line=>{
    let m;
    try {m=JSON.parse(line);} catch {return;}
    if (m.kind==='close') {close();input.close();process.stdin.destroy();return;}
    if (m.kind==='show') {
      if (selected?.host!==m.host) close();
      selected=m;
      if (!child) {
        const proc=spawn(path.join(home,'mac-runtime','panel','JimiWidget'),['--host',m.host,'--panel'],{stdio:['pipe','ignore','inherit']});
        child=proc;
        proc.stdin.on('error',()=>{});
        const done=()=>{if(child===proc){close();input.close();process.stdin.destroy();}};
        proc.once('exit',done);proc.once('error',done);
        timer=setInterval(request,5000);
      }
      output({op:'shown',id:m.id});request();return;
    }
    if (!child || !child.stdin.writable || m.id!==selected?.id || m.seq!==seq) return;
    if (m.kind==='data' || m.kind==='failed') {
      child.stdin.write(JSON.stringify({type:'panel',text:m.kind==='data' ? panelText(m.info) : '暂时读不到当前用量'})+'\n');
    }
  });
  input.on('close',close);
}
if(require.main===module)run();
module.exports={panelText};
