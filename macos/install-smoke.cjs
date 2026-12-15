'use strict';

// Exercise the released installers without using a desktop account or making model requests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
if (process.platform !== 'darwin') throw new Error('This check requires a Mac');
// The downloadable archive excludes test scripts. Exercise its extracted files
// from this checkout, with the same isolated host profiles as the source test.
const root = process.argv[2] ? fs.realpathSync(process.argv[2]) : path.join(__dirname,'..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(),'jimi mac smoke '));
const env = {...process.env,
  JIMI_OBSERVER_HOME:path.join(temp,'core'), CODEX_HOME:path.join(temp,'codex'),
  CLAUDE_CONFIG_DIR:path.join(temp,'claude-code'), CLAUDE_DESKTOP_DATA_DIR:path.join(temp,'Claude Desktop'),
  CLAUDE_OBSERVER_DATA_DIR:path.join(temp,'Claude state'), ANTIGRAVITY_CONFIG_DIR:path.join(temp,'Gemini'),
  CODEX_OBSERVER_NO_WIDGET:'1', CLAUDE_OBSERVER_NO_WIDGET:'1'};
const run = (...args)=>execFileSync(process.execPath,args,{cwd:root,env,encoding:'utf8',timeout:120000,maxBuffer:4*1024*1024});
const config = path.join(env.CLAUDE_DESKTOP_DATA_DIR,'claude_desktop_config.json');
try {
  for (const dir of [env.CLAUDE_DESKTOP_DATA_DIR,env.CLAUDE_CONFIG_DIR,env.CODEX_HOME]) fs.mkdirSync(dir,{recursive:true});
  const keep = {example:{command:'user-server'}};
  fs.writeFileSync(config,JSON.stringify({mcpServers:keep}));
  run('setup.cjs');
  run('setup.cjs','--doctor');
  const registered = JSON.parse(fs.readFileSync(config)).mcpServers;
  assert.equal(registered['claude-observer'].command,process.execPath);
  assert.deepEqual(registered.example,keep.example);
  assert.equal(JSON.parse(fs.readFileSync(path.join(env.ANTIGRAVITY_CONFIG_DIR,'plugins','jimi-observer-sidecar','mcp_config.json'))).mcpServers.companion.command,process.execPath);
  const launcher = path.join(env.JIMI_OBSERVER_HOME,'overview.cjs');
  assert.equal(JSON.parse(run(launcher,'--check')).native,'AppKit');
  for (const host of ['claude','codex','gemini']) assert.equal(JSON.parse(run(launcher,'--status',host)).host,host);
  run(launcher,'--open','codex');
  run(launcher,'--stop');
  run('setup.cjs');
  run('setup.cjs','--uninstall');
  assert.deepEqual(JSON.parse(fs.readFileSync(config)).mcpServers,keep);
  assert.ok(!fs.existsSync(launcher));
  for(const role of ['panel','claude','codex']) assert.ok(!fs.existsSync(path.join(env.JIMI_OBSERVER_HOME,'mac-runtime',role,'JimiWidget')));
  console.log('Verified installation, native panel, repeat install, and uninstall on '+os.arch());
} finally {
  fs.rmSync(temp,{recursive:true,force:true});
}
