import test from 'node:test';
import assert from 'node:assert/strict';
import {handleActivityR2} from '../cloudflare/activity-r2-service.mjs';
import {sha256,uploadOriginal,downloadOriginal} from '../app/src/garmin-original-vault.js';
import {openPrivateGarminArchive} from '../app/src/garmin-history-import.js';
import {activityReceipt} from '../app/src/activity-detail.js';
const owner='a0000000-0000-4000-8000-000000000001',other='a0000000-0000-4000-8000-000000000002';
test('manual R2 upload and bounded archive reads use owner session and verify all bytes',async t=>{
 const objects=new Map(),reservations=new Map();let row=null,actor=owner;
 const bucket={async put(key,bytes){if(objects.has(key))return null;objects.set(key,bytes.slice());return {size:bytes.length};},async get(key){const bytes=objects.get(key);return bytes?{size:bytes.length,arrayBuffer:async()=>bytes.slice().buffer}:null;}};
 const server={rpc:async(name,p)=>{if(name==='reserve_activity_r2')return {data:reservations.has(p.p_key)};if(name==='verify_activity_r2'){assert.ok(reservations.has(p.p_key));return {data:null};}throw Error(name);}};
 const client={auth:{getUser:async()=>({data:{user:{id:actor}}}),getSession:async()=>({data:{session:{access_token:'fictitious-user'}}})},rpc:async(name,p)=>{
  if(name==='reserve_garmin_original'){row={owner_id:owner,archive_id:p.p_archive_id,filename:p.p_filename,byte_size:p.p_byte_size,chunks:p.p_chunks,status:'uploading',storage_backend:'r2'};for(const [i,c] of row.chunks.entries())reservations.set('originals/'+owner+'/'+row.archive_id+'/'+String(i).padStart(6,'0')+'-'+c.sha256+'.bin',c.size);return {data:row};}
  assert.equal(name,'complete_garmin_original');assert.equal(objects.size,row.chunks.length);row.status='ready';return {data:row};
 },from(){const q={select:()=>q,eq:()=>q,single:async()=>({data:actor===owner?row:null}),maybeSingle:async()=>({data:actor===owner?row:null})};return q;},storage:{from(){throw Error('Legacy bucket must not be used');}}};
 const env={ACTIVITIES_BUCKET:bucket,ASTURPOWER_R2_ENABLED:'true',SUPABASE_SECRET_KEY:'server',SUPABASE_PUBLISHABLE_KEY:'public',SUPABASE_URL:'https://example.invalid'};
 const factory=(_url,key)=>key==='server'?server:client;
 t.mock.method(globalThis,'fetch',async(path,init)=>handleActivityR2(new Request('https://example.invalid'+path,init),env,{clientFactory:factory}));
 const bytes=new Uint8Array([4,5,6,7]);const file=new Blob([bytes]);Object.defineProperty(file,'name',{value:'history.zip'});
 const saved=await uploadOriginal(client,owner,file);
 const result=await downloadOriginal(client,owner,saved.archive_id);assert.deepEqual(new Uint8Array(await result.blob.arrayBuffer()),bytes);
 const {blob}=await openPrivateGarminArchive(client,owner,saved.archive_id);assert.deepEqual(new Uint8Array(await blob.slice(1,3).arrayBuffer()),bytes.slice(1,3));
 const ref={kind:'original',owner,id:saved.archive_id,index:0,sha:await sha256(bytes)};
 actor=other;
 const denied=await handleActivityR2(new Request('https://example.invalid/internal/activity-r2',{method:'POST',headers:{Authorization:'Bearer fictitious-user','x-ap-r2-upload':JSON.stringify(ref)},body:bytes}),env,{clientFactory:factory});
 assert.equal(denied.status,403);assert.equal(objects.size,1);
 actor=owner;const bad=await handleActivityR2(new Request('https://example.invalid/internal/activity-r2',{method:'POST',headers:{Authorization:'Bearer fictitious-user','x-ap-r2-upload':JSON.stringify(ref)},body:new Uint8Array([1,2,3,4])}),env,{clientFactory:factory});assert.equal(bad.status,503);assert.equal(objects.size,1);
});
test('receipt does not call summary-only or corrupt curves complete',()=>{
 const common={source:'garmin_api',own:true,startedAt:'2026-01-01',now:Date.parse('2026-01-02')};
 assert.equal(activityReceipt(common).label,'Solo resumen recibido');
 assert.equal(activityReceipt({...common,job:{status:'uncertain'}}).label,'Requiere recuperación');
 assert.equal(activityReceipt({...common,job:{status:'ready'}}).label,'Detalle pendiente de revisión');
 assert.equal(activityReceipt({...common,seriesError:true}).label,'Detalle no disponible');
 assert.equal(activityReceipt({...common,series:{rows:[]}}).label,'Detalle sin muestras');
 assert.equal(activityReceipt({...common,series:{rows:[[1]],warningCount:1}}).label,'Detalle con avisos');
 assert.equal(activityReceipt({...common,series:{rows:[[1]]}}).label,'Series verificadas');
});
