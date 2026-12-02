'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const run = promisify(execFile);

function overviewScript() {
  const home = process.env.JIMI_OBSERVER_HOME ||
    (process.platform === 'darwin' ? require('./macos.cjs').companionHome() :
      process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'JimiObserver'));
  if (!home || !path.isAbsolute(home)) return null;
  const script = path.join(home, 'overview.cjs');
  return fs.statSync(script, {throwIfNoEntry: false})?.isFile() ? script : null;
}

async function openSharedOverview(threadId) {
  const script = overviewScript();
  if (!script) return false;
  const args = [script, '--open', 'codex'];
  if (threadId) args.push('--thread', threadId);
  await run(process.execPath, args, {
    windowsHide: true, timeout: 15000, maxBuffer: 16384, encoding: 'utf8',
  });
  return true;
}

module.exports = { overviewScript, openSharedOverview };
