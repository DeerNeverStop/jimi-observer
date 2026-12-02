'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const { createInterface } = require('node:readline');
const test = require('node:test');

test('right-click starts the installed shared overview through the widget’s Node executable', {skip: process.platform !== 'win32'}, t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'jimi hub & '));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  const script = path.join(home, 'overview.cjs');
  fs.writeFileSync(script, `require('node:fs').writeFileSync(require('node:path').join(__dirname, 'opened.json'),
    JSON.stringify({args: process.argv.slice(2), node: process.execPath}));`);
  const command = `
    $ErrorActionPreference = 'Stop'
    . $env:JIMI_TEST_WIDGET -Check -NodePath $env:JIMI_TEST_NODE -OverviewScript $env:JIMI_TEST_OVERVIEW | Out-Null
    if ($modelText.Visibility -ne 'Collapsed' -or $contextText.Visibility -ne 'Collapsed') { throw 'Shared bubbles contain duplicate metrics' }
    $mouse = [Windows.Input.MouseButtonEventArgs]::new([Windows.Input.Mouse]::PrimaryDevice, 0, 'Right')
    $mouse.RoutedEvent = [Windows.UIElement]::MouseDownEvent
    $portrait.RaiseEvent($mouse)
    $deadline = [datetime]::UtcNow.AddSeconds(4)
    while (-not [IO.File]::Exists($env:JIMI_TEST_LOG) -and [datetime]::UtcNow -lt $deadline) {
        Start-Sleep -Milliseconds 20
    }
    if (-not [IO.File]::Exists($env:JIMI_TEST_LOG)) { throw 'right click did not reach the shared overview' }
  `;
  const log = path.join(home, 'opened.json');
  const result = spawnSync(path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], {
      env: {...process.env, JIMI_TEST_WIDGET: path.join(__dirname, '..', 'widget', 'observer.ps1'),
        JIMI_TEST_OVERVIEW: script, JIMI_TEST_NODE: process.execPath, JIMI_TEST_LOG: log},
      encoding: 'utf8', windowsHide: true, timeout: 20000,
    });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(log, 'utf8')), {args: ['--open', 'codex'], node: process.execPath});
});

test('starting and sampling shared and standalone widgets do not launch panel processes or return URLs', {skip: process.platform !== 'win32', timeout: 7000}, async t => {
  const childProcess = require('node:child_process');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'jimi-widget-idle-'));
  t.after(() => fs.rmSync(temp, {recursive: true, force: true}));
  const hub = path.join(temp, 'overview.cjs');
  const seen = new EventEmitter();
  t.mock.method(childProcess, 'spawn', (command, args) => {
    assert.equal(path.basename(command), 'powershell.exe');
    const child = Object.assign(new EventEmitter(), {stdin: new PassThrough(), stdout: new PassThrough()});
    const packets = createInterface({input: child.stdin})[Symbol.asyncIterator]();
    seen.emit('widget', {child, packets, args});
    return child;
  });
  const {startWidget} = require('../server/widget.cjs');
  for (const name of ['JIMI_OBSERVER_HOME', 'CODEX_HOME', 'CODEX_OBSERVER_NO_WIDGET']) {
    const previous = process.env[name];
    t.after(() => { if (previous == null) delete process.env[name]; else process.env[name] = previous; });
  }
  process.env.JIMI_OBSERVER_HOME = temp;
  process.env.CODEX_OBSERVER_NO_WIDGET = '0';
  for (const shared of [true, false]) {
    process.env.CODEX_HOME = path.join(temp, String(shared));
    if (shared) fs.writeFileSync(hub, 'throw new Error("hub was started during initialization")');
    else fs.unlinkSync(hub);
    const ready = once(seen, 'widget');
    const stop = startWidget({snapshot: () => ({selected: {status: 'idle'}})});
    try {
      const [{child, packets, args}] = await ready;
      assert.equal(args.includes('-OverviewScript'), shared);
      assert.doesNotMatch((await packets.next()).value, /dashboard|https?:/i);
      child.stdout.write('visible\n');
      const sample = JSON.parse((await packets.next()).value);
      assert.equal(sample.state, 'idle');
      assert.doesNotMatch(JSON.stringify(sample), /dashboard|https?:/i);
    } finally { stop(); }
  }
});
