'use strict';

// Executes the conversation webview script against a small DOM.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {createDom} = require('./fake-dom.cjs');

const page = fs.readFileSync(path.join(__dirname, '..', 'webview', 'conversation.html'), 'utf8');
const script = /<script nonce="__NONCE__">([\s\S]*?)<\/script>/.exec(page)[1];

function openPage() {
  const dom = createDom();
  const main = dom.element('main');
  main.append(dom.element('div', '', 'messages'));
  dom.document.body.append(main);
  for (const [, id] of page.matchAll(/\bid="([^"]+)"/g)) {
    if (!dom.document.getElementById(id)) dom.document.body.append(dom.element(id === 'prompt' ? 'textarea' : 'div', '', id));
  }
  const posted = [];
  dom.run(script, {acquireVsCodeApi: () => ({getState: () => undefined, setState() {}, postMessage: message => posted.push(message)})});
  const send = data => dom.window.dispatchEvent(new dom.Event('message', {data}));
  const answerBlocks = () => {
    const article = dom.document.getElementById('messages').children[1];
    return article.children[1].children.map(node => [node.tagName.toLowerCase(), node.className, node.textContent]);
  };
  return {posted, send, answerBlocks};
}

// The original whole-text renderer: every chunked render must end up with exactly these blocks.
function expectedBlocks(text) {
  const blocks = [];
  let fence = '', buffer = [];
  const flush = () => { if (buffer.length) blocks.push([fence ? 'pre' : 'div', fence ? '' : 'prose', buffer.join('\n')]); buffer = []; };
  for (const line of text.split('\n')) {
    const marker = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
    if (marker && (!fence || (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()))) {
      flush();
      fence = fence ? '' : marker[1];
    } else buffer.push(line);
  }
  flush();
  return blocks;
}

const answer = '先看结论：\n\n```js\nconst a = 1;\n``` not a close\n```\n\n然后 ~~~ 不算\n~~~~py\nprint(1)\n~~~~\n尾巴\n';

test('streamed answer chunks extend the last block and match a full render at every step', () => {
  for (const size of [1, 2, 3, 5, 7, 11, answer.length]) {
    const p = openPage();
    p.send({type: 'state', busy: true, messages: [{role: 'user', text: '帮我看看'}, {role: 'assistant', text: ''}]});
    assert.deepEqual(p.answerBlocks(), expectedBlocks(''));
    let sent = 0;
    while (sent < answer.length) {
      const piece = answer.slice(sent, sent + size);
      p.send({type: 'append', index: 1, from: sent, text: piece});
      sent += piece.length;
      assert.deepEqual(p.answerBlocks(), expectedBlocks(answer.slice(0, sent)), `chunk size ${size}, at ${sent}`);
    }
    // The closing full state agrees and does not rebuild anything.
    p.send({type: 'state', busy: false, messages: [{role: 'user', text: '帮我看看'}, {role: 'assistant', text: answer}]});
    assert.deepEqual(p.answerBlocks(), expectedBlocks(answer));
    assert.deepEqual(p.posted.filter(m => m.type === 'resync'), []);
  }
});

test('a delta that does not fit what the page shows asks for a full state', () => {
  const p = openPage();
  p.send({type: 'state', busy: true, messages: [{role: 'user', text: 'q'}, {role: 'assistant', text: 'ab'}]});
  p.send({type: 'append', index: 1, from: 5, text: 'zz'});
  assert.equal(p.posted.at(-1).type, 'resync');
  assert.deepEqual(p.answerBlocks(), expectedBlocks('ab'));
  p.send({type: 'append', index: 7, from: 0, text: 'zz'});
  assert.equal(p.posted.at(-1).type, 'resync');
  // A replaced (not extended) answer is rendered from scratch.
  p.send({type: 'state', busy: false, messages: [{role: 'user', text: 'q'}, {role: 'assistant', text: '```\nnew'}]});
  assert.deepEqual(p.answerBlocks(), expectedBlocks('```\nnew'));
});
