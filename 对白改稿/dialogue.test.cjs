'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// An isolated catalog lets the common behavior stay testable after editing any production line.
const template = fs.readFileSync(path.join(__dirname, 'dialogue.template.js'), 'utf8');
const catalog = {poke: [['A {name}', 'reply {name}'], ['B']], playful: [['C', 'D']]};
const api = vm.runInNewContext(template.replace('/*__CATALOG__*/ {}', JSON.stringify(catalog)));

// Only the shared JS template runs here. The C#, Swift and VS Code HUD engines are separate implementations.
test('the third tap must finish within 1.5 seconds in the shared template engine', () => {
  let time = 0;
  const session = api.createDialogue(() => time);
  function tap(at) {time = at; return session.registerTap();}
  assert.deepEqual([tap(0),tap(750),tap(1500),tap(1501)],[false,false,true,false]);
  session.resetTaps();
  assert.deepEqual([tap(2000),tap(2900),tap(3800),tap(4050)],[false,false,false,true]);
  assert.equal(tap(4100),false);
  session.resetTaps();
  assert.deepEqual([tap(4200),tap(4300)],[false,false]);
});

test('pools rotate independently and previewing a caption does not advance a conversation', () => {
  const session = api.createDialogue();
  assert.equal(session.next('poke', {values: {name: '$&'}})[0], 'A $&');
  assert.equal(session.first('poke', {name: 0}), 'A 0');
  assert.equal(session.takeReply(), 'reply $&');
  assert.equal(session.next('playful')[0], 'C');
  assert.equal(session.next('poke')[0], 'B');
  assert.equal(session.takeReply(), null);
  assert.equal(session.next('poke')[0], 'A {name}');
  assert.equal(api.createDialogue().next('poke')[0], 'A {name}');
});

test('a reply belongs to the last group, can be consumed once, and expires at 8 seconds', () => {
  let time = 0;
  const session = api.createDialogue(() => time);
  session.next('poke');
  time = 7999;
  assert.equal(session.takeReply(), 'reply {name}');
  assert.equal(session.takeReply(), null);
  session.next('playful');
  time += 8000;
  assert.equal(session.replyState().active, false);
  assert.equal(session.takeReply(), null);
  session.next('playful');
  session.clearReply();
  assert.equal(session.takeReply(), null);
});

test('custom additions, replacements and empty preferences preserve their meaning', () => {
  const session = api.createDialogue();
  const custom = {extra: ['Custom', 'Custom']};
  assert.equal(session.next('poke', custom)[0], 'Custom');
  assert.equal(session.next('poke', custom)[0], 'A {name}');
  assert.equal(session.next('playful', {extra: ['personal'], replace: true})[0], 'personal');
  assert.equal(session.next('playful', {extra: [], replace: true})[0], 'C');
  const copy = session.pool('playful');
  copy[0][0] = 'edit';
  assert.equal(session.first('playful'), 'C');
});
