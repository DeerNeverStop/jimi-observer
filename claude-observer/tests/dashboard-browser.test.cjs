'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {setTimeout:pause} = require('node:timers/promises');
const {browser,launch} = require('../../tests/chromium.cjs');
const {ClaudeObserverHttpServer} = require('../server/http_server.cjs');

test('Claude MCP App honors the host theme and ignores old replies after a tab switch or teardown',
  {skip:!browser,timeout:30000},async t=>{
    const {call,evaluate,until} = await launch(t);
    await call('Emulation.setDeviceMetricsOverride',{width:352,height:462,deviceScaleFactor:1,mobile:false});
    const html=fs.readFileSync(path.join(__dirname,'../server/mcp_app.html'),'utf8')
      .replace('__LOGO_DATA_URI__','data:image/png;base64,'+fs.readFileSync(path.join(__dirname,'../assets/logo.png')).toString('base64'));
    await evaluate(`document.body.style.margin='0';window.calls=[];window.receipt=false;
      window.addEventListener('message',event=>{
        const m=event.data;
        if(m.method==='ui/initialize') event.source.postMessage({jsonrpc:'2.0',id:m.id,result:{hostContext:{theme:'dark'}}},'*');
        if(m.method==='ui/notifications/initialized') event.source.postMessage({jsonrpc:'2.0',method:'ui/notifications/tool-result',
          params:{structuredContent:{view:'status',totalConversations:5,today:{totalTokens:1240110,rounds:49,cacheHitPct:92},
          activeConv:{title:'核对会话历史',projectName:'基米观察台',modelShort:'Sonnet',contextPct:38,contextTokens:76000,maxContextTokens:200000,cacheHitPct:92},
          quota:{available:true,fiveHourRemainingPct:0,weeklyRemainingPct:63}}}},'*');
        if(m.method==='tools/call')calls.push(m);
        if(m.id===700 && m.result)receipt=true;
      });
      const app = document.createElement('iframe');app.style.cssText='border:0;width:100vw;height:100vh';
      app.srcdoc=${JSON.stringify(html)};document.body.append(app);`);
    const ui=expr=>evaluate("(()=>{const d=frames[0].document;"+expr+"})()");
    await until(()=>ui("return d.querySelector('.stat-v')?.textContent==='0%';"),'zero and missing values remain distinct');
    assert.equal(await ui('return d.documentElement.dataset.theme;'),'dark');
    assert.ok(await ui('return d.documentElement.scrollWidth<=352;'));
    if (process.env.JIMI_UI_EVIDENCE) {
      const png=await call('Page.captureScreenshot',{format:'png'});
      fs.writeFileSync(path.join(process.env.JIMI_UI_EVIDENCE,'claude-mcp.png'),Buffer.from(png.data,'base64'));
    }
    await ui("d.querySelector('[data-view=daily]').click();d.querySelector('[data-view=handoff]').click();");
    await until(()=>evaluate('calls.length===2'),'both requests');
    const reply=(index,content)=>evaluate("frames[0].postMessage({jsonrpc:'2.0',id:calls["+index+"].id,result:{structuredContent:"+JSON.stringify(content)+"}},'*')");
    await reply(1,{view:'handoff',projectName:'样例',markdown:'保留这份交接'});
    await reply(0,{view:'daily',days:[]});
    await until(()=>ui("return d.querySelector('pre')?.textContent==='保留这份交接';"),'latest result');
    await ui("d.querySelector('[data-view=breakdown]').click();");
    await until(()=>evaluate('calls.length===3'),'request before teardown');
    await evaluate("frames[0].postMessage({jsonrpc:'2.0',method:'ui/resource-teardown',id:700},'*')");
    await until(()=>evaluate('receipt'),'teardown acknowledged');
    await reply(2,{view:'status'});
    await pause(50);
    assert.equal(await ui("return d.querySelectorAll('.stat').length;"),0);
  });

function conversation(id,projectName,title,modelShort,contextPct,totalTokens) {
  return {id,projectName,title,modelShort,modelLabel:'Claude '+modelShort,contextPct,totalTokens,
    contextTokens:contextPct*2000,maxContextTokens:200000,cacheHitPct:92,rounds:11,steps:36};
}
test('dashboard uses only the visible API, respects the selected conversation, clears stale usage and fits narrow windows',
  {skip:!browser,timeout:30000},async t=>{
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),'jimi-dashboard-'));
    const srv = new ClaudeObserverHttpServer({port:0,publishEndpoint:false,
      engineOptions:{desktopDataDirs:[dir],claudeCodeDir:dir,stateDir:dir}});
    const {port} = await srv.start();
    t.after(async()=>{
      const closing = srv.stop(); srv.server.closeAllConnections(); await closing;
      fs.rmSync(dir,{recursive:true,force:true});
    });
    const conversations = [
      conversation('a','基米观察台','优化切换会话时的加载速度','Sonnet',38,187650),
      conversation('b','松林小镇','整理城镇管理页面的交互细节','Opus',54,354812),
      conversation('c','课程规划','核对春季学期的课程安排','Sonnet',19,93281),
      conversation('d','动画预览','检查角色边缘与透明度','Haiku',81,462883),
      conversation('e','导航菜单','优化搜索结果的键盘操作','Sonnet',47,123490)
    ];
    conversations[1].waitState = {label:'等待用户确认'};
    const calls = [];
    let missing = false;
    srv.engine.getStatus=()=>{
      calls.push('status');
      return {ok:true,version:missing?2:1,totalConversations:5,conversations,waitingAlerts:[],
        activeConv:missing?null:conversations[0],
        today:{totalTokens:1240320,cacheHitPct:89,conversations:5,rounds:49,topModel:'Sonnet'},
        quota:missing?{available:false}:{available:true,fiveHourRemainingPct:63,weeklyRemainingPct:18,
          fiveHourResetEstMs:Date.now()+5500000,weeklyResetEstMs:Date.now()+395000000}};
    };
    srv.engine.getContextBreakdown=id=>{
      calls.push('breakdown:'+id);
      return {ok:true,conversation:conversations.find(c=>c.id===id),
        categories:['用户输入','Claude 回复','思考过程','工具调用参数','工具返回结果'].map((label,i)=>{
          const pct=[12,27,9,7,45][i];return {label,pct,estTokens:760*pct};
        }),topTools:[{name:'Read',count:12},{name:'Edit',count:8},{name:'Grep',count:6}]};
    };
    srv.engine.getDailyTokens=()=>{
      calls.push('daily');
      return {ok:true,streakDays:6,allTime:{totalTokens:48190000,cacheHitPct:91},
        days:Array.from({length:126},(_,i)=>{
          const day=new Date(Date.UTC(2026,7,12+i));
          const x=(i*397+17)%97;
          return {date:day.toISOString().slice(0,10),weekday:'周'+'日一二三四五六'[day.getUTCDay()],
            totalTokens:i%7===4 ? 0 : x*x*95,cacheHitPct:92,rounds:22,steps:42,topModel:'Sonnet'};
        })};
    };
    srv.engine.buildHandoffSummary=id=>{
      calls.push('handoff:'+id);
      return {ok:true,projectName:id,markdown:'# 会话 '+id};
    };
    const {call,evaluate,until}=await launch(t);
    const capture=async name=>{
      if(!process.env.JIMI_UI_EVIDENCE)return;
      await pause(240);
      const png=await call('Page.captureScreenshot',{format:'png'});
      fs.writeFileSync(path.join(process.env.JIMI_UI_EVIDENCE,name+'.png'),Buffer.from(png.data,'base64'));
    };
    const resize=async(width,height=840)=>call('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
    const ui=expression=>evaluate("(()=>{const $=id=>document.getElementById(id);"+expression+"})()");
    const click=selector=>evaluate("document.querySelector("+JSON.stringify(selector)+").click()");
    const ready=code=>until(()=>ui("return "+code+";"),code);
    await call('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:'light'}]});
    await resize(1150,850);
    await call('Page.navigate',{url:'http://127.0.0.1:'+port+'/ui.html'});
    await ready("$('bdTitle')?.textContent.includes('加载速度')");
    await ready("$('bdBody')?.textContent.includes('工具')");
    assert.deepEqual(calls,['status','breakdown:a']);
    assert.equal(await ui("return $('fhVal').textContent;"),'63%');
    await capture('claude-overview');
    for (const width of [780,470,320,390]) {
      await resize(width);
      assert.ok(await evaluate('document.documentElement.scrollWidth <= innerWidth'), 'overflow at '+width);
    }
    await call('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:'dark'}]});
    await capture('claude-mobile');
    await resize(1000,760);
    await ui("const s=$('search'); s.value='课程'; s.dispatchEvent(new Event('input'));");
    assert.equal(await evaluate("document.querySelectorAll('.conv-item').length"),1);
    await ui("const s=$('search'); s.value=''; s.dispatchEvent(new Event('input'));");
    // Simulate a slow old response which ignores abort while switching projects.
    await evaluate("const real=window.fetch;window.fetch=async(url,opts)=>{const r=await real(url,{headers:opts.headers});if(url.endsWith('convId=b'))await new Promise(resolve=>setTimeout(resolve,200));return r;};");
    await click('[data-id=b]');await click('[data-id=c]');
    await ready("$('bdTitle').textContent.includes('课程')");
    await pause(260);
    assert.match(await ui("return $('bdTitle').textContent;"),/课程/);
    await click('#openHandoff');
    await ready("!$('btnCopyHandoff').disabled");
    assert.equal(await ui("return $('handoffText').textContent;"),'# 会话 c');
    await click('[data-tab=heatmap]');
    await ready("$('hmGrid').querySelectorAll('button').length===126");
    await ui("const cells=$('hmGrid').querySelectorAll('button'); cells[125].focus(); cells[125].dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft',bubbles:true}));");
    assert.equal(await ui("return document.activeElement===$('hmGrid').querySelectorAll('button')[118];"),true);
    await capture('claude-heatmap');
    await click('[data-days="7"]');
    assert.equal(await ui("return $('dailyTableBody').children.length;"),7);
    const checkpoint = calls.length;
    await click('#btnRefresh');
    await until(()=>calls.length>checkpoint,'daily refresh');
    assert.deepEqual(calls.slice(checkpoint),['daily']);
    await resize(320);
    assert.ok(await evaluate('document.documentElement.scrollWidth <= innerWidth'));
    await click('[data-tab=overview]');
    await ready("$('bdBody').textContent.includes('工具调用')");
    await click('#follow');
    await ready("$('bdTitle').textContent.includes('加载速度')");
    missing=true;
    await click('#btnRefresh');
    await ready("$('ctxVal').textContent==='—'");
    for (const prefix of ['fh','wk','ctx']) {
      assert.equal(await ui("return $('"+prefix+"Bar').style.width;"),'0%');
      assert.equal(await ui("return $('"+prefix+"Val').textContent;"),'—');
    }
    await ui("Object.defineProperty(document,'hidden',{configurable:true,value:true});document.dispatchEvent(new Event('visibilitychange'));");
    const count=calls.length;
    await click('#btnRefresh');
    await pause(150);
    assert.equal(calls.length,count);
    await ui("delete document.hidden;document.dispatchEvent(new Event('visibilitychange'));");
    await until(()=>calls.length>count,'visible dashboard refreshed');
  });
