'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {spawn, execFileSync} = require('node:child_process');
const {createInterface} = require('node:readline');
const {setTimeout: delay} = require('node:timers/promises');

const binary = path.resolve(process.argv[2] || path.join(__dirname, 'bin', 'JimiWidget'));
const bundleId = 'org.jimi-observer.tests.windowfixture-' + crypto.randomUUID();
const widgetSize = 116;

async function until(description, read, timeout = 10000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await delay(90);
  }
  throw Error('Timed out waiting for ' + description);
}
function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file,'utf8')); }
  catch (err) { if (err.code === 'ENOENT') return null; throw err; }
}
function near(a,b) { return Math.abs(a-b) <= 2; }

async function main() {
  if (process.platform !== 'darwin') throw Error('A macOS GUI session is required.');
  fs.accessSync(binary, fs.constants.X_OK);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(),'jimi-live-window-'));
  const app = path.join(temp,'JimiWindowFixture.app');
  const contents = path.join(app,'Contents');
  const control = path.join(temp,'control');
  fs.mkdirSync(path.join(contents,'MacOS'),{recursive:true});
  fs.mkdirSync(control);
  const readyFile = path.join(control,'ready.json');
  const requestFile = path.join(control,'request.json');
  const responseFile = path.join(control,'response.json');
  let id=0, widget, widgetFailure, widgetReady=false, currentWindow=null, fixture, lastState, widgetExit;
  async function request(op,index=0) {
    const seq=++id;
    fs.writeFileSync(requestFile+'.tmp',JSON.stringify({op,id:seq,index,widgetPID:widget?.pid}));
    fs.renameSync(requestFile+'.tmp',requestFile);
    return until('fixture '+op+' response', () => {
      const value=readJson(responseFile);
      return value?.id === seq && value;
    },4000);
  }
  function healthy() { if (widgetFailure) throw widgetFailure; }

  async function dock(index) {
    return until('visible widget at window '+(index+1), async () => {
      healthy();
      lastState=await request('snapshot');
      const target=lastState.ids[index];
      const host=lastState.hosts.find(h=>h.id === target);
      if (!lastState.foreground || currentWindow !== target || !host) return false;
      const pet=lastState.panels.find(p=>near(p.w,widgetSize) && near(p.h,widgetSize));
      // Quartz global bounds are top-left based. The avatar's right and bottom edges
      // must independently match the actual host window.
      return pet && near(pet.x+pet.w,host.x+host.w) && near(pet.y+pet.h,host.y+host.h) && {host,pet};
    });
  }
  try {
    fs.writeFileSync(path.join(contents,'Info.plist'),`<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${bundleId}</string>
<key>CFBundleExecutable</key><string>WindowFixture</string>
<key>CFBundleName</key><string>JimiWindowFixture</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>NSPrincipalClass</key><string>NSApplication</string>
</dict></plist>`);
    execFileSync('/usr/bin/xcrun',['swiftc','-swift-version','5',path.join(__dirname,'WindowFixture.swift'),
      '-o',path.join(contents,'MacOS','WindowFixture')],{stdio:'inherit',timeout:90000});
    execFileSync('/usr/bin/codesign',['--force','--sign','-',app],{stdio:'inherit',timeout:30000});

    widget=spawn(binary,['--host','claude'],{stdio:['pipe','pipe','inherit']});
    widget.stdin.on('error',()=>{});
    widgetExit=new Promise(resolve=>{
      widget.once('error',err=>{widgetFailure=err;resolve();});
      widget.once('exit',(code,signal)=>{widgetFailure=Error('widget exited '+(signal || code));resolve();});
    });
    createInterface({input:widget.stdout}).on('line',line=>{
      let msg;
      try { msg=JSON.parse(line); } catch {return;}
      if (msg.type==='ready') widgetReady=true;
      if (msg.type==='visibility') currentWindow=msg.visible ? msg.windowId : null;
    });
    await until('widget ready',()=>{healthy();return widgetReady;});
    widget.stdin.write(JSON.stringify({type:'configure',bundleIds:[bundleId],size:widgetSize,
      frames:{idle:path.resolve(__dirname,'../claude-observer/assets/frames/idle.png')},soundEnabled:false})+'\n');
    execFileSync('/usr/bin/open',['-n',app,'--args',control],{timeout:15000});
    fixture=await until('Launch Services fixture startup',()=>readJson(readyFile));
    assert.equal(fixture.bundleId,bundleId);
    assert.ok(fixture.ids[0]>0 && fixture.ids[1]>0 && fixture.ids[0]!==fixture.ids[1]);
    await request('front',0);
    await dock(0);
    await request('front',1);
    const firstPosition=await dock(1);
    await request('move',1);
    const nextPosition=await until('same window moved and widget redocked',async()=>{
      const value=await dock(1);
      return Math.hypot(value.host.x-firstPosition.host.x,value.host.y-firstPosition.host.y)>20 && value;
    });
    assert.ok(Math.hypot(nextPosition.pet.x-firstPosition.pet.x,nextPosition.pet.y-firstPosition.pet.y)>20);
    await request('minimize',1);
    await dock(0);
    assert.ok(lastState.minimized[1]);
    await request('minimize',0);
    await until('widget disappears when all fixture windows are minimized',async()=>{
      healthy(); lastState=await request('snapshot');
      return lastState.minimized.every(Boolean) && !lastState.hosts.length && currentWindow===null &&
        !lastState.panels.some(p=>near(p.w,widgetSize) && near(p.h,widgetSize));
    });
    await request('front',1);
    await dock(1);
    console.log('OK real WindowServer enumeration and panel bounds: first window, second window, move, minimize, hide and restore');
  } catch (err) {
    if (lastState) console.error('Fixture windows and widget panels:',JSON.stringify(lastState),'selected:',currentWindow);
    throw err;
  } finally {
    if (widget && !widgetFailure) {
      widget.stdin.end('{"type":"quit"}\n');
      await Promise.race([widgetExit,delay(1500)]);
      if (widget.exitCode===null && widget.signalCode===null) widget.kill();
    }
    if (fixture || fs.existsSync(readyFile)) await request('quit').catch(()=>{});
    fs.rmSync(temp,{recursive:true,force:true});
  }
}
main().catch(err=>{console.error(err);process.exitCode=1;});
