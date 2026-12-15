'use strict';

// Test only. A fresh browser profile and a private pipe keep this independent of the user's browser.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {setTimeout: pause} = require('node:timers/promises');

const browser = [process.env.CHROME_BIN,
  path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft/Edge/Application/msedge.exe'),
  '/usr/bin/chromium','/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(file=>file && fs.existsSync(file));

async function launch(t) {
  const profile=fs.mkdtempSync(path.join(os.tmpdir(),'jimi-panel-browser-'));
  const child=spawn(browser,['--headless=new','--no-first-run','--disable-background-networking',
    '--disable-extensions','--mute-audio','--remote-debugging-pipe','--user-data-dir='+profile,'about:blank'],
    {windowsHide:true,stdio:['ignore','ignore','ignore','pipe','pipe']});
  const exited = once(child,'close');
  let sequence=0, session;
  const pending=new Map();
  let buffer='';
  child.stdio[4].setEncoding('utf8');
  child.stdio[4].on('data',s=>{
    buffer+=s;
    let end;
    while ((end=buffer.indexOf('\0'))>=0) {
      const msg=JSON.parse(buffer.slice(0,end)); buffer=buffer.slice(end+1);
      const promise=pending.get(msg.id);
      if (!promise) continue;
      pending.delete(msg.id);
      if (msg.error) promise.reject(Error(msg.error.message)); else promise.resolve(msg.result);
    }
  });
  const call=(method,params={},sid=session)=>new Promise((resolve,reject)=>{
    const id=++sequence; pending.set(id,{resolve,reject});
    const request={id,method,params};
    if (sid) request.sessionId=sid;
    child.stdio[3].write(JSON.stringify(request)+'\0');
  });
  t.after(async()=>{
    if (child.exitCode===null) { void call('Browser.close',{},null).catch(()=>{}); await Promise.race([exited,pause(3000,undefined,{ref:false})]); }
    if (child.exitCode===null) child.kill();
    await exited;
    // A macOS Chromium helper can still finish a profile write as the parent closes.
    // Retry the traversal, not just the rmdir of a directory that gained a new file.
    for (let attempt=0;;attempt++) {
      try { await fs.promises.rm(profile,{recursive:true,force:true}); break; }
      catch (error) {
        if (!['ENOTEMPTY','EBUSY','EPERM'].includes(error.code) || attempt>=12) throw error;
        await pause(100 + attempt * 75);
      }
    }
  });
  const targets=await call('Target.getTargets');
  const target=targets.targetInfos.find(t=>t.type==='page');
  session=(await call('Target.attachToTarget',{targetId:target.targetId,flatten:true})).sessionId;
  const evaluate=async expression=>{
    const r=await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
    if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  const until=async(check,message)=>{
    for(let i=0;i<120;i++){ if(await check())return;await pause(20); } throw Error(message);
  };
  return {call,evaluate,until};
}
module.exports = {browser,launch};
