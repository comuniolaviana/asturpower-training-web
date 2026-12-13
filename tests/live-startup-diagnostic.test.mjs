// One-off production startup check, unauthenticated, read-only.
// Do not merge this diagnostic into the regular offline test suite.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
test('diagnóstico real de arranque móvil AsturPower', {timeout:65000}, async()=>{
 const executable=['/usr/bin/google-chrome','/usr/bin/google-chrome-stable','/usr/bin/chromium','/usr/bin/chromium-browser'].find(existsSync);
 assert.ok(executable,'Chrome no disponible en el runner');
 const dir=mkdtempSync(join(tmpdir(),'asturpower-startup-'));
 const chrome=spawn(executable,['--headless=new','--no-sandbox','--disable-dev-shm-usage','--disable-gpu','--remote-debugging-port=0','--user-data-dir='+dir,'about:blank'],{stdio:'ignore'});
 let ws; const pending=new Map(),errors=[],failed=[],responses=[];
 try{
  const file=join(dir,'DevToolsActivePort');
  for(let i=0;i<100&&!existsSync(file);i++)await sleep(100);
  const port=readFileSync(file,'utf8').split('\n')[0];
  const pages=await(await fetch('http://127.0.0.1:'+port+'/json/list')).json();
  ws=new WebSocket(pages.find(x=>x.type==='page').webSocketDebuggerUrl);
  await new Promise((resolve,reject)=>{ws.addEventListener('open',resolve,{once:true});ws.addEventListener('error',reject,{once:true});});
  let id=0;
  ws.addEventListener('message',ev=>{
   const m=JSON.parse(ev.data);
   if(m.id){const p=pending.get(m.id);pending.delete(m.id);if(p)m.error?p.reject(Error(m.error.message)):p.resolve(m.result);return;}
   if(m.method==='Runtime.exceptionThrown'){const d=m.params.exceptionDetails;errors.push((d.exception?.description||d.text).slice(0,800));}
   if(m.method==='Network.loadingFailed')failed.push(m.params.errorText);
   if(m.method==='Network.responseReceived'){const r=m.params.response;responses.push({url:r.url.split('?')[0],status:r.status});}
  });
  const call=(method,params={})=>new Promise((resolve,reject)=>{const i=++id;pending.set(i,{resolve,reject});ws.send(JSON.stringify({id:i,method,params}));});
  await call('Runtime.enable');await call('Network.enable');await call('Page.enable');
  await call('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:2,mobile:true});
  await call('Network.setCacheDisabled',{cacheDisabled:true});
  await call('Page.navigate',{url:'https://asturpower-garmin-dev.asturpower-training.workers.dev/?diagnostico=20261213'});
  let state={};
  for(let i=0;i<40;i++){
   await sleep(1000);
   const v=await call('Runtime.evaluate',{expression:"JSON.stringify({ready:document.readyState,login:!!document.querySelector('#login-form'),text:(document.querySelector('#app')?.innerText||document.body?.innerText||'').slice(0,400),title:document.title})",returnByValue:true});
   try{state=JSON.parse(v.result.value);}catch{}
   if(state.login)break;
  }
  console.log('ASTURPOWER_STARTUP_RESULT '+JSON.stringify({state,errors:errors.slice(0,8),failed:failed.slice(0,10),responses:responses.slice(0,20)}));
  assert.equal(state.login,true,'La web no muestra el formulario de acceso en un navegador limpio');
 }finally{ws?.close();chrome.kill();await sleep(500);try{rmSync(dir,{recursive:true,force:true});}catch{}}
});
