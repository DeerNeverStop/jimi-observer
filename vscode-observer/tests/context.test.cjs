'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {captureSelection} = require('../src/context.cjs');

function range(a, b) {
  const pos = offset => ({offset, compareTo: other => offset - other.offset, isAfter: other => offset > other.offset});
  return {start: pos(a), end: pos(b), isEmpty: a === b, union: other => range(Math.min(a, other.start.offset), Math.max(b, other.end.offset))};
}

function fixture(text, selections) {
  const reads = [];
  const document = {
    offsetAt: position => position.offset,
    getText(selected) {
      assert.ok(selected);
      reads.push([selected.start.offset, selected.end.offset]);
      return text.slice(selected.start.offset, selected.end.offset);
    }
  };
  return {api: {window: {activeTextEditor: {document, selections}}}, reads};
}

test('empty editors and multiple cursors never read text', () => {
  assert.equal(captureSelection({window: {}}), null);
  const f = fixture('source', [range(2, 2), range(0, 0)]);
  assert.equal(captureSelection(f.api), null);
  assert.deepEqual(f.reads, []);
});

test('captures full unsaved strings in document order, including exact CRLF, whitespace and emoji', () => {
  const source = 'not-sent|  👋\r\n\t |gap|𐐀\n  |not-sent';
  const a = range(source.indexOf('|') + 1, source.indexOf('|gap'));
  const b = range(source.indexOf('|gap|') + 5, source.lastIndexOf('|'));
  const f = fixture(source, [b, range(0, 0), a]);
  assert.deepEqual(captureSelection(f.api), {selections: ['  👋\r\n\t ', '𐐀\n  ']});
  assert.deepEqual(f.reads, [[a.start.offset, a.end.offset], [b.start.offset, b.end.offset]]);
});

test('overlapping ranges include each selected character once and separate touching selections remain distinct', () => {
  const f = fixture('abcdefghij', [range(1, 4), range(2, 5), range(5, 8)]);
  assert.deepEqual(captureSelection(f.api), {selections: ['bcde', 'fgh']});
});

test('enforces the total limit before allocating selection text and never truncates accepted code', () => {
  const text = ' '.repeat(65536);
  const f = fixture(text, [range(0, 16000), range(30000, 46768)]);
  assert.deepEqual(captureSelection(f.api).selections.map(s => s.length), [16000, 16768]);
  const large = fixture(text, [range(0, 16001), range(30000, 46768)]);
  assert.throws(() => captureSelection(large.api), /32,768.*缩小选区/);
  assert.deepEqual(large.reads, []);
});
