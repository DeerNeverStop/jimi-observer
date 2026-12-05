'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {runtimeFiles, windowsCliCandidates, findWindowsCli, widgetLibrary, earlierRelease} = require('../setup.cjs');

const plugin = path.resolve(__dirname, '..');
const temp = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-setup-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
};
const put = (file, text = '') => { fs.mkdirSync(path.dirname(file), {recursive: true}); fs.writeFileSync(file, text); return file; };
const npmEntry = dir => path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');

test('the installed runtime lists only shipped files', () => {
  for (const name of runtimeFiles) assert.ok(fs.existsSync(path.join(plugin, name)), name);
  assert.ok(!runtimeFiles.some(name => /dashboard|ui\.html/.test(name)));
});

test('Windows CLI discovery skips a CLI without plugin support and falls back to the desktop app copy', t => {
  const dir = temp(t);
  const old = put(path.join(dir, 'old', 'codex.exe'));
  const npm = put(npmEntry(path.join(dir, 'npm-prefix')));
  const roaming = put(npmEntry(path.join(dir, 'appdata', 'npm')));
  const home = path.join(dir, 'codex-home');
  const appserver = put(path.join(home, 'plugins', '.plugin-appserver', 'codex.exe'));
  const env = {PATH: [path.join(dir, 'old'), path.join(dir, 'missing'), path.join(dir, 'npm-prefix')].join(path.delimiter), APPDATA: path.join(dir, 'appdata')};
  assert.deepEqual(windowsCliCandidates(env, home), [[old], [process.execPath, npm], [process.execPath, roaming], [appserver]]);
  const desk = put(path.join(dir, 'WindowsApps', 'OpenAI.Codex_1', 'app', 'resources', 'codex.exe'));
  const tried = [];
  const pick = accept => findWindowsCli({env, codexHome: home, desktop: () => [[old], [desk]],
    works: command => { tried.push(command[command.length - 1]); return accept(command); }});
  assert.deepEqual(pick(command => command[0] !== old), [process.execPath, npm]);
  tried.length = 0;
  assert.deepEqual(pick(command => command[0] === desk), [desk]);
  assert.deepEqual(tried, [old, npm, roaming, appserver, desk], 'each candidate is probed once');
  assert.throws(() => pick(() => false), /找不到支持插件管理的 Codex CLI[\s\S]*Codex 桌面版[\s\S]*npm install -g @openai\/codex/);
});

test('an earlier Windows release is recognized only by a missing folder or this project’s own marketplace', {skip: process.platform !== 'win32'}, t => {
  const dir = temp(t);
  const manifest = (name, value) => put(path.join(dir, name, '.agents', 'plugins', 'marketplace.json'), value);
  assert.equal(earlierRelease(path.join(dir, 'moved-away')), true);
  manifest('release', fs.readFileSync(path.join(plugin, '..', '.agents', 'plugins', 'marketplace.json'), 'utf8'));
  assert.equal(earlierRelease(path.join(dir, 'release')), true);
  manifest('shared', JSON.stringify({name: 'jimi-observers', plugins: [{name: 'codex-observer'}, {name: 'other'}]}));
  assert.equal(earlierRelease(path.join(dir, 'shared')), false);
  manifest('foreign', JSON.stringify({name: 'someone-else', plugins: [{name: 'codex-observer'}]}));
  assert.equal(earlierRelease(path.join(dir, 'foreign')), false);
  manifest('broken', '{');
  assert.equal(earlierRelease(path.join(dir, 'broken')), false);
});

test('native-cache library names match the widget’s own PowerShell formula', {skip: process.platform !== 'win32'}, t => {
  const ps = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = [
    '$sha = [Security.Cryptography.SHA256]::Create(); $buf = New-Object System.Collections.Generic.List[byte]',
    "foreach ($s in 'DesktopWindow.cs','SpriteMotion.cs','FeedbackAudio.cs') { $f = Join-Path $env:WIDGET_DIR $s",
    '  $buf.AddRange([Text.Encoding]::UTF8.GetBytes([IO.Path]::GetFileName($f) + "`0")); $buf.AddRange([IO.File]::ReadAllBytes($f)) }',
    "$hash = [BitConverter]::ToString($sha.ComputeHash($buf.ToArray())).Replace('-','').Substring(0,16).ToLowerInvariant()",
    '"WidgetCore-$($PSVersionTable.CLRVersion.Major)-$hash.dll"'].join('\n');
  const result = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-Command', script],
    {encoding: 'utf8', windowsHide: true, timeout: 20000, env: {...process.env, WIDGET_DIR: path.join(plugin, 'widget')}});
  assert.equal(result.status, 0, result.stderr);
  assert.equal(widgetLibrary(plugin), result.stdout.trim());
  assert.equal(widgetLibrary(temp(t)), null);
});

// A stand-in for `codex plugin ... --json` that keeps its registry in a file.
const fakeCli = String.raw`'use strict';
const fs = require('fs'), path = require('path');
const file = process.env.FAKE_CODEX_STATE;
let s; try { s = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { s = {markets: [], installed: []}; }
const save = () => fs.writeFileSync(file, JSON.stringify(s));
const out = value => process.stdout.write(JSON.stringify(value));
const fail = message => { process.stderr.write(message); process.exit(1); };
const manifest = root => { try { return JSON.parse(fs.readFileSync(path.join(root, '.agents', 'plugins', 'marketplace.json'), 'utf8')); } catch { return null; } };
const args = process.argv.slice(2).filter(arg => arg !== '--json');
const [, cmd, sub, value] = args;
if (args[0] !== 'plugin') fail('usage');
if ((cmd === 'marketplace' ? cmd + ' ' + sub : cmd) === process.env.FAKE_CODEX_FAIL) fail('injected failure: ' + process.env.FAKE_CODEX_FAIL);
if (cmd === 'marketplace') {
  if (sub === '--help') process.exit(0);
  if (sub === 'list') return out({marketplaces: s.markets});
  if (sub === 'add') {
    const name = manifest(value)?.name;
    if (!name || s.markets.some(m => m.name === name)) fail('cannot add ' + value);
    s.markets.push({name, root: value}); save(); return out({});
  }
  if (sub === 'remove') { s.markets = s.markets.filter(m => m.name !== value); save(); return out({}); }
}
if (cmd === 'list') {
  const name = args[args.indexOf('--marketplace') + 1];
  const market = s.markets.find(m => m.name === name);
  const listed = (market && manifest(market.root)?.plugins || []).map(p => ({pluginId: p.name + '@' + name,
    source: {source: 'local', path: path.resolve(market.root, p.source.path)}}));
  const installed = s.installed.filter(row => row.pluginId.endsWith('@' + name));
  return out({installed, available: listed.filter(row => !installed.some(i => i.pluginId === row.pluginId))});
}
if (cmd === 'add' || cmd === 'remove') {
  const [name, marketName] = sub.split('@');
  const cache = path.join(process.env.CODEX_HOME, 'plugins', 'cache', marketName, name);
  s.installed = s.installed.filter(row => row.pluginId !== sub);
  if (cmd === 'remove') { fs.rmSync(cache, {recursive: true, force: true}); save(); return out({}); }
  const market = s.markets.find(m => m.name === marketName);
  const entry = market && manifest(market.root)?.plugins.find(p => p.name === name);
  if (!entry) fail('not listed');
  const source = path.resolve(market.root, entry.source.path);
  const version = JSON.parse(fs.readFileSync(path.join(source, '.codex-plugin', 'plugin.json'), 'utf8')).version;
  const target = path.join(cache, version);
  fs.rmSync(target, {recursive: true, force: true});
  fs.cpSync(source, target, {recursive: true});
  s.installed.push({pluginId: sub, enabled: true, version, source: {source: 'local', path: source}});
  save(); return out({pluginId: sub, installedPath: target, version});
}
fail('unknown command');
`;

const selector = 'codex-observer@jimi-observers';

// An earlier Windows release registered from its download folder, deleted since unless kept.
function vanishedRelease(t, kept = false) {
  const dir = temp(t);
  const codexHome = path.join(dir, 'codex-home'), jimi = path.join(dir, 'jimi'), bin = path.join(dir, 'bin');
  put(npmEntry(bin), fakeCli);
  const state = path.join(dir, 'state.json');
  const gone = path.join(dir, 'Downloads', 'jimi-observer-old');
  if (kept) put(path.join(gone, '.agents', 'plugins', 'marketplace.json'), fs.readFileSync(path.join(plugin, '..', '.agents', 'plugins', 'marketplace.json')));
  const oldRecord = {pluginId: selector, enabled: true, version: '0.9.0', source: {source: 'local', path: path.join(gone, 'codex-observer')}};
  fs.writeFileSync(state, JSON.stringify({markets: [{name: 'jimi-observers', root: gone}], installed: [oldRecord]}));
  const cacheRoot = path.join(codexHome, 'plugins', 'cache', 'jimi-observers', 'codex-observer');
  for (const name of ['DesktopWindow.cs', 'SpriteMotion.cs', 'FeedbackAudio.cs']) put(path.join(cacheRoot, '0.9.0', 'widget', name), 'old ' + name);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(path|appdata|codex_home|jimi_observer_home|fake_codex_fail)$/i.test(key)));
  Object.assign(env, {PATH: [bin, path.join(process.env.SystemRoot, 'System32')].join(path.delimiter), APPDATA: path.join(dir, 'appdata'),
    CODEX_HOME: codexHome, JIMI_OBSERVER_HOME: jimi, FAKE_CODEX_STATE: state});
  const run = (args, extra) => {
    const result = spawnSync(process.execPath, [path.join(plugin, 'setup.cjs'), ...args], {env: {...env, ...extra}, encoding: 'utf8', windowsHide: true, timeout: 60000});
    assert.equal(result.error, undefined);
    return JSON.parse(result.stdout);
  };
  return {
    setup: (...args) => run(args, {}), failing: op => run([], {FAKE_CODEX_FAIL: op}),
    registry: () => JSON.parse(fs.readFileSync(state, 'utf8')),
    managed: path.join(codexHome, 'jimi-observer-marketplace'), nativeCache: path.join(jimi, 'native-cache'), cacheRoot, oldRecord, gone,
  };
}

test('Windows install moves a vanished earlier registration to the managed copy, then uninstalls everything it owns', {skip: process.platform !== 'win32', timeout: 180000}, t => {
  const {setup, registry, managed, nativeCache, cacheRoot} = vanishedRelease(t);
  const oldLibrary = widgetLibrary(path.join(cacheRoot, '0.9.0')), newLibrary = widgetLibrary(plugin);
  put(path.join(nativeCache, oldLibrary));
  put(path.join(nativeCache, oldLibrary + '.123.' + 'a'.repeat(32) + '.tmp.dll'));
  put(path.join(nativeCache, newLibrary));
  put(path.join(nativeCache, 'PanelHost-4-0123456789abcdef.dll'));

  const installed = setup();
  assert.equal(installed.ok, true, installed.message);
  assert.match(installed.message, /已更新。请完全退出并重新打开 Codex后生效。/);
  assert.deepEqual(registry().markets, [{name: 'jimi-observers', root: managed}]);
  const record = registry().installed.find(row => row.pluginId === selector);
  assert.ok(record.source.path.startsWith(path.join(managed, 'sources') + path.sep));
  assert.equal(fs.readFileSync(path.join(installed.path, '.mcp.json'), 'utf8'), fs.readFileSync(path.join(plugin, '.mcp.json'), 'utf8'));
  assert.deepEqual(fs.readdirSync(nativeCache).sort(), ['PanelHost-4-0123456789abcdef.dll', newLibrary].sort());

  const again = setup();
  assert.equal(again.ok, true, again.message);
  assert.equal(again.message, 'Codex 观察台已是当前版本。');

  const removed = setup('--uninstall');
  assert.equal(removed.ok, true, removed.message);
  assert.match(removed.message, /已卸载。请完全退出并重新打开 Codex，挂件才会完全退出。/);
  assert.deepEqual(registry(), {markets: [], installed: []});
  assert.equal(fs.existsSync(managed), false);
  assert.deepEqual(fs.readdirSync(nativeCache), ['PanelHost-4-0123456789abcdef.dll']);
});

// The CLI keeps the old plugin record, still pointing into the deleted folder,
// when the move fails; neither a retry nor an uninstall may get stuck on it.
test('a failed move away from a vanished registration can still be retried or uninstalled', {skip: process.platform !== 'win32', timeout: 180000}, async t => {
  for (const [op, markets] of [['marketplace add', () => []], ['add', managed => [{name: 'jimi-observers', root: managed}]]]) {
    for (const next of ['install', 'uninstall']) {
      await t.test(op + ' fails, then ' + next, t => {
        const {setup, failing, registry, managed, oldRecord} = vanishedRelease(t);
        const failed = failing(op);
        assert.equal(failed.ok, false);
        assert.match(failed.message, new RegExp('injected failure: ' + op));
        assert.deepEqual(registry(), {markets: markets(managed), installed: [oldRecord]});
        if (next === 'install') {
          const retried = setup();
          assert.equal(retried.ok, true, retried.message);
          assert.match(retried.message, /已更新/);
          assert.deepEqual(registry().markets, [{name: 'jimi-observers', root: managed}]);
          assert.ok(registry().installed[0].source.path.startsWith(path.join(managed, 'sources') + path.sep));
        }
        const removed = setup('--uninstall');
        assert.equal(removed.ok, true, removed.message);
        assert.deepEqual(registry(), {markets: [], installed: []});
        assert.equal(fs.existsSync(managed), false);
      });
    }
  }
});

test('a failed move restores the earlier registration while its folder still exists', {skip: process.platform !== 'win32', timeout: 120000}, t => {
  const {setup, failing, registry, managed, oldRecord, gone} = vanishedRelease(t, true);
  const failed = failing('add');
  assert.equal(failed.ok, false);
  assert.deepEqual(registry(), {markets: [{name: 'jimi-observers', root: gone}], installed: [oldRecord]});
  const retried = setup();
  assert.equal(retried.ok, true, retried.message);
  assert.deepEqual(registry().markets, [{name: 'jimi-observers', root: managed}]);
});
