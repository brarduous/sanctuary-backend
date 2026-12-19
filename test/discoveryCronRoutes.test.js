const test=require('node:test');
const assert=require('node:assert/strict');
const express=require('express');
const vm=require('node:vm');
const fs=require('node:fs');
const path=require('node:path');
test('discovery cron and status require the configured secret before invoking any work',async()=>{
 let generated=0,statusReads=0;
 const module={exports:{}};
 const status={healthy:true,exhaustedDates:[]};
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../routes/cron.js'),'utf8'),{module,console,Date,process:{env:{CRON_SECRET:'local-test-cron-secret'}},require:name=>{
  if(name==='express')return express;
  if(name==='../cron/generateGeneralDevotionals')return {};
  if(name==='../cron/generateDiscoveries')return {async generateDiscoveries(){generated++;return {status};},async getDiscoveryCurriculumStatus(){statusReads++;return status;}};
  if(name==='../config/supabase' || name==='../utils/push')return {};
  throw new Error(`Unexpected cron dependency: ${name}`);
 }});
 const app=express();app.use(express.json());app.use('/api/cron',module.exports);
 const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));const base=`http://127.0.0.1:${server.address().port}`;
 try {
  for(const [route,method] of [['/discoveries','GET'],['/discoveries','POST'],['/discoveries/status','GET']])assert.equal((await fetch(base+'/api/cron'+route,{method})).status,401);
  assert.equal(generated,0);assert.equal(statusReads,0);
  assert.equal((await fetch(base+'/api/cron/discoveries',{method:'POST',headers:{Authorization:'Bearer local-test-cron-secret'}})).status,200);
  assert.equal((await fetch(base+'/api/cron/discoveries/status',{headers:{'x-cron-secret':'local-test-cron-secret'}})).status,200);
  assert.equal(generated,1);assert.equal(statusReads,1);
 }finally{await new Promise(resolve=>server.close(resolve));}
});

test('a provisioned disabled curriculum never loads database or model credentials',async()=>{
 const module={exports:{}};
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../cron/generateDiscoveries.js'),'utf8'),{module,console,process:{env:{},argv:[]},require:name=>{
  if(name==='dotenv')return {config(){}};
  if(name==='../utils/discoveryCurriculum')return {configFromEnv:()=>({enabled:false})};
  throw new Error(`Disabled cron must not load ${name}`);
 }});
 const result=await module.exports.generateDiscoveries();
 assert.equal(result.generated,false);assert.equal(result.reason,'disabled');
});

test('Daily Discovery warns only when bounded exhausted dates have a verified public fallback',async()=>{
 const {discoveryRunHealth}=require('../cron/generateDiscoveries');
 const today='2026-12-15',through='2026-12-16',now=new Date(today+'T12:00:00Z');
 const exhaustedDates=[today,through],status={today,missingDates:exhaustedDates,exhaustedDates};
 const payload={enabled:true,items:[1,2,3].map(id=>({id,setPosition:id,publicationDate:today,sourcePublicationDate:'2026-12-01'}))};
 const options={now,through,fetcher:async()=>({ok:true,json:async()=>payload})};
 assert.equal((await discoveryRunHealth(status,options)).status,'warn');
 assert.equal((await discoveryRunHealth(status,{...options,through:today})).status,'fail');
 assert.equal((await discoveryRunHealth({...status,exhaustedDates:[today]},options)).status,'fail');
 payload.items.pop();
 assert.equal((await discoveryRunHealth(status,options)).status,'fail');
});

test('planned deliveries cover only exhausted gaps with three intact released revisions',async()=>{
 const {withScheduledFallbacks}=require('../utils/discoveryDelivery');
 const {discoveryRunHealth}=require('../cron/generateDiscoveries');
 const now=new Date('2026-12-18T12:00:00Z'),day='2026-12-23';
 const status={today:'2026-12-18',missingDates:[day],exhaustedDates:[day]};
 const tables={
  discovery_runtime_settings:{enabled:true,recycle_unplayed_sets:true},
  discovery_delivery_items:[1,2,3].map(position=>({position,publication_date:day,source_publication_date:'2026-11-05',discovery_id:position,revision:1})),
  discoveries:[1,2,3].map(id=>({id,withdrawn:false})),
  discovery_revisions:[1,2,3].map(discovery_id=>({discovery_id,revision:1}))
 };
 const db={from(table){return {data:tables[table],select(){return this},eq(){return this},in(){return this},maybeSingle(){return this}}}};
 const check=async()=> (await discoveryRunHealth(await withScheduledFallbacks(db,status),{now})).status;
 assert.equal(await check(),'warn');
 tables.discoveries[1].withdrawn=true;
 assert.equal(await check(),'fail');
 tables.discoveries[1].withdrawn=false;
 tables.discovery_revisions.pop();
 assert.equal(await check(),'fail');
});

test('reserves an intact unused set once for an exhausted future slot',async()=>{
 const {reserveFallbacks}=require('../utils/discoveryDelivery');
 const day='2026-12-25',source='2026-11-06';
 const status={today:'2026-12-19',missingDates:[day],exhaustedDates:[day]};
 const tables={
  discovery_runtime_settings:{enabled:true,recycle_unplayed_sets:true},
  discovery_daily_set_items:[1,2,3].map(position=>({position,publication_date:source,discovery_id:position,revision:1})),
  discoveries:[1,2,3].map(id=>({id,withdrawn:false})),
  discovery_revisions:[1,2,3].map(discovery_id=>({discovery_id,revision:1})),
  discovery_delivery_items:[],discovery_delivery_days:[],discovery_completions:[],discovery_metrics:[{discovery_id:1}]
 };
 const chain=function(){return this};
 const db={from(table){return {data:tables[table],select:chain,eq:chain,in:chain,maybeSingle:chain,lt:chain,order:chain,limit:chain,
 insert(row){
  tables[table].push(row);
  tables.discovery_delivery_items=tables.discovery_daily_set_items.map(item=>({...item,publication_date:row.presentation_date,source_publication_date:row.source_date}));
  return {};
 }}}};
 assert.deepEqual((await reserveFallbacks(db,status)).scheduledFallbacks,{});
 tables.discovery_metrics=[];
 assert.deepEqual((await reserveFallbacks(db,status)).scheduledFallbacks,{[day]:source});
 await reserveFallbacks(db,status);
 assert.equal(tables.discovery_delivery_days.length,1);
});

test('cron emails explain uncovered dates and stale news without exposing logs',()=>{
 const {formatAlert}=require('../utils/operationalErrors');
 const {subject,text}=formatAlert({workflow:'cron/appQuality.js',code:'CRON_JOB_FAILED',status:1},'2026-12-19T22',{
  checks:{public_brief:{status:'warn',ageHours:24.89,message:'secret'},trivia_runway:{missingDates:['2026-12-24','2026-12-25','secret'],scheduledFallbacks:{'2026-12-24':'2026-12-01'}}}
 });
 assert.match(subject,/Daily News is 24 hours old/);
 assert.match(text,/2026-12-25/);
 assert.doesNotMatch(text,/secret|2026-12-24/);
});
