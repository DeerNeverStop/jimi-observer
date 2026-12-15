'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

test('Desktop samples and expiry reach a polling widget even with unchanged conversation logs', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-observer-quota-'));
  const priorDir = process.env.CLAUDE_OBSERVER_DATA_DIR;
  process.env.CLAUDE_OBSERVER_DATA_DIR = dir;
  const { ClaudeObserverHttpServer, writePrefs } = require('../server/http_server.cjs');
  const options = { desktopDataDirs: [dir], claudeCodeDir: dir, stateDir: dir };
  const server = new ClaudeObserverHttpServer({ engineOptions: options });
  t.after(async () => {
    await server.stop();
    if (priorDir === undefined) delete process.env.CLAUDE_OBSERVER_DATA_DIR;
    else process.env.CLAUDE_OBSERVER_DATA_DIR = priorDir;
    if (path.dirname(path.resolve(dir)) === path.resolve(os.tmpdir())) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  const { port, token } = await server.start();
  const headers = { 'x-observer-token': token };
  const get = async (url) => {
    const response = await fetch('http://127.0.0.1:' + port + url, { headers });
    assert.equal(response.status, 200);
    return response.json();
  };
  const status = version => get('/api/status?sinceVersion=' + (version || 0));
  const hour = 3600000;
  const start = Date.now();
  let now = start;
  t.mock.method(Date, 'now', () => now);
  const samples = [];
  function sample(time, usage) {
    samples.push({ t: time, u: usage });
    fs.writeFileSync(path.join(dir, 'plan-usage-history.json'), JSON.stringify({ samples }));
  }
  let state = await status();
  assert.equal(state.quota.available, false);
  assert.equal((await status(state.version)).unchanged, true);
  sample(start - 6 * hour, { fh: 100 });
  sample(start - hour, { sd: 80 });
  sample(start, { fh: '100', sd: false });
  sample(start + hour, { fh: 100 });
  state = await status(state.version);
  assert.equal(state.quota.weeklyRemainingPct, 20);
  assert.equal(state.quota.fiveHourRemainingPct, null);
  sample(start, { fh: 80.25 });
  sample(start, { sd: -5, fh: 101 });
  state = await status(state.version);
  assert.equal(state.quota.fiveHourRemainingPct, 19.75);
  assert.equal(state.quota.fiveHourSampleAt, start);
  assert.equal(state.quota.fiveHourValidUntilMs, start + 5 * hour);
  sample(start, { fh: 100 });
  state = await status(state.version);
  assert.equal(state.quota.fiveHourRemainingPct, 0);
  now += 5 * hour;
  state = await status(state.version);
  assert.equal(state.quota.fiveHourRemainingPct, null);
  assert.equal(state.quota.weeklyRemainingPct, 20);
  assert.equal((await status(state.version)).unchanged, true);
  now = start + 7 * 24 * hour;
  state = await status(state.version);
  assert.equal(state.quota.available, false);
  assert.equal(state.quota.weeklyRemainingPct, null);
  now += hour;
  sample(now, { fh: 0 });
  state = await status(state.version);
  assert.equal(state.quota.fiveHourRemainingPct, 100);
  assert.equal(state.quota.weeklyRemainingPct, null);

  // The native portrait uses each limiter's own observation and window end to
  // distinguish a true recovery from a missing/expired sample or another quota.
  now += 10000;
  sample(now, { fh: 100, sd: 100 });
  const empty = (await status()).quota;
  assert.equal(empty.fiveHourRemainingPct, 0);
  assert.equal(empty.weeklyRemainingPct, 0);
  now += 1000;
  sample(now, { fh: 88 });
  const partial = (await status()).quota;
  assert.equal(partial.fiveHourRemainingPct, 12);
  assert.ok(partial.fiveHourSampleAt > empty.fiveHourSampleAt);
  assert.ok(partial.fiveHourValidUntilMs > empty.fiveHourValidUntilMs);
  assert.equal(partial.weeklyRemainingPct, 0);
  assert.equal(partial.weeklySampleAt, empty.weeklySampleAt);
  now += 1000;
  sample(now, { sd: 13 });
  const recovered = (await status()).quota;
  assert.equal(recovered.sourcePath, empty.sourcePath);
  assert.equal(recovered.weeklyRemainingPct, 87);
  assert.ok(recovered.weeklySampleAt > empty.weeklySampleAt);
  assert.ok(recovered.weeklyValidUntilMs > empty.weeklyValidUntilMs);
  assert.equal(recovered.fiveHourSampleAt, partial.fiveHourSampleAt);

  const defaults = (await get('/api/prefs')).prefs;
  assert.equal(defaults.size, 116);
  assert.equal(defaults.bubbleAutoHideSec, 8);
  fs.writeFileSync(path.join(dir, 'widget_prefs.json'), JSON.stringify({
    size: 138, bubbleAutoHideSec: 7, soundEnabled: false, customQuotes: ['这句是我写的']
  }));
  const migrated = (await get('/api/prefs')).prefs;
  assert.equal(migrated.size, 116);
  assert.equal(migrated.bubbleAutoHideSec, 8);
  assert.equal(migrated.soundEnabled, false);
  assert.deepEqual(migrated.customQuotes, ['这句是我写的']);
  writePrefs({ size: 138, bubbleAutoHideSec: 7 });
  const customized = (await get('/api/prefs')).prefs;
  assert.equal(customized.size, 138);
  assert.equal(customized.bubbleAutoHideSec, 7);
  writePrefs({ bubbleAutoHideSec: 0 });
  const { prefs } = await get('/api/prefs');
  assert.deepEqual(prefs.customQuotes, ['这句是我写的']);
  assert.equal(prefs.bubbleAutoHideSec, 0);
});

test('a watched turn belongs to the focused Desktop chat, ends on interruption, and restarts on a new prompt', t => {
  const { ClaudeTelemetryEngine } = require('../server/telemetry.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-watched-turn-'));
  const project = path.join(root, 'projects', 'project');
  const desktop = path.join(root, 'claude-code-sessions');
  fs.mkdirSync(project, {recursive: true});
  fs.mkdirSync(desktop);
  const engine = new ClaudeTelemetryEngine({claudeCodeDir: root, desktopDataDirs: [root], stateDir: root, readOnly: true});
  t.after(() => { engine.dispose(); fs.rmSync(root, {recursive: true, force: true}); });
  const append = (id, type, message) => fs.appendFileSync(path.join(project, id + '.jsonl'),
    JSON.stringify({type, timestamp: new Date().toISOString(), message: {role: type, ...message}}) + '\n');
  const focus = (id, lastFocusedAt) => fs.writeFileSync(path.join(desktop, 'local_' + id + '.json'),
    JSON.stringify({cliSessionId: id, lastFocusedAt}));
  const watched = () => engine.getStatus({force: true}).watchedTurnId;

  append('a', 'user', {content: '做第一题'});
  assert.equal(watched(), null); // CLI running, with no matching desktop window
  focus('a', 10);
  const firstTurn = watched();
  assert.ok(firstTurn);
  assert.equal(watched(), firstTurn);
  focus('b', 20);
  assert.equal(watched(), null); // switched to another tab, even without a transcript in that tab
  fs.unlinkSync(path.join(desktop, 'local_b.json'));
  append('a', 'user', {content: '[Request interrupted by user]'});
  assert.equal(watched(), null);
  append('a', 'user', {content: '做第二题'});
  assert.ok(watched());
  assert.notEqual(watched(), firstTurn);
  append('a', 'assistant', {stop_reason: 'end_turn', content: [{type: 'text', text: '完成'}]});
  assert.equal(watched(), null);
});
