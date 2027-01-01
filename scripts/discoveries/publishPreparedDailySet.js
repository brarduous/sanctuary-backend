// Publish an independently reviewed preparation through the normal bounded daily worker.
require('dotenv').config();
const {isDeepStrictEqual}=require('node:util');
const {ensureDailySets}=require('../../utils/discoveryDailySets');
const {configFromEnv}=require('../../utils/discoveryCurriculum');
const {localDate,shiftDate}=require('../../utils/discoveries');
const {scriptureEvidence,sha,loadCorpus}=require('../../utils/discoveryScripture');
const {assessCandidate}=require('../../utils/discoveryAccuracy');
const {SET_REVIEW_VERSION,WEEK_REVIEW_VERSION}=require('../../utils/discoveryModels');
const {scheduledNeighbors,loadRetained,loadPlacement}=require('../../utils/discoveryRetry');
const unwrap=result=>{if(result.error)throw result.error;return result.data;};

async function publishPrepared({db,runId,date,operator,reason,now=new Date()}){
 const today=localDate(now);
 if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||date<today||date>shiftDate(today,7))throw Error('Choose a date within the next seven UTC days.');
 if(!operator||operator.trim().length<3||operator.length>200||!reason||reason.trim().length<20||reason.length>1000)throw Error('A named operator and concrete reason are required.');
 const run=unwrap(await db.from('discovery_generation_runs').select('status,summary').eq('id',runId).single());
 const set=run.summary?.sets?.find(entry=>entry.date===date);
 if(run.status!=='completed'||run.summary?.kind!=='general-audience-replacement-v1'||run.summary?.prepared!==true||set?.approved!==true||set.items?.length!==3||set.verifications?.length!==3)throw Error('A completed three-question preparation is required.');
 const week=unwrap(await db.rpc('discovery_daily_week_context',{p_date:date}));
 const scheduled=await scheduledNeighbors(db,date,week);
 const hashes=set.items.map(item=>sha(item.prompt));
 if(set.reviews?.length!==2||new Set(set.reviews.map(review=>review.model)).size!==2||!set.reviews.every(review=>review.approved===true&&review.issues?.length===0&&typeof review.responseId==='string'&&review.responseId.length>=5&&review.setEditorialVersion===SET_REVIEW_VERSION&&review.weekReviewVersion===WEEK_REVIEW_VERSION&&isDeepStrictEqual(review.questionContents,set.items)&&isDeepStrictEqual(review.questionPromptHashes,hashes)&&isDeepStrictEqual(review.weekContext,week)))throw Error('The saved independent reviews must cover these exact questions and current neighbors.');
 if(!set.reviews.every(review=>isDeepStrictEqual(review.scheduledNeighbors || [],scheduled)))throw Error('Scheduled neighboring deliveries changed after preflight.');
 const plan=structuredClone(set.plan);
 const job=unwrap(await db.from('discovery_daily_jobs').select('status,epoch,set_review').eq('publication_date',date).maybeSingle());
 if(job && job.status!=='exhausted')throw Error('The date already has an active or published edition.');
 const config={...configFromEnv(),generatorModel:'prepared-editorial',reviewModels:set.reviews.map(review=>review.model)};
 if(!config.enabled || !config.autoApprove)throw Error('Daily publication is disabled.');
 const recent=unwrap(await db.from('discovery_revisions').select('content').order('created_at',{ascending:false}).limit(1000)).map(row=>row.content);
 for(const [index,item] of set.items.entries()){
  const {difficulty,...draft}=item;
  const slot=plan.slots[index];
  const evidence=scriptureEvidence(item.scriptureReference);
  const sourceIndex=slot.sourceOptions.findIndex(option=>option.sourceSha256===evidence.sourceSha256);
  if(sourceIndex<0)throw Error('Approved question is outside the prepared source plan.');
  const [chosen]=slot.sourceOptions.splice(sourceIndex,1);
  slot.sourceOptions.unshift({...chosen,angle:`Hand off completed preparation ${runId}. ${chosen.angle}`});
  if(chosen.retain || chosen.reuse){
   const options={corpus:loadCorpus(),config,recent};
   const saved=chosen.retain ? job && job.epoch===chosen.retain.epoch && !job.set_review && await loadRetained(db,date,slot,options)
    : await loadPlacement(db,chosen.reuse,options);
   if(!saved || !isDeepStrictEqual(saved.content,draft) || !isDeepStrictEqual(saved.verification.reviews,set.verifications[index].reviews)
      || !isDeepStrictEqual(saved.verification.difficulty,difficulty) || difficulty.level!==slot.targetDifficulty)throw Error('Saved retry candidate no longer matches the reviewed manuscript.');
  }else{
   const verified=assessCandidate(draft,evidence,set.verifications[index].reviews,{dailySet:true,targetDifficulty:slot.targetDifficulty,minimumScore:config.minimumScore,recent});
   if(!verified.accepted||!isDeepStrictEqual(verified.difficulty,difficulty))throw Error(`Saved question ${index+1} fails current evidence or difficulty checks.`);
  }
  recent.unshift(item);
 }
 if(job)unwrap(await db.rpc('discovery_daily_retry',{p_date:date,p_plan:plan,p_operator:operator,p_reason:reason}));
 else plan.preparedPublication={runId,operator:operator.trim(),reason:reason.trim()};
 const byPrompt=new Map(set.items.map((item,index)=>[item.prompt,index]));
 const models={
  async generate({day,evidence,failures}){
   if(failures.length)throw Error('A saved manuscript cannot be resampled.');
   const {difficulty,...content}=set.items[day.setPosition-1];
   if(content.scriptureReference!==evidence.source.locator)throw Error('Prepared source no longer matches the frozen plan.');
   return {content,model:'prepared-editorial',writerVersion:plan.writerVersion,writerPromptSha256:sha(content),usage:{totalTokens:0}};
  },
  async review({content}){
   return set.verifications[byPrompt.get(content.prompt)].reviews.map(data=>({data,usage:{totalTokens:0}}));
  },
  async reviewSet(items,{weekContext,scheduled:current}){
   if(!isDeepStrictEqual(items,set.items)||!isDeepStrictEqual(weekContext,week)||!isDeepStrictEqual(current,scheduled))throw Error('Questions or neighboring publications changed after preflight.');
   return set.reviews.map(review=>({...review,usage:{totalTokens:0}}));
  }
 };
 return ensureDailySets({db,models,config,now:new Date(date+'T12:00:00Z'),runwayDays:1,maxDaysPerRun:1,planForDate:()=>plan});
}

if(require.main===module){
 const [runId,date,operator,reason]=process.argv.slice(2);
 publishPrepared({db:require('../../config/supabase'),runId,date,operator,reason}).then(result=>{
  console.log(JSON.stringify(result));
  if(result.published!==1)process.exitCode=1;
 }).catch(error=>{console.error(error.message);process.exitCode=1;});
}
module.exports={publishPrepared};
