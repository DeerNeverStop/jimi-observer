'use strict';

const {once, on} = require('node:events');
const assert = require('node:assert/strict');

// Exercise the real loopback protocol through Node's WebSocket API. Both the
// artwork and the state can arrive in the same turn as the opening handshake.
async function connectHud(t, anchor) {
  assert.match(anchor, /^jimi-dom-[0-9a-f]{16}$/);
  const hex = anchor.slice('jimi-dom-'.length);
  const socket = new WebSocket('ws://127.0.0.1:' + parseInt(hex.slice(0,4),16) + '/' + hex.slice(4));
  const messages = on(socket,'message',{signal:t.signal});
  t.after(() => { void messages.return(); socket.close(); });
  await once(socket,'open',{signal:t.signal});
  return {
    send(data) { socket.send(JSON.stringify(data)); },
    async nextMessage() {
      const {value:[event]} = await messages.next();
      return JSON.parse(event.data);
    }
  };
}

module.exports = {connectHud};
