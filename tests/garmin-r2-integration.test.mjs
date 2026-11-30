import test from 'node:test';
import assert from 'node:assert/strict';
import {signR2Request,verifyR2Request} from '../shared/activity-r2-protocol.mjs';
import {receiveGarminFile} from '../netlify/lib/garmin-file-receiver.mjs';
import {minimizeGarminNotification} from '../netlify/lib/garmin-activity-service.mjs';
const secret='only-fictitious-test-secret-12345';
test('R2 internal request signature is tied to exact payload and expires',async()=>{
 const p={operation:'read',ref:{kind:'series',owner:'a',id:'b',sha:'c'},size:3};
 const h=await signR2Request(p,secret),raw=h['x-ap-r2-request'],sig=h['x-ap-r2-signature'];
 assert.equal((await verifyR2Request(raw,sig,secret)).operation,'read');
 assert.equal(await verifyR2Request(raw.replace('read','write'),sig,secret),null);
 assert.equal(await verifyR2Request(raw,sig,'a-different-fictitious-key'),null);
 assert.equal(await verifyR2Request(raw,sig.slice(2),secret),null);
});
test('R2 reservation denial does not consume Garmin single-use URL',async()=>{
 const called=[];
 const db={rpc:async name=>{called.push(name);return {error:{message:'api_file_storage_budget_exceeded'}};}};
 const event=minimizeGarminNotification({activityFiles:[{userId:'garmin-fake',activityId:123,fileType:'FIT',callbackURL:'https://apis.garmin.com/wellness-api/rest/activityFile?id=123&token=fictitious',startTimeInSeconds:1700000000}]})[0];
 await assert.rejects(receiveGarminFile({db,event,connection:{athlete_id:'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'},receivedAt:new Date().toISOString(),accessToken:'synthetic-token-only',r2:{},fetcher:async()=>{throw Error('must not download');}}));
 assert.deepEqual(called,['start_garmin_api_file_r2']);
});
