'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {buildView, dispatch, URI, defaults} = require('../server.cjs');
const {run,pluginId} = require('../setup.cjs');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'jimi-public-test-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}
test('independent install, repeat, doctor and selective uninstall preserve personal and legacy files',t => {
  const cfg = fixture(t);
  const legacy = path.join(cfg,'plugins','gemini-neko-cockpit');
  fs.mkdirSync(legacy,{recursive:true});
  fs.writeFileSync(path.join(legacy,'plugin.json'),'old plugin');
  const state = run('--install',cfg);
  assert.equal(state.healthy,true);
  assert.equal(run('--install',cfg).healthy,true);
  fs.writeFileSync(path.join(state.pluginDir,'hud_prefs.json'),'{}');
  fs.writeFileSync(path.join(state.pluginDir,'personal.txt'),'personal');
  assert.equal(run('--doctor',cfg).healthy,true);
  assert.equal(run('--uninstall',cfg).pluginInstalled,false);
  assert.equal(fs.readFileSync(path.join(legacy,'plugin.json'),'utf8'),'old plugin');
  assert.equal(fs.readFileSync(path.join(state.pluginDir,'hud_prefs.json'),'utf8'),'{}');
  assert.equal(fs.readFileSync(path.join(state.pluginDir,'personal.txt'),'utf8'),'personal');
  assert.equal(run('--install',cfg).healthy,true);
  fs.appendFileSync(path.join(state.pluginDir,'server.cjs'),'// user edit');
  assert.equal(run('--doctor',cfg).healthy,false);
  assert.throws(() => run('--install',cfg),/手动改动/);
  run('--uninstall',cfg);
  assert.ok(fs.readFileSync(path.join(state.pluginDir,'server.cjs'),'utf8').endsWith('// user edit'));
});
test('another installation with the same ID is left alone',t => {
  const cfg = fixture(t);
  const other = path.join(cfg,'plugins',pluginId);
  fs.mkdirSync(other,{recursive:true});
  fs.writeFileSync(path.join(other,'plugin.json'),'{}');
  assert.throws(() => run('--install',cfg),/未被本安装器管理/);
  assert.equal(run('--uninstall',cfg).removed,false);
  assert.equal(fs.readFileSync(path.join(other,'plugin.json'),'utf8'),'{}');
});
test('MCP stdio discovery returns the official side panel, an offline resource and meaningful text',() => {
  const msgs = [
    ['initialize',{protocolVersion:'2025-11-25',capabilities:{}}],
    ['tools/list',{}],['resources/list',{}],['resources/read',{uri:URI}],
    ['tools/call',{name:'open_companion',arguments:{}}],['resources/read',{uri:'file:///unexpected'}],
  ].map(([method,params],id)=>JSON.stringify({jsonrpc:'2.0',id,method,params}));
  const data = spawnSync(process.execPath,[path.join(__dirname,'../server.cjs')],{input:msgs.join('\n')+'\n',encoding:'utf8',maxBuffer:12*1024*1024});
  assert.equal(data.status,0,data.stderr);
  const replies = data.stdout.trim().split('\n').map(line=>JSON.parse(line));
  const open = replies[1].result.tools[0];
  assert.equal(open._meta.ui.resourceUri,URI);
  assert.equal(open._meta['com.google.antigravity/ui'].entrypoints[0].type,'aux_pane');
  assert.equal(replies[2].result.resources[0].uri,URI);
  assert.equal(replies[3].result.contents[0].text,buildView());
  assert.ok(Buffer.byteLength(buildView())<10*1024*1024);
  assert.match(replies[4].result.content[0].text,/设置 → 模型/);
  assert.equal(replies[5].error.code,-32002);
});
test('bounded preferences persist within this plugin and preserve unrecognized keys',t => {
  const dir=fixture(t);
  const file=path.join(dir,'hud_prefs.json');
  fs.writeFileSync(file,JSON.stringify({unrelated:42}));
  const send = patch=>dispatch({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'set_preferences',arguments:patch}},dir).result;
  assert.equal(defaults.motionMode,'full');
  assert.equal(send({volume:.23,skin:'heterochromia'}).structuredContent.prefs.volume,.23);
  assert.equal(send({volume:'0.9'}).isError,true);
  assert.equal(send({unknown:true}).isError,true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),{unrelated:42,volume:.23,skin:'heterochromia'});
});
