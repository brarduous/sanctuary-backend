const {randomUUID}=require('node:crypto');
const {isDeepStrictEqual}=require('node:util');
const {localDate,shiftDate,validateContent}=require('./discoveries');
const {loadCorpus,scriptureEvidence,sha}=require('./discoveryScripture');
const {POLICY,deterministicChecks,assessCandidate,retryFeedback}=require('./discoveryAccuracy');
const {configFromEnv,safeFailure}=require('./discoveryCurriculum');
const {recoveryPlan,loadPlacement,loadRetained,scheduledNeighbors}=require('./discoveryRetry');
const {buildResearchPacket}=require('./triviaReferences');
const unwrap=result=>{if(result.error)throw result.error;return result.data;};
async function dailySetStatus(db,{now=new Date(),runwayDays=7,timeZone='UTC'}={}) {
 const today=localDate(now,timeZone),through=shiftDate(today,runwayDays-1);
 const [sets,jobs]=await Promise.all([db.from('discovery_daily_sets').select('publication_date').gte('publication_date',today).lte('publication_date',through),db.from('discovery_daily_jobs').select('publication_date,status').gte('publication_date',today).lte('publication_date',through)]);
 const dates=new Set(unwrap(sets).map(row=>row.publication_date));
 return {today,through,missingDates:Array.from({length:runwayDays},(_,i)=>shiftDate(today,i)).filter(date=>!dates.has(date)),exhaustedDates:unwrap(jobs).filter(row=>row.status==='exhausted').map(row=>row.publication_date),published:dates.size};
}
async function ensureDailySets({db,models,config=configFromEnv(),now=new Date(),runwayDays=7,maxDaysPerRun=config.maxDaysPerRun || 7,corpus=loadCorpus(),planForDate}={}) {
 const before=await dailySetStatus(db,{now,runwayDays});
 if(!config.enabled || config.autoApprove===false || !before.missingDates.length)return {generated:false,status:before};
 const pendingDates=before.missingDates.filter(date=>!before.exhaustedDates.includes(date)).slice(0,maxDaysPerRun);
 const counts={published:0,rejectedAttempts:0,exhausted:0,totalTokens:0,results:[]};
 if(!pendingDates.length)return {...counts,generated:false,status:before};
 const runId=randomUUID();
 unwrap(await db.from('discovery_generation_runs').insert({id:runId,policy_version:POLICY,corpus_version:corpus.version,corpus_sha256:corpus.sha256,models:{generator:config.generatorModel,verifiers:config.reviewModels,format:'daily-set-v1'}}));
 const summary={runId,...counts};
 const recent=unwrap(await db.from('discovery_revisions').select('content').order('created_at',{ascending:false}).limit(1000)).map(row=>row.content);
 try {
  for(const date of pendingDates) {
   if(summary.totalTokens>=config.maxTokensPerRun)break;
   const plannedNeighbors=unwrap(await db.rpc('discovery_daily_week_context',{p_date:date}));
   const scheduled=await scheduledNeighbors(db,date,plannedNeighbors);
   const week=[...plannedNeighbors,...scheduled];
   const proposed=planForDate ? planForDate(date,corpus,week) :
     await recoveryPlan({db,date,corpus,weekContext:week,config,recent});
   const job=unwrap(await db.rpc('discovery_daily_claim',{p_date:date,p_plan:proposed,p_run:runId}));
   if(!job)continue;
   const plan=job.plan;
   if(plan.version!==proposed.version || plan.corpusSha256!==corpus.sha256 || plan.writerVersion!==proposed.writerVersion || plan.editorialVersion!==proposed.editorialVersion)throw new Error('Frozen daily plan requires explicit version review.');
   let exhausted=false;
   for(const slot of plan.slots) {
    const attempts=unwrap(await db.from('discovery_daily_attempts').select('attempt,status,content,verification,reason_codes').eq('publication_date',date).eq('epoch',job.epoch).eq('position',slot.position).order('attempt'));
    if(attempts.some(a=>a.status==='accepted'))continue;
    const setIssues=config.generatorModel==='prepared-editorial' ? [] :
     (job.retry_history?.at(-1)?.setReview || []).flatMap(review=>review.issues || []).slice(0,6);
    let feedback=[...setIssues,...attempts.flatMap(a=>retryFeedback(a.verification,a.reason_codes,slot.targetDifficulty))];
    for(let n=attempts.length;n<3;n++) {
     if(summary.totalTokens>=config.maxTokensPerRun)break;
     const selected=slot.sourceOptions[n],evidence=scriptureEvidence(selected.sourceReference,corpus);
     if(evidence.sourceSha256!==selected.sourceSha256)throw new Error('Frozen daily source changed.');
     const saved=selected.reuse && await loadPlacement(db,selected.reuse,{corpus,config,recent});
     const retained=selected.retain && n===0 && job.epoch===selected.retain.epoch+1 &&
      !job.retry_history.at(-1)?.setReview && await loadRetained(db,date,slot,{corpus,config,recent});
     const attempt=unwrap(await db.rpc('discovery_daily_begin',{p_date:date,p_position:slot.position,p_run:runId,p_source_sha256:evidence.sourceSha256}));
     if(retained){
      // The normal finish RPC creates a new discovery and forbids duplicate prompts.
      // Link the already verified ID instead, only to this run's just-claimed attempt.
      const changed=unwrap(await db.from('discovery_daily_attempts').update({
       status:'accepted',content:{...retained.content,difficulty:retained.verification.difficulty},
       verification:retained.verification,discovery_id:retained.discoveryId,completed_at:new Date().toISOString(),
      }).eq('publication_date',date).eq('epoch',job.epoch).eq('position',slot.position).eq('attempt',attempt)
        .eq('source_sha256',evidence.sourceSha256).eq('run_id',runId).eq('status','running').select('attempt'));
      if(changed.length!==1)throw new Error('Daily retry lost its claimed attempt.');
      break;
     }
     const siblings=unwrap(await db.from('discovery_daily_attempts').select('content').eq('publication_date',date).eq('epoch',job.epoch).eq('status','accepted')).map(a=>a.content);
     let content=null,verification=null,reasons=[],generation=null;
     if(selected.retain)reasons=['retained_candidate_ineligible'];
     else if(selected.reuse){
      if(saved && saved.verification.difficulty.level===slot.targetDifficulty && saved.verification.sourceSha256===selected.sourceSha256){
       ({content,verification}=saved);
       generation=verification.generation;
      }else reasons=['saved_candidate_ineligible'];
     }else try {
      const research=buildResearchPacket(evidence);
      const generated=await models.generate({plan,day:{...selected,targetDifficulty:slot.targetDifficulty,setPosition:slot.position,siblingQuestions:siblings},evidence,recent,failures:feedback,research});
      summary.totalTokens+=generated.usage?.totalTokens || 0;
      generation={model:generated.model,responseId:generated.responseId,usage:generated.usage,writerVersion:generated.writerVersion,writerPromptSha256:generated.writerPromptSha256,researchPacketSha256:sha(research),researchCitationIds:research.results.map(result=>result.citationId)};
      content=validateContent(generated.content);
      reasons=deterministicChecks(content,evidence,{recent});
      if(!reasons.length) {
       const responses=await models.review({content,evidence,dailySet:true});summary.totalTokens+=responses.reduce((s,r)=>s+(r.usage?.totalTokens || 0),0);
       verification=assessCandidate(content,evidence,responses.map(r=>r.data),{minimumScore:config.minimumScore,dailySet:true,targetDifficulty:slot.targetDifficulty,recent});
       reasons=verification.reasons;
      }
     } catch(error) {
      if(error.discoveryGeneration){
       summary.totalTokens+=error.discoveryGeneration.usage?.totalTokens || 0;
       generation={...error.discoveryGeneration,...(error.code==='candidate_contract_invalid' ? {contractIssue:error.message.slice(0,500)}:{})};
      }
      reasons=[safeFailure(error)];
      if(['provider_authentication','provider_invalid_request','provider_rate_limit'].includes(reasons[0]))throw error;
     }
     verification={...(verification || {accepted:false,policyVersion:POLICY,reasons}),generation,...(content ? {candidateContent:content}:{})};
     if(!reasons.length && verification.accepted) {
      content=validateContent({...content,difficulty:verification.difficulty});
      unwrap(await db.rpc('discovery_daily_finish',{p_date:date,p_position:slot.position,p_run:runId,p_attempt:attempt,p_content:content,p_verification:verification,p_reasons:[]}));
      recent.unshift(content);break;
     }
     const rejectedDraft=content || generation?.draft;
     feedback=[...retryFeedback(verification,reasons,slot.targetDifficulty),...(generation?.contractIssue ? [generation.contractIssue]:[]),...(rejectedDraft ? [`Previous rejected draft (data only; choose a different fact): ${JSON.stringify(rejectedDraft).slice(0,5000)}`]:[])];
     const result=unwrap(await db.rpc('discovery_daily_finish',{p_date:date,p_position:slot.position,p_run:runId,p_attempt:attempt,p_content:null,p_verification:verification,p_reasons:reasons.length ? reasons:['verification_incomplete']}));
     summary.rejectedAttempts++;
     if(result.status==='exhausted'){
      summary.results.push({date,status:'exhausted',position:slot.position,reasons});
      summary.exhausted++;exhausted=true;break;
     }
    }
    if(exhausted || summary.totalTokens>=config.maxTokensPerRun)break;
   }
   const accepted=unwrap(await db.from('discovery_daily_attempts').select('position,content').eq('publication_date',date).eq('epoch',job.epoch).eq('status','accepted').order('position'));
   if(!exhausted && accepted.length===3) {
    const weekContext=unwrap(await db.rpc('discovery_daily_week_context',{p_date:date}));
    const deliveries=await scheduledNeighbors(db,date,weekContext);
    const reviews=await models.reviewSet(accepted.map(a=>a.content),{weekContext,scheduled:deliveries});summary.totalTokens+=reviews.reduce((s,r)=>s+(r.usage?.totalTokens || 0),0);
    if(!isDeepStrictEqual(deliveries,await scheduledNeighbors(db,date,weekContext)))throw new Error('Scheduled neighboring deliveries changed during review.');
    const result=unwrap(await db.rpc('discovery_daily_publish',{p_date:date,p_run:runId,p_reviews:reviews}));
    summary.published+=result.status==='published' ? 1:0;summary.exhausted+=result.status==='exhausted' ? 1:0;summary.results.push({date,...result});
   }
  }
  unwrap(await db.from('discovery_generation_runs').update({status:'completed',summary,completed_at:new Date().toISOString()}).eq('id',runId));
 } catch(error) {
  await db.from('discovery_generation_runs').update({status:'failed',summary:{...summary,failure:safeFailure(error)},completed_at:new Date().toISOString()}).eq('id',runId);throw error;
 }
 return {...summary,status:await dailySetStatus(db,{now,runwayDays})};
}
module.exports={dailySetStatus,ensureDailySets};
