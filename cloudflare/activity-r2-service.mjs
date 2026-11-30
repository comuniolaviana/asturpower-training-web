import {createClient} from '@supabase/supabase-js';
import {createActivityObjectStore,activityObjectKey,MAX_R2_CHUNK} from './activity-r2-store.mjs';
import {verifyR2Request} from '../shared/activity-r2-protocol.mjs';
const checked=r=>{if(r.error)throw Error('r2_database_unavailable');return r.data;};
export function activityR2Store(db,bucket){
 const store=createActivityObjectStore(bucket,{reserve:async({operation,key,bytes})=>checked(await db.rpc('reserve_activity_r2',{p_operation:operation,p_key:key,p_bytes:bytes}))===true});
 return {read:store.read,async write(ref,bytes){const result=await store.write(ref,bytes);checked(await db.rpc('verify_activity_r2',{p_key:result.key,p_bytes:result.size}));return result;}};
}
async function bounded(req,limit){
 const reader=req.body?.getReader();if(!reader)throw Error('invalid_body');
 const chunks=[];let n=0;try{for(;;){const {done,value}=await reader.read();if(done)break;n+=value.length;if(n>limit)throw Error('invalid_body');chunks.push(value);}}finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
 const bytes=new Uint8Array(n);let at=0;for(const c of chunks){bytes.set(c,at);at+=c.length;}return bytes;
}
const reject=(status=403)=>Response.json({error:'activity_storage_unavailable'},{status});
export async function handleActivityR2(request,env,{clientFactory=createClient}={}){
 if(request.method!=='POST')return reject(405);
 if(!env.ACTIVITIES_BUCKET||!env.SUPABASE_SECRET_KEY||!env.SUPABASE_PUBLISHABLE_KEY)return reject(503);
 const options={auth:{persistSession:false,autoRefreshToken:false}};
 const db=clientFactory(env.SUPABASE_URL,env.SUPABASE_SECRET_KEY,options);
 const store=activityR2Store(db,env.ACTIVITIES_BUCKET);
 try{
  const raw=request.headers.get('x-ap-r2-request'),sig=request.headers.get('x-ap-r2-signature');
  let ref,size,operation;
  if(raw||sig){
   if(!raw||raw.length>1024||!sig)return reject();
   const config=checked(await db.rpc('server_push_config'));
   const payload=await verifyR2Request(raw,sig,config?.hook_secret);
   if(!payload)return reject();
   ({ref,size,operation}=payload);
  }else{
   const token=request.headers.get('authorization');
   if(!token||!/^Bearer [A-Za-z0-9._-]+$/.test(token))return reject(401);
   const userDb=clientFactory(env.SUPABASE_URL,env.SUPABASE_PUBLISHABLE_KEY,{...options,global:{headers:{Authorization:token}}});
   const verified=await userDb.auth.getUser(token.slice(7));
   if(verified.error||!verified.data?.user||verified.data.user.is_anonymous)return reject(401);
   const upload=request.headers.get('x-ap-r2-upload');
   if(upload!==null){if(upload.length>1024||env.ASTURPOWER_R2_ENABLED!=='true')return reject();ref=JSON.parse(upload);operation='write';if(verified.data.user.id!==ref.owner)return reject();}
   else{const body=JSON.parse(new TextDecoder().decode(await bounded(request,1024)));ref=body.ref;operation='read';}
   activityObjectKey(ref);
   if(ref.kind==='series'){
    const row=checked(await userDb.from('garmin_activity_series').select('sha256,byte_size,status,storage_backend').eq('athlete_id',ref.owner).eq('activity_id',ref.id).maybeSingle());
    if(!row||(operation==='read'?row.status!=='ready':!['uploading','ready'].includes(row.status))||row.storage_backend!=='r2'||row.sha256!==ref.sha)return reject();
    size=row.byte_size;
   }else{
    if(verified.data.user.id!==ref.owner)return reject();
    const row=checked(await userDb.from('garmin_original_archives').select('chunks,status,storage_backend').eq('owner_id',ref.owner).eq('archive_id',ref.id).maybeSingle());
    const part=row?.chunks?.[ref.index];
    if(!row||(operation==='read'?row.status!=='ready':!['uploading','ready'].includes(row.status))||row.storage_backend!=='r2'||part?.sha256!==ref.sha)return reject();
    size=part.size;
   }
  }
  activityObjectKey(ref);
  if(!Number.isSafeInteger(size)||size<1||size>MAX_R2_CHUNK)return reject(400);
  if(operation==='write'){
   const bytes=await bounded(request,size);
   if(bytes.length!==size)return reject(400);
   await store.write(ref,bytes);return Response.json({stored:true});
  }
  if(operation!=='read')return reject(400);
  const bytes=await store.read(ref,size);
  return new Response(bytes,{headers:{'Content-Type':'application/octet-stream','Cache-Control':'no-store'}});
 }catch{return reject(503);}
}
