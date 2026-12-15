'use strict';

const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const test=require('node:test');
const runtime=require('./runtime.cjs');

function isolatedHome(t) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'jimi-mac-runtime-')), previous=process.env.JIMI_OBSERVER_HOME;
  process.env.JIMI_OBSERVER_HOME=home;
  t.after(()=>{
    if (previous===undefined) delete process.env.JIMI_OBSERVER_HOME; else process.env.JIMI_OBSERVER_HOME=previous;
    fs.rmSync(home,{recursive:true,force:true});
  });
  return home;
}
// The same layout installRuntime leaves behind, without compiling or running the widget.
function installed(role, files={}) {
  const dir=runtime.runtimeDir(role), hashes={};
  fs.mkdirSync(dir,{recursive:true});
  for (const name of ['JimiWidget','companion.cjs']) {
    fs.writeFileSync(path.join(dir,name),role+name);
    hashes[name]=crypto.createHash('sha256').update(role+name).digest('hex');
  }
  fs.writeFileSync(path.join(dir,'receipt.json'),JSON.stringify({component:'jimi-macos-runtime',build:'fixture',hashes}));
  for (const [name,text] of Object.entries(files)) fs.writeFileSync(path.join(dir,name),text);
  return dir;
}

test('uninstall also clears the remembered fold, position and interrupted install stages',t=>{
  isolatedHome(t);
  const claude=installed('claude',{'collapsed.json':'true','rage.json':'true','position.json':'{"x":0.4,"y":0.2}'});
  fs.mkdirSync(path.join(claude,'.install-abc123'));
  fs.writeFileSync(path.join(claude,'.install-abc123','JimiWidget'),'partial');
  const codex=installed('codex',{'notes.txt':'not ours'});
  runtime.removeRuntime('claude');
  assert.equal(fs.existsSync(claude),false);
  assert.ok(fs.existsSync(path.dirname(claude)),'another widget still uses the shared folder');
  runtime.removeRuntime('codex');
  assert.deepEqual(fs.readdirSync(codex),['notes.txt'],'unknown files are never removed');
  fs.rmSync(path.join(codex,'notes.txt'));
  fs.rmdirSync(codex);
  installed('panel');
  runtime.removeRuntime('panel');
  assert.equal(fs.existsSync(path.dirname(claude)),false,'the last widget removes the empty mac-runtime folder');
});

test('a damaged installation record explains how to repair it instead of a JSON error',t=>{
  isolatedHome(t);
  const dir=installed('codex');
  for (const text of ['{"component":','null']) {
    fs.writeFileSync(path.join(dir,'receipt.json'),text);
    for (const action of [runtime.removeRuntime,runtime.checkRuntime]) {
      assert.throws(()=>action('codex'),error=>error.message.includes('安装记录已损坏') && error.message.includes(dir));
    }
  }
  fs.writeFileSync(path.join(dir,'receipt.json'),JSON.stringify({component:'someone-else',hashes:{}}));
  assert.throws(()=>runtime.removeRuntime('codex'),/已被其他程序使用/);
  assert.ok(fs.existsSync(path.join(dir,'JimiWidget')));
});

test('Homebrew Node is registered by its stable link so brew upgrade keeps the hosts working',()=>{
  const cellar='/opt/homebrew/Cellar/node/23.4.0/bin/node';
  const links={[cellar]:cellar,'/opt/homebrew/opt/node/bin/node':cellar,'/opt/homebrew/bin/node':cellar};
  const real=file=>{ if (!(file in links)) throw Object.assign(new Error('missing'),{code:'ENOENT'}); return links[file]; };
  assert.equal(runtime.stableNodePath(cellar,'darwin',real),'/opt/homebrew/opt/node/bin/node');
  const versioned='/usr/local/Cellar/node@22/22.13.1/bin/node';
  assert.equal(runtime.stableNodePath(versioned,'darwin',file=>{
    if (file===versioned||file==='/usr/local/opt/node@22/bin/node') return versioned;
    throw new Error('missing');
  }),'/usr/local/opt/node@22/bin/node');
  // A link pointing at another version, a missing link, or a non-Homebrew Node keeps the real path.
  assert.equal(runtime.stableNodePath(cellar,'darwin',file=>file===cellar?cellar:'/opt/homebrew/Cellar/node/24.0.0/bin/node'),cellar);
  assert.equal(runtime.stableNodePath(cellar,'darwin',file=>{ if (file===cellar) return cellar; throw new Error('missing'); }),cellar);
  assert.equal(runtime.stableNodePath('/Users/a/.nvm/versions/node/v22.13.0/bin/node','darwin',real),'/Users/a/.nvm/versions/node/v22.13.0/bin/node');
  assert.equal(runtime.stableNodePath('C:\Program Files\nodejs\node.exe','win32',real),'C:\Program Files\nodejs\node.exe');
});
