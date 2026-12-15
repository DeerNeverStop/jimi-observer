'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync, fork} = require('node:child_process');
const {once} = require('node:events');

test('each host ships the original Gemini press, release and alert recordings', () => {
  const root = path.join(__dirname,'..');
  const sounds = ['boing_press','boing_release','nya_press','nya_release','duck_press','duck_release','combo_chime','review_alert'];
  const {files} = require('../setup.cjs');
  for (const sound of sounds) {
    const name = 'assets/sounds/' + sound + '.wav';
    const ref = fs.readFileSync(path.join(root,'gemini-observer',name));
    for (const host of ['claude','codex']) assert.ok(fs.readFileSync(path.join(root,host + '-observer',name)).equals(ref),host + ' ' + sound);
    assert.equal(files['claude/' + name],'claude-observer/' + name);
  }
});

function sandbox(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(),'jimi-install-test-'));
  const env = {...process.env,JIMI_OBSERVER_HOME:temp, CODEX_HOME:path.join(temp,'codex'),
    CLAUDE_CONFIG_DIR:path.join(temp,'conversations'),CLAUDE_DESKTOP_DATA_DIR:path.join(temp,'desktop'),
    CLAUDE_OBSERVER_DATA_DIR:path.join(temp,'state'),ANTIGRAVITY_APP_DATA_DIR:path.join(temp,'ag'),ANTIGRAVITY_CONFIG_DIR:path.join(temp,'gem')};
  const control = op => execFileSync(process.execPath,['-e','require("./setup.cjs").' + op + '()'],{cwd:path.join(__dirname,'..'),env,windowsHide:true,encoding:'utf8',stdio:'pipe'});
  t?.after(() => {
    if (fs.existsSync(path.join(temp,'overview.cjs'))) control('removeCore');
    if (path.dirname(path.resolve(temp)) === path.resolve(os.tmpdir())) fs.rmSync(temp,{recursive:true,force:true});
  });
  return {temp,env,control};
}

test('an upgrade keeps the current and previous releases and prunes older ones by their receipts', t => {
  const {temp,control} = sandbox(t);
  control('installCore');
  const releases = path.join(temp,'releases');
  const current = JSON.parse(fs.readFileSync(path.join(temp,'active.json'),'utf8')).release;
  const expected = Object.keys(require('../setup.cjs').files);
  if (fs.existsSync(path.join(releases,current,'JimiPanel.exe'))) expected.push('JimiPanel.exe','JimiPanel.exe.sha256');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(releases,current,'.files.json'),'utf8')),expected);
  const fake = name => {
    const dir = path.join(releases,name);
    fs.mkdirSync(path.join(dir,'claude','server'),{recursive:true});
    for (const file of ['overview.cjs','claude/server/mcp_server.cjs']) fs.writeFileSync(path.join(dir,file),'old');
    return dir;
  };
  const older = fake('1.3.0-aaaaaaaaaaaaaaaa'), previous = fake('1.4.0-bbbbbbbbbbbbbbbb'), custom = fake('1.2.0-cccccccccccccccc');
  fs.writeFileSync(path.join(older,'retired.bin'),'only listed by its own receipt');
  fs.writeFileSync(path.join(older,'.files.json'),JSON.stringify(['retired.bin','../escape.txt']));
  fs.writeFileSync(path.join(releases,'escape.txt'),'outside');
  fs.writeFileSync(path.join(custom,'my-notes.txt'),'user file');
  fs.writeFileSync(path.join(custom,'JimiPanel.exe'),'unmanaged file');
  // Simulate that 1.4.0 was active, and that its panel can no longer be stopped.
  fs.writeFileSync(path.join(temp,'active.json'),JSON.stringify({product:'jimi-observer',version:'1.4.0',release:'1.4.0-bbbbbbbbbbbbbbbb'}));
  control('installCore');
  assert.equal(JSON.parse(fs.readFileSync(path.join(temp,'active.json'),'utf8')).previous,'1.4.0-bbbbbbbbbbbbbbbb');
  assert.equal(fs.existsSync(older),false);
  assert.equal(fs.readFileSync(path.join(previous,'overview.cjs'),'utf8'),'old');
  assert.deepEqual(fs.readdirSync(custom).sort(),['JimiPanel.exe','my-notes.txt']);
  assert.equal(fs.readFileSync(path.join(custom,'JimiPanel.exe'),'utf8'),'unmanaged file');
  assert.equal(fs.readFileSync(path.join(releases,'escape.txt'),'utf8'),'outside');
  control('installCore');
  assert.ok(fs.existsSync(previous),'a repeated install keeps the release running hosts may still use');
  control('removeCore');
  assert.deepEqual(fs.readdirSync(releases).sort(),['1.2.0-cccccccccccccccc','escape.txt']);
});

test('a second upgrade keeps a running Windows bridge until its host exits',
  {skip:process.platform !== 'win32',timeout:35000},async t => {
    const {temp,control} = sandbox(t);
    control('installCore');
    const old = path.join(temp,'releases','1.3.0-aaaaaaaaaaaaaaaa');
    const script = path.join(old,'claude','server','mcp_server.cjs');
    fs.mkdirSync(path.dirname(script),{recursive:true});
    fs.writeFileSync(script,"process.on('message',()=>process.exit(0)); process.send('ready');");
    fs.writeFileSync(path.join(old,'overview.cjs'),'still needed');
    const child = fork(script,[],{execArgv:[],windowsHide:true});
    const exited = once(child,'exit');
    try {
      const [message] = await once(child,'message',{signal:AbortSignal.timeout(5000)});
      assert.equal(message,'ready');
      control('installCore');
      assert.equal(fs.readFileSync(path.join(old,'overview.cjs'),'utf8'),'still needed');
      assert.ok(fs.existsSync(script));
    } finally {
      if (child.connected) child.send('stop');
      await exited;
    }
    control('installCore');
    assert.ok(!fs.existsSync(old));
});

test('removal finishes leftovers even after an earlier attempt already deleted the install record', t => {
  const {temp,control} = sandbox(t);
  control('installCore');
  const cache = path.join(temp,'native-cache');
  fs.mkdirSync(cache,{recursive:true});
  // Only the Windows panel compiles native libraries; macOS never touches this folder.
  if (process.platform === 'win32') fs.writeFileSync(path.join(cache,'PanelHost-4-0123456789abcdef.dll'),'dll');
  fs.writeFileSync(path.join(cache,'mine.txt'),'keep');
  fs.writeFileSync(path.join(temp,'panel.log'),'log');
  fs.rmSync(path.join(temp,'active.json'));
  assert.match(control('removeCore'),/共享程序已卸载/);
  assert.deepEqual(fs.readdirSync(cache),['mine.txt']);
  for (const file of ['releases','overview.cjs','instance.key','panel.log']) assert.equal(fs.existsSync(path.join(temp,file)),false,file);
  assert.match(control('removeCore'),/共享程序已卸载/);
});

test('a library held by an open widget is reported and cleaned by the next removal',{skip:process.platform !== 'win32'}, async t => {
  const {temp,control} = sandbox(t);
  control('installCore');
  const cache = path.join(temp,'native-cache');
  fs.mkdirSync(cache,{recursive:true});
  const panel = path.join(cache,'PanelHost-4-0123456789abcdef.dll'), editor = path.join(cache,'VSCodeWindow-4-0123456789abcdef.dll');
  for (const file of [panel,editor]) fs.writeFileSync(file,'dll');
  // The panel library is released shortly after --stop; the editor keeps its library until it closes.
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
  const holder = require('node:child_process').spawn(ps,['-NoProfile','-NonInteractive','-Command',
    "$a=[IO.File]::Open($env:EDITOR_DLL,'Open','Read','None'); $b=[IO.File]::Open($env:PANEL_DLL,'Open','Read','None');" +
    "[Console]::Out.WriteLine('ready'); [Console]::Out.Flush(); Start-Sleep -Milliseconds 1200; $b.Close(); [void][Console]::In.ReadLine(); $a.Close()"],
    {env:{...process.env,EDITOR_DLL:editor,PANEL_DLL:panel},windowsHide:true});
  t.after(() => holder.kill());
  await new Promise((resolve,reject) => {holder.stdout.on('data',d => String(d).includes('ready') && resolve()); holder.once('exit',reject);});
  const first = control('removeCore');
  assert.match(first,/1 个文件正被占用/);
  assert.equal(fs.existsSync(panel),false);
  assert.equal(fs.existsSync(editor),true);
  for (const file of ['active.json','overview.cjs','releases']) assert.equal(fs.existsSync(path.join(temp,file)),false,file);
  holder.stdin.end('\n');
  await new Promise(resolve => holder.once('exit',resolve));
  assert.doesNotMatch(control('removeCore'),/正被占用/);
  assert.equal(fs.existsSync(cache),false);
});

test('Windows panel can fall back after a damaged copy, repair its own files and preserve unowned files', {skip:process.platform !== 'win32'}, t => {
  const {temp,control} = sandbox(t);
  control('installCore');
  const {release} = JSON.parse(fs.readFileSync(path.join(temp,'active.json'),'utf8'));
  const folder = path.join(temp,'releases',release);
  const exe = path.join(folder,'JimiPanel.exe'), hash = exe + '.sha256';
  if (!fs.existsSync(exe)) return t.skip('local .NET compiler unavailable');
  const expected = () => require('node:crypto').createHash('sha256').update(fs.readFileSync(exe)).digest('hex');
  assert.equal(fs.readFileSync(hash,'utf8'),expected());
  fs.writeFileSync(exe,'interrupted write');
  control('checkCore'); // The PowerShell fallback must load the same source.
  control('installCore');
  assert.equal(fs.readFileSync(hash,'utf8'),expected());
  assert.ok(fs.statSync(exe).size > 1024);
  fs.unlinkSync(hash);
  control('installCore');
  assert.equal(fs.readFileSync(hash,'utf8'),expected());
  const manifest = path.join(folder,'.files.json');
  const entries = JSON.parse(fs.readFileSync(manifest,'utf8'));
  fs.writeFileSync(manifest,JSON.stringify(entries.filter(file => !file.startsWith('JimiPanel.'))));
  fs.writeFileSync(exe,'not ours');
  assert.throws(() => control('installCore'), /路径已被占用/);
  assert.equal(fs.readFileSync(exe,'utf8'),'not ours');
  control('removeCore');
  assert.equal(fs.readFileSync(exe,'utf8'),'not ours');
});

test('user installation repairs an interrupted copy and uninstall preserves personal files', async () => {
  const {temp,control} = sandbox();
  try {
    control('installCore');
    const marker = fs.readFileSync(path.join(temp,'active.json'),'utf8');
    const release = path.join(temp,'releases',JSON.parse(marker).release);
    const key = fs.readFileSync(path.join(temp,'instance.key'),'utf8');
    const custom = path.join(release,'claude','assets','my-skin.png');
    fs.writeFileSync(custom,'user asset');
    fs.writeFileSync(path.join(temp,'gemini-summary.json'),'{"ok":false}');
    const layout = path.join(release,'panel.xaml');
    fs.writeFileSync(layout,'partial');
    control('installCore');
    assert.equal(fs.readFileSync(path.join(temp,'active.json'),'utf8'),marker);
    assert.equal(fs.readFileSync(path.join(temp,'instance.key'),'utf8'),key);
    control('checkCore');
    assert.match(fs.readFileSync(layout,'utf8'),/<Window /);
    assert.ok(fs.statSync(path.join(release,'claude','server','mcp_server.cjs')).isFile());
    for (const pose of ['dizzy','dead','revived']) {
      const asset = path.join('assets','frames',pose + '.png');
      assert.deepEqual(fs.readFileSync(path.join(release,'claude',asset)),fs.readFileSync(path.join(__dirname,'..','claude-observer',asset)));
    }
    control('removeCore');
    assert.equal(fs.readFileSync(custom,'utf8'),'user asset');
    assert.equal(fs.existsSync(path.join(temp,'gemini-summary.json')),true);
    for (const file of ['overview.cjs','active.json','instance.key']) assert.equal(fs.existsSync(path.join(temp,file)),false);
  } finally {
    if (fs.existsSync(path.join(temp,'overview.cjs'))) control('removeCore');
    if (path.dirname(path.resolve(temp)) === path.resolve(os.tmpdir())) fs.rmSync(temp,{recursive:true,force:true});
  }
});
