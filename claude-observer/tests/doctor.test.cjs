'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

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
