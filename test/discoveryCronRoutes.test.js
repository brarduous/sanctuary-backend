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
