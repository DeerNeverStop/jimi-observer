'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {randomBytes} = require('node:crypto');

let template;
function conversationHtml() {
  const root = path.join(__dirname, '..');
  template ??= fs.readFileSync(path.join(root, 'webview', 'conversation.html'), 'utf8')
    .replace(/__PORTRAIT_(codex|claude|gemini)__/g, (_, role) =>
      'data:image/png;base64,' + fs.readFileSync(path.join(root, 'widget', role + '.png')).toString('base64'));
  return template.replaceAll('__NONCE__', randomBytes(18).toString('base64'));
}

module.exports = {conversationHtml};
