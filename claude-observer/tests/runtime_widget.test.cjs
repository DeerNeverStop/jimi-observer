'use strict';

// Windows widget lifecycle in mcp_server.cjs: restarts with backoff, leader election between
// Claude Desktop's MCP connections, and setup's stop / uninstall. The Python widget is replaced
// by a small Node script; every path lives in a temporary profile.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {setTimeout: delay} = require('node:timers/promises');

const src = path.resolve(__dirname, '..');
const server = path.join(src, 'server', 'mcp_server.cjs');
const windows = {skip: process.platform !== 'win32', timeout: 40000};

function sandbox(t, plan) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-widget-life-'));
  const env = {...process.env, CLAUDE_OBSERVER_NO_WIDGET: '0', CLAUDE_OBSERVER_WIDGET_RETRY_MS: '40',
    FAKE_WIDGET_LOG: path.join(dir, 'launches'), FAKE_WIDGET_PLAN: JSON.stringify(plan)};
  for (const key of ['APPDATA','LOCALAPPDATA','HOME','USERPROFILE','CLAUDE_CONFIG_DIR','CLAUDE_DESKTOP_DATA_DIR','CLAUDE_OBSERVER_DATA_DIR']) {
    env[key] = path.join(dir, key);
    fs.mkdirSync(env[key]);
  }
  fs.writeFileSync(path.join(env.CLAUDE_OBSERVER_DATA_DIR, 'runtime.json'), JSON.stringify({pythonw: process.execPath}));
  const fake = path.join(dir, 'fake_widget.cjs');
  fs.writeFileSync(fake, `const fs=require('node:fs'), log=process.env.FAKE_WIDGET_LOG, plan=JSON.parse(process.env.FAKE_WIDGET_PLAN);
    const n=fs.existsSync(log)?fs.readFileSync(log,'utf8').split('\\n').filter(Boolean).length:0;
    fs.appendFileSync(log, JSON.stringify({pid:process.pid, parent:Number(process.argv[process.argv.indexOf('--parent-pid')+1])})+'\\n');
    const step=plan[Math.min(n,plan.length-1)];
    if (step==='stay') setInterval(()=>{},1000);
    else { if (step===1) process.stderr.write("ModuleNotFoundError: No module named 'PySide6'\\n"); process.exitCode=step; }`);
  const patch = path.join(dir, 'patch.cjs');
  fs.writeFileSync(patch, `const cp=require('node:child_process'), spawn=cp.spawn;
    cp.spawn=(cmd,args,opts)=>Array.isArray(args)&&/claude_widget\\.py$/.test(args[0]||'')?spawn(process.execPath,[${JSON.stringify(fake)},...args.slice(1)],opts):spawn(cmd,args,opts);
    if (process.env.FAKE_LEASE_DENIED) { const net=require('node:net'), listen=net.Server.prototype.listen;
      net.Server.prototype.listen=function(target,...rest){ if(typeof target!=='string') return listen.call(this,target,...rest);
        process.nextTick(()=>this.emit('error',Object.assign(new Error('denied'),{code:'EACCES'}))); return this; }; }`);
  const children = [];
  t.after(async () => {
    for (const child of children) if (child.exitCode === null) { child.kill(); await once(child, 'exit'); }
    for (const {pid} of launches()) try { process.kill(pid); } catch {}
    fs.rmSync(dir, {recursive: true, force: true});
  });
  function launches() {
    try { return fs.readFileSync(env.FAKE_WIDGET_LOG, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)); }
    catch { return []; }
  }
  function connect() {
    const child = spawn(process.execPath, ['--require', patch, server], {env, stdio: 'pipe', windowsHide: true});
    children.push(child);
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => { out += chunk; });
    const send = msg => child.stdin.write(JSON.stringify({jsonrpc: '2.0', ...msg}) + '\n');
    send({id: 1, method: 'initialize', params: {protocolVersion: '2025-11-25', clientInfo: {name: 'test'}}});
    return {child, send, reply: async id => {
      for (let i = 0; i < 200; i++) {
        const hit = out.split('\n').filter(Boolean).map(line => JSON.parse(line)).find(m => m.id === id);
        if (hit) return hit;
        await delay(25);
      }
      throw new Error('no reply ' + id);
    }, close: async () => { const exited = once(child, 'exit'); child.stdin.end(); return (await exited)[0]; }};
  }
  async function until(predicate, ms = 8000) {
    for (const end = Date.now() + ms; Date.now() < end; await delay(20)) if (predicate()) return true;
    return predicate();
  }
  const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
  return {env, launches, connect, until, alive, log: () => fs.readFileSync(path.join(env.CLAUDE_OBSERVER_DATA_DIR, 'mcp.log'), 'utf8')};
}

test('a crashing widget is restarted with backoff, then given up with a diagnosis', windows, async t => {
  const s = sandbox(t, [1]);
  const mcp = s.connect();
  assert.equal((await mcp.reply(1)).result.protocolVersion, '2025-11-25');
  assert.ok(await s.until(() => s.launches().length >= 6), 'restarts');
  await delay(1500);
  assert.equal(s.launches().length, 6, 'one launch and five restarts, then it stops');
  assert.match(s.log(), /No module named 'PySide6'/);
  mcp.send({id: 2, method: 'tools/call', params: {name: 'claude_observer_status', arguments: {includeRecent: false}}});
  assert.match((await mcp.reply(2)).result.content[0].text, /桌面挂件.*PySide6/);
  assert.equal(await mcp.close(), 0);
});

test('a widget that lost the mutex race is retried and a healthy one is closed with the connection', windows, async t => {
  const s = sandbox(t, [1, 3, 'stay']);
  const mcp = s.connect();
  assert.ok(await s.until(() => s.launches().length === 3));
  await delay(600);
  const runs = s.launches();
  assert.equal(runs.length, 3);
  assert.ok(runs.every(run => run.parent === mcp.child.pid));
  assert.equal(s.alive(runs[2].pid), true);
  assert.equal(await mcp.close(), 0);
  assert.ok(await s.until(() => !s.alive(runs[2].pid), 3000), 'widget closed with its connection');
});

test('another Claude Desktop connection takes over the widget when the owner disconnects', windows, async t => {
  const s = sandbox(t, ['stay']);
  const first = s.connect();
  assert.ok(await s.until(() => s.launches().length === 1));
  const second = s.connect();
  await second.reply(1);
  await delay(600);
  assert.equal(s.launches().length, 1, 'only the lease owner starts a widget');
  const [owned] = s.launches();
  assert.equal(owned.parent, first.child.pid);
  assert.equal(await first.close(), 0);
  assert.ok(await s.until(() => s.launches().length === 2), 'the remaining connection launches the widget');
  assert.equal(s.launches()[1].parent, second.child.pid);
  assert.equal(s.alive(owned.pid), false);
  assert.equal(await second.close(), 0);
});

test('without a usable lease pipe the widget still starts and relies on its own mutex', windows, async t => {
  const s = sandbox(t, ['stay']);
  s.env.FAKE_LEASE_DENIED = '1';
  const mcp = s.connect();
  assert.ok(await s.until(() => s.launches().length === 1));
  assert.match(s.log(), /widget lease unavailable/);
  assert.equal(await mcp.close(), 0);
});

test('setup --stop and uninstall keep open connections from bringing the widget back', windows, async t => {
  const s = sandbox(t, ['stay']);
  const config = path.join(s.env.CLAUDE_DESKTOP_DATA_DIR, 'claude_desktop_config.json');
  fs.writeFileSync(config, JSON.stringify({mcpServers: {'claude-observer': {command: 'node', args: [path.join(src, 'other', 'mcp_server.cjs')]}}}));
  const elsewhere = s.connect();
  await elsewhere.reply(1);
  await delay(500);
  assert.equal(s.launches().length, 0, 'a copy Claude Desktop no longer lists does not start a widget');
  assert.equal(await elsewhere.close(), 0);

  fs.writeFileSync(config, '\uFEFF' + JSON.stringify({mcpServers: {'claude-observer': {command: 'node', args: [server]}}}));
  const mcp = s.connect();
  assert.ok(await s.until(() => s.launches().length === 1));
  fs.writeFileSync(path.join(s.env.CLAUDE_OBSERVER_DATA_DIR, 'widget_stop.json'), JSON.stringify({at: Date.now()}));
  process.kill(s.launches()[0].pid);
  await delay(800);
  assert.equal(s.launches().length, 1, 'stopped by setup');
  assert.match(s.log(), /stopped by setup/);
  assert.equal(await mcp.close(), 0);

  fs.rmSync(path.join(s.env.CLAUDE_OBSERVER_DATA_DIR, 'widget_stop.json'));
  const later = s.connect();
  assert.ok(await s.until(() => s.launches().length === 2));
  fs.writeFileSync(config, JSON.stringify({mcpServers: {}}));
  process.kill(s.launches()[1].pid);
  await delay(800);
  assert.equal(s.launches().length, 2, 'uninstalled while the connection stayed open');
  assert.equal(await later.close(), 0);
});
