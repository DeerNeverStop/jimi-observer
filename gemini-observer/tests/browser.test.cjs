'use strict';

// Run with CHROME_BIN pointing at Chromium, Chrome, or Edge. No npm packages required.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const {once} = require('node:events');
const path = require('node:path');
const {setTimeout: pause} = require('node:timers/promises');
const {buildView,defaults} = require('../server.cjs');

const {browser,launch} = require('../../tests/chromium.cjs');
test('Chromium renders both skins, all poses, centered dialogue, audio, real pointer/keyboard, and a host settings round trip',
  {skip:!browser,timeout:30000},async t => {
    const {call,evaluate,until} = await launch(t);
    // A loopback origin exposes AudioContext's silent sink even on a runner
    // without an output device. The iframe still decodes and plays real samples.
    const host = http.createServer((req,res)=>res.end('<!doctype html><body id="host">'));
    host.listen(0,'127.0.0.1');
    t.after(()=>host.close());
    await once(host,'listening');
    await call('Page.navigate',{url:'http://127.0.0.1:'+host.address().port+'/'});
    await until(()=>evaluate("document.body?.id==='host'"),'host page');
    await call('Emulation.setDeviceMetricsOverride',{width:340,height:410,deviceScaleFactor:1,mobile:false});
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
    await until(()=>evaluate("events.includes('ui/notifications/initialized')"),'host handshake');
    await until(()=>ui("return $('pet')?.querySelector('canvas').getContext('2d').getImageData(0,0,360,360).data.some(n=>n>150);"),'sprite drawn');
    assert.equal(await ui("return $('line').textContent;"),'当当，基米登场~');
    await ui(`w.AudioContext=class extends w.AudioContext {
      constructor(){ super({sinkId:{type:'none'}}); w.ctx=this; }
    };
    const p=w.AudioBufferSourceNode.prototype, original=p.start;
    p.start=function(...args){
      const value=original.apply(this,args);
      if (this.buffer?.length && this.context.state==='running') window.played++;
      return value;
    };`);
    async function pointer(id,hold=30) {
      const [x,y]=await ui("const r=$("+JSON.stringify(id)+").getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2];");
      await call('Input.dispatchMouseEvent',{type:'mousePressed',x,y,button:'left',clickCount:1});
      if (hold==='first sound') {
        try { await until(()=>evaluate('played>0'),'first press playback'); }
        catch (error) { t.diagnostic(await ui("return 'audio state '+w.ctx?.state+', sink '+w.ctx?.sinkId?.type;")); throw error; }
      } else await pause(hold);
      await call('Input.dispatchMouseEvent',{type:'mouseReleased',x,y,button:'left',clickCount:1});
    }
    await pointer('pet','first sound');
    assert.equal(await ui("return $('pet').dataset.pose;"),'xd');
    await until(()=>evaluate('played>=2'),'first release playback');
    await pointer('pet');await pointer('pet');
    assert.equal(await ui("return $('pet').dataset.pose;"),'grin');
    await until(()=>evaluate('played>=3'),'Web Audio source playback');
    await pointer('quota');
    assert.equal(await ui("return $('quotaPanel').hidden;"),false);
    await pointer('settings');
    assert.equal(await ui("return $('quotaPanel').hidden;"),true);
    await ui("w.closedFrames=0; const p=w.ImageBitmap.prototype,close=p.close; p.close=function(){w.closedFrames++;return close.apply(this,arguments);};");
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
    assert.ok(await ui("return w.closedFrames>=12;"),'all but four cached bitmaps must have been released');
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
    const beforeHide = await ui("return w.closedFrames;");
    await evaluate("document.querySelector('iframe').style.display='none'");
    await until(() => ui("return d.documentElement.classList.contains('paused') && w.closedFrames > "+beforeHide+";"), 'release frames while offscreen');
    await until(() => ui("return w.ctx.state==='closed';"),'close audio when hidden');
    await evaluate("document.querySelector('iframe').style.display='block'");
    await until(() => ui("return !d.documentElement.classList.contains('paused');"),'resume when visible');
    if (process.env.JIMI_CAPTURE) {
      await pointer('settings'); await select('preview','revived'); await pointer('settings'); await pause(100);
      const png=await call('Page.captureScreenshot',{format:'png'});
      fs.writeFileSync(process.env.JIMI_CAPTURE,Buffer.from(png.data,'base64'));
    }
  });
