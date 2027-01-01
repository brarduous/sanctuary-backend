const test=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {createHarness,MEMBER,ADMIN}=require('../helpers/discoveryHarness');
const {loadCorpus,scriptureEvidence,sha}=require('../../utils/discoveryScripture');
const {candidateFromDraft,assessCandidate}=require('../../utils/discoveryAccuracy');
const {reviewFor}=require('../helpers/discoveryAccuracyFixtures');
const {ensureDailySets}=require('../../utils/discoveryDailySets');
const {configFromEnv}=require('../../utils/discoveryCurriculum');
const {localDate,shiftDate}=require('../../utils/discoveries');
const fs=require('node:fs'),path=require('node:path');
const today=localDate(),corpus=loadCorpus();
const config={...configFromEnv({}),maxTokensPerRun:150000};
const refs=['Genesis 9:12-17','Luke 19:1-10','Mark 4:35-41'];
const levels=['easy','moderate','challenging'];
function plan(date){return {version:'discovery-daily-set-plan-v1',date,corpusSha256:corpus.sha256,slots:refs.map((ref,i)=>({position:i+1,targetDifficulty:levels[i],sourceOptions:Array.from({length:3},()=>({sourceReference:ref,sourceSha256:scriptureEvidence(ref).sourceSha256,angle:'Isolated synthetic regression fixture, not production content.'}))}))};}
function contentFor(evidence){
 const ref=evidence.source.locator;
 const [prompt,answer,options,claim]=ref.startsWith('Genesis') ? ['In Genesis, which sign in the clouds marks the covenant?','rainbow',['rainbow','lamp','pillar','star'],'The rainbow is the sign of the covenant.']:ref.startsWith('Luke') ? ['In Luke, what tree did Zacchaeus climb to see Jesus?','sycamore tree',['sycamore tree','olive tree','fig tree','palm tree'],'Zacchaeus climbed a sycamore tree.']:['In Mark, where in the boat was the sleeper during the storm?','stern',['stern','bow','mast','deck'],'The sleeper was in the stern.'];
 return candidateFromDraft({prompt,choices:options.map((text,i)=>({id:'option-'+(i+1),text})),correctOptionId:'option-1',claims:[{id:'claim-1',text:claim}],answerClaimId:'claim-1',explanationClaimIds:['claim-1']},evidence);
}
function reviewed(content,evidence,level){
 return ['test-a','test-b'].map(model=>{
  const r=reviewFor(content,evidence,model,level);
  r.questionCraft={context:2,interest:2,fairChallenge:2,choiceQuality:2,rationale:'Synthetic complete editorial assessment for isolated database tests.'};
  r.difficulty={familiarity:level==='challenging' ? 1:0,evidenceNavigation:level==='easy' ? 0:1,reasoningSteps:level==='challenging' ? 1:0,distractorSimilarity:level==='easy' ? 0:1,rationale:'Synthetic general-audience rating for isolated regression tests.'};
  r.difficultyAssessment={rubricVersion:'discovery-difficulty-v3',model,responseId:randomUUID(),questionPromptSha256:sha(content.prompt)};
  return r;
 });
}
function pair(items,weekContext=[]){return ['set-a','set-b'].map(model=>({model,responseId:randomUUID(),setEditorialVersion:'sanctuary-trivia-set-editor-v7',weekReviewVersion:'sanctuary-trivia-rolling-week-v1',weekContext,approved:true,issues:[],rationale:'Synthetic set review covering distinct knowledge targets and no answer leakage.',questionContents:items,questionPromptHashes:items.map(i=>sha(i.prompt))}));}
function adapter(h,{rejectFirst=false,rejectSet=false}={}){
 let generated=0;
 return {get generated(){return generated;},async generate({evidence}){generated++;assert.equal((await h.db.query('select * from discovery_daily_set_items')).rows.length,0,'no partial public set');return {content:contentFor(evidence),usage:{totalTokens:10}};},async review({content,evidence}){const level=levels[refs.indexOf(evidence.source.locator)];const rows=reviewed(content,evidence,level);if(rejectFirst && generated===1)rows[0].questionCraft.fairChallenge=1;return rows.map(data=>({data,usage:{totalTokens:10}}));},async reviewSet(items,{weekContext}){assert.equal(items.length,3);assert.equal((await h.db.query('select * from discovery_daily_set_items')).rows.length,0);const rows=pair(items,weekContext);if(rejectSet){rows[1].approved=false;rows[1].issues=['Question two reveals question three.'];}return rows;}};
}
async function run(h,models){return ensureDailySets({db:h.client,models,config,runwayDays:1,maxDaysPerRun:1,planForDate:plan,corpus});}
test('three accepted, distinct, independently rated questions publish atomically; v1 clients remain compatible',async()=>{
 const h=await createHarness({curriculum:true,dailySets:true,listen:true});
 try{
  const m=adapter(h,{rejectFirst:true}),result=await run(h,m);
  assert.equal(result.published,1);assert.equal(result.rejectedAttempts,1);assert.equal(m.generated,4);
  assert.equal((await h.db.query('select * from discovery_daily_set_items')).rows.length,3);
  assert.equal((await run(h,m)).generated,false,'restarting does not regenerate a published set');
  assert.ok((await h.client.rpc('discovery_daily_retry',{p_date:today,p_plan:{...plan(today),version:'revised-plan'},p_reason:'Published questions must remain fixed for every player.',p_operator:'release-operator'})).error);
  await h.db.exec('update discovery_runtime_settings set enabled=true,rollout_percentage=100');
  const response=await fetch(h.base+'/api/v1/discoveries/bundle?dailySet=1');assert.equal(response.status,200);
  const bundle=await response.json();assert.equal(bundle.items.length,3);assert.deepEqual(bundle.items.map(i=>i.setPosition),[1,2,3]);assert.deepEqual(bundle.items.map(i=>i.difficulty.level),levels);
  assert.deepEqual(bundle.items.map(i=>i.difficultyEstimate.score),[0,2,5]);
  assert.ok(bundle.items.every(i=>i.difficultyEstimate.rubricVersion==='discovery-difficulty-v3' && i.difficultyEncoding==='legacy-tier-compatibility'));
  assert.equal((await (await fetch(h.base+'/api/v1/discoveries/bundle')).json()).items.length,1,'older clients automatically receive the reviewed Easy question');
  const compatible=(await (await fetch(h.base+'/api/v1/discoveries/bundle')).json()).items[0];
  assert.equal(compatible.id,bundle.items[0].id);assert.equal(compatible.difficulty,undefined,'legacy clients receive facts without an unsupported optional grading version');assert.equal(compatible.setPosition,undefined);
  assert.equal((await (await fetch(h.base+'/api/v1/discoveries/'+bundle.items[0].id)).json()).discovery.difficulty,undefined);
  assert.equal((await (await fetch(h.base+'/api/v1/discoveries/'+bundle.items[0].id+'?dailySet=1')).json()).discovery.difficulty.rubricVersion,'discovery-difficulty-v2');
  for(const item of bundle.items)assert.equal((await fetch(h.base+'/api/v1/discoveries/'+item.id)).status,200);
  const events=bundle.items.map((item,i)=>({eventId:randomUUID(),discoveryId:item.id,revision:item.revision,mode:i===2 ? 'revealed':'answered',optionId:i===2 ? null:i===1 ? 'option-2':'option-1',occurredAt:new Date().toISOString(),localDate:today,timeZone:'UTC',elapsedMs:1000}));
  const completed=await fetch(h.base+'/api/v1/discoveries/completions',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+MEMBER},body:JSON.stringify({events})});assert.equal(completed.status,200);
  const results=(await completed.json()).results;assert.deepEqual(results.map(r=>r.completion.outcome),['correct','incorrect','revealed']);assert.deepEqual(results.map(r=>r.completion.set_position),[1,2,3]);
  assert.ok(results.every(r=>r.completion.puzzle_date===today));
  const duplicate=await h.client.rpc('discovery_complete',{p_user:MEMBER,p_events:events});assert.equal(duplicate.error,null);assert.equal((await h.db.query('select * from discovery_completions')).rows.length,3);
  await h.db.query('update discoveries set withdrawn=true where id=$1',[bundle.items[1].id]);
  assert.equal((await (await fetch(h.base+'/api/v1/discoveries/bundle?dailySet=1')).json()).items.length,0,'withdrawal hides the incomplete set');
  await assert.rejects(h.db.query('update discoveries set withdrawn=false where id=$1',[bundle.items[1].id]),/stays withheld/,'restoring another revision must not resurrect a retired fixed set');
 }finally{await h.close();}
});

test('an explicit revised-plan retry preserves exhausted attempts and is bounded and service-only',async()=>{
 const h=await createHarness({curriculum:true,dailySets:true});try{
  const runId=randomUUID();
  await h.db.query('insert into discovery_generation_runs(id,policy_version,corpus_version,corpus_sha256,models) values($1,$2,$3,$4,$5)',[runId,'discovery-evidence-v3',corpus.version,corpus.sha256,{}]);
  await h.client.rpc('discovery_daily_claim',{p_date:today,p_plan:plan(today),p_run:runId});
  for(let i=0;i<3;i++)await h.client.rpc('discovery_daily_begin',{p_date:today,p_position:1,p_run:runId,p_source_sha256:scriptureEvidence(refs[0]).sourceSha256});
  await h.client.rpc('discovery_daily_claim',{p_date:today,p_plan:plan(today),p_run:runId});
  const previous=(await h.db.query('select * from discovery_daily_attempts order by attempt')).rows;
  const args={p_date:today,p_plan:{...plan(today),version:'discovery-daily-set-plan-v2'},p_reason:'The revised source plan corrects anonymous question setups after editorial review.',p_operator:'test-editor'};
  assert.ok((await h.client.rpc('discovery_daily_retry',{...args,p_plan:plan(today)})).error,'same plan cannot be resampled');
  assert.ok((await h.client.rpc('discovery_daily_retry',{...args,p_reason:'retry'})).error,'concrete reason required');
  for(const role of ['anon','authenticated']){
   await h.db.exec('set role '+role);
   await assert.rejects(h.db.query('select discovery_daily_retry($1,$2,$3,$4)',Object.values(args)));
   await h.db.exec('reset role');
  }
  const retried=await h.client.rpc('discovery_daily_retry',args);assert.equal(retried.error,null);assert.equal(retried.data.epoch,1);
  assert.equal(retried.data.retry_history[0].plan.version,plan(today).version);
  assert.equal(retried.data.retry_history[0].reason,args.p_reason);
  assert.deepEqual((await h.db.query('select * from discovery_daily_attempts order by attempt')).rows,previous,'old audit cannot disappear when an epoch changes');
  assert.ok((await h.client.rpc('discovery_daily_retry',args)).error,'a pending/active epoch cannot be reset');
  assert.equal((await h.client.rpc('discovery_daily_claim',{p_date:today,p_plan:args.p_plan,p_run:runId})).data.epoch,1);
  assert.equal((await h.client.rpc('discovery_daily_begin',{p_date:today,p_position:1,p_run:runId,p_source_sha256:scriptureEvidence(refs[0]).sourceSha256})).data,1,'new epoch has a separate bounded attempt counter');
  await h.db.query("update discovery_daily_jobs set status='exhausted' where publication_date=$1",[today]);
  const third=await h.client.rpc('discovery_daily_retry',{...args,p_plan:{...args.p_plan,version:'discovery-daily-set-plan-v3'}});assert.equal(third.data.epoch,2);
  await h.db.query("update discovery_daily_jobs set status='exhausted' where publication_date=$1",[today]);
  assert.ok((await h.client.rpc('discovery_daily_retry',{...args,p_plan:{...args.p_plan,version:'discovery-daily-set-plan-v4'}})).error,'operator retries are bounded too');
 }finally{await h.close();}
});
test('final set review can block three individually accepted questions without exposing any of them',async()=>{
 const h=await createHarness({curriculum:true,dailySets:true});try{
  const result=await run(h,adapter(h,{rejectSet:true}));assert.equal(result.published,0);assert.equal(result.exhausted,1);
  assert.equal((await h.db.query('select * from discovery_daily_set_items')).rows.length,0);
  assert.equal((await h.db.query("select * from discovery_daily_attempts where status='accepted'")).rows.length,3);
  const again=await run(h,adapter(h));assert.equal(again.published,0);
 }finally{await h.close();}
});
test('SQL independently rejects forged craft and difficulty labels and client roles cannot invoke workers',async()=>{
 const h=await createHarness({curriculum:true,dailySets:true});try{
  const evidence=scriptureEvidence(refs[0]),content=contentFor(evidence),rows=reviewed(content,evidence,'easy');
  const v=assessCandidate(content,evidence,rows,{dailySet:true,targetDifficulty:'easy'}),rated={...content,difficulty:v.difficulty};
  const args=[rated,v,evidence.sourceSha256,refs[0],corpus.sha256,'easy'];
  await h.db.query('select discovery_validate_set_candidate($1,$2,$3,$4,$5,$6)',args);
  const weak=structuredClone(v);weak.reviews[0].questionCraft.choiceQuality=0;weak.questionCraft.score=6;
  await assert.rejects(h.db.query('select discovery_validate_set_candidate($1,$2,$3,$4,$5,$6)',[rated,weak,...args.slice(2)]));
  await assert.rejects(h.db.query('select discovery_validate_set_candidate($1,$2,$3,$4,$5,$6)',[...args.slice(0,5),'challenging']));
  const forged=structuredClone(v);forged.reviews[0].claims[0].confidence=94;
  await assert.rejects(h.db.query('select discovery_validate_set_candidate($1,$2,$3,$4,$5,$6)',[rated,forged,...args.slice(2)]));
  const misbound=structuredClone(v);misbound.reviews[0].difficultyAssessment.questionPromptSha256='0'.repeat(64);
  await assert.rejects(h.db.query('select discovery_validate_set_candidate($1,$2,$3,$4,$5,$6)',[rated,misbound,...args.slice(2)]),/Closed-book difficulty/);
  const unlinked=structuredClone(rated);unlinked.claims.push({id:'unrelated',text:'This sentence does not establish the requested answer.',sourceIds:['passage']});unlinked.answerClaimId='unrelated';unlinked.explanationClaimIds.push('unrelated');
  await assert.rejects(h.db.query('select discovery_validate_set_candidate($1,$2,$3,$4,$5,$6)',[unlinked,v,...args.slice(2)]),/Answer claim/);
  for(const role of ['anon','authenticated']){
   await h.db.exec('set role '+role);
   await assert.rejects(h.db.query('select discovery_daily_claim($1,$2,$3)',[today,plan(today),randomUUID()]));
   await assert.rejects(h.db.query('select * from discovery_daily_attempts'));
   await h.db.exec('reset role');
  }
 }finally{await h.close();}
});

test('admin retry is authenticated, uses a server-built plan and records the real operator',async()=>{
 const h=await createHarness({curriculum:true,dailySets:true,listen:true});try{
  const endpoint=h.base+'/admin/discoveries/daily-sets';
  assert.equal((await fetch(endpoint)).status,401);
  assert.equal((await fetch(endpoint,{headers:{Authorization:'Bearer '+MEMBER}})).status,403);
  assert.equal((await fetch(endpoint,{headers:{Authorization:'Bearer '+ADMIN}})).status,200);
  await h.db.query('insert into discovery_daily_jobs(publication_date,plan,status) values($1,$2,$3)',[today,{...plan(today),version:'older-reviewed-plan'},'exhausted']);
  const response=await fetch(endpoint+'/'+today+'/retry',{method:'POST',headers:{Authorization:'Bearer '+ADMIN,'Content-Type':'application/json'},body:JSON.stringify({reason:'Revised editorial instructions correct the unsupported setup and source selection.',plan:{slots:['client cannot set this']}})});
  assert.equal(response.status,200);assert.equal((await response.json()).epoch,1);
  const job=(await h.db.query('select * from discovery_daily_jobs')).rows[0];
  assert.equal(job.plan.slots.length,3);assert.equal(job.retry_history[0].operator,ADMIN);assert.ok(job.plan.writerVersion);
 }finally{await h.close();}
});

test('compatibility rollback and roll-forward preserve publications, attempts and completion history',async()=>{
 const h=await createHarness({curriculum:true,dailySets:true});try{
  await run(h,adapter(h));
  const before=(await h.db.query('select * from discovery_daily_set_items order by position')).rows;
  await h.db.exec(fs.readFileSync(path.join(__dirname,'../../supabase/rollbacks/20261030150000.sql'),'utf8'));
  const rolled=(await h.db.query("select has_function_privilege('service_role','discovery_daily_claim(date,jsonb,uuid)','EXECUTE') as allowed")).rows[0];assert.equal(rolled.allowed,false);
  assert.deepEqual((await h.db.query('select * from discovery_daily_set_items order by position')).rows,before);
  assert.equal((await h.db.query('select count(*)::int as n from discovery_daily_attempts')).rows[0].n,3);
  await h.db.exec(fs.readFileSync(path.join(__dirname,'../../supabase/rollforwards/20261030150000.sql'),'utf8'));
  const restored=(await h.db.query("select has_function_privilege('service_role','discovery_daily_claim(date,jsonb,uuid)','EXECUTE') as allowed")).rows[0];assert.equal(restored.allowed,true);
  assert.deepEqual((await h.db.query('select * from discovery_daily_set_items order by position')).rows,before);
 }finally{await h.close();}
});

test('a crashed third attempt remains exhausted and disabling auto-approval is read-only',async()=>{
 const h=await createHarness({curriculum:true,dailySets:true});try{
  const disabled=await ensureDailySets({db:h.client,models:{},config:{...config,autoApprove:false},runwayDays:1});assert.equal(disabled.generated,false);
  assert.equal((await h.db.query('select * from discovery_generation_runs')).rows.length,0);
  const run=randomUUID();await h.db.query('insert into discovery_generation_runs(id,policy_version,corpus_version,corpus_sha256,models) values($1,$2,$3,$4,$5)',[run,'discovery-evidence-v3',corpus.version,corpus.sha256,{}]);
  assert.equal((await h.client.rpc('discovery_daily_claim',{p_date:today,p_plan:plan(today),p_run:run})).error,null);
  for(let i=0;i<3;i++){const began=await h.client.rpc('discovery_daily_begin',{p_date:today,p_position:1,p_run:run,p_source_sha256:scriptureEvidence(refs[0]).sourceSha256});assert.equal(began.data,i+1);}
  assert.ok((await h.client.rpc('discovery_daily_begin',{p_date:today,p_position:1,p_run:run,p_source_sha256:scriptureEvidence(refs[0]).sourceSha256})).error);
  const other=randomUUID();await h.db.query('insert into discovery_generation_runs(id,policy_version,corpus_version,corpus_sha256,models) values($1,$2,$3,$4,$5)',[other,'discovery-evidence-v3',corpus.version,corpus.sha256,{}]);
  assert.equal((await h.client.rpc('discovery_daily_claim',{p_date:today,p_plan:plan(today),p_run:other})).data,null,'another live worker cannot interrupt a third attempt');
  assert.equal((await h.db.query('select status from discovery_daily_jobs')).rows[0].status,'generating');
  assert.equal((await h.client.rpc('discovery_daily_claim',{p_date:today,p_plan:plan(today),p_run:run})).data,null);
  assert.equal((await h.db.query('select status from discovery_daily_jobs')).rows[0].status,'exhausted');
  assert.equal((await h.db.query('select * from discovery_daily_attempts')).rows.length,3);
  const exhausted=await ensureDailySets({db:h.client,models:{},config,runwayDays:1});
  assert.equal(exhausted.generated,false);
  assert.deepEqual(exhausted.status.exhaustedDates,[today]);
  assert.equal((await h.db.query('select * from discovery_generation_runs')).rows.length,2);
 }finally{await h.close();}
});

test('weekly publication rejects a stale neighbor context and missing weekly approval; unpublished drafts stay private',async()=>{
 const h=await createHarness({curriculum:true,dailySets:true});try{
  const models=adapter(h),reviewSet=models.reviewSet;
  models.reviewSet=async(items,options)=>{
   const reviews=await reviewSet(items,options);
   const id=(await h.db.query("select discovery_id from discovery_daily_attempts where status='accepted' order by position limit 1")).rows[0].discovery_id;
   await h.db.query("insert into discovery_daily_sets(publication_date) values($1::date-1)",[today]);
   await h.db.query("insert into discovery_daily_set_items(publication_date,position,discovery_id,revision) values($1::date-1,1,$2,1)",[today,id]);
   return reviews;
  };
  await assert.rejects(run(h,models),/Set review is not bound/);
  assert.equal((await h.db.query('select * from discovery_daily_sets where publication_date=$1',[today])).rows.length,0);
  const context=(await h.client.rpc('discovery_daily_week_context',{p_date:today})).data;
  assert.equal(context.length,1);assert.equal(context[0].position,1);assert.equal(context[0].content.prompt,contentFor(scriptureEvidence(refs[0])).prompt);
  await h.db.exec('set role anon');await assert.rejects(h.db.query('select discovery_daily_week_context($1)',[today]));await h.db.exec('reset role');
 }finally{await h.close();}
});

test('a rejected writer contract retains the raw draft, response and specific correction feedback',async()=>{
 const h=await createHarness({curriculum:true,dailySets:true});try{
  const models=adapter(h),generate=models.generate;let first=true,sawFeedback=false;
  const draft={prompt:'A malformed fixture draft retained for the editorial audit.'};
  models.generate=async input=>{
   if(first){first=false;const e=Object.assign(new Error('The claim exceeds the fourteen-word contract.'),{code:'candidate_contract_invalid',discoveryGeneration:{model:'fixture-writer',responseId:'fixture-invalid-draft',usage:{totalTokens:17},draft}});throw e;}
   if(input.day.setPosition===1)sawFeedback=input.failures.some(f=>f.includes('fourteen-word')) && input.failures.some(f=>f.includes(draft.prompt));
   return generate(input);
  };
  const result=await run(h,models);assert.equal(result.published,1);assert.equal(result.rejectedAttempts,1);assert.equal(sawFeedback,true);
  const rejected=(await h.db.query("select verification from discovery_daily_attempts where status='rejected'")).rows[0].verification;
  assert.deepEqual(rejected.generation.draft,draft);assert.equal(rejected.generation.responseId,'fixture-invalid-draft');assert.match(rejected.generation.contractIssue,/fourteen-word/);
 }finally{await h.close();}
});


test('past daily sets require verified Pro; future sets never appear in bundles or direct reads',async()=>{
 for(const offset of [-1,1]){
  const h=await createHarness({curriculum:true,dailySets:true,listen:true});
  try{
   const day=shiftDate(today,offset);
   await ensureDailySets({db:h.client,models:adapter(h),config,now:new Date(shiftDate(today,1)+'T12:00:00Z'),runwayDays:1,maxDaysPerRun:1,planForDate:plan,corpus});
   await h.db.exec('update discovery_runtime_settings set enabled=true,rollout_percentage=100');
   // The worker correctly refuses backdated generation. Add a historical
   // snapshot of these reviewed fixtures directly to this isolated test DB.
   if(offset<0){
    await h.db.query('insert into discovery_daily_sets(publication_date) values($1)',[day]);
    const fixtures=(await h.db.query('select * from discovery_daily_set_items')).rows;
    for(const fixture of fixtures){
     const id=randomUUID();
     await h.db.query('insert into discoveries(id,slug) values($1,$2)',[id,'archive-fixture-'+id]);
     await h.db.query('insert into discovery_revisions(discovery_id,revision,content) select $1,revision,content from discovery_revisions where discovery_id=$2',[id,fixture.discovery_id]);
     await h.db.query('insert into discovery_reviews(discovery_id,revision,review_method,note,attestations) select $1,revision,review_method,note,attestations from discovery_reviews where discovery_id=$2',[id,fixture.discovery_id]);
     await h.db.query('insert into discovery_daily_set_items values($1,$2,$3,1)',[day,fixture.position,id]);
    }
   }
   const ids=(await h.db.query('select discovery_id from discovery_daily_set_items where publication_date=$1',[day])).rows.map(r=>r.discovery_id);assert.equal(ids.length,3);
   const get=(path,token)=>fetch(h.base+path,{headers:token ? {Authorization:'Bearer '+token}:{}});
   for(const token of [null,MEMBER,ADMIN]){
    const r=await get('/api/v1/discoveries/bundle?dailySet=1&date='+day,token);
    assert.equal(r.status,offset<0 ? 403:400);
    assert.equal((await get('/api/v1/discoveries/'+ids[0],token)).status,offset<0 ? 403:404);
   }
   await h.db.query("update user_profiles set subscription_tier='pro' where user_id=$1",[MEMBER]);
   const pro=await get('/api/v1/discoveries/bundle?dailySet=1&date='+day,MEMBER);
   assert.equal(pro.status,offset<0 ? 200:400);
   if(offset<0){
    const items=(await pro.json()).items;assert.equal(items.length,3);
    const item=items[0];
    const completed=await fetch(h.base+'/api/v1/discoveries/completions',{method:'POST',headers:{Authorization:'Bearer '+MEMBER,'Content-Type':'application/json'},body:JSON.stringify({events:[{eventId:randomUUID(),discoveryId:item.id,revision:item.revision,mode:'answered',optionId:item.correctOptionId,occurredAt:new Date().toISOString(),localDate:today,timeZone:'UTC',puzzleDate:day,elapsedMs:1000,setPosition:1}]})});
    assert.equal(completed.status,200);const saved=(await completed.json()).results[0];assert.equal(saved.status,'accepted');assert.equal(saved.completion.puzzle_date,day);assert.equal(saved.completion.local_date,today,'archive plays retain their original date and do not pretend to be played on release day');
   }
   assert.equal((await get('/api/v1/discoveries/'+ids[0],MEMBER)).status,offset<0 ? 200:404);
   const defaultBundle=await (await get('/api/v1/discoveries/bundle?dailySet=1',MEMBER)).json();
   assert.equal(defaultBundle.items.length,0,'default means today only, without cached past or future sets');
   for(const invalid of ['2026-02-30','no-date'])assert.equal((await get('/api/v1/discoveries/bundle?dailySet=1&date='+invalid,MEMBER)).status,400);
   // A client hint cannot grant Pro, and entitlement changes take effect on the next request.
   await h.db.query("update user_profiles set subscription_tier='free' where user_id=$1",[MEMBER]);
   if(offset<0)assert.equal((await get('/api/v1/discoveries/bundle?dailySet=1&date='+day+'&isPro=true',MEMBER)).status,403);
  }finally{await h.close();}
 }
});

test('general-audience difficulty rejects specialist recall at every tier in JavaScript and SQL',async()=>{
 const h=await createHarness({curriculum:true,dailySets:true});try{
  const evidence=scriptureEvidence(refs[0]),content=contentFor(evidence);
  for(const level of levels){
   const reviews=reviewed(content,evidence,level);
   for(const r of reviews)r.difficulty.familiarity=2;
   const v=assessCandidate(content,evidence,reviews,{dailySet:true,targetDifficulty:level});assert.equal(v.accepted,false);
   const good=assessCandidate(content,evidence,reviewed(content,evidence,level),{dailySet:true,targetDifficulty:level});
   const forged={...good,reviews,accepted:true,reasons:[]};
   await assert.rejects(h.db.query('select discovery_validate_set_candidate($1,$2,$3,$4,$5,$6)',[{...content,difficulty:good.difficulty},forged,evidence.sourceSha256,refs[0],corpus.sha256,level]),/Difficulty dimension/);
  }
 }finally{await h.close();}
});

test('reviewed future replacement is atomic, preserves originals, checks context and blocks played sets',async()=>{
 const h=await createHarness({curriculum:true,dailySets:true});try{
  const date=shiftDate(localDate(new Date(),'America/New_York'),1);
  const result=await ensureDailySets({db:h.client,models:adapter(h),config,now:new Date(date+'T12:00:00Z'),runwayDays:1,maxDaysPerRun:1,planForDate:plan,corpus});assert.equal(result.published,1);
  const old=(await h.db.query('select * from discovery_daily_set_items order by position')).rows;
  const items=[],verifications=[];
  for(let i=0;i<3;i++){
   const evidence=scriptureEvidence(refs[i]),content=contentFor(evidence);content.prompt=content.prompt.replace('In ', 'According to ');
   const v=assessCandidate(content,evidence,reviewed(content,evidence,levels[i]),{dailySet:true,targetDifficulty:levels[i]});assert.equal(v.accepted,true);items.push({...content,difficulty:v.difficulty});verifications.push(v);
  }
  const runId=randomUUID(),reviews=pair(items,[]),summary={kind:'general-audience-replacement-v1',prepared:true,sets:[{date,items,verifications,reviews,approved:true}]};
  await h.db.query('insert into discovery_generation_runs(id,policy_version,corpus_version,corpus_sha256,models,status,summary) values($1,$2,$3,$4,$5,$6,$7)',[runId,'discovery-evidence-v3',corpus.version,corpus.sha256,{},'completed',summary]);
  const args={p_run:runId,p_date:date,p_operator:'test-editor',p_reason:'Owner requested all three tiers become accessible to ordinary players.'};
  for(const role of ['anon','authenticated']){
   await h.db.exec('set role '+role);await assert.rejects(h.db.query('select discovery_replace_prepared_audience_set($1,$2,$3,$4)',Object.values(args)));await h.db.exec('reset role');
  }
  const stale=structuredClone(summary);stale.sets[0].reviews[0].weekContext=[{date:'2000-01-01'}];await h.db.query('update discovery_generation_runs set summary=$1 where id=$2',[stale,runId]);assert.ok((await h.client.rpc('discovery_replace_prepared_audience_set',args)).error);
  assert.deepEqual((await h.db.query('select * from discovery_daily_set_items order by position')).rows,old);
  await h.db.query('update discovery_generation_runs set summary=$1 where id=$2',[summary,runId]);
  // Existing play protects that version even when the editor wants a replacement.
  await h.db.query("insert into discovery_completions(user_id,discovery_id,revision,mode,option_id,event_id,occurred_at,local_date,time_zone) values($1,$2,1,'answered','option-1',$3,now(),$4,'UTC')",[MEMBER,old[0].discovery_id,randomUUID(),date]);
  assert.ok((await h.client.rpc('discovery_replace_prepared_audience_set',args)).error);
  // Test-only fixture cleanup, before the real replacement under test.
  await h.db.query('delete from discovery_completions where user_id=$1',[MEMBER]);
  const replaced=await h.client.rpc('discovery_replace_prepared_audience_set',args);assert.equal(replaced.error,null);assert.equal(replaced.data.status,'replaced');
  const current=(await h.db.query('select * from discovery_daily_set_items order by position')).rows;assert.equal(current.length,3);assert.ok(current.every((r,i)=>r.discovery_id!==old[i].discovery_id));
  assert.equal((await h.db.query('select count(*)::int as n from discovery_revisions')).rows[0].n,6,'original manuscripts survive');
  assert.equal((await h.db.query('select * from discovery_daily_replacement_audit')).rows.length,1);
  assert.equal((await h.client.rpc('discovery_replace_prepared_audience_set',args)).data.status,'already_replaced');
  await assert.rejects(h.db.query('update discovery_daily_set_items set discovery_id=$1 where position=1',[old[0].discovery_id]),/immutable/);
  assert.ok((await h.client.rpc('discovery_replace_prepared_audience_set',{...args,p_date:localDate(new Date(),'America/New_York')})).error);
 }finally{await h.close();}
});

test('prepared recovery preserves the failed epoch and publishes the exact preflighted set',async()=>{
 const h=await createHarness({curriculum:true,dailySets:true});
 try{
  const rejected=adapter(h);
  rejected.review=async()=>[];
  const original=await run(h,rejected);
  assert.equal(original.exhausted,1);
  const verifications=refs.map((ref,index)=>{
   const evidence=scriptureEvidence(ref),content=contentFor(evidence);
   return assessCandidate(content,evidence,reviewed(content,evidence,levels[index]),{dailySet:true,targetDifficulty:levels[index]});
  });
  const items=refs.map((ref,index)=>({...contentFor(scriptureEvidence(ref)),difficulty:verifications[index].difficulty}));
  const reviews=pair(items),runId=randomUUID();
  const summary={kind:'general-audience-replacement-v1',prepared:true,sets:[{date:today,plan:plan(today),items,verifications,reviews,approved:true}]};
  await h.db.query("insert into discovery_generation_runs(id,policy_version,corpus_version,corpus_sha256,models,status,summary) values($1,'test',$2,$3,'{}','completed',$4)",[runId,corpus.version,corpus.sha256,summary]);
  const {publishPrepared}=require('../../scripts/discoveries/publishPreparedDailySet');
  const options={db:h.client,runId,date:today,operator:'test operator',reason:'An independently reviewed replacement manuscript for this isolated test.'};
  reviews[0].weekContext=[{date:'stale'}];
  await h.db.query('update discovery_generation_runs set summary=$1 where id=$2',[summary,runId]);
  await assert.rejects(publishPrepared(options),/current neighbors/);
  assert.equal((await h.db.query('select epoch from discovery_daily_jobs')).rows[0].epoch,0);
  reviews[0].weekContext=[];
  await h.db.query('update discovery_generation_runs set summary=$1 where id=$2',[summary,runId]);
  assert.equal((await publishPrepared(options)).published,1);
  assert.equal((await h.db.query("select count(*)::int as n from discovery_daily_attempts where epoch=0 and status='rejected'")).rows[0].n,3);
  assert.deepEqual((await h.db.query('select r.content from discovery_daily_set_items i join discovery_revisions r using(discovery_id,revision) order by i.position')).rows.map(row=>row.content),items);
 }finally{await h.close();}
});

test('an approved preparation can fill an unscheduled day without spending a retry',async()=>{
 const h=await createHarness({curriculum:true,dailySets:true});
 try{
  const verifications=refs.map((ref,index)=>{
   const evidence=scriptureEvidence(ref),content=contentFor(evidence);
   return assessCandidate(content,evidence,reviewed(content,evidence,levels[index]),{dailySet:true,targetDifficulty:levels[index]});
  });
  const items=refs.map((ref,index)=>({...contentFor(scriptureEvidence(ref)),difficulty:verifications[index].difficulty}));
  const runId=randomUUID(),reviews=pair(items);
  const summary={kind:'general-audience-replacement-v1',prepared:true,sets:[{date:today,plan:plan(today),items,verifications,reviews,approved:true}]};
  await h.db.query("insert into discovery_generation_runs(id,policy_version,corpus_version,corpus_sha256,models,status,summary) values($1,'test',$2,$3,'{}','completed',$4)",[runId,corpus.version,corpus.sha256,summary]);
  const {publishPrepared}=require('../../scripts/discoveries/publishPreparedDailySet');
  const options={db:h.client,runId,date:today,operator:'test operator',reason:'Publish an independently reviewed first edition for this test.'};
  assert.equal((await publishPrepared(options)).published,1);
  const [job]=(await h.db.query('select epoch,status,plan,retry_history from discovery_daily_jobs')).rows;
  assert.equal(job.epoch,0);
  assert.equal(job.status,'published');
  assert.deepEqual(job.retry_history,[]);
  assert.deepEqual(job.plan.preparedPublication,{runId,operator:options.operator,reason:options.reason});
  await assert.rejects(publishPrepared(options),/fails current evidence|active or published/);
 }finally{await h.close();}
});

function misplacedAttempt(position,ref,level,attempt=1) {
 const evidence=scriptureEvidence(ref),content=contentFor(evidence);
 const reviews=reviewed(content,evidence,level);
 reviews.forEach((review,index)=>{review.requestedModel=config.reviewModels[index];});
 const verification=assessCandidate(content,evidence,reviews,{dailySet:true,targetDifficulty:levels[position-1]});
 assert.deepEqual(verification.reasons,['daily_set_difficulty_mismatch']);
 verification.candidateContent=content;
 return {publication_date:today,epoch:0,position,attempt,status:'rejected',source_sha256:evidence.sourceSha256,
  reason_codes:verification.reasons,verification};
}

test('only a sole placement miss with the original intact reviews can fill its measured tier',()=>{
 const {reassessPlacement}=require('../../utils/discoveryRetry');
 const row=misplacedAttempt(1,refs[1],'moderate');
 const options={config,corpus,recent:[]};
 const saved=reassessPlacement(row,options);
 assert.equal(saved.verification.accepted,true);
 assert.equal(saved.verification.difficulty.level,'moderate');
 assert.deepEqual(saved.verification.reviews,row.verification.reviews);
 assert.equal(row.verification.accepted,false);
 assert.equal(reassessPlacement(row,{...options,recent:[saved.content]}),null);
 for(const tamper of [
  a=>a.reason_codes.push('unsupported_claim'),
  a=>a.verification.reasons.push('daily_set_editorial_gate'),
  a=>a.verification.reviews[0].questionAccuracy=94,
  a=>a.verification.reviews[0].questionCraft.fairChallenge=1,
  a=>a.verification.reviews[0].difficultyAssessment.questionPromptSha256='stale',
  a=>a.verification.candidateContent.choices[2].text='different answer',
  a=>a.verification.difficulty.level='easy',
  a=>a.verification.reviews[1].requestedModel='retired',
  a=>a.source_sha256='wrong source',
 ]){
  const copy=structuredClone(row);tamper(copy);
  assert.equal(reassessPlacement(copy,options),null,String(tamper));
 }
});

test('an admin retry changes a current plan, reuses misplaced drafts once and still needs both final editors',async()=>{
 const {buildDailySetPlan}=require('../../utils/discoveryDailyPlan');
 const h=await createHarness({curriculum:true,dailySets:true,listen:true});
 try{
  const original=buildDailySetPlan(today);
  const runId=randomUUID();
  await h.db.query("insert into discovery_generation_runs(id,policy_version,corpus_version,corpus_sha256,models,status) values($1,'test',$2,$3,'{}','completed')",[runId,corpus.version,corpus.sha256]);
  await h.db.query("insert into discovery_daily_jobs(publication_date,plan,status) values($1,$2,'exhausted')",[today,original]);
  const rows=[misplacedAttempt(2,refs[0],'easy'),misplacedAttempt(1,refs[1],'moderate'),misplacedAttempt(2,refs[2],'challenging',2)];
  for(const row of rows)assert.equal((await h.client.from('discovery_daily_attempts').insert({...row,run_id:runId})).error,null);
  const response=await fetch(h.base+'/admin/discoveries/daily-sets/'+today+'/retry',{method:'POST',headers:{Authorization:'Bearer '+ADMIN,'Content-Type':'application/json'},body:JSON.stringify({reason:'Place the individually reviewed questions in the correct measured tiers.'})});
  assert.equal(response.status,200);
  const job=(await h.db.query('select * from discovery_daily_jobs')).rows[0];
  assert.deepEqual(job.retry_history[0].plan,original);
  assert.deepEqual(job.plan.slots.map(s=>s.sourceOptions[0].sourceReference),refs);
  assert.equal(new Set(job.plan.slots.flatMap(s=>s.sourceOptions.map(o=>o.sourceReference.split(':')[0]))).size,9);
  const models=adapter(h);
  const result=await ensureDailySets({db:h.client,models,config,runwayDays:1,corpus});
  assert.equal(result.published,1);
  assert.equal(models.generated,0);
  const attempts=(await h.db.query('select * from discovery_daily_attempts where epoch=1 order by position')).rows;
  assert.equal(attempts.length,3);
  for(const [i,a] of attempts.entries()){
   assert.equal(a.status,'accepted');
   assert.equal(a.verification.reusedFrom.position,rows[i].position);
   assert.deepEqual(a.verification.reviews,rows[i].verification.reviews);
  }
  assert.equal((await h.db.query("select * from discovery_daily_attempts where epoch=0 and status='rejected'")).rows.length,3);
  assert.equal((await h.db.query('select set_review from discovery_daily_jobs')).rows[0].set_review.length,2);
 }finally{await h.close();}
});

test('a partial day retains its exact approved ID and a rejected final review still withholds the whole retry',async()=>{
 const {buildRetryPlan}=require('../../utils/discoveryRetry');
 const h=await createHarness({curriculum:true,dailySets:true});
 try{
  const first=adapter(h),originalReview=first.review;
  first.review=async input=>{
   const responses=await originalReview(input);
   responses.forEach(({data},i)=>{data.requestedModel=config.reviewModels[i];});
   if(input.content.scriptureReference===refs[1])responses[0].data.questionAccuracy=94;
   return responses;
  };
  assert.equal((await run(h,first)).exhausted,1);
  const before=(await h.db.query("select * from discovery_daily_attempts where status='accepted'")).rows[0];
  const revised=await buildRetryPlan(h.client,today);
  assert.equal(revised.slots[0].sourceOptions[0].retain.discoveryId,before.discovery_id);
  assert.ok(!revised.slots[1].sourceOptions.some(s=>s.reuse));
  const retryPlan={...plan(today),slots:[revised.slots[0],...plan(today).slots.slice(1)]};
  const retried=await h.client.rpc('discovery_daily_retry',{p_date:today,p_plan:retryPlan,p_reason:'Keep the approved opening question and revise both remaining slots.',p_operator:ADMIN});
  assert.equal(retried.error,null);
  const second=adapter(h,{rejectSet:true});
  const result=await run(h,second);
  assert.equal(second.generated,2);
  assert.equal(result.exhausted,1);
  assert.equal(result.published,0);
  const copies=(await h.db.query("select * from discovery_daily_attempts where position=1 order by epoch")).rows;
  assert.deepEqual(copies[0],before);
  assert.equal(copies[1].discovery_id,before.discovery_id);
  assert.deepEqual(copies[1].content,before.content);
  assert.equal(copies[1].verification.retainedFrom.epoch,0);
  assert.equal((await h.db.query('select * from discovery_revisions')).rows.length,3);
  assert.equal((await h.db.query('select * from discovery_daily_set_items')).rows.length,0);
  const third=await buildRetryPlan(h.client,today);
  assert.ok(!third.slots.some(slot=>slot.sourceOptions.some(option=>option.retain)));
 }finally{await h.close();}
});
