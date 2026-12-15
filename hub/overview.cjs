'use strict';

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const {spawn, spawnSync} = require('node:child_process');
const {createInterface} = require('node:readline');
const {setTimeout: delay} = require('node:timers/promises');
const {home, hosts, createProviders} = require('./providers.cjs');
const ps = path.join(process.env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
const panelArgs = ['-NoLogo','-NoProfile','-NonInteractive','-STA','-ExecutionPolicy','Bypass','-File',path.join(__dirname,'panel.ps1')];
const logFile = path.join(home,'panel.log');
const nativePanel = path.join(__dirname,'JimiPanel.exe');
function verifiedPanel() {
  if (process.platform !== 'win32') return false;
  try {
    const expected = fs.readFileSync(nativePanel + '.sha256', 'utf8');
    return expected === require('node:crypto').createHash('sha256').update(fs.readFileSync(nativePanel)).digest('hex');
  } catch { return false; }
}
const useNative = verifiedPanel();
const panelCommand = useNative ? nativePanel : ps;
const panelOptions = useNative ? [] : panelArgs;

// Runtime failures of the detached panel are kept in a small log; stdio stays piped so no console window appears.
function note(text) {
  try {
    const size = fs.statSync(logFile,{throwIfNoEntry:false})?.size || 0;
    fs[size > 256*1024 ? 'writeFileSync' : 'appendFileSync'](logFile,'[' + new Date().toISOString() + '] ' + text.trim() + '\n');
  } catch { /* Logging must never break the panel. */ }
}
function capture(stream) {
  let text = '';
  stream.setEncoding('utf8');
  stream.on('data',chunk => {text = (text + chunk).slice(-16384);});
  stream.on('end',() => {if (text.trim()) note(text);});
}

function socketName() {
  const key = fs.readFileSync(path.join(home,'instance.key'),'utf8').trim();
  if (!/^[0-9a-f]{48}$/.test(key)) throw new Error('观察台安装记录无效，请重新安装。');
  const name = 'jimi-panel-' + key;
  return process.platform === 'win32' ? '\\\\.\\pipe\\' + name : path.join(os.tmpdir(),'jimi-' + key.slice(0,24) + '.sock');
}
function valid(host,thread) {return hosts.includes(host) && (thread == null || (typeof thread === 'string' && /^[\w.-]{1,128}$/.test(thread)));}
function hostThread(host,thread) {return host === 'claude' ? null : thread ?? null;}
function control(command) {
  const file = socketName();
  return new Promise(resolve => {
    let reply = '';
    const socket = net.createConnection(file);
    socket.setTimeout(12000,() => socket.destroy());
    socket.on('connect',() => socket.write(JSON.stringify(command) + '\n'));
    socket.on('data',buf => {reply += buf; if (reply.length > 1024) socket.destroy();});
    socket.on('error',() => {});
    socket.on('close',() => {try {resolve(JSON.parse(reply));} catch {resolve(null);}});
  });
}
async function serve() {
  const data = createProviders(), pending = new Map();
  let panel = null, index = 0, active = null, closed = false, idle;
  // While the WPF process starts, let the first layout use any snapshots that are already ready.
  // PowerShell, AppKit and a running view can accept show requests immediately.
  let starting = useNative ? [] : null;
  function show(request) {
    if (closed) return;
    const {id, host, thread, info} = request;
    send({kind:'show', id, host, thread, info});
    if (info) request.initial = request.info = null;
  }
  function send(message) {if (panel?.stdin.writable) panel.stdin.write(JSON.stringify(message) + '\n');}
  function stop() {
    if (closed) return;
    closed = true;
    active = null;
    clearTimeout(idle);
    clearTimeout(startup);
    for (const socket of pending.values()) socket.end('{"ok":false}');
    pending.clear();
    if (ipc.listening) ipc.close();
    send({kind:'close'});
    panel?.stdin.end();
    data.close();
  }
  function openPanel() {
    if (panel) return;
    const mac = process.platform === 'darwin';
    panel = spawn(mac ? process.execPath : panelCommand,mac ? [path.join(__dirname,'mac-panel.cjs')] : panelOptions,
      {stdio:['pipe','pipe','pipe'],windowsHide:true});
    panel.stdin.on('error',() => {});
    capture(panel.stderr);
    panel.once('exit',code => {if (code) note('观察面板进程已退出，代码 ' + code); stop();});
    panel.once('error',e => {note('观察面板无法启动：' + e.message); stop();});
    const lines = createInterface({input:panel.stdout});
    lines.on('line',async line => {
      let msg;
      try {msg = JSON.parse(line.replace(/^\uFEFF/,''));} catch {return;}
      if (msg.op === 'ready' && starting) {
        for (const request of starting) show(request);
        starting = null;
      } else if (msg.op === 'shown' || msg.op === 'notShown') {
        pending.get(msg.id)?.end(JSON.stringify(msg.op === 'shown' ? {ok:true,pid:panel.pid} : {ok:false}));
        pending.delete(msg.id);
      } else if (msg.op === 'hidden' && msg.id === active?.id) {
        active = null;
        // No polling while hidden. A new open cancels the one-shot shutdown.
        idle = setTimeout(stop,15000);
      } else if (msg.op === 'read' && active && msg.id === active.id) {
        const request = active;
        try {
          const info = await (msg.seq === 0 && request.initial || data.snapshot(request.host,request.thread));
          request.initial = null;
          if (request === active) send({kind:'data',id:request.id,seq:msg.seq,info});
        } catch {
          if (request === active) send({kind:'failed',id:request.id,seq:msg.seq});
        }
      }
    });
  }
  const ipc = net.createServer(socket => {
    socket.on('error',() => {});
    socket.setTimeout(12000,() => socket.destroy());
    let input = '', received = false;
    socket.on('data',buf => {
      if (received) return;
      input += buf;
      if (input.length > 512) return socket.destroy();
      if (!input.endsWith('\n')) return;
      received = true;
      let msg;
      try {msg = JSON.parse(input);} catch {return socket.end('{"ok":false}');}
      if (msg.op === 'stop') {socket.end('{"ok":true}'); stop(); return;}
      if (msg.op !== 'open' || !valid(msg.host,msg.thread) || closed) return socket.end('{"ok":false}');
      clearTimeout(startup);
      clearTimeout(idle);
      openPanel();
      const id = ++index;
      pending.set(id,socket);
      const deadline = setTimeout(() => {if (pending.has(id)) stop();},9500);
      socket.once('close',() => {clearTimeout(deadline); pending.delete(id);});
      active = {id,host:msg.host,thread:hostThread(msg.host,msg.thread)};
      if (starting) {
        const request = active;
        starting.push(request);
        request.initial = data.snapshot(request.host, request.thread);
        request.initial.then(info => {
          if (starting) request.info = info;
        }, () => {}); // The first read reports any failure, unless superseded.
      } else show(active);
    });
  });
  const startup = setTimeout(stop,20000);
  ipc.once('error',e => {stop(); if (e.code !== 'EADDRINUSE') {note('面板控制通道无法建立：' + e.message); process.exitCode = 1;}});
  ipc.listen(socketName());
  process.once('SIGTERM',stop);
  process.once('SIGINT',stop);
}
async function open(host,thread) {
  if (!['win32','darwin'].includes(process.platform)) throw new Error('原生观察面板需要 Windows 或 macOS。');
  const message = {op:'open',host,thread:hostThread(host,thread)};
  let result = await control(message);
  if (!result) {
    const child = spawn(process.execPath,[__filename,'--serve'],{detached:true,stdio:'ignore',windowsHide:true});
    await new Promise((resolve,reject) => child.once('spawn',resolve).once('error',reject));
    child.unref();
    for (let i=0; i<53 && !result; i++) {await delay(Math.min(100,15 * (i+1))); result = await control(message);}
  }
  if (!result?.ok) {
    note('原生观察面板未能打开（' + host + '）。');
    throw new Error('原生观察面板未能打开。详细原因见日志：' + logFile);
  }
  return result;
}
// The Start menu shortcut starts a console program, so it only hands the request to a hidden process and exits.
async function launch(host) {
  const child = spawn(process.execPath,[__filename,'--open',host],{detached:true,stdio:'ignore',windowsHide:true});
  await new Promise((resolve,reject) => child.once('spawn',resolve).once('error',reject));
  child.unref();
}
async function main([action,host = 'codex',flag,thread,...extra]) {
  if (action === '--serve') return serve();
  if (action === '--stop') {await control({op:'stop'}); return;}
  if (action === '--launch') {
    if (!valid(host,null) || flag) throw new Error('用法：overview.cjs --launch [gemini|claude|codex]');
    return launch(host);
  }
  if (action === '--check') {
    if (process.platform === 'darwin') {
      const check = spawnSync(path.join(home,'mac-runtime','panel','JimiWidget'),['--self-test'],{encoding:'utf8',timeout:20000});
      if (check.error || check.status !== 0) throw new Error('AppKit 面板自检失败。' + (check.stderr || check.error?.message || ''));
      console.log(JSON.stringify({ok:true,native:'AppKit',roles:3,singleHost:true}));
      return;
    }
    const check = spawnSync(panelCommand,[...panelOptions,'-Check'],{windowsHide:true,encoding:'utf8',timeout:20000});
    if (check.error || check.status !== 0) throw new Error('原生面板自检失败。' + (check.stderr || check.error?.message || ''));
    console.log(check.stdout.trim());
    return;
  }
  if (!['--open','--status'].includes(action) || !valid(host,thread) || (!!flag && (flag !== '--thread' || !thread)) || extra.length) throw new Error('用法：overview.cjs --open 或 --status [gemini|claude|codex] [--thread ID]');
  if (action === '--open') {await open(host,thread); return;}
  const providers = createProviders();
  try {console.log(JSON.stringify(await providers.snapshot(host,hostThread(host,thread))));}
  finally {providers.close();}
}
if (require.main === module) main(process.argv.slice(2)).catch(e => {console.error(e.message);process.exitCode = 1;});
module.exports = {main, open, control, logFile};
