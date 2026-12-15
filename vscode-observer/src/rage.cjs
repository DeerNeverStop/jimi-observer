'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {characters} = require('./companion.cjs');

const roles = new Map();
function nextSpeech(role) {
  if (!roles.has(role)) {
    const root = path.resolve(__dirname, '..');
    const dialogue = require(path.join(root, 'characters', role, 'dialogue.js')).createDialogue();
    const image = fs.readFileSync(path.join(root, 'widget', role + '.png')).toString('base64');
    roles.set(role, {dialogue, portrait: 'data:image/png;base64,' + image});
  }
  const {dialogue, portrait} = roles.get(role);
  return {name: characters[role], portrait, line: dialogue.next('rage')[0]};
}

// Each conversation owns its request and timer. Only the selected conversation
// in the focused editor window can speak, even when several models are streaming.
function watchRage(vscode, panel, mode) {
  let role, timer, bubbleTimer;
  const post = message => { void Promise.resolve(panel.webview.postMessage(message)).catch(() => {}); };
  const eligible = () => role && panel.active && vscode.window.state.focused && mode.enabled() && mode.awake();

  function dismiss() {
    if (!bubbleTimer) return;
    clearTimeout(bubbleTimer);
    bubbleTimer = undefined;
    post({type: 'rage', speech: null});
  }
  function speak() {
    timer = undefined;
    if (!eligible()) return;
    post({type: 'rage', speech: nextSpeech(role)});
    bubbleTimer = setTimeout(dismiss, 8000);
    timer = setTimeout(speak, 60000);
  }
  function sync() {
    if (eligible()) {
      if (!timer) timer = setTimeout(speak, 20000);
    } else {
      clearTimeout(timer);
      timer = undefined;
      dismiss();
    }
  }
  const focus = vscode.window.onDidChangeWindowState(sync);
  const view = panel.onDidChangeViewState(sync);
  return {
    setRequestRole(value) { role = value; sync(); },
    refresh() { sync(); post({type: 'rageMode', enabled: mode.enabled()}); },
    dispose() {
      focus.dispose();
      view.dispose();
      clearTimeout(timer);
      clearTimeout(bubbleTimer);
      bubbleTimer = undefined;
    }
  };
}

module.exports = {watchRage};
