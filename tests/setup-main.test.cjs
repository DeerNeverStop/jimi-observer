'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');

// The shared home is fixed when the installer loads, so point it at a sandbox first.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(),'jimi-main-test-'));
const home = path.join(sandbox,'core');
process.env.JIMI_OBSERVER_HOME = home;
const setup = require('../setup.cjs');
test.after(() => fs.rmSync(sandbox,{recursive:true,force:true}));

function harness({missing = {}, fail = {}, shortcutFails = false, coreFails = false, users = []} = {}) {
  const calls = [], logs = [];
  const deps = {
    log: text => logs.push(String(text)),
    absent: host => missing[host] || null,
    adapter: (host, action) => {calls.push(host + ' ' + action); if (fail[host]) throw new Error(fail[host]);},
    installCore: () => {calls.push('installCore'); if (coreFails) throw new Error('磁盘已满');},
    checkCore: async () => {calls.push('checkCore');},
    removeCore: () => calls.push('removeCore'),
    shortcut: (action, host) => {calls.push('shortcut ' + action + (action === 'install' ? ' ' + host : '')); if (shortcutFails) throw new Error('快捷方式不可用');},
    coreUsers: () => users,
  };
  return {calls, logs, text: () => logs.join('\n'), run: action => setup.main(action ? [action] : [], deps)};
}

test('install skips hosts that are not present and succeeds when every present host does', async () => {
  const h = harness({missing:{codex:'未检测到 Codex'}});
  await h.run();
  assert.deepEqual(h.calls,['installCore','gemini install','claude install','shortcut install claude','checkCore']);
  assert.match(h.text(),/未检测到 Codex，已跳过/);
  assert.match(h.text(),/Codex：已跳过（未检测到 Codex）/);
  assert.match(h.text(),/安装完成。请重新打开正在运行的 Antigravity、Claude Desktop/);
});

test('a failing host does not stop the others and is named in the final error', async () => {
  const h = harness({fail:{claude:'未找到 PySide6'}});
  await assert.rejects(h.run(),/Claude Desktop：未找到 PySide6/);
  assert.deepEqual(h.calls,['installCore','gemini install','claude install','codex install','shortcut install codex','checkCore']);
  assert.match(h.text(),/Claude Desktop：失败/);
});

test('a Start menu shortcut failure is only a notice during install and doctor', async () => {
  const install = harness({shortcutFails:true});
  await install.run();
  assert.ok(['gemini install','claude install','codex install','checkCore'].every(call => install.calls.includes(call)));
  assert.match(install.text(),/提示：快捷方式不可用/);
  const doctor = harness({shortcutFails:true});
  await doctor.run('--doctor');
  assert.deepEqual(doctor.calls,['gemini --doctor','claude --doctor','codex --doctor','checkCore','shortcut --doctor']);
  assert.match(doctor.text(),/体检通过/);
});

test('an Antigravity-only install still updates the shared core but skips the panel check and the shortcut', async () => {
  const desktopMissing = {claude:'未检测到 Claude Desktop',codex:'未检测到 Codex'};
  const h = harness({missing:desktopMissing});
  await h.run();
  assert.deepEqual(h.calls,['installCore','gemini install']);
  const doctor = harness({missing:desktopMissing});
  await doctor.run('--doctor');
  assert.deepEqual(doctor.calls,['gemini --doctor']);
  // The core only serves the VS Code extension here, so its failure must not fail the Antigravity install.
  const broken = harness({missing:desktopMissing,coreFails:true});
  await broken.run();
  assert.deepEqual(broken.calls,['installCore','gemini install']);
  assert.match(broken.text(),/提示：共享观察台没有装好[^]*磁盘已满/);
  assert.match(broken.text(),/安装完成/);
});

test('a desktop host cannot be installed without the shared core', async () => {
  const h = harness({coreFails:true});
  await assert.rejects(h.run(),/磁盘已满/);
  assert.deepEqual(h.calls,['installCore']);
});

test('without any host the install still provides the shared core for VS Code, and the doctor explains', async () => {
  const missing = {gemini:'未检测到 Antigravity',claude:'未检测到 Claude Desktop',codex:'未检测到 Codex'};
  const h = harness({missing});
  await h.run();
  assert.deepEqual(h.calls,['installCore']);
  assert.match(h.text(),/这次只安装了共享观察台（VS Code 扩展/);
  const broken = harness({missing,coreFails:true});
  await assert.rejects(broken.run(),/共享观察台没有装好[^]*磁盘已满/);
  const doctor = harness({missing});
  await assert.rejects(doctor.run('--doctor'),/没有检测到 Claude Desktop、Codex 或 Antigravity/);
  assert.deepEqual(doctor.calls,[]);
});

test('uninstall removes the shortcut and shared core even when one host cannot be uninstalled', async () => {
  const h = harness({fail:{codex:'找不到 Codex CLI'}});
  await assert.rejects(h.run('--uninstall'),/Codex：找不到 Codex CLI/);
  assert.deepEqual(h.calls,['gemini --uninstall','claude --uninstall','codex --uninstall','shortcut --uninstall','removeCore']);
  const skipped = harness({missing:{codex:'没有找到 Codex 端的安装记录'}});
  await skipped.run('--uninstall');
  assert.ok(skipped.calls.includes('removeCore'));
  assert.match(skipped.text(),/卸载完成/);
});

test('uninstall keeps the shared core while Claude Desktop still starts from it', async () => {
  const h = harness({fail:{claude:'配置文件被占用'},users:['claude_desktop_config.json']});
  await assert.rejects(h.run('--uninstall'),/Claude Desktop 仍在使用它/);
  assert.ok(h.calls.includes('shortcut --uninstall'));
  assert.equal(h.calls.includes('removeCore'),false);
});

test('a stale or empty setup lock is taken over and a live one names its file', async () => {
  const lock = path.join(home,'setup.lock');
  fs.mkdirSync(home,{recursive:true});
  const aged = minutes => fs.utimesSync(lock,new Date(Date.now()-minutes*60000),new Date(Date.now()-minutes*60000));
  fs.writeFileSync(lock,String(process.pid));
  await assert.rejects(harness().run('--doctor'),e => e.message.includes(lock));
  // A reused PID must not keep an abandoned lock forever.
  aged(11);
  await harness().run('--doctor');
  fs.writeFileSync(lock,'');
  aged(1);
  await harness().run('--doctor');
  fs.writeFileSync(lock,'2147483646');
  await harness().run('--doctor');
  assert.equal(fs.existsSync(lock),false);
});

test('the Node.js version is checked with a Chinese explanation', () => {
  assert.throws(() => setup.checkNode('20.18.0'),/20\.18\.0[^]*22\.13[^]*nodejs\.org/);
  assert.throws(() => setup.checkNode('22.12.9'),/22\.13/);
  for (const version of ['22.13.0','22.23.2','24.1.0']) assert.doesNotThrow(() => setup.checkNode(version));
});

test('Codex is skipped for removal only when it holds nothing of this product', t => {
  const codex = path.join(sandbox,'codex-home');
  const saved = process.env.CODEX_HOME;
  t.after(() => {if (saved === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = saved;});
  process.env.CODEX_HOME = codex;
  assert.match(setup.absent('codex','install'),/未检测到 Codex/);
  fs.mkdirSync(codex,{recursive:true});
  assert.equal(setup.absent('codex','install'),null);
  assert.match(setup.absent('codex','--uninstall'),/没有找到/);
  fs.writeFileSync(path.join(codex,'config.toml'),'[marketplaces.jimi-observers]\n');
  assert.equal(setup.absent('codex','--uninstall'),null);
  assert.equal(setup.absent('gemini','--uninstall'),null);
  assert.equal(setup.absent('claude','--uninstall'),null);
});

test('only a Claude Desktop registration inside the shared folder keeps the core', t => {
  const saved = Object.fromEntries(['CLAUDE_DESKTOP_DATA_DIR','LOCALAPPDATA','APPDATA'].map(name => [name,process.env[name]]));
  t.after(() => {for (const [name,value] of Object.entries(saved)) {if (value === undefined) delete process.env[name]; else process.env[name] = value;}});
  const desktop = path.join(sandbox,'Claude');
  fs.mkdirSync(desktop,{recursive:true});
  Object.assign(process.env,{CLAUDE_DESKTOP_DATA_DIR:desktop,LOCALAPPDATA:path.join(sandbox,'local'),APPDATA:path.join(sandbox,'roaming')});
  const config = path.join(desktop,'claude_desktop_config.json');
  const register = script => fs.writeFileSync(config,JSON.stringify({mcpServers:{'claude-observer':{command:process.execPath,args:[script]}}}));
  register(path.join(home,'releases','1.5.0-0123456789abcdef','claude','server','mcp_server.cjs'));
  assert.deepEqual(setup.coreUsers(),[config]);
  register(path.join(sandbox,'extracted','claude-observer','server','mcp_server.cjs'));
  assert.deepEqual(setup.coreUsers(),[]);
});

test('the Start menu shortcut is created for the chosen host, checked, protected and removed',
  {skip:process.platform !== 'win32'}, t => {
    const folder = fs.mkdtempSync(path.join(sandbox,'开始菜单 🐾 '));
    const file = path.join(folder,'基米观察台.lnk');
    const ps = path.join(process.env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
    // Inspect the real link through a second API. WSH needs an ASCII filename
    // on Windows installations whose ANSI code page cannot represent Chinese.
    const probe = path.join(sandbox,'probe.lnk');
    const link = (script, write=false) => {
      if (fs.existsSync(file)) fs.copyFileSync(file,probe);
      else if (write) fs.rmSync(probe,{force:true});
      else assert.fail('Missing localized shortcut');
      const program = "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; "+
        "$l=(New-Object -ComObject WScript.Shell).CreateShortcut($env:LINK_FILE); "+script;
      const proc=spawnSync(ps,['-NoProfile','-NonInteractive','-Command',program],
        {encoding:'utf8',windowsHide:true,env:{...process.env,LINK_FILE:probe,LINK_ARGS:'"' + path.join(home,'overview.cjs') + '" --open codex'}});
      assert.equal(proc.status,0,proc.stderr);
      if (write) fs.copyFileSync(probe,file);
      return proc.stdout;
    };
    const read = () => link("[Console]::Out.Write($l.Arguments)");
    setup.shortcut('install','claude',folder);
    assert.equal(read(),'"' + path.join(home,'overview.cjs') + '" --launch claude');
    assert.doesNotThrow(() => setup.shortcut('--doctor','codex',folder));
    // A shortcut from an earlier version still belongs to this product and is upgraded.
    link("$l.Arguments=$env:LINK_ARGS; $l.Save()",true);
    assert.throws(() => setup.shortcut('--doctor','codex',folder),/旧版本/);
    setup.shortcut('install','codex',folder);
    assert.match(read(),/--launch codex$/);
    setup.shortcut('--uninstall','codex',folder);
    assert.equal(fs.existsSync(file),false);
    assert.throws(() => setup.shortcut('--doctor','codex',folder),/没有「基米观察台」快捷方式/);
    link("$l.TargetPath=$env:ComSpec; $l.Arguments='/c echo other'; $l.Save()",true);
    assert.throws(() => setup.shortcut('install','codex',folder),/不是本程序创建的/);
    setup.shortcut('--uninstall','codex',folder);
    assert.equal(read(),'/c echo other');
});

test('the real Antigravity adapter installs, checks and removes the side panel in a sandbox', async t => {
  const config = path.join(sandbox,'antigravity-config');
  const saved = process.env.ANTIGRAVITY_CONFIG_DIR;
  t.after(() => {if (saved === undefined) delete process.env.ANTIGRAVITY_CONFIG_DIR; else process.env.ANTIGRAVITY_CONFIG_DIR = saved;});
  process.env.ANTIGRAVITY_CONFIG_DIR = config;
  const logs = [];
  const deps = {log:text => logs.push(String(text)), absent:host => host === 'gemini' ? null : '未检测到', coreUsers:() => [],
    installCore() {}, checkCore: async () => {throw new Error('not needed');}, removeCore() {}, shortcut() {}};
  const manifest = path.join(config,'plugins','jimi-observer-sidecar','plugin.json');
  await setup.main([],deps);
  assert.ok(fs.existsSync(manifest));
  await setup.main(['--doctor'],deps);
  fs.appendFileSync(path.join(path.dirname(manifest),'server.cjs'),'// edited');
  // The Antigravity doctor prints its own [FAIL] lines and the summary points back to them.
  await assert.rejects(setup.main(['--doctor'],deps),/Antigravity 基米小屋：gemini-observer 没有完成（退出码 1），原因见上方输出/);
  assert.match(logs.join('\n'),/Antigravity 基米小屋：失败/);
  fs.writeFileSync(path.join(path.dirname(manifest),'server.cjs'),fs.readFileSync(path.join(__dirname,'..','gemini-observer','server.cjs')));
  await setup.main(['--uninstall'],deps);
  assert.equal(fs.existsSync(manifest),false);
  assert.match(logs.join('\n'),/Antigravity 基米小屋：已卸载/);
});

test('the command line rejects unknown arguments before touching anything', () => {
  const proc = spawnSync(process.execPath,[path.join(__dirname,'..','setup.cjs'),'--bogus'],{encoding:'utf8',env:{...process.env,JIMI_OBSERVER_HOME:path.join(sandbox,'untouched')}});
  assert.equal(proc.status,1);
  assert.match(proc.stderr,/用法/);
  assert.equal(fs.existsSync(path.join(sandbox,'untouched')),false);
});
