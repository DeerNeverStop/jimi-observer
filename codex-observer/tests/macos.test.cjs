'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const {once} = require('node:events');
const {execFileSync,spawn} = require('node:child_process');
const {setTimeout:delay} = require('node:timers/promises');
const {createMacMarket,macCli} = require('../mac-install.cjs');
const {isDesktopHost,hasDesktopAppRunning,quotaText,startMacWidget} = require('../server/macos.cjs');
const {createWidgetSampler,ensureWidgetDaemon} = require('../server/widget.cjs');

test('Desk app ancestors qualify; launching its bundled CLI in a terminal does not', () => {
  const rows = {45:'32 /Applications/Codex.app/Contents/Resources/codex',32:'12 /Applications/Codex.app/Contents/MacOS/Codex'};
  const metadata = {CFBundleIdentifier:'com.openai.codex',CFBundleExecutable:'Codex'};
  const host = () => isDesktopHost(45,pid => rows[pid],() => metadata);
  assert.equal(host(),true);
  rows[32] = '12 /Applications/My Test Folder/ChatGPT.app/Contents/MacOS/ChatGPT';
  metadata.CFBundleExecutable = 'ChatGPT';
  assert.equal(host(),true);
  rows[32] = '12 /Applications/My Test Folder/My Renamed App.app/Contents/MacOS/ChatGPT';
  assert.equal(host(),true);
  metadata.CFBundleIdentifier = 'com.openai.chat';
  assert.equal(host(),false);
  metadata.CFBundleIdentifier = 'com.openai.codex';
  rows[32] = '12 /Applications/My Test Folder/My Renamed App.app/Contents/MacOS/helper';
  assert.equal(host(),false);
  rows[32] = '12 /Applications/ChatGPT.app/Contents/Frameworks/ChatGPT Helper.app/Contents/MacOS/ChatGPT Helper';
  metadata.CFBundleIdentifier = 'com.openai.codex.helper'; metadata.CFBundleExecutable = 'ChatGPT Helper';
  assert.equal(host(),false);
  rows[32] = '3 /bin/zsh';
  rows[3] = '2 /Applications/Codex.app/Contents/MacOS/Codex';
  assert.equal(isDesktopHost(45,pid => rows[pid]),false);
  assert.equal(isDesktopHost(45,() => '45 /bin/node'),false);
  assert.equal(isDesktopHost(45,() => { throw Error('gone'); }),false);
  const stop = startMacWidget(null,null,{desktop:()=>false,launch:()=>assert.fail('terminal opened a widget')});
  stop();
});

test('Darwin ps and binary plist identify a running main executable in a renamed bundle',
  {skip:process.platform !== 'darwin'}, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),'jimi desktop host '));
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const contents = path.join(dir,'Renamed With Spaces.app','Contents');
    const app = path.join(contents,'MacOS','Test Host');
    fs.mkdirSync(path.dirname(app),{recursive:true});
    fs.copyFileSync('/bin/sleep',app); fs.chmodSync(app,0o755);
    const plist = path.join(contents,'Info.plist');
    function identify(id) {
      fs.writeFileSync(plist,'<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>'+
        id+'</string><key>CFBundleExecutable</key><string>Test Host</string></dict></plist>');
      execFileSync('/usr/bin/plutil',['-convert','binary1',plist]);
    }
    identify('com.openai.codex');
    const child = spawn(app,['25'],{stdio:'ignore'});
    t.after(()=>{ if (child.exitCode === null) child.kill(); });
    await once(child,'spawn');
    assert.equal(isDesktopHost(child.pid),true);
    identify('com.openai.chat'); assert.equal(isDesktopHost(child.pid),false);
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
  const alias = path.join(home,'alias');
  fs.symlinkSync(first.root,alias,process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(first.accepts(path.join(alias,path.relative(first.root,source))),true);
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

test('Windows managed copy keeps the plain node command, and uninstall removes files only an older release shipped', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'jimi market '));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const repo = path.resolve(__dirname,'..','..');
  const older = createMacMarket(home,repo,['.mcp.json','.codex-plugin/plugin.json','widget/dialogue.js'],null);
  const previous = older.prepare();
  assert.deepEqual(fs.readFileSync(path.join(previous,'.mcp.json')),fs.readFileSync(path.join(repo,'codex-observer','.mcp.json')));
  const current = createMacMarket(home,repo,['.mcp.json','.codex-plugin/plugin.json'],null);
  assert.notEqual(current.prepare(),previous);
  current.remove();
  assert.equal(fs.existsSync(path.join(previous,'widget','dialogue.js')),false);
  assert.equal(fs.existsSync(current.root),false);
});

test('macOS daemon probe checks desktop ancestry, skips occupied loopback port, and detects running Codex bundle', async t => {
  const bundles = {'/Applications/Codex.app': {CFBundleIdentifier:'com.openai.codex', CFBundleExecutable:'Codex'},
    '/Applications/ChatGPT.app': {CFBundleIdentifier:'com.openai.chat', CFBundleExecutable:'ChatGPT'}};
  assert.equal(hasDesktopAppRunning(() => '/Applications/Codex.app/Contents/MacOS/Codex\n/bin/zsh\n', p => bundles[p]), true);
  assert.equal(hasDesktopAppRunning(() => '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT\n', p => bundles[p]), false);

  const childProcess = require('node:child_process');
  const prevNoWidget = process.env.CODEX_OBSERVER_NO_WIDGET;
  t.after(() => { if (prevNoWidget == null) delete process.env.CODEX_OBSERVER_NO_WIDGET; else process.env.CODEX_OBSERVER_NO_WIDGET = prevNoWidget; });
  process.env.CODEX_OBSERVER_NO_WIDGET = '0';

  const spawns = [];
  t.mock.method(childProcess, 'spawn', (cmd, args, opts) => {
    spawns.push({cmd, args, opts});
    return {on() {}, unref() {}};
  });

  const server = net.createServer(s => s.destroy());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = {host: '127.0.0.1', port: server.address().port};
  try {
    ensureWidgetDaemon({platform: 'darwin', desktop: () => false, address});
    ensureWidgetDaemon({platform: 'darwin', desktop: () => true, address});
    await delay(50);
    assert.equal(spawns.length, 0);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }

  ensureWidgetDaemon({platform: 'darwin', desktop: () => true, address});
  await delay(60);
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].opts.detached, true);
});
