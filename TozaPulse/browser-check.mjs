import {spawn} from 'node:child_process';
import {mkdtempSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {createApp} from './server.mjs';

const browserRoot=mkdtempSync(join(tmpdir(),'tp-browser-'));
const upload=join(browserRoot,'fixture.png');
writeFileSync(upload,Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jG2QAAAAASUVORK5CYII=','base64'));
const password='browser-test-password';
const app=createApp({password,visionKey:'fixture',visionFetch:async()=>Response.json({
  candidates:[{finishReason:'STOP',content:{parts:[{text:'{"type":"household","size":"medium"}'}]}}]
})});
app.listen(0,'127.0.0.1');
await once(app,'listening');
const base='http://127.0.0.1:'+app.address().port;
const chrome=spawn('C:/Program Files/Google/Chrome/Application/chrome.exe',['--headless','--disable-gpu','--no-sandbox','--remote-debugging-port=9229','--user-data-dir='+browserRoot,'about:blank'],{windowsHide:true,stdio:'ignore'});
let socket;
try{
  let target;
  for(let i=0;i<40&&!target;i++){
    try{target=(await (await fetch('http://127.0.0.1:9229/json/list')).json()).find(x=>x.type==='page');}catch{await delay(250);}
  }
  assert(target,'Chrome debugging target');
  socket=new WebSocket(target.webSocketDebuggerUrl);
  await once(socket,'open');
  let seq=0;
  const pending=new Map();
  const exceptions=[];
  socket.addEventListener('message',event=>{
    const data=JSON.parse(event.data);
    if (data.method==='Runtime.exceptionThrown') exceptions.push(data.params.exceptionDetails);
    if (pending.has(data.id)){const {resolve,reject}=pending.get(data.id);pending.delete(data.id);if(data.error)reject(Error(JSON.stringify(data.error)));else resolve(data.result);}
  });
  const call=(method,params={})=>new Promise((resolve,reject)=>{const id=++seq;pending.set(id,{resolve,reject});socket.send(JSON.stringify({id,method,params}));});
  async function evaluate(expression){
    const result=await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
    if(result.exceptionDetails)throw Error(result.exceptionDetails.exception?.description??result.exceptionDetails.text);
    return result.result.value;
  }
  async function until(expression){
    for(let i=0;i<50;i++){if(await evaluate(expression))return;await delay(150);}
    throw Error('Timed out: '+expression+' / '+await evaluate('document.body?.innerText.slice(-600)'));
  }
  const q=s=>'document.querySelector('+JSON.stringify(s)+')';
  const click=async selector=>{await until(q(selector)+' !== null');await evaluate(q(selector)+'.click()');};
  const fill=(selector,value)=>evaluate(q(selector)+'.value='+JSON.stringify(value));
  const visible=selector=>q(selector)+'?.getClientRects().length > 0';
  async function file(selector){
    const {root}=await call('DOM.getDocument');
    const {nodeId}=await call('DOM.querySelector',{nodeId:root.nodeId,selector});
    assert(nodeId,'Missing file input '+selector);
    await call('DOM.setFileInputFiles',{nodeId,files:[upload]});
  }
  await call('Runtime.enable'); await call('Page.enable'); await call('Page.navigate',{url:base});
  await until(visible('#resident-map canvas'));
  await call('Browser.grantPermissions',{origin:base,permissions:['geolocation']});
  await call('Emulation.setGeolocationOverride',{latitude:40.495,longitude:68.775,accuracy:12});
  await click('#locate'); await until(visible('#confirm-gps')); await click('#confirm-gps');
  await until(q('#coordinates')+'.textContent.includes("tasdiqlandi")');
  await click('#clear-point');
  await call('Emulation.setGeolocationOverride',{latitude:40.5,longitude:68.8,accuracy:500});
  await click('#locate'); await until(q('#coordinates')+'.textContent.includes("aniqligi past")');
  assert.equal(await evaluate(visible('#confirm-gps')),false);
  console.log('GPS confirmation and low-accuracy rejection: OK');
  await file('#photo'); await fill('#address','Guliston, brauzer sinovi');
  await evaluate(q('#resident-map canvas')+'.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true,cancelable:true}))');
  await until(q('#coordinates')+'.textContent.includes("Chiqindi nuqtasi tanlandi")');
  await until(visible('#consent')); await click('#consent');
  await click('#send'); await until(q('#tracking-id')+'.value.length===36');
  const tracking=await evaluate(q('#tracking-id')+'.value');
  console.log('Resident submit + chosen map point: OK');
  await click('#operator-tab'); await until(visible('#login-form'));
  await fill('#password',password); await click('#login-form button'); await until(visible('.report'));
  await evaluate('[...document.querySelectorAll(".report-actions button")].find(b=>b.textContent.includes("Gemini")).click()');
  await until('document.querySelector(".report").textContent.includes("AI taxmini")');
  assert.equal(await evaluate(q('.report form select')+'.value'),'household');
  console.log('Gemini consent and operator review with simulated provider: OK');
  await fill('.report form select','household'); await click('.report form button');
  await until(visible('.report-actions input'));
  await fill('.report-actions input','Brigada sinovi');
  await evaluate('[...document.querySelectorAll(".report-actions button")].find(x=>x.textContent==="Biriktirish").click()');
  await until(visible('a[href^="/#brigada="]'));
  console.log('Operator login, classification and crew assignment: OK');
  await call('Network.enable');
  await call('Network.setBlockedURLs',{urls:['https://router.project-osrm.org/*']});
  await click('.workspace-nav a[href="#routing"]');
  await fill('[data-base]','40.49, 68.78');
  await fill('[data-crew]','Brigada sinovi');
  await evaluate('[...document.querySelectorAll("#logistics button")].find(x=>x.textContent==="Yo‘l marshrutini hisoblash").click()');
  await until('document.querySelector("[data-route]").textContent.includes("Geografik yaqinlik")');
  await until('document.querySelector("[data-route] li").textContent.includes("brauzer sinovi")');
  await fill('[name=day]','2026-11-29');
  for(const [name,value] of Object.entries({stops:1,baseline:10,actual:8,base_time:30,actual_time:24})) await fill('[name='+name+']',String(value));
  await click('[data-pilot] button');
  await until('document.querySelector("[data-history]").textContent.includes("20.0%")');
  await evaluate("(() => {const original=window.fetch;window.fetch=(url,...rest)=>String(url).startsWith('https://router.project-osrm.org/')?Promise.resolve(Response.json({code:'Ok',trips:[{distance:4200,duration:720}],waypoints:[{waypoint_index:0},{waypoint_index:1}]})):original(url,...rest);})()");
  await evaluate('[...document.querySelectorAll("#logistics button")].find(x=>x.textContent==="Yo‘l marshrutini hisoblash").click()');
  await until('document.querySelector("[data-route]").textContent.includes("4.2 km")');
  console.log('Route fallback, route response parsing and saved pilot metrics: OK');
  const url=await evaluate(q('a[href^="/#brigada="]')+'.href');
  await call('Page.navigate',{url:'about:blank'}); await call('Page.navigate',{url});
  await until('document.querySelector("main h1")?.textContent.startsWith("Brigada") && '+visible('main input[type=file]')); await file('main input[type=file]');
  await click('main form button'); await until('document.querySelector("main").innerText.includes("Topshiriq yakunlandi")');
  await call('Page.navigate',{url:base+'/'}); await until(visible('#tracking-id'));
  await fill('#tracking-id',tracking); await click('#tracking-form button');
  await until(q('#tracking-feedback')+'.textContent.includes("Bartaraf etilgan")');
  assert.equal(exceptions.length,0,JSON.stringify(exceptions));
  console.log('Crew proof upload and resident final tracking: OK');
}finally{socket?.close();chrome.kill();app.close();}
