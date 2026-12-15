'use strict';

// Windows installer paths, run against temporary profile folders. PowerShell (process cleanup)
// and the Python probe are stubbed, so no real widget, config or process is touched.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const test = require('node:test');

const src = path.resolve(__dirname, '..');
const ours = path.join(src, 'server', 'mcp_server.cjs');

function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-win-setup-'));
  t.after(() => fs.rmSync(dir, {force:true, recursive:true}));
  const events = path.join(dir, 'events');
  const fixture = path.join(dir, 'stubs.cjs');
  fs.writeFileSync(fixture, [
    "const fs=require('node:fs'), cp=require('node:child_process'), real=cp.spawnSync;",
    "cp.spawnSync=(cmd,args,opts)=>/powershell/i.test(cmd)?(fs.appendFileSync("+JSON.stringify(events)+",'powershell\\n'),{status:0,stdout:'',stderr:''}):real(cmd,args,opts);",
    "const rt=require("+JSON.stringify(path.join(src,'server','python_runtime.cjs'))+");",
    "rt.findPythonWithPySide6=(missing=[])=>{if(process.env.FAKE_NO_PYSIDE){missing.push('C:\\\\Py 3\\\\python.exe');return null;}",
    "  return {python:'C:\\\\Py\\\\python.exe',pythonw:'C:\\\\Py\\\\pythonw.exe',pysideVersion:'6.9.0'};};"
  ].join('\n'));
  const env = {...process.env, CLAUDE_OBSERVER_NO_WIDGET:'1'};
  delete env.CLAUDE_OBSERVER_PYTHON;
  for (const key of ['APPDATA','LOCALAPPDATA','HOME','USERPROFILE','CLAUDE_CONFIG_DIR','CLAUDE_DESKTOP_DATA_DIR','CLAUDE_OBSERVER_DATA_DIR','JIMI_OBSERVER_HOME']) {
    env[key] = path.join(dir, key);
    fs.mkdirSync(env[key]);
  }
  const run = (args = [], extra = {}) => spawnSync(process.execPath, ['--require', fixture, path.join(src, 'setup.cjs'), ...args],
    {env:{...env, ...extra}, encoding:'utf8', timeout:30000, windowsHide:true});
  return {dir, env, run, events,
    config: path.join(env.CLAUDE_DESKTOP_DATA_DIR, 'claude_desktop_config.json'),
    skill: path.join(env.CLAUDE_CONFIG_DIR, 'skills', 'claude-observer', 'SKILL.md'),
    state: env.CLAUDE_OBSERVER_DATA_DIR};
}
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));

test('Windows install stops before writing anything when Claude Desktop or PySide6 is missing', {skip: process.platform !== 'win32'}, t => {
  const s = sandbox(t);
  let result = s.run([], {FAKE_NO_PYSIDE:'1'});
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /"C:\\Py 3\\python\.exe" -m pip install PySide6-Essentials/);
  fs.rmSync(s.env.CLAUDE_DESKTOP_DATA_DIR, {recursive:true});
  result = s.run();
  assert.notEqual(result.status, 0, 'a missing Claude Desktop must not be reported as connected');
  assert.match(result.stderr, /未找到 Claude Desktop 的配置目录/);
  assert.equal(fs.existsSync(s.skill), false);
  assert.deepEqual(fs.readdirSync(s.state), []);
});

test('Windows install keeps BOM configs and refuses broken or foreign ones without touching them', {skip: process.platform !== 'win32'}, t => {
  const s = sandbox(t);
  const other = {command:'some-other-server', args:['--flag']};
  for (const bad of ['{ "mcpServers": { "other": {}, } }', '[]', '{"mcpServers":[]}',
    JSON.stringify({mcpServers:{other, 'claude-observer':{command:'npx', args:['someone-elses-observer']}}})]) {
    fs.writeFileSync(s.config, bad);
    const result = s.run();
    assert.notEqual(result.status, 0, bad);
    assert.match(result.stderr, /claude_desktop_config\.json/);
    assert.doesNotMatch(result.stderr, /\n\s+at /, 'no stack trace for users');
    assert.equal(fs.readFileSync(s.config, 'utf8'), bad);
    assert.equal(fs.existsSync(s.skill), false);
  }
  fs.writeFileSync(s.config, '\uFEFF' + JSON.stringify({mcpServers:{other}, preferences:{x:1}}));
  const result = s.run();
  assert.equal(result.status, 0, result.stderr);
  const config = read(s.config);
  assert.deepEqual(config.mcpServers.other, other);
  assert.deepEqual(config.preferences, {x:1});
  assert.deepEqual(config.mcpServers['claude-observer'], {command:process.execPath, args:[ours], env:{JIMI_CLAUDE_ADAPTER:'jimi-observer/claude'}});
  assert.deepEqual(fs.readdirSync(s.env.CLAUDE_DESKTOP_DATA_DIR).sort(), ['claude_desktop_config.json', 'claude_desktop_config.json.claude-observer.bak']);
  assert.equal(read(path.join(s.state, 'runtime.json')).pythonw, 'C:\\Py\\pythonw.exe');
  assert.equal(fs.readFileSync(s.skill, 'utf8'), fs.readFileSync(path.join(src, 'skills', 'claude-observer', 'SKILL.md'), 'utf8'));
});

test('Windows uninstall removes only this product, clears derived caches and keeps preferences', {skip: process.platform !== 'win32'}, t => {
  const s = sandbox(t);
  const other = {command:'some-other-server'};
  fs.writeFileSync(s.config, JSON.stringify({mcpServers:{other}}));
  assert.equal(s.run().status, 0);
  // An older version's skill is updated in place; a different skill with the same folder name is kept.
  fs.writeFileSync(s.skill, '---\nname: claude-observer\ndescription: old\n---\nUse `claude_observer_status`.\n');
  assert.equal(s.run().status, 0);
  assert.equal(fs.readFileSync(s.skill, 'utf8'), fs.readFileSync(path.join(src, 'skills', 'claude-observer', 'SKILL.md'), 'utf8'));

  const stopped = s.run(['--stop']);
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.ok(read(path.join(s.state, 'widget_stop.json')).at > Date.now() - 60000);

  // Registrations from older Windows releases carry no marker: a deleted folder or this product's layout.
  const legacyDir = path.join(s.dir, 'old release', 'claude');
  fs.mkdirSync(path.join(legacyDir, 'widget'), {recursive:true});
  fs.writeFileSync(path.join(legacyDir, 'widget', 'claude_widget.py'), '');
  const foreignScript = path.join(s.dir, 'other tool', 'server', 'mcp_server.cjs');
  for (const [entry, removed] of [
    [{command:'node', args:[path.join(s.dir, 'deleted', 'server', 'mcp_server.cjs')]}, true],
    [{command:'node', args:[path.join(legacyDir, 'server', 'mcp_server.cjs')]}, true],
    [{command:'npx', args:['someone-elses-observer']}, false],
    [{command:'node', args:[foreignScript]}, false]
  ]) {
    if (entry.args[0] === foreignScript) fs.mkdirSync(path.dirname(foreignScript), {recursive:true}), fs.writeFileSync(foreignScript, '');
    fs.writeFileSync(s.config, JSON.stringify({mcpServers:{other, 'claude-observer':entry}}));
    fs.writeFileSync(s.skill, '---\nname: claude-observer\n---\nSomeone else\'s notes.\n');
    const result = s.run(['--uninstall']);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(read(s.config).mcpServers, removed ? {other} : {other, 'claude-observer':entry}, JSON.stringify(entry));
    if (!removed) assert.match(result.stdout, /已保留其他程序登记的 claude-observer/);
    assert.equal(fs.existsSync(s.skill), true, 'a skill that is not ours stays');
  }

  fs.rmSync(s.skill);
  fs.writeFileSync(s.config, JSON.stringify({mcpServers:{other}}));
  assert.equal(s.run().status, 0);
  for (const name of ['index_cache.json', 'index_cache.json.tmp.42', 'mcp.log', 'widget_diag.json', 'widget_diag.tmp', 'server_info.json', 'widget_prefs.json']) {
    fs.writeFileSync(path.join(s.state, name), '{}');
  }
  const result = s.run(['--uninstall']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(read(s.config).mcpServers, {other});
  assert.equal(fs.existsSync(s.skill), false);
  assert.deepEqual(fs.readdirSync(s.state), ['widget_prefs.json']);
  assert.match(result.stdout, /个人设置已保留/);
  assert.ok(fs.readFileSync(s.events, 'utf8').split('\n').filter(Boolean).length >= 6, 'process cleanup ran through the stub');
});
