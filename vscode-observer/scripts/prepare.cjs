'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const extension = path.join(__dirname, '..');
const project = path.dirname(extension);

function copy(source, target) {
  fs.mkdirSync(path.dirname(target), {recursive: true});
  fs.copyFileSync(source, target);
}

const widget = path.join(project, 'codex-observer', 'widget');
for (const name of ['observer.ps1', 'observer.xaml', 'VSCodeHost.ps1', 'VSCodeWindow.cs', 'DesktopWindow.cs', 'SpriteMotion.cs', 'FeedbackAudio.cs', 'feedback.ps1']) {
  copy(path.join(widget, name), path.join(extension, 'native', 'widget', name));
}
const sounds = path.join(project, 'gemini-observer', 'assets', 'sounds');
for (const name of fs.readdirSync(sounds).filter(name => name.endsWith('.wav'))) {
  copy(path.join(sounds, name), path.join(extension, 'native', 'assets', 'sounds', name));
}
const macSwift = path.join(project, 'macos', 'Companion.swift');
if (fs.existsSync(macSwift)) {
  copy(macSwift, path.join(extension, 'native', 'macos', 'Companion.swift'));
}
copy(path.join(project, 'gemini-observer', 'LICENSE'), path.join(extension, 'LICENSES', 'antigravity-observer-MIT.txt'));

// Build-only resize. Keep the source artwork untouched and enough pixels for a
// 116 DIP widget at 2x. The installed extension has no native Node dependency.
let sharp;
try { sharp = require('sharp'); } catch { /* Also allow an offline checkout. */ }
const poses = {codex: ['idle', 'shy', 'playful'], claude: ['idle', 'shy', 'tsundere'], gemini: ['idle', 'xd', 'grin']};
async function prepareRole(role, frames) {
  const folder = role === 'gemini' ? 'hud' : 'widget';
  const source = path.join(project, role + '-observer');
  const target = path.join(extension, 'characters', role);
  copy(path.join(source, folder, 'dialogue.js'), path.join(target, 'dialogue.js'));
  const from = path.join(source, 'assets', 'frames');
  const to = path.join(target, 'frames');
  fs.mkdirSync(to, {recursive: true});
  if (sharp) {
    const {compactPng} = require('../../scripts/compact-png.cjs');
    for (const pose of frames) {
      const sourceFile = path.join(from, pose + (role === 'gemini' ? '.webp' : '.png'));
      const bytes = await compactPng(sharp, fs.readFileSync(sourceFile), 256);
      fs.writeFileSync(path.join(to, pose + '.png'), bytes);
    }
  } else if (role === 'gemini') {
    // WPF and Web HUD both use PNG. Convert original WebP frames losslessly when Pillow is available.
    try {
      execFileSync(process.env.PYTHON || 'python', [path.join(__dirname, 'png-frames.py'), from, to, ...frames], {stdio: 'inherit'});
    } catch (err) {
      if (!frames.every(pose => fs.existsSync(path.join(to, pose + '.png')))) throw err;
    }
  } else {
    for (const pose of frames) copy(path.join(from, pose + '.png'), path.join(to, pose + '.png'));
  }
}
Promise.all(Object.entries(poses).map(([role, frames]) => prepareRole(role, frames))).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
