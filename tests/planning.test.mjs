
import test from 'node:test';
import assert from 'node:assert/strict';
import {calendarDays,isoDate,calendarStart,mountPlanner,validateWorkout,updatePlannedWorkout,deletePlannedWorkout} from '../app/src/planning.js';
test('noviembre 2026 empieza en domingo y el calendario el lunes',()=>{
  const days=calendarDays(2026,10);
  assert.equal(days[0],null);
  assert.equal(days[6],'2026-11-01');
  assert.equal(days[7],'2026-11-02');
});
test('la fecha del entrenamiento se mantiene local',()=>{
  assert.equal(isoDate(new Date(2026,10,3,23,50)),'2026-11-03');
});
test('valida sesiones de ciclismo y fecha real',()=>{
  const workout={title:'Rodaje Z2',duration_minutes:'90',scheduled_date:'2026-11-09',sport:'cycling',intensity_target:'Z2',coach_notes:'Suave'};
  assert.equal(validateWorkout(workout).duration_minutes,90);
  assert.throws(()=>validateWorkout({...workout,scheduled_date:'2026-02-30'}),/fecha/);
  assert.throws(()=>validateWorkout({...workout,duration_minutes:'0'}),/duración/);
  assert.throws(()=>validateWorkout({...workout,title:''}),/título/);
});

function mockWorkoutClient(rows=[{id:'w1',coach_id:'coach1'}],error=null){
 const calls=[];
 return {
  calls,
  from(table){
   assert.equal(table,'planned_workouts');
   let operation, payload, filters=[];
   const query={
    update(value){operation='update';payload=value;return query;},
    delete(){operation='delete';return query;},
    eq(key,value){filters.push([key,value]);return query;},
    select(){return query;},
    single(){return Promise.resolve({data:rows.filter(row=>filters.every(([key,value])=>row[key]===value))[0]||null,error});},
    then(resolve){resolve({data:rows.filter(row=>filters.every(([key,value])=>row[key]===value)),error});}
   };
   calls.push({get operation(){return operation;},get payload(){return payload;},filters});
   return query;
  }
 };
}
const exampleWorkout={title:'Rodaje Z2',duration_minutes:90,scheduled_date:'2026-11-09',sport:'cycling',intensity_target:'Z2',coach_notes:'Suave'};
test('edición valida campos y limita cambio a id y coach_id',async()=>{
 const client=mockWorkoutClient();
 const saved=await updatePlannedWorkout(client,'coach1','w1',exampleWorkout);
 assert.equal(saved.id,'w1');
 assert.equal(client.calls[0].operation,'update');
 assert.deepEqual(client.calls[0].filters,[['id','w1'],['coach_id','coach1']]);
 assert.equal(client.calls[0].payload.title,'Rodaje Z2');
 assert.equal(Object.hasOwn(client.calls[0].payload,'athlete_id'),false);
});
test('edición devuelve error si no encontró registro autorizado',async()=>{
 const client=mockWorkoutClient();
 await assert.rejects(()=>updatePlannedWorkout(client,'other','w1',exampleWorkout),/No se ha podido/);
});
test('borrado limita cambio a id y coach_id y confirma una fila',async()=>{
 const client=mockWorkoutClient();
 assert.deepEqual(await deletePlannedWorkout(client,'coach1','w1'),{id:'w1',coach_id:'coach1'});
 assert.equal(client.calls[0].operation,'delete');
 assert.deepEqual(client.calls[0].filters,[['id','w1'],['coach_id','coach1']]);
});
test('borrado da error cuando no hay sesión autorizada',async()=>{
 const client=mockWorkoutClient();
 await assert.rejects(()=>deletePlannedWorkout(client,'other','w1'),/No se ha podido/);
});

test('cambio de mes: una preferencia de noviembre no oculta actividades de diciembre',()=>{
 const today=new Date(2026,11,4,12);
 const start=calendarStart({month:'2026-11',day:'2026-11-29'},null,today);
 assert.equal(isoDate(start.month),'2026-12-01');assert.equal(start.day,'2026-12-04');assert.equal(start.explicit,false);
 const historic=calendarStart({month:'2026-11',day:'2026-11-29',visitedOn:'2026-12-04'},null,today);
 assert.equal(historic.day,'2026-11-29');assert.equal(historic.explicit,true);
 assert.equal(calendarStart({},'2026-12-01',today).day,'2026-12-01');
});
test('calendario muestra las cinco actividades de diciembre aun con preferencia antigua y hoy sin entrenar',async()=>{
 const {JSDOM}=await import('jsdom');
 const {savePreference}=await import('../app/src/view-preferences.js');
 const dom=new JSDOM('<main id="root"></main>',{url:'https://example.test'});
 const previous=globalThis.document;globalThis.document=dom.window.document;
 try{
  const owner='athlete1',root=dom.window.document.querySelector('#root');
  savePreference(dom.window,owner,'calendar-athlete',{month:'2026-11',day:'2026-11-29'});
  const dates=['2026-12-01T15:53:56Z','2026-12-01T16:34:44Z','2026-12-03T16:11:50Z','2026-12-03T17:12:35Z','2026-12-03T17:40:47Z'];
  const rows=dates.map((started_at,i)=>({id:'a'+i,athlete_id:owner,started_at,sport:i===4?'walking':'running',title:'Actividad '+i,duration_seconds:600,distance_meters:null,avg_heart_rate:null,avg_power_watts:null}));
  const client={from(table){
   let selected=table==='activities'?[...rows]:[];
   const q={select:()=>q,eq:(k,v)=>{selected=selected.filter(r=>r[k]===v);return q;},gte:(k,v)=>{selected=selected.filter(r=>r[k]>=v);return q;},lt:(k,v)=>{selected=selected.filter(r=>r[k]<v);return q;},order:(k,o)=>{selected.sort((a,b)=>(o?.ascending===false?-1:1)*String(a[k]).localeCompare(String(b[k])));return q;},limit:n=>{selected=selected.slice(0,n);return q;},then:resolve=>resolve({data:selected,error:table==='planned_workouts'?{message:'simulated planning error'}:null})};return q;
  }};
  await mountPlanner({root,client,user:{id:owner},role:'athlete',now:()=>new Date(2026,11,4,12)});
  assert.equal(root.querySelector('input[type=month]').value,'2026-12');
  assert.match(root.textContent,/5 actividades realizadas este mes/);
  assert.equal(root.querySelectorAll('[data-month-activity-id]').length,5);
  assert.equal(root.querySelectorAll('[data-activity-id]').length,3);
  assert.match(root.textContent,/No se pudieron cargar las sesiones planificadas/);
  root.querySelector('button[aria-label="2026-12-04: 0 entrenamientos"]').click();
  assert.equal(root.querySelectorAll('[data-month-activity-id]').length,5);
  assert.match(root.textContent,/No hay actividades realizadas en este día/);
  [...root.querySelectorAll('button')].find(b=>b.textContent==='Última actividad').click();
  await new Promise(r=>setTimeout(r,0));
  assert.equal(root.querySelectorAll('[data-activity-id]').length,3);
 }finally{globalThis.document=previous;dom.window.close();}
});
