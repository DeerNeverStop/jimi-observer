'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');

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

test('user installation repairs an interrupted copy and uninstall preserves personal files', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(),'jimi-install-test-'));
  const env = {...process.env,JIMI_OBSERVER_HOME:temp, CODEX_HOME:path.join(temp,'codex'),
    CLAUDE_CONFIG_DIR:path.join(temp,'conversations'),CLAUDE_DESKTOP_DATA_DIR:path.join(temp,'desktop'),
    CLAUDE_OBSERVER_DATA_DIR:path.join(temp,'state'),ANTIGRAVITY_APP_DATA_DIR:path.join(temp,'ag'),ANTIGRAVITY_CONFIG_DIR:path.join(temp,'gem')};
  const control = op => execFileSync(process.execPath,['-e','require("./setup.cjs").' + op + '()'],{cwd:path.join(__dirname,'..'),env,windowsHide:true});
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
