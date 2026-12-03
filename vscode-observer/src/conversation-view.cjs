'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {randomBytes} = require('node:crypto');

function conversationHtml() {
  const template = fs.readFileSync(path.join(__dirname, '..', 'webview', 'conversation.html'), 'utf8');
  return template.replaceAll('__NONCE__', randomBytes(18).toString('base64'));
}

module.exports = {conversationHtml};
