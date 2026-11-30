import test from 'node:test';
import assert from 'node:assert/strict';
import {sha256} from '../app/src/garmin-original-vault.js';
import {activityObjectKey,createActivityObjectStore} from '../cloudflare/activity-r2-store.mjs';
const bytes=new Uint8Array([1,2,3]),sha=await sha256(bytes);
const ref={kind:'series',owner:'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',id:'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',sha};
function fake(){
 const objects=new Map(),calls=[];
 return {objects,calls,async put(key,data,opts){calls.push('put');assert.equal(opts.onlyIf.get('If-None-Match'),'*');assert.equal(opts.storageClass,'Standard');if(objects.has(key))return null;objects.set(key,data.slice());return {size:data.length};},async get(key){calls.push('get');const data=objects.get(key);return data?{size:data.length,arrayBuffer:async()=>data.slice().buffer}:null;}};
}
test('private content-addressed path, checked write and duplicate',async()=>{
 const b=fake(),res=[];const s=createActivityObjectStore(b,{reserve:async x=>{res.push(x.operation);return true;}});
 assert.equal((await s.write(ref,bytes)).alreadyStored,false);
 assert.equal((await s.write(ref,bytes)).alreadyStored,true);
 assert.deepEqual(await s.read(ref,3),bytes);
 assert.deepEqual(res,['write','read','write','read','read']);
});
test('denied reservation makes no storage call',async()=>{
 const b=fake(),s=createActivityObjectStore(b,{reserve:async()=>false});
 await assert.rejects(s.write(ref,bytes),/budget_or_permission/);assert.deepEqual(b.calls,[]);
});
test('invalid input or path never reaches bucket',async()=>{
 const b=fake(),s=createActivityObjectStore(b,{reserve:async()=>true});
 await assert.rejects(s.write({...ref,owner:'../other'},bytes),/invalid_r2_identity/);
 await assert.rejects(s.write(ref,new Uint8Array([9,9,9])),/integrity_failed/);
 assert.deepEqual(b.calls,[]);
});
test('corrupt stored bytes are never returned',async()=>{
 const b=fake(),s=createActivityObjectStore(b,{reserve:async()=>true});
 b.objects.set(activityObjectKey(ref),new Uint8Array([9,9,9]));
 await assert.rejects(s.read(ref,3),/integrity_failed/);
});
