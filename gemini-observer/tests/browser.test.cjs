'use strict';

// Run with CHROME_BIN pointing at Chromium, Chrome, or Edge. No npm packages required.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {setTimeout: pause} = require('node:timers/promises');
const {buildView,defaults} = require('../server.cjs');

const browser = [process.env.CHROME_BIN,
  path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft/Edge/Application/msedge.exe'),
  '/usr/bin/chromium','/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(file=>file && fs.existsSync(file));

test('Chromium renders both skins, all poses, centered dialogue, audio, real pointer/keyboard, and a host settings round trip',
  {skip:!browser,timeout:30000},async t => {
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
      if (child.exitCode===null) { void call('Browser.close',{},null).catch(()=>{}); await Promise.race([exited,pause(3000)]); }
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
    await call('Emulation.setDeviceMetricsOverride',{width:340,height:410,deviceScaleFactor:1,mobile:false});
    const evaluate=async expression=>{
      const r=await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
      if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    };
    // Exercise sandbox-safe local media with network, images, and media URLs all blocked.
    const html=buildView().replace('<title>', '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'"><title>');
    await evaluate(`document.body.style.cssText='margin:0';window.events=[];window.played=0;
      window.addEventListener('message',e=>{
        const m=e.data; if(!m?.method)return; events.push(m.method);
        let result;
        if(m.method==='ui/initialize') result={hostContext:{theme:'light'},protocolVersion:'2026-01-26'};
        if(m.method==='ui/notifications/initialized') e.source.postMessage({jsonrpc:'2.0',method:'ui/notifications/tool-result',params:{structuredContent:{prefs:${JSON.stringify(defaults)}}}},'*');
        if(m.method==='tools/call') { window.lastSave=m.params.arguments; result={content:[],structuredContent:{prefs:{...${JSON.stringify(defaults)},...m.params.arguments}}}; }
        if(result)e.source.postMessage({jsonrpc:'2.0',id:m.id,result},'*');
      });
      const iframe = document.createElement('iframe');iframe.style.cssText='display:block;width:100vw;height:100vh;border:0'; iframe.srcdoc=${JSON.stringify(html)};document.body.appendChild(iframe);`);
    const ui=expr=>evaluate('(()=>{const w=frames[0],d=w.document;const $=id=>d.getElementById(id);'+expr+'})()');
    const until=async(check,message)=>{
      for(let i=0;i<120;i++){ if(await check())return;await pause(20); } throw Error(message);
    };
    await until(()=>evaluate("events.includes('ui/notifications/initialized')"),'host handshake');
    await until(()=>ui("return $('pet')?.querySelector('canvas').getContext('2d').getImageData(0,0,360,360).data.some(n=>n>150);"),'sprite drawn');
    assert.equal(await ui("return $('line').textContent;"),'当当，基米登场~');
    await ui("const p=w.AudioBufferSourceNode.prototype, original=p.start; p.start=function(...args){parent.played++;return original.apply(this,args)};");
    async function pointer(id,hold=30) {
      const [x,y]=await ui("const r=$("+JSON.stringify(id)+").getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2];");
      await call('Input.dispatchMouseEvent',{type:'mousePressed',x,y,button:'left',clickCount:1});
      await pause(hold);
      await call('Input.dispatchMouseEvent',{type:'mouseReleased',x,y,button:'left',clickCount:1});
    }
    await pointer('pet',100);
    assert.equal(await ui("return $('pet').dataset.pose;"),'xd');
    await pointer('pet');await pointer('pet');
    assert.equal(await ui("return $('pet').dataset.pose;"),'grin');
    await until(()=>evaluate('played>=3'),'Web Audio source playback');
    await pointer('quota');
    assert.equal(await ui("return $('quotaPanel').hidden;"),false);
    await pointer('settings');
    assert.equal(await ui("return $('quotaPanel').hidden;"),true);
    const select=(id,v)=>ui("const s=$("+JSON.stringify(id)+");s.value="+JSON.stringify(v)+";s.dispatchEvent(new w.Event('change',{bubbles:true}));");
    for (const skin of ['heterochromia','purple']) {
      await select('skin',skin);
      await until(()=>evaluate('window.lastSave?.skin==='+JSON.stringify(skin)),'preference persisted');
      for (const pose of ['idle','eat','grin','wait','xd','dizzy','dead','revived']) {
        await select('preview',pose);
        assert.equal(await ui("return $('pet').dataset.pose;"),pose);
        const dir=skin==='purple'?'frames':'skins/heterochromia';
        const bytes=fs.readFileSync(path.join(__dirname,'../assets',dir,pose+'.webp')).toString('base64');
        const expected=await evaluate(`(async()=>{const bytes=Uint8Array.from(atob(${JSON.stringify(bytes)}),c=>c.charCodeAt(0));const img=await createImageBitmap(new Blob([bytes],{type:'image/webp'}));const c=document.createElement('canvas');c.width=c.height=360;c.getContext('2d').drawImage(img,0,0,360,360);return c.toDataURL()})()`);
        await until(async()=>await ui("return $('pet').querySelector('canvas').toDataURL();")===expected,'frame pixels '+pose);
      }
    }
    await pointer('settings');
    await until(()=>ui("return $('settingsPanel').hidden;"),'settings collapsed');
    assert.match(await ui("return $('line').textContent;"),/开饭了/);
    const offset=await ui("const a=$('bubble').getBoundingClientRect(),b=$('line').getBoundingClientRect();return [Math.abs(a.x+a.width/2-b.x-b.width/2),Math.abs(a.y+a.height*57/152-b.y-b.height/2)];");
    assert.ok(offset.every(v=>v<1),'dialogue centered on the main ellipse');
    await pointer('bubble');
    assert.equal(await ui("return $('line').textContent;"),'这口不算。鱼呢？');
    await ui("$('pet').focus();");
    await call('Input.dispatchKeyEvent',{type:'keyDown',key:' ',code:'Space',windowsVirtualKeyCode:32});
    await call('Input.dispatchKeyEvent',{type:'keyUp',key:' ',code:'Space',windowsVirtualKeyCode:32});
    assert.equal(await ui("return $('pet').dataset.pose;"),'xd');
    assert.equal(await ui("return $('line').textContent;"),'token 自由喵～');
    if (process.env.JIMI_CAPTURE) {
      await pointer('settings'); await select('preview','revived'); await pointer('settings'); await pause(100);
      const png=await call('Page.captureScreenshot',{format:'png'});
      fs.writeFileSync(process.env.JIMI_CAPTURE,Buffer.from(png.data,'base64'));
    }
  });
