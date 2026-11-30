import test from 'node:test';
import assert from 'node:assert/strict';
import {Encoder,Profile} from '@garmin/fitsdk';
import {receiveGarminFile} from '../netlify/lib/garmin-file-receiver.mjs';
import {minimizeGarminNotification} from '../netlify/lib/garmin-activity-service.mjs';
import {processApiFile} from '../supabase/functions/_shared/garmin-file-analysis.js';
import {activityR2Store,handleActivityR2} from '../cloudflare/activity-r2-service.mjs';
import {calculateEffortBests} from '../supabase/functions/_shared/effort-records.js';
import {sha256} from '../app/src/garmin-original-vault.js';
import {IDs} from './garmin-fixture.mjs';
const owner=IDs.athlete,activityId='b0000000-0000-4000-8000-000000000001',provider='garmin-fake-test',start=new Date('2026-11-30T09:00:00Z');
test('complete synthetic Garmin FIT -> private R2 -> FIT analysis -> R2 series -> effort records; no legacy storage',async t=>{
 const encoder=new Encoder();
 encoder.onMesg(Profile.MesgNum.FILE_ID,{type:'activity',manufacturer:'development',product:1,timeCreated:start});
 encoder.onMesg(Profile.MesgNum.SESSION,{startTime:start,totalTimerTime:120,totalElapsedTime:120,sport:'cycling',normalizedPower:210,avgPower:200,intensityFactor:.84,trainingStressScore:3});
 encoder.onMesg(Profile.MesgNum.LAP,{startTime:start,totalTimerTime:120,avgHeartRate:130});
 for(let i=0;i<120;i++)encoder.onMesg(Profile.MesgNum.RECORD,{timestamp:new Date(+start+i*1000),heartRate:130+i%3,power:200,cadence:85,positionLat:123,positionLong:456});
 const fit=new Uint8Array(encoder.close()),originalSha=await sha256(fit);
 const event=minimizeGarminNotification({activityFiles:[{userId:provider,activityId:12345,fileType:'FIT',callbackURL:'https://apis.garmin.com/wellness-api/rest/activityFile?id=123&token=fictitious',startTimeInSeconds:+start/1000,activityName:'Simulated FIT',activityType:'CYCLING'}]})[0];
 const receivedAt='2026-11-30T09:03:00Z',connection={athlete_id:owner,garmin_user_id:provider,permissions:['ACTIVITY_EXPORT'],connected_at:'2026-11-01T00:00:00Z'};
 const job={id:'job',athlete_id:owner,external_id:'12345',garmin_user_id:provider,received_at:receivedAt,source_format:'FIT',summary:event.summary,storage_backend:'r2',lease_token:'lease'};
 const rows={garmin_connections:connection,garmin_original_archives:null,activities:{id:activityId,started_at:start.toISOString(),sport:'cycling'},athlete_physiology:[],garmin_fit_analysis:null,garmin_activity_series:null,garmin_api_files:job};
 const objects=new Map(),verified=new Set(),reserved=new Map();
 const bucket={async put(key,bytes){if(objects.has(key))return null;objects.set(key,bytes.slice());return {size:bytes.length};},async get(key){const data=objects.get(key);return data?{size:data.length,arrayBuffer:async()=>data.slice().buffer}:null;}};
 const db={rpc:async(name,args)=>{
  if(name==='start_garmin_api_file_r2')return {data:{id:job.id,download:true}};
  if(name==='stage_garmin_api_original_r2'){const m=args.p_manifest;job.archive_id=m.archive_id;rows.garmin_original_archives={...m,status:'uploading',storage_backend:'r2'};return {data:null};}
  if(name==='finish_garmin_api_original'){assert.ok(verified.size>0);rows.garmin_original_archives.status='ready';job.status='stored';return {data:null};}
  if(name==='server_push_config')return {data:{hook_secret:'fictitious-test-signing-secret-12345'}};
  if(name==='reserve_activity_r2'){if(args.p_operation==='write')reserved.set(args.p_key,args.p_bytes);return {data:reserved.has(args.p_key)};}
  if(name==='verify_activity_r2'){assert.equal(reserved.get(args.p_key),args.p_bytes);verified.add(args.p_key);return {data:null};}
  throw Error('Unexpected RPC '+name);
 },from(table){
  let payload,op;const q={select:()=>q,eq:()=>q,order:()=>q,limit:()=>q,single:()=>q,maybeSingle:()=>q,insert:v=>{payload=v;op='insert';return q;},upsert:v=>{payload=v;op='upsert';return q;},update:v=>{payload=v;op='update';return q;},then(resolve){if(op){rows[table]={...rows[table],...payload};return resolve({data:null});}return resolve({data:rows[table]});}};return q;
 },storage:{from(){throw Error('Unexpected legacy storage access');}}};
 const env={ACTIVITIES_BUCKET:bucket,SUPABASE_SECRET_KEY:'synthetic-secret',SUPABASE_PUBLISHABLE_KEY:'synthetic-publishable',SUPABASE_URL:'https://example.invalid'};
 let providerCalls=0;
 const saved=await receiveGarminFile({db,event,connection,receivedAt,accessToken:'synthetic-oauth-token',r2:activityR2Store(db,bucket),fetcher:async()=>{providerCalls++;return new Response(fit);}});
 assert.equal(saved.status,'stored');assert.equal(providerCalls,1);
 assert.equal(await sha256([...objects.values()][0]),originalSha);
 t.mock.method(globalThis,'fetch',async(url,options)=>handleActivityR2(new Request(url,options),env,{clientFactory:()=>db}));
 const result=await processApiFile(db,job);
 assert.equal(result.records,120);assert.equal(result.laps,1);assert.equal(rows.garmin_api_files.status,'ready');assert.equal(rows.garmin_activity_series.storage_backend,'r2');assert.equal(rows.garmin_activity_series.status,'ready');assert.equal(rows.garmin_fit_analysis.device_tss,3);
 const seriesRef={kind:'series',owner,id:activityId,sha:rows.garmin_activity_series.sha256};
 const compressed=await activityR2Store(db,bucket).read(seriesRef,rows.garmin_activity_series.byte_size);
 const series=JSON.parse(await new Response(new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip'))).text());
 assert.equal(series.rows.length,120);assert.equal(series.laps.length,1);
 for(const field of ['timestamp','power','heartRate','cadence'])assert.ok(series.fields.includes(field),field);
 for(const row of series.rows){assert.equal(row[series.fields.indexOf('power')],200);assert.equal(row[series.fields.indexOf('cadence')],85);}
 assert.equal(series.rows[0][series.fields.indexOf('heartRate')],130);
 assert.doesNotMatch(JSON.stringify(series),/positionLat|positionLong/);assert.equal(series.hasGpsSamples,true);
 const bests=calculateEffortBests(series);assert.equal(bests.bests.find(b=>b.metric==='power'&&b.seconds===60).mean,200);
 assert.equal(verified.size,2);assert.equal(objects.size,2);
});
