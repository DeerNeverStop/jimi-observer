'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {browser, launch} = require('../../tests/chromium.cjs');
const {conversationHtml} = require('../src/conversation-view.cjs');

test('VS Code webview keeps the model menu on screen, preserves IME input and copies only rendered code',
  {skip: !browser && 'Chromium unavailable', timeout: 45000}, async t => {
    const {call, evaluate, until} = await launch(t);
    await evaluate(`
      document.open();
      window.posted = [];
      window.acquireVsCodeApi = () => ({
        getState: () => ({draft: '我想追问'}),
        setState: value => { window.draft = value.draft; },
        postMessage: value => posted.push(value)
      });
      window.dispatch = data => window.dispatchEvent(new MessageEvent('message', {data}));
      document.write(${JSON.stringify(conversationHtml())});
      document.close();`);
    await until(() => evaluate("posted.some(m => m.type === 'ready')"), 'Webview did not start');
    const groups = ['ChatGPT', 'Claude', 'Gemini'].map((label, i) => ({
      id: 'provider-' + i, label, active: !i,
      models: Array.from({length: 12}, (_, j) => ({
        key: i + '-' + j, label: label + ' · long-name-' + 'x'.repeat(40), active: !i && !j
      }))
    }));
    const content = ['测试回答', '~~~js', 'const n = 42;', '~~~', '<img src=x>'].join('\n');
    const state = {type: 'state', role: 'claude', model: 'm'.repeat(110), busy: false, groups,
      messages: [{role: 'user', text: '帮我看看\n\n文件：index.js\nlet n = 42;'}, {role: 'assistant', text: content}]};
    await evaluate('dispatch(' + JSON.stringify(state) + ')');
    assert.equal(await evaluate("document.querySelector('#prompt').value"), '我想追问');
    assert.ok(await evaluate("document.querySelector('#portrait').decode().then(() => true)"));
    assert.equal(await evaluate("document.querySelectorAll('article img').length"), 0);
    await evaluate("document.querySelector('pre .copy').click()");
    const copy = await evaluate('posted.at(-1)');
    assert.equal(copy.type, 'copy');
    assert.equal(copy.code, 'const n = 42;');
    assert.equal(copy.index, 1);
    const key = async key => {
      for (const type of ['keyDown', 'keyUp']) {
        await call('Input.dispatchKeyEvent', {type, key, code: key,
          ...(key === 'Enter' && type === 'keyDown' ? {text:'\r', unmodifiedText:'\r'} : {}),
          windowsVirtualKeyCode: {ArrowDown: 40, ArrowRight: 39, Enter: 13, Escape: 27}[key]});
      }
    };
    for (const [width, height] of [[780, 760], [278, 540], [350, 300]]) {
      await call('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor: 1, mobile: false});
      await evaluate("document.querySelector('#modelBtn').click()");
      const fits = await evaluate(`(() => {
        const menu = document.querySelector('#modelPopover');
        const r = menu.getBoundingClientRect();
        return !menu.hidden && r.left >= 0 && r.top >= 0 &&
          r.right <= innerWidth && r.bottom <= innerHeight && document.documentElement.scrollWidth <= innerWidth;
      })()`);
      assert.ok(fits, 'Overflow at ' + width + ' x ' + height);
      await key('Escape');
      assert.equal(await evaluate('document.activeElement.id'), 'modelBtn');
      assert.equal(await evaluate("document.querySelector('#modelBtn').getAttribute('aria-expanded')"), 'false');
    }
    await evaluate("document.querySelector('#modelBtn').click()");
    for (const k of ['ArrowDown', 'ArrowRight', 'Enter']) await key(k);
    assert.deepEqual(await evaluate('posted.at(-1)'), {type:'selectModel', key:'1-0'});
    await evaluate(`(() => {
      const prompt = document.querySelector('#prompt');
      prompt.focus();
      prompt.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', isComposing:true, bubbles:true}));
      prompt.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', shiftKey:true, bubbles:true}));
    })()`);
    assert.equal(await evaluate("posted.filter(m => m.type === 'send').length"), 0);
    await key('Enter');
    assert.deepEqual(await evaluate('posted.at(-1)'), {type:'send', text:'我想追问'});
    assert.equal(await evaluate('window.draft'), '');
    await evaluate("document.querySelector('#stop').click()");
    assert.equal(await evaluate('posted.at(-1).type'), 'stop');
  });
