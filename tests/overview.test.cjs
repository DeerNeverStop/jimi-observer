'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const run = promisify(require('node:child_process').execFile);
const { project } = require('../hub/providers.cjs');
const hub = path.resolve(__dirname, '../hub');
const now = Date.parse('2026-12-02T15:00:00Z');
const future = now + 3600000;
const past = now - 1;
const id = '00000000-0000-0000-0000-000000000001';
const other = '00000000-0000-0000-0000-000000000002';

test('Codex projects the selected thread and distinguishes missing measures from zero', () => {
  const selected = {
    status: 'working', model: 'fixture-codex', updatedAt: now, usage: {total: 0},
    context: {used: 0, window: 100, percent: 0},
    limits: [
      {windowMinutes: 300, usedPercent: 100, resetsAt: future},
      {windowMinutes: 10080, usedPercent: null, resetsAt: future},
      {windowMinutes: 60, usedPercent: 100, resetsAt: null},
      {windowMinutes: 60, usedPercent: 100, resetsAt: past}
    ]
  };
  const s = project('codex', {selected}, now);
  assert.equal(s.model, selected.model);
  assert.equal(s.activity, 'working');
  assert.deepEqual([s.total, s.context, s.used, s.capacity], [0, 0, 0, 100]);
  assert.deepEqual(s.limits.map(q => [q.label, q.remaining]), [['5 小时', 0]]);
  for (const host of ['codex', 'claude', 'gemini']) {
    const unavailable = project(host, null, now);
    assert.equal(unavailable.activity, 'unknown');
    assert.deepEqual([unavailable.model, unavailable.total, unavailable.context, unavailable.used,
      unavailable.capacity, unavailable.limits], [null, null, null, null, null, []]);
  }
});

test('Claude projects a waiting conversation and expires the two account windows independently', () => {
  const activeConv = {
    waitState: {kind:'permission'}, isThinking: true, modelLabel:'fixture-claude', lastActivityAt:now,
    totalTokens:3456, contextPct:20, contextTokens:200, maxContextTokens:1000
  };
  const quota = {
    fiveHourRemainingPct:0, fiveHourSampleAt:past, fiveHourValidUntilMs:future,
    fiveHourResetEstMs:future, weeklyRemainingPct:0, weeklyValidUntilMs:past
  };
  const s = project('claude', {activeConv, quota}, now);
  assert.equal(s.activity, 'waiting');
  assert.equal(s.model, activeConv.modelLabel);
  assert.deepEqual([s.total,s.context,s.used,s.capacity], [3456,20,200,1000]);
  assert.deepEqual(s.limits.map(q => [q.label, q.remaining]), [['5 小时', 0]]);
  quota.fiveHourRemainingPct = null;
  assert.deepEqual(project('claude', {activeConv, quota}, now).limits, []);
});

test('Gemini reports unavailable quota when the public host supplies no sample', () => {
  assert.deepEqual(project('gemini', null).limits, []);
});

function installFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimi-native-panel-'));
  fs.mkdirSync(path.join(dir, 'engines'));
  for (const name of ['overview.cjs','providers.cjs','panel.ps1','panel.xaml','PanelHost.cs']) {
    fs.copyFileSync(path.join(hub, name), path.join(dir, name));
  }
  for (const host of ['codex','claude']) {
    fs.copyFileSync(path.resolve(hub, '..', host + '-observer/server/telemetry.cjs'), path.join(dir,'engines',host + '.cjs'));
  }
  fs.writeFileSync(path.join(dir,'instance.key'), crypto.randomBytes(24).toString('hex'));
  const guard = path.join(dir, 'native-only.cjs');
  fs.writeFileSync(guard, `
    const fs = require('node:fs'), path = require('node:path'), cp = require('node:child_process');
    const server = require('node:net').Server.prototype, listen = server.listen;
    function audit(type, value) {
      fs.appendFileSync(path.join(__dirname,'events.jsonl'),JSON.stringify({type,value,pid:process.pid})+'\\n');
    }
    server.listen = function(address,...args) {
      const named = typeof address === 'string' && address.includes('jimi-panel-');
      audit(named ? 'ipc' : 'unexpected-listener', typeof address);
      if (!named) throw new Error('Panel attempted to listen on TCP or HTTP');
      return listen.call(this,address,...args);
    };
    for (const method of ['spawn','spawnSync']) {
      const original = cp[method];
      cp[method] = function(command,args,...opts) {
        const name = path.basename(command).toLowerCase();
        const type = command === process.execPath && args.includes('--serve') ? 'controller' :
          command === process.execPath && args.includes('--open') ? 'launcher' :
          name === 'powershell.exe' && args.includes(path.join(__dirname,'panel.ps1')) ? 'wpf' : 'unexpected-program';
        audit(type,name);
        if (type === 'unexpected-program') throw new Error('Unexpected external program: ' + name);
        return original.call(this,command,args,...opts);
      };
    }
  `);
  const env = {...process.env, JIMI_OBSERVER_HOME:dir, CODEX_HOME:path.join(dir,'codex'),
    CLAUDE_CONFIG_DIR:path.join(dir,'claude-code'), CLAUDE_DESKTOP_DATA_DIR:path.join(dir,'claude-desktop'),
    CLAUDE_OBSERVER_DATA_DIR:path.join(dir,'claude-state'), LOCALAPPDATA:path.join(dir,'local'),
    APPDATA:path.join(dir,'roaming'), XDG_CONFIG_HOME:path.join(dir,'xdg'),
    ANTIGRAVITY_CONFIG_DIR:path.join(dir,'ag-config'), ANTIGRAVITY_APP_DATA_DIR:path.join(dir,'ag-data'),
    NODE_OPTIONS:'--require ' + JSON.stringify(guard.replaceAll('\\','/'))};
  for (const file of [env.CLAUDE_CONFIG_DIR,env.CLAUDE_DESKTOP_DATA_DIR]) fs.mkdirSync(file);
  const cli = (...args) => run(process.execPath,[path.join(dir,'overview.cjs'),...args],{env,timeout:20000,windowsHide:true});
  t.after(async () => {
    try { await cli('--stop'); } finally {
      if (path.dirname(path.resolve(dir)) === path.resolve(os.tmpdir())) {
        fs.rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:80});
      }
    }
  });
  function log(name) {
    const file = path.join(dir,name);
    return fs.existsSync(file) ? fs.readFileSync(file,'utf8').trim().split(/\r?\n/).filter(Boolean).map(s => JSON.parse(s)) : [];
  }
  return {dir,env,cli,log};
}

test('native --check loads and exercises the shipped WPF view without a browser or a listener',
  {skip:process.platform !== 'win32'}, async t => {
    const {cli,log} = installFixture(t);
    const result = JSON.parse((await cli('--check')).stdout);
    assert.equal(result.ok, true);
    assert.equal(result.native, 'WPF');
    assert.equal(result.roles, 3);
    assert.equal(result.singleHost, true);
    assert.deepEqual(log('events.jsonl').map(e => e.type), ['wpf']);
});

test('WPF rage switch persists per character across panel openings', {skip:process.platform !== 'win32'}, async t => {
  const {dir,env} = installFixture(t);
  const script = `
    . (Join-Path $env:JIMI_OBSERVER_HOME 'panel.ps1') -Check
    $click = [Windows.RoutedEventArgs]::new([Windows.Controls.Primitives.ButtonBase]::ClickEvent)
    Set-PanelRole codex
    if ($rageMode.IsChecked) {throw 'must start off'}
    $rageMode.IsChecked = $true
    $rageMode.RaiseEvent($click)
    Set-PanelRole claude
    if ($rageMode.IsChecked) {throw 'changed second role'}
    Set-PanelRole gemini
    if ($rageMode.Visibility -ne 'Collapsed') {throw 'unexpected switch'}
    Set-PanelRole codex
    if (!$rageMode.IsChecked) {throw 'did not restore preference'}
    $rageMode.IsChecked = $false
    $rageMode.RaiseEvent($click)
    Set-PanelRole codex
    if ($rageMode.IsChecked) {throw 'did not save off'}
  `;
  const ps = path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');
  await run(ps,['-NoProfile','-NonInteractive','-STA','-ExecutionPolicy','Bypass','-Command',script],
    {env,windowsHide:true,timeout:20000});
  assert.deepEqual(fs.readdirSync(path.join(dir,'preferences')), []);
});

test('--status reads the requested thread and does not launch a panel, browser, or HTTP server', async t => {
  const {dir,env,cli,log} = installFixture(t);
  const sessions = path.join(env.CODEX_HOME,'sessions','2026','12','02');
  fs.mkdirSync(sessions,{recursive:true});
  for (const [thread,tokens] of [[id,125],[other,420]]) {
    const rows = [
      {type:'session_meta',payload:{id:thread}},
      {type:'event_msg',payload:{type:'token_count',info:{model_context_window:5000,
        total_token_usage:{total_tokens:tokens},last_token_usage:{total_tokens:37}}}}
    ];
    fs.writeFileSync(path.join(sessions,'rollout-2026-12-02T00-00-00-' + thread + '.jsonl'),
      rows.map(row => JSON.stringify({...row,timestamp:new Date().toISOString()})).join('\n') + '\n');
  }
  const snapshot = async (...args) => JSON.parse((await cli('--status',...args)).stdout);
  assert.equal((await snapshot('codex','--thread',id)).total,125);
  assert.equal((await snapshot('codex','--thread',other)).total,420);
  assert.equal((await snapshot('codex','--thread','missing')).total,null);
  assert.equal((await snapshot('claude')).total,null);
  fs.writeFileSync(path.join(dir,'gemini-summary.json'),JSON.stringify({ok:true,ts:Date.now(),
    conv:{id:'fixture',modelLabel:'Gemini fixture',totalTokens:0}}));
  assert.equal((await snapshot('gemini')).total,null);
  await assert.rejects(cli('--status','codex','--thread','has spaces'));
  await assert.rejects(cli('--url','codex'));
  assert.deepEqual(log('events.jsonl'),[]);
  assert.equal(fs.existsSync(env.CLAUDE_OBSERVER_DATA_DIR),false);
});

test('concurrent opens share a native panel and preserve Gemini and Codex conversation IDs',
  {skip:process.platform !== 'win32'}, async t => {
    const {dir,cli,log} = installFixture(t);
    // Answer the shipped controller's actual stdio protocol without putting a test window on the user's desktop.
    fs.writeFileSync(path.join(dir,'panel.ps1'), `
      $ErrorActionPreference='Stop'
      [Console]::InputEncoding=[Text.UTF8Encoding]::new($false)
      [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
      while ($null -ne ($line=[Console]::ReadLine())) {
        $msg=$line|ConvertFrom-Json
        if ($msg.kind -eq 'close') {return}
        if ($msg.kind -eq 'show') {
          $record=@{pid=$PID;host=$msg.host;thread=$msg.thread}|ConvertTo-Json -Compress
          [IO.File]::AppendAllText((Join-Path $PSScriptRoot 'shown.jsonl'),$record+[Environment]::NewLine)
          [Console]::WriteLine((@{op='shown';id=$msg.id}|ConvertTo-Json -Compress))
        }
      }
    `);
    const opened = await Promise.all([cli('--open','codex','--thread',id),cli('--open','gemini','--thread',other),
      cli('--open','claude','--thread',id),cli('--open','codex','--thread',other)]);
    assert.ok(opened.every(child => !child.stdout.trim()));
    const shown = log('shown.jsonl');
    assert.equal(new Set(shown.map(s => s.pid)).size,1);
    assert.deepEqual(shown.map(s => [s.host,s.thread]).sort(),[
      ['claude',null],['codex',id],['codex',other],['gemini',other]
    ].sort());
    const events = log('events.jsonl');
    assert.ok(events.some(e => e.type === 'ipc'));
    assert.equal(events.filter(e => e.type === 'wpf').length,1);
    assert.ok(events.every(e => ['ipc','wpf','controller'].includes(e.type)));
});

async function waitFor(check, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 50))) {
    const value = check();
    if (value) return value;
  }
  return check();
}

test('a panel that fails at runtime leaves its error in panel.log and the failure names the log',
  {skip:process.platform !== 'win32'}, async t => {
    const {dir,cli} = installFixture(t);
    fs.writeFileSync(path.join(dir,'panel.ps1'), `[Console]::Error.WriteLine('XAML parse failed: fixture'); exit 3`);
    const log = path.join(dir,'panel.log');
    await assert.rejects(cli('--open','codex'), e => e.stderr.includes(log));
    const text = await waitFor(() => fs.existsSync(log) && /XAML parse failed: fixture/.test(fs.readFileSync(log,'utf8')) && fs.readFileSync(log,'utf8'));
    assert.match(text,/XAML parse failed: fixture/);
    assert.match(text,/代码 3/);
});

test('--launch hands the Start menu request to a hidden process and returns at once',
  {skip:process.platform !== 'win32'}, async t => {
    const {dir,cli,log} = installFixture(t);
    fs.writeFileSync(path.join(dir,'panel.ps1'), `
      while ($null -ne ($line=[Console]::ReadLine())) {
        $msg=$line|ConvertFrom-Json
        if ($msg.kind -eq 'close') {return}
        if ($msg.kind -eq 'show') {
          [IO.File]::AppendAllText((Join-Path $PSScriptRoot 'shown.jsonl'),(@{host=$msg.host}|ConvertTo-Json -Compress)+[Environment]::NewLine)
          [Console]::WriteLine((@{op='shown';id=$msg.id}|ConvertTo-Json -Compress))
        }
      }
    `);
    const started = Date.now();
    assert.equal((await cli('--launch','claude')).stdout.trim(),'');
    assert.ok(Date.now() - started < 5000);
    assert.deepEqual(await waitFor(() => log('shown.jsonl').length && log('shown.jsonl')),[{host:'claude'}]);
    assert.deepEqual([...new Set(log('events.jsonl').map(e => e.type))].sort(),['controller','ipc','launcher','wpf']);
    await assert.rejects(cli('--launch','someone'));
});

test('a delayed refresh can only query the host of the current right click',
  {skip:process.platform !== 'win32'}, async t => {
    const {dir,cli,log} = installFixture(t);
    fs.writeFileSync(path.join(dir,'providers.cjs'), `
      exports.home = __dirname;
      exports.hosts = ['gemini','claude','codex'];
      exports.createProviders = () => ({close() {}, async snapshot(host,thread) {
        require('node:fs').appendFileSync(require('node:path').join(__dirname,'reads.jsonl'),
          JSON.stringify({host,thread})+'\\n');
        return {host};
      }});
    `);
    fs.writeFileSync(path.join(dir,'panel.ps1'), `
      $previous = $null
      while ($null -ne ($line=[Console]::ReadLine())) {
        $msg = $line | ConvertFrom-Json
        if ($msg.kind -eq 'close') {return}
        if ($msg.kind -ne 'show') {continue}
        if ($null -ne $previous) {
          [Console]::WriteLine((@{op='read';id=$previous;seq=1}|ConvertTo-Json -Compress))
        }
        [Console]::WriteLine((@{op='read';id=$msg.id;seq=2;host='claude'}|ConvertTo-Json -Compress))
        [Console]::WriteLine((@{op='shown';id=$msg.id}|ConvertTo-Json -Compress))
        $previous = $msg.id
      }
    `);
    await cli('--open','codex','--thread',id);
    await cli('--open','gemini');
    assert.deepEqual(log('reads.jsonl'),[{host:'codex',thread:id},{host:'gemini',thread:null}]);
});
