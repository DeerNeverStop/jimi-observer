'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { startDashboard } = require('../server/dashboard.cjs');
const dialogue = require('../widget/dialogue.js').createDialogue();

test('dashboard portrait follows live quota boundaries and restores the current activity', async t => {
  const server = await startDashboard({ snapshot: () => ({ sessions: [], selected: null }) });
  t.after(() => server.close());
  const html = await (await fetch(server.url)).text();
  const portrait = { getAttribute(name) { return this[name]; }, addEventListener() {} };
  const caption = { textContent: '' };
  const controls = { addEventListener() {} };
  const elements = { portrait, 'companion-line': caption };
  let now = Date.now();
  const browser = vm.createContext({
    document: {
      baseURI: server.url,
      getElementById: id => elements[id] ?? controls,
      addEventListener() {}
    },
    location: new URL(server.url),
    URL, URLSearchParams, AbortController, Date: class extends Date { static now() { return now; } },
    // Drive the same update method as each poll with explicit session samples.
    fetch: () => new Promise(() => {}),
    setTimeout() {}, clearTimeout() {}
  });
  browser.window = browser;
  for (const [, src] of html.matchAll(/<script src="([^"]+)"><\/script>/g)) {
    const asset = await fetch(new URL(src, server.url));
    assert.equal(asset.status, 200, src);
    vm.runInContext(await asset.text(), browser);
  }
  vm.runInContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], browser);

  const session = { id: 'test', status: 'working', context: { percent: 90 } };
  function expectQuota(quotaRemainingPercent, frame, line) {
    browser.updateCompanion({ ...session, quotaRemainingPercent });
    assert.equal(portrait.src, 'assets/frames/' + frame + '.png');
    if (line !== undefined) assert.equal(caption.textContent, line);
  }
  expectQuota(20, 'focus', dialogue.first('panelFocus'));
  expectQuota(19.999, 'dizzy', dialogue.first('quotaLow'));
  expectQuota(0.001, 'dizzy', dialogue.first('quotaLow'));
  expectQuota(0, 'dead', dialogue.first('quotaEmpty'));
  expectQuota(null, 'focus', dialogue.first('panelFocus'));
  session.context.percent = 5;
  expectQuota(undefined, 'think', dialogue.first('panelWorking'));
  session.status = 'idle';
  expectQuota(undefined, 'idle', dialogue.first('panelIdle'));
  session.turnOutcome = 'aborted';
  session.turnOutcomeAt = new Date(now).toISOString();
  expectQuota(undefined, 'idle', dialogue.first('panelInterrupted'));
  session.turnOutcome = 'completed';
  expectQuota(0, 'dead', dialogue.first('quotaEmpty'));
  expectQuota(60, 'proud', dialogue.first('panelDone'));

  const boundary = now + 1000;
  function windowSample(usedPercent, sampledAt, resetsAt) {
    return {name: 'Codex', windowMinutes: 300, usedPercent,
      sampledAt: new Date(sampledAt).toISOString(), resetsAt: new Date(resetsAt).toISOString()};
  }
  session.status = 'working';
  session.context.percent = 90;
  session.limits = [windowSample(100, now, boundary)];
  expectQuota(0, 'dead');
  now = boundary + 1;
  session.limits = [];
  expectQuota(null, 'focus');
  session.limits = [windowSample(90, now, now + 18000000)];
  expectQuota(10, 'revived', dialogue.first('quotaRevived'));
  now += 2000;
  expectQuota(10, 'revived');
  now += 3001;
  expectQuota(10, 'dizzy');

  for (const pose of ['dizzy', 'dead', 'revived']) {
    const sprite = await fetch(new URL('assets/frames/' + pose + '.png', server.url));
    assert.equal(sprite.status, 200, pose);
    assert.equal(sprite.headers.get('content-type'), 'image/png', pose);
    const bytes = Buffer.from(await sprite.arrayBuffer());
    assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [448, 448], pose);
  }
});
