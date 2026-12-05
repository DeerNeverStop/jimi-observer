'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const test = require('node:test');

test('Darwin installer keeps other MCPs, works without Qt and removes only its own registration', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-mac-install-'));
  t.after(() => fs.rmSync(dir, {force:true,recursive:true}));
  const src = path.resolve(__dirname, '..');
  const fixture = path.join(dir,'darwin.cjs');
  const calls = path.join(dir,'runtime-events');
  const runtimePath = path.join(src,'..','macos','runtime.cjs');
  fs.writeFileSync(fixture, [
    "Object.defineProperty(process, 'platform', {value:'darwin'});",
    "const fs=require('node:fs');",
    "const call=op=>role=>{if(role!=='claude') throw Error('incorrect role');fs.appendFileSync("+JSON.stringify(calls)+",op+'\\n');};",
    "require.cache["+JSON.stringify(runtimePath)+"]={exports:{installRuntime:call('install'),checkRuntime:call('check'),removeRuntime:call('remove'),stableNodePath:()=>process.execPath}};",
    "require.cache["+JSON.stringify(path.join(src,'server','python_runtime.cjs'))+"]={exports:{findPythonWithPySide6(){throw Error('macOS requested Python')}}};"
  ].join('\n'));
  const env = {...process.env, CLAUDE_OBSERVER_NO_WIDGET:'1'};
  for (const key of ['APPDATA','LOCALAPPDATA','HOME','USERPROFILE','CLAUDE_CONFIG_DIR','CLAUDE_DESKTOP_DATA_DIR','CLAUDE_OBSERVER_DATA_DIR','JIMI_OBSERVER_HOME']) {
    env[key] = path.join(dir,key);
    fs.mkdirSync(env[key]);
  }
  const file=path.join(env.CLAUDE_DESKTOP_DATA_DIR,'claude_desktop_config.json');
  const run=(...args)=>spawnSync(process.execPath,['--require',fixture,path.join(src,'setup.cjs'),...args],{env,encoding:'utf8',timeout:25000});
  fs.writeFileSync(file,'{ invalid');
  assert.notEqual(run().status,0);
  assert.equal(fs.readFileSync(file,'utf8'),'{ invalid');
  assert.equal(fs.existsSync(calls),false);
  const other = {command:'some-other-command'};
  fs.writeFileSync(file,JSON.stringify({mcpServers:{other,'claude-observer':other}}));
  assert.notEqual(run().status,0);
  assert.equal(fs.existsSync(calls),false);
  fs.writeFileSync(file,JSON.stringify({mcpServers:{other},preferences:{enabled:true}}));
  const initial = run();
  assert.equal(initial.status,0,initial.stderr);
  const config=JSON.parse(fs.readFileSync(file));
  assert.deepEqual(config.mcpServers.other,other);
  assert.deepEqual(config.preferences,{enabled:true});
  assert.equal(config.mcpServers['claude-observer'].command,process.execPath);
  assert.deepEqual(config.mcpServers['claude-observer'].args,[path.join(src,'server','mcp_server.cjs')]);
  assert.equal(config.mcpServers['claude-observer'].env.JIMI_OBSERVER_HOME,env.JIMI_OBSERVER_HOME);
  const doctor=run('--doctor');
  assert.equal(doctor.status,0,doctor.stderr + doctor.stdout);
  assert.match(doctor.stdout,/\[PASS\] macos_companion/);
  const skill=path.join(env.CLAUDE_CONFIG_DIR,'skills','claude-observer','SKILL.md');
  assert.equal(fs.existsSync(skill),true);
  const ours=config.mcpServers['claude-observer'];
  const older='/older/extraction/claude-observer/server/mcp_server.cjs';
  // Another program's registration, and this product's registration for another JimiObserver home, stay.
  for (const kept of [{command:'other-observer',args:['/different/source/server.cjs']},
    {...ours,args:[older],env:{...ours.env,JIMI_OBSERVER_HOME:path.join(dir,'other-home')}}]) {
    fs.writeFileSync(file,JSON.stringify({...config,mcpServers:{other,'claude-observer':kept}}));
    const result=run('--uninstall');
    assert.equal(result.status,0,result.stderr);
    assert.match(result.stdout,/已保留其他来源/);
    assert.deepEqual(JSON.parse(fs.readFileSync(file)).mcpServers['claude-observer'],kept);
    assert.equal(fs.existsSync(skill),true);
  }
  // Uninstalling from a newer folder also removes the registration an older extraction folder made,
  // the shared runtime and the derived caches; personal settings remain.
  const state=env.CLAUDE_OBSERVER_DATA_DIR;
  for (const name of ['index_cache.json','mcp.log','widget_prefs.json']) fs.writeFileSync(path.join(state,name),'{}');
  fs.writeFileSync(file,JSON.stringify({...config,mcpServers:{other,'claude-observer':{...ours,args:[older]}}}));
  assert.equal(run('--uninstall').status,0);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).mcpServers,{other});
  assert.equal(fs.existsSync(skill),false);
  assert.deepEqual(fs.readdirSync(state),['widget_prefs.json']);
  assert.deepEqual(fs.readFileSync(calls,'utf8').trim().split(/\r?\n/),['install','check','remove']);
});

test('MCP initialize and EOF manage the macOS bridge with real local quota history and clean stdio', async t => {
  const {spawn} = require('node:child_process');
  const {once} = require('node:events');
  const {setTimeout: delay} = require('node:timers/promises');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'claude-mac-mcp-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  const env={...process.env,CLAUDE_OBSERVER_NO_WIDGET:'0'};
  for(const key of ['HOME','USERPROFILE','APPDATA','LOCALAPPDATA','CLAUDE_CONFIG_DIR','CLAUDE_DESKTOP_DATA_DIR','CLAUDE_OBSERVER_DATA_DIR','JIMI_OBSERVER_HOME']) {
    env[key]=path.join(dir,key); fs.mkdirSync(env[key]);
  }
  const platform=path.join(dir,'platform.cjs');
  fs.writeFileSync(platform,"Object.defineProperty(process,'platform',{value:'darwin'});");
  const recorded=path.join(dir,'snapshot.json'), stopped=path.join(dir,'stopped');
  const bridge=path.join(env.JIMI_OBSERVER_HOME,'mac-runtime','claude','companion.cjs');
  fs.mkdirSync(path.dirname(bridge),{recursive:true});
  fs.writeFileSync(bridge,`const fs=require('node:fs');
    exports.startWidget=({role,root,getSnapshot})=>{
      fs.writeFileSync(${JSON.stringify(recorded)}, JSON.stringify({role,root,data:getSnapshot()}));
      return ()=>fs.writeFileSync(${JSON.stringify(stopped)},'stopped');
    };`);
  fs.writeFileSync(path.join(env.CLAUDE_DESKTOP_DATA_DIR,'plan-usage-history.json'),
    JSON.stringify({samples:[{t:Date.now()-1000,u:{fh:88,sd:32}}]}));
  const src=path.resolve(__dirname,'..');
  const child=spawn(process.execPath,['--require',platform,path.join(src,'server','mcp_server.cjs')],{env,stdio:'pipe'});
  t.after(()=>{if(child.exitCode===null)child.kill();});
  let stdout='';
  child.stdout.on('data',d=>{stdout+=d;});
  child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2024-11-05'}})+'\n');
  for(let i=0;i<100&&!fs.existsSync(recorded);i++) await delay(50);
  assert.ok(fs.existsSync(recorded),'bridge did not receive a snapshot');
  const sample=JSON.parse(fs.readFileSync(recorded));
  assert.equal(sample.role,'claude');
  assert.equal(sample.root,src);
  assert.equal(sample.data.quotaRemainingPercent,12);
  const finished=once(child,'exit');
  child.stdin.end();
  assert.equal((await finished)[0],0);
  assert.equal(fs.existsSync(stopped),true);
  assert.equal(JSON.parse(stdout.trim()).result.serverInfo.name,'claude-observer');
});
