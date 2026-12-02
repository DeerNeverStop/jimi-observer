'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const {once} = require('node:events');
const {setTimeout:delay} = require('node:timers/promises');
const {createMacMarket,macCli} = require('../mac-install.cjs');
const {isDesktopHost,quotaText,startMacWidget} = require('../server/macos.cjs');
const {createWidgetSampler} = require('../server/widget.cjs');

test('Desk app ancestors qualify; launching its bundled CLI in a terminal does not', () => {
  const rows = {45:'32 /Applications/Codex.app/Contents/Resources/codex',32:'12 /Applications/Codex.app/Contents/MacOS/Codex'};
  assert.equal(isDesktopHost(45,pid => rows[pid]),true);
  rows[32] = '3 /bin/zsh';
  rows[3] = '2 /Applications/Codex.app/Contents/MacOS/Codex';
  assert.equal(isDesktopHost(45,pid => rows[pid]),false);
  assert.equal(isDesktopHost(45,() => '45 /bin/node'),false);
  assert.equal(isDesktopHost(45,() => { throw Error('gone'); }),false);
  const stop = startMacWidget(null,null,{desktop:()=>false,launch:()=>assert.fail('terminal opened a widget')});
  stop();
});

test('macOS widget samples local usage, shares one owner and takes over after its MCP exits', {timeout:5000}, async t => {
  const probe = net.createServer();
  probe.listen(0,'127.0.0.1'); await once(probe,'listening');
  const address = {host:'127.0.0.1',port:probe.address().port};
  await new Promise(resolve => probe.close(resolve));
  const ui = [],closed = [];
  const start = name => startMacWidget({snapshot:() => ({selected:{id:'demo',status:'working',model:'demo',
    context:{percent:10},usage:{total:120},quotaRemainingPercent:19,limits:[{windowMinutes:300,usedPercent:81,resetsAt:new Date(Date.now()+120000).toISOString()}]}})},
    createWidgetSampler,{desktop:()=>true,address,retryDelay:15, launch:options=>{ ui.push([name,options]); return ()=>closed.push(name); }});
  async function until(count) { while (ui.length < count) await delay(5); }
  const stop1 = start('first'); t.after(stop1);
  await until(1);
  const stop2 = start('second'); t.after(stop2);
  await delay(70);
  assert.equal(ui.length,1);
  const options = ui[0][1], sampled = await options.getSnapshot();
  assert.equal(sampled.quotaRemainingPercent,19);
  assert.match(sampled.quotaText,/5 小时剩余 19%/);
  options.onVisibility(false);
  assert.equal((await options.getSnapshot()).announceCompletion,false);
  stop1();
  await until(2);
  assert.deepEqual(closed,['first']); assert.equal(ui[1][0],'second');
  stop2();
  await delay(45);
  assert.deepEqual(closed,['first','second']);
  assert.match(quotaText({limits:[{usedPercent:0, resetsAt:'2000-01-01'}]}),/额度待采样/);
  assert.match(quotaText(null),/暂无用量采样/);
});

test('Dock installation pins Node in the managed source, can switch runtime, and preserves unrelated files', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'jimi mac & '));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const repo = path.resolve(__dirname,'..','..'), files = ['.mcp.json','.codex-plugin/plugin.json','widget/dialogue.js'];
  const node = path.join(home,'Node Tools','node');
  const first = createMacMarket(home,repo,files,node);
  const source = first.prepare();
  assert.equal(first.selected(),source);
  assert.equal(JSON.parse(fs.readFileSync(path.join(source,'.mcp.json'))).mcpServers['codex-observer'].command,node);
  assert.equal(first.prepare(),source);
  const upgraded = createMacMarket(home,repo,files,node+'2');
  assert.notEqual(upgraded.prepare(),source); assert.ok(upgraded.accepts(source));
  const file = path.join(source,'widget','dialogue.js');
  fs.writeFileSync(file,'personal edits');
  const custom = path.join(first.root,'personal');
  fs.writeFileSync(custom,'my file'); upgraded.remove();
  assert.equal(fs.readFileSync(file,'utf8'),'personal edits');
  assert.equal(fs.readFileSync(custom,'utf8'),'my file');
  assert.equal(upgraded.selected(),null);
  const bin = path.join(home,'Applications','Codex.app','Contents','Resources','codex');
  fs.mkdirSync(path.dirname(bin),{recursive:true}); fs.writeFileSync(bin,'test',{mode:0o755});
  assert.deepEqual(macCli({PATH:''},home,path.join(home,'node')),[bin]);
});
