'use strict';

const fs = require('node:fs');
const path = require('node:path');
const extension = path.join(__dirname, '..');

for (const role of ['codex', 'claude', 'gemini']) {
  const folder = role === 'gemini' ? 'hud' : 'widget';
  const source = path.join(extension, '..', role + '-observer', folder, 'dialogue.js');
  const target = path.join(extension, 'characters', role);
  fs.mkdirSync(target, {recursive: true});
  fs.copyFileSync(source, path.join(target, 'dialogue.js'));
}
