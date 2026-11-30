// Private Worker-only primitives. Do not expose directly to a client.
// Callers must authorize the owner and reserve quota transactionally before each operation.
import {sha256} from '../app/src/garmin-original-vault.js';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HASH=/^[0-9a-f]{64}$/;
export const MAX_R2_CHUNK=4*1024*1024;
export function activityObjectKey({kind,owner,id,sha,index}){
 if(!UUID.test(owner)||!HASH.test(sha))throw Error('invalid_r2_identity');
 if(kind==='original'&&HASH.test(id)&&Number.isInteger(index)&&index>=0&&index<200)
  return 'originals/'+owner+'/'+id+'/'+String(index).padStart(6,'0')+'-'+sha+'.bin';
 if(kind==='series'&&UUID.test(id)&&index===undefined)
  return 'series/'+owner+'/'+id+'/'+sha+'.gz';
 throw Error('invalid_r2_identity');
}
function validate(ref,size){
 const key=activityObjectKey(ref);
 if(!Number.isSafeInteger(size)||size<1||size>MAX_R2_CHUNK)throw Error('invalid_r2_size');
 return key;
}
export function createActivityObjectStore(bucket,{reserve}={}){
 if(!bucket?.get||!bucket?.put||typeof reserve!=='function')throw Error('r2_not_configured');
 const authorize=async(details)=>{
  if(await reserve(details)!==true)throw Error('r2_budget_or_permission_denied');
 };
 const read=async(ref,size)=>{
  const key=validate(ref,size);
  await authorize({operation:'read',key,bytes:0});
  const object=await bucket.get(key);
  if(!object||object.size!==size||typeof object.arrayBuffer!=='function')throw Error('r2_object_missing_or_invalid');
  const bytes=new Uint8Array(await object.arrayBuffer());
  if(bytes.length!==size||await sha256(bytes)!==ref.sha)throw Error('r2_integrity_failed');
  return bytes;
 };
 return {
  read,
  async write(ref,input){
   if(!(input instanceof Uint8Array))throw Error('invalid_r2_bytes');
   const bytes=input.slice(),size=bytes.length,key=validate(ref,size);
   if(await sha256(bytes)!==ref.sha)throw Error('r2_integrity_failed');
   // Reserve before every billable attempt; callers must retain uncertain reservations.
   await authorize({operation:'write',key,bytes:size});
   const object=await bucket.put(key,bytes,{onlyIf:new Headers({'If-None-Match':'*'}),sha256:ref.sha,
    storageClass:'Standard',httpMetadata:{contentType:'application/octet-stream',cacheControl:'no-store'}});
   // Verify existing content on duplicate and new content after storage. No overwrites.
   await read(ref,size);
   return {key,size,alreadyStored:object===null};
  }
 };
}
