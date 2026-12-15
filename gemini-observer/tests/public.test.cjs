'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {buildView, dispatch, URI, defaults} = require('../server.cjs');
const {run,pluginId,report} = require('../setup.cjs');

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
  assert.match(replies[4].result.content[0].text,/Settings（设置）→ Models（模型）/);
  assert.equal(replies[5].error.code,-32002);
});
test('MCP errors keep the request id, parse errors do not, and notifications get no reply',t => {
  const dir = fixture(t);
  for (const file of ['server.cjs','plugin.json','../codex-observer/server/protocol.cjs'])
    fs.copyFileSync(path.join(__dirname,'..',file),path.join(dir,path.basename(file)));
  const lines = ['{not json','',JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'}),
    JSON.stringify({jsonrpc:'2.0',id:3,method:'resources/read',params:{uri:URI}}),
    JSON.stringify({jsonrpc:'2.0',id:4,method:'initialize',params:null}),
    JSON.stringify({jsonrpc:'1.0',id:5,method:'ping'}),JSON.stringify([1])];
  // A copy without its assets fails inside resources/read, which must answer request 3 instead of id null.
  const data = spawnSync(process.execPath,[path.join(dir,'server.cjs')],{input:lines.join('\n')+'\n',encoding:'utf8'});
  const replies = data.stdout.trim().split('\n').map(line=>JSON.parse(line));
  assert.deepEqual(replies.map(r=>[r.id,r.error?.code ?? 'ok']),[[null,-32700],[3,-32603],[4,'ok'],[5,-32600],[null,-32600]]);
  assert.match(data.stderr,/ENOENT/);
});
test('a damaged preference file opens with defaults and is backed up before the next save',t => {
  const dir = fixture(t);
  const file = path.join(dir,'hud_prefs.json');
  fs.writeFileSync(file,'{"volume":0.4,');
  const call = (name,args={}) => dispatch({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}},dir).result;
  const opened = call('open_companion');
  assert.equal(opened.isError,undefined);
  assert.deepEqual(opened.structuredContent.prefs,defaults);
  assert.equal(call('set_preferences',{skin:'heterochromia'}).structuredContent.prefs.skin,'heterochromia');
  assert.equal(fs.readFileSync(file+'.bak','utf8'),'{"volume":0.4,');
  assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),{skin:'heterochromia'});
  assert.match(call('set_preferences',{volume:7}).content[0].text,/偏好值无效/);
});
test('stale preference and installer locks are recovered, a live one is reported with its path',t => {
  const dir = fixture(t);
  const lock = path.join(dir,'hud_prefs.json.lock');
  const save = () => dispatch({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'set_preferences',arguments:{volume:.5}}},dir).result;
  fs.writeFileSync(lock,String(process.pid));
  assert.match(save().content[0].text,/正在保存/);
  fs.utimesSync(lock,new Date(Date.now()-60000),new Date(Date.now()-60000));
  assert.equal(save().isError,undefined);
  fs.writeFileSync(lock,'2147483646');
  assert.equal(save().isError,undefined);
  assert.equal(fs.existsSync(lock),false);
  const cfg = fixture(t);
  const setupLock = path.join(cfg,'plugins',pluginId+'.setup.lock');
  fs.mkdirSync(path.dirname(setupLock),{recursive:true});
  fs.writeFileSync(setupLock,String(process.pid));
  assert.throws(() => run('--install',cfg),e => e.message.includes(setupLock));
  fs.writeFileSync(setupLock,'');
  fs.utimesSync(setupLock,new Date(Date.now()-10000),new Date(Date.now()-10000));
  assert.equal(run('--install',cfg).healthy,true);
  assert.equal(fs.existsSync(setupLock),false);
});
test('upgrade and uninstall remove files recorded by earlier versions but keep edited and unsafe entries',t => {
  const cfg = fixture(t);
  const {pluginDir} = run('--install',cfg);
  const receipt = path.join(pluginDir,'.jimi-observer-files.json');
  const owned = JSON.parse(fs.readFileSync(receipt,'utf8'));
  const sha = text => require('node:crypto').createHash('sha256').update(text).digest('hex');
  const old = path.join(pluginDir,'assets','retired','old.webp');
  fs.mkdirSync(path.dirname(old),{recursive:true});
  fs.writeFileSync(old,'old pose');
  fs.writeFileSync(path.join(cfg,'outside.txt'),'outside');
  owned.hashes['assets/retired/old.webp'] = sha('old pose');
  owned.hashes['../../outside.txt'] = sha('outside');
  fs.writeFileSync(receipt,JSON.stringify(owned));
  run('--install',cfg);
  assert.equal(fs.existsSync(path.dirname(old)),false);
  assert.equal(JSON.parse(fs.readFileSync(receipt,'utf8')).hashes['assets/retired/old.webp'],undefined);
  const again = JSON.parse(fs.readFileSync(receipt,'utf8'));
  fs.mkdirSync(path.dirname(old),{recursive:true});
  fs.writeFileSync(old,'old pose');
  again.hashes['assets/retired/old.webp'] = sha('old pose');
  fs.writeFileSync(receipt,JSON.stringify(again));
  fs.writeFileSync(path.join(pluginDir,'hud_prefs.json'),'{}');
  const removed = run('--uninstall',cfg);
  assert.equal(removed.removed,true);
  assert.deepEqual(removed.kept,['hud_prefs.json']);
  assert.equal(fs.existsSync(old),false);
  assert.equal(fs.readFileSync(path.join(cfg,'outside.txt'),'utf8'),'outside');
  run('--install',cfg);
  fs.appendFileSync(path.join(pluginDir,'plugin.json'),' ');
  const edited = run('--uninstall',cfg);
  assert.equal(edited.removed,false);
  assert.ok(edited.kept.includes('plugin.json'));
});
test('doctor starts the installed server and reports a missing node command',{skip:process.platform === 'darwin'},t => {
  const cfg = fixture(t);
  run('--install',cfg);
  const ok = run('--doctor',cfg);
  assert.equal(ok.launch.ok,true,ok.launch.error);
  assert.equal(ok.healthy,true);
  const saved = process.env.PATH;
  t.after(() => { process.env.PATH = saved; });
  process.env.PATH = path.join(cfg,'empty');
  const broken = run('--doctor',cfg);
  assert.equal(broken.launch.ok,false);
  assert.equal(broken.healthy,false);
  assert.match(report('--doctor',broken).join('\n'),/\[FAIL\] 启动检查/);
});
test('Antigravity is detected from its own folders, never from what this installer wrote',t => {
  const user = fixture(t);
  const env = {...process.env,USERPROFILE:user,HOME:user,LOCALAPPDATA:path.join(user,'local'),APPDATA:path.join(user,'roaming')};
  delete env.ANTIGRAVITY_CONFIG_DIR;
  const probe = () => spawnSync(process.execPath,['-e','process.stdout.write(String(require("./setup.cjs").detectHost()))'],
    {cwd:path.join(__dirname,'..'),env,encoding:'utf8'}).stdout;
  const cli = action => spawnSync(process.execPath,[path.join(__dirname,'../setup.cjs'),action],{env,encoding:'utf8'});
  assert.equal(probe(),'false');
  const installed = cli('--install');
  assert.equal(installed.status,0,installed.stderr);
  assert.match(installed.stdout,/提示：没有检测到 Antigravity/);
  assert.equal(JSON.parse(cli('--check').stdout).hostDetected,false);
  const doctor = cli('--doctor');
  assert.match(doctor.stdout,/\[WARN\] Antigravity：没有检测到/);
  assert.equal(doctor.status,0,doctor.stdout);
  cli('--uninstall');
  assert.ok(fs.existsSync(path.join(user,'.gemini','config','plugins')),'the empty folders the installer made stay behind');
  assert.equal(probe(),'false');
  fs.mkdirSync(path.join(user,'.gemini','config','plugins','another-plugin'));
  assert.equal(probe(),'true');
  fs.rmSync(path.join(user,'.gemini'),{recursive:true});
  fs.mkdirSync(path.join(user,'.gemini','antigravity'),{recursive:true});
  assert.equal(probe(),'true');
});
test('the command line prints readable Chinese results and keeps JSON for --check',t => {
  const home = fixture(t);
  const cli = (...args) => spawnSync(process.execPath,[path.join(__dirname,'../setup.cjs'),'--home',home,...args],{encoding:'utf8'});
  const installed = cli('--install');
  assert.equal(installed.status,0,installed.stderr);
  assert.match(installed.stdout,/基米小屋已安装到/);
  assert.doesNotMatch(installed.stdout,/[{}]/);
  assert.equal(JSON.parse(cli('--check').stdout).healthy,true);
  assert.match(cli('--doctor').stdout,/\[PASS\] 插件文件/);
  fs.writeFileSync(path.join(home,'.gemini','config','plugins',pluginId,'hud_prefs.json'),'{}');
  assert.match(cli('--uninstall').stdout,/已从 Antigravity 卸载[^]*hud_prefs\.json/);
  assert.match(cli('--uninstall').stdout,/无需卸载|保留/);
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
