'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {setTimeout:delay} = require('node:timers/promises');

test('closing MCP stdin flushes large resource replies and the status response behind them', {timeout:15000}, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'claude-mcp-eof-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const child = spawn(process.execPath,[path.join(__dirname,'..','server','mcp_server.cjs'),'--no-widget'],{
    env:{...process.env,CLAUDE_OBSERVER_DATA_DIR:dir,CLAUDE_DESKTOP_DATA_DIR:dir,CLAUDE_CONFIG_DIR:dir},
    stdio:['pipe','pipe','pipe'], windowsHide:true
  });
  t.after(()=>{ if (child.exitCode === null) child.kill(); });
  const closed = once(child,'close');
  const requests = Array.from({length:12},(_,id)=>({id,method:'resources/read',params:{uri:'ui://claude-observer/app.html'}}));
  requests.push({id:12,method:'tools/call',params:{name:'claude_observer_status',arguments:{includeRecent:false}}});
  child.stdin.end(requests.map(request=>JSON.stringify({jsonrpc:'2.0',...request})).join('\n')+'\n');
  // Keep the pipe full while the child reads its final request and handles EOF.
  await delay(250);
  let text = '';
  child.stdout.setEncoding('utf8');
  for await (const chunk of child.stdout) text += chunk;
  assert.deepEqual(await closed,[0,null]);
  const responses = text.trim().split('\n').map(line=>JSON.parse(line));
  assert.deepEqual(responses.map(r=>r.id),requests.map(r=>r.id));
  assert.ok(responses.slice(0,12).every(r=>r.result.contents[0].text.includes('data:image/png;base64,')));
  assert.equal(responses[12].result.structuredContent.view,'status');
});

test('a doctor probe neither replaces nor removes the active widget endpoint', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-doctor-endpoint-'));
  const prior = process.env.CLAUDE_OBSERVER_DATA_DIR;
  process.env.CLAUDE_OBSERVER_DATA_DIR = dir;
  const { ClaudeObserverHttpServer, SERVER_INFO_PATH } = require('../server/http_server.cjs');
  const engineOptions = { desktopDataDirs: [dir], claudeCodeDir: dir, stateDir: dir };
  const live = new ClaudeObserverHttpServer({engineOptions});
  const probe = new ClaudeObserverHttpServer({engineOptions, port: 0, publishEndpoint: false});
  try {
    const liveMeta = await live.start();
    const registration = fs.readFileSync(SERVER_INFO_PATH);
    const probeMeta = await probe.start();
    assert.notEqual(probeMeta.port, liveMeta.port);
    assert.deepEqual(fs.readFileSync(SERVER_INFO_PATH),registration);
    await probe.stop();
    assert.deepEqual(fs.readFileSync(SERVER_INFO_PATH),registration);
    const {port, token} = JSON.parse(registration);
    const health = await fetch('http://127.0.0.1:'+port+'/api/health', {headers:{'X-Observer-Token':token}});
    assert.equal(health.status,200);
  } finally {
    await probe.stop();
    await live.stop();
    if (prior === undefined) delete process.env.CLAUDE_OBSERVER_DATA_DIR;
    else process.env.CLAUDE_OBSERVER_DATA_DIR = prior;
    fs.rmSync(dir,{recursive:true,force:true});
  }
});
