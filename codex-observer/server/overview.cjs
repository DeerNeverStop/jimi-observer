'use strict';

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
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

function tryOpenWarmSocket(homeDir, threadId) {
  let key;
  try {
    key = fs.readFileSync(path.join(homeDir, 'instance.key'), 'utf8').trim();
  } catch {
    return Promise.resolve(false);
  }
  if (!/^[0-9a-f]{48}$/.test(key)) return Promise.resolve(false);
  const endpoint = process.platform === 'win32'
    ? '\\\\.\\pipe\\jimi-panel-' + key
    : path.join(os.tmpdir(), 'jimi-' + key.slice(0, 24) + '.sock');
  const thread = typeof threadId === 'string' && /^[\w.-]{1,128}$/.test(threadId) ? threadId : null;
  const payload = JSON.stringify({op: 'open', host: 'codex', thread}) + '\n';
  return new Promise(resolve => {
    let reply = '';
    const socket = net.createConnection(endpoint);
    socket.setTimeout(180, () => socket.destroy());
    socket.on('connect', () => socket.write(payload));
    socket.on('data', buf => {
      reply += buf;
      if (reply.length > 1024) socket.destroy();
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      try { resolve(Boolean(JSON.parse(reply)?.ok)); } catch { resolve(false); }
    });
  });
}

async function openSharedOverview(threadId) {
  const script = overviewScript();
  if (!script) return false;
  if (await tryOpenWarmSocket(path.dirname(script), threadId)) return true;
  const args = [script, '--open', 'codex'];
  if (threadId) args.push('--thread', threadId);
  await run(process.execPath, args, {
    windowsHide: true, timeout: 15000, maxBuffer: 16384, encoding: 'utf8',
  });
  return true;
}

module.exports = { overviewScript, openSharedOverview };
