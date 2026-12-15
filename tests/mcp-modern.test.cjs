'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const version = '2026-07-28';
const key = 'io.modelcontextprotocol/protocolVersion';
const _meta = {[key]:version, 'io.modelcontextprotocol/clientCapabilities': {}};
const legacy = '2025-11-25';
const cases = [
  ['codex-observer', 'codex-observer/server/mcp.cjs', 'get_status'],
  ['claude-observer', 'claude-observer/server/mcp_server.cjs', null, 'ui://claude-observer/app.html'],
  ['jimi-observer-sidecar', 'gemini-observer/server.cjs', 'open_companion', 'ui://jimi-observer/companion.html']
];

for (const [name, file, tool, uri] of cases) test(name + ' supports metadata on the first request, discovery and legacy clients', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'jimi-rpc-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const env = {...process.env, CODEX_HOME:dir, JIMI_OBSERVER_HOME:dir, CODEX_THREAD_ID:'',
    CODEX_OBSERVER_NO_WIDGET:'1', CLAUDE_OBSERVER_NO_WIDGET:'1', CLAUDE_OBSERVER_DATA_DIR:dir,
    CLAUDE_CONFIG_DIR:dir, CLAUDE_DESKTOP_DATA_DIR:dir};
  const requests = [
    ['tools/list', {_meta}], ['server/discover', {_meta}],
    ['tools/list', {_meta:{..._meta,[key]:'2099-01-01'}}],
    ['tools/list', {_meta:{[key]:version}}], ['tools/list', {_meta:{..._meta,'io.modelcontextprotocol/clientCapabilities':[]}}],
    ['ping', {_meta}], ['initialize', {protocolVersion:legacy}], ['ping', {}], ['tools/list', {}],
    ...(uri ? [['resources/list', {_meta}], ['resources/templates/list', {_meta}], ['resources/read', {_meta,uri}]] : []),
    ...(tool ? [['tools/call', {_meta, name:tool, arguments:{}}]] : [])
  ];
  const input = requests.map(([method,params],id) => JSON.stringify({jsonrpc:'2.0',id,method,params})).join('\n')+'\n';
  const proc = spawnSync(process.execPath,[path.resolve(__dirname,'..',file)], {
    env, input, encoding:'utf8', windowsHide:true, timeout:12000, maxBuffer:16*1024*1024
  });
  assert.equal(proc.status,0,proc.stderr);
  const replies = proc.stdout.trim().split('\n').map(line=>JSON.parse(line)).sort((a,b)=>a.id-b.id);
  assert.equal(replies.length,requests.length);
  replies.forEach(({id, jsonrpc},i) => {assert.equal(id,i); assert.equal(jsonrpc,'2.0');});
  for (const i of [0,1,...(uri ? [9,10,11] : [])]) {
    const {result} = replies[i];
    assert.equal(result.resultType, 'complete');
    assert.equal(result._meta['io.modelcontextprotocol/serverInfo'].name,name);
    assert.equal(result.cacheScope, 'private');
    assert.ok(result.ttlMs>0);
  }
  assert.equal(replies[1].result.supportedVersions[0],version);
  assert.deepEqual(replies[1].result.capabilities.tools,{});
  assert.equal(replies[2].error.code,-32022);
  assert.ok(replies[2].error.data.supported.includes(version));
  assert.equal(replies[2].error.data.requested,'2099-01-01');
  assert.deepEqual(replies.slice(3,6).map(x=>x.error.code),[-32602,-32602,-32601]);
  assert.equal(replies[6].result.protocolVersion,legacy);
  assert.deepEqual(replies[7].result,{});
  assert.deepEqual(replies[8].result,{tools:replies[0].result.tools});
  if (tool) {
    const result = replies.at(-1).result;
    assert.equal(result.resultType,'complete');
    assert.ok(result.content.length && !result.isError);
    assert.equal(result.ttlMs,undefined);
    assert.equal(result.cacheScope,undefined);
  }
});
