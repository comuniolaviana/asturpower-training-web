export const R2_ROUTE='/internal/activity-r2';
const encoder=new TextEncoder();
const hex=bytes=>Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
async function key(secret,usage){return crypto.subtle.importKey('raw',encoder.encode(secret),{name:'HMAC',hash:'SHA-256'},false,[usage]);}
export async function signR2Request(payload,secret){
 if(typeof secret!=='string'||secret.length<16)throw Error('r2_auth_unavailable');
 const raw=JSON.stringify({...payload,sentAt:Math.floor(Date.now()/1000),audience:'activity-r2-v1'});
 const signature=hex(await crypto.subtle.sign('HMAC',await key(secret,'sign'),encoder.encode(raw)));
 return {'x-ap-r2-request':raw,'x-ap-r2-signature':signature};
}
export async function verifyR2Request(raw,signature,secret){
 try{
  if(typeof secret!=='string'||secret.length<16||!/^[a-f0-9]{64}$/.test(signature)||raw.length>1024)return null;
  if(!await crypto.subtle.verify('HMAC',await key(secret,'verify'),Uint8Array.from(signature.match(/../g),v=>parseInt(v,16)),encoder.encode(raw)))return null;
  const p=JSON.parse(raw);
  if(p.audience!=='activity-r2-v1'||!Number.isSafeInteger(p.sentAt)||Math.abs(Date.now()/1000-p.sentAt)>60||!['read','write'].includes(p.operation))return null;
  return p;
 }catch{return null;}
}
export async function createServerR2Client(db,fetcher=fetch){
 const config=await db.rpc('server_push_config');if(config.error||!config.data?.hook_secret)throw Error('r2_auth_unavailable');
 const secret=config.data.hook_secret;
 const call=async(operation,ref,size,body)=>{
  const headers=await signR2Request({operation,ref,size},secret);
  const response=await fetcher('https://asturpower-garmin-dev.asturpower-training.workers.dev'+R2_ROUTE,{method:'POST',headers:{...headers,'Content-Type':'application/octet-stream'},body:body||undefined,signal:AbortSignal.timeout(15000)});
  if(!response.ok)throw Error('r2_storage_unavailable');
  return response;
 };
 return {async read(ref,size){return new Uint8Array(await (await call('read',ref,size)).arrayBuffer());},
 async write(ref,bytes){await call('write',ref,bytes.length,bytes);}};
}
export async function readUserR2(client,ref,{signal}={}){
 const result=await client.auth.getSession();
 const token=result.data?.session?.access_token;
 if(result.error||!token)throw Error('Sesión no disponible.');
 const response=await fetch(R2_ROUTE,{method:'POST',headers:{'Authorization':'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({ref}),signal,cache:'no-store'});
 if(!response.ok)throw Error('No se pudo recuperar el archivo autorizado.');
 return response.blob();
}

export async function writeUserR2(client,ref,bytes,{signal}={}){
 const result=await client.auth.getSession(),token=result.data?.session?.access_token;
 if(result.error||!token)throw Error('Sesión no disponible.');
 const response=await fetch(R2_ROUTE,{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/octet-stream','x-ap-r2-upload':JSON.stringify(ref)},body:bytes,signal,cache:'no-store'});
 if(!response.ok)throw Error('No se pudo guardar el fragmento en R2. Conserva el original y reanuda la importación.');
}
