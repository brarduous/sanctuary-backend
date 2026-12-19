require('dotenv').config();
const {configFromEnv,curriculumStatus}=require('../utils/discoveryCurriculum');
async function getDiscoveryCurriculumStatus() {
  const config=configFromEnv();
  const db=require('../config/supabase');
  const legacy=await curriculumStatus(db,{runwayDays:config.runwayDays}),dailySets=await require('../utils/discoveryDailySets').dailySetStatus(db);
  return {healthy:dailySets.missingDates.length===0 && dailySets.exhaustedDates.length===0,dailySets,legacy};
}
async function generateDiscoveries() {
  const config=configFromEnv();
  // Provision the cron before migrations without touching an older database.
  if(!config.enabled)return {generated:false,reason:'disabled'};
  const { resolveModel } = require('../utils/modelRegistry');
  const {createDiscoveryModels}=require('../utils/discoveryModels');
  const db = require('../config/supabase');
  const [generatorModel, verifier, adversarial] = await Promise.all([
    resolveModel('discovery_writer'), resolveModel('discovery_verifier'), resolveModel('discovery_adversarial'),
  ]);
  if (verifier === adversarial) throw new Error('Discovery requires two distinct verification models.');
  const resolvedConfig={ ...config, generatorModel, reviewModels: [verifier, adversarial] };
  const models = createDiscoveryModels(resolvedConfig);
  // Cover tomorrow's seven-day probe before midnight Eastern rolls the window.
  const dailySets=await require('../utils/discoveryDailySets').ensureDailySets({db,models,config:resolvedConfig,runwayDays:8});
  dailySets.status=await require('../utils/discoveryDelivery').reserveFallbacks(db,dailySets.status);
  return {generated:dailySets.published>0,dailySets,status:dailySets.status};
}
async function discoveryRunHealth(status,{now=new Date(),through=process.env.DISCOVERY_RECYCLE_THROUGH,fetcher=fetch,baseUrl=process.env.QUALITY_API_BASE_URL || 'https://api.sanctuaryapp.us'}={}){
  if(!status?.missingDates?.length && !status?.exhaustedDates?.length)return {status:'pass'};
  const {date,localDate}=require('../utils/discoveries');
  const presentationDate=localDate(now,'America/New_York');
  const gaps=[...new Set([...status.missingDates,...status.exhaustedDates])];
  const scheduled=day=>status.exhaustedDates.includes(day) && date(status.scheduledFallbacks?.[day]) && status.scheduledFallbacks[day]<day;
  if(gaps.every(day=>day>presentationDate && scheduled(day)))return {status:'warn',scheduledFallbacks:status.scheduledFallbacks};
  if((!date(through) && !scheduled(presentationDate)) || status.today!==presentationDate || !status.missingDates.includes(presentationDate) ||
     gaps.some(day=>!scheduled(day) && (!date(through) || day>through || !status.exhaustedDates.includes(day))))return {status:'fail'};
  try{
    const response=await fetcher(`${baseUrl}/api/v1/discoveries/bundle?dailySet=1&timeZone=America%2FNew_York`,{signal:AbortSignal.timeout(10000)});
    if(response.ok){
      const {publicTriviaStatus}=require('../utils/discoveryDelivery');
      const trivia=publicTriviaStatus(await response.json(),presentationDate);
      if(trivia.reviewedFallback)return {status:'warn',reviewedFallback:true,sourceDate:trivia.sourceDate,through};
    }
  }catch{
    return {status:'fail',reason:'Could not verify public Trivia fallback.'};
  }
  return {status:'fail',reason:'Public Trivia fallback did not provide a complete reviewed set.'};
}
if(require.main===module) {
  const statusOnly=process.argv.includes('--status');
  (statusOnly ? getDiscoveryCurriculumStatus():generateDiscoveries()).then(async result=>{
    if(statusOnly){
      console.log('[Daily Discovery]',JSON.stringify(result));
      if(!result.healthy)process.exitCode=1;
      return;
    }
    const health=await discoveryRunHealth(result.status);
    console.log('[Daily Discovery]',JSON.stringify({...result,health}));
    if(health.status==='fail'){
      process.send?.({missing:result.status.missingDates.filter(day=>!result.status.scheduledFallbacks?.[day])});
      process.exitCode=1;
    }
  }).catch(error=>{console.error('[Daily Discovery] Job failed:',error.message);process.exitCode=1;});
}
module.exports={getDiscoveryCurriculumStatus,generateDiscoveries,discoveryRunHealth};
