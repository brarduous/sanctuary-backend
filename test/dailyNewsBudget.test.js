const test = require('node:test');
const assert = require('node:assert/strict');
const {selectDailyBriefSources,MAX_SOURCES,MAX_EXCERPT_CHARS} = require('../utils/dailyNewsSources');
const now = Date.parse('2026-11-12T12:00:00Z');
const source = publisher => ({publisher,analysisEligible:true,publisherExcerpt:true});
const item = (id, changes={}) => ({title:[`Story ${id}`],link:[`https://example.com/${id}?utm_source=feed`],description:[`<p>${'Reported facts. '.repeat(100)}</p>`],pubDate:[new Date(now-3600000).toISOString()],...changes});
test('daily source input has a hard size bound and publisher diversity', () => {
 const selected=selectDailyBriefSources(['A','B','C'].map(publisher=>({source:source(publisher),items:Array.from({length:30},(_,i)=>item(`${publisher}-${i}`))})),now);
 assert.equal(selected.length,MAX_SOURCES);
 assert.deepEqual(selected.slice(0,3).map(s=>s.publisher),['A','B','C']);
 assert.ok(selected.every(s=>s.excerpt.length<=MAX_EXCERPT_CHARS && !s.excerpt.includes('<p>') && !s.url.includes('utm_')));
});
test('daily source input rejects stale, future, duplicate, short and unauthorized excerpts',()=>{
 const selected=selectDailyBriefSources([
  {source:source('A'),items:[item('good'),item('good'),item('stale',{pubDate:[new Date(now-86400001).toISOString()]}),item('future',{pubDate:[new Date(now+1).toISOString()]}),item('short',{description:['Headline only']}),item('bad',{link:['javascript:alert(1)']})]},
  {source:{...source('B'),analysisEligible:false},items:[item('unauthorized')]}
 ],now);
 assert.equal(selected.length,1); assert.equal(selected[0].title,'Story good');
});

const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');

// Use the real worker and independent review request. Only persistence, model
// transport, feeds and editorial input are faked. No external calls are possible.
function pipeline({duplicate=false,accepted=true,finishReason='stop',draftFailure,reviewFailure,
  claimError,empty=false,prompt='Daily news',reviewContent,largeCopy=false}={}) {
 const calls=[], writes=[], claims=new Set();
 let feeds=0;
 const db={from(table){return {
   insert(payload) {
     if (table==='news_daily_generation_runs') {
       if (claimError) return {error:claimError};
       if (duplicate || claims.has(payload.edition_date)) return {error:{code:'23505'}};
       claims.add(payload.edition_date);
       writes.push({table,payload});
       return {error:null};
     }
     writes.push({table,payload});
     return {select:async()=>({data:[payload]})};
   },
   update(payload) {
     assert.ok(['failed','completed'].includes(payload.status));
     writes.push({table,payload});
     return {eq:async()=>({error:null})};
   },
 };}};
 class OpenAI {
   constructor(options) {
     assert.equal(options.maxRetries,0);
     assert.equal(options.timeout,180000);
     this.chat={completions:{create:async (request,options)=>{
       calls.push(request);
       if(request.model==='news_writer-test') {
         if (draftFailure) throw draftFailure;
         return {choices:[{finish_reason:finishReason,message:{content:'{}'}}],usage:{total_tokens:100}};
       }
       assert.equal(request.model,'news_reviewer-test');
       assert.equal(options.maxRetries,0);
       if (reviewFailure) throw reviewFailure;
       const result={supported:accepted,biblicalContextSound:true,audienceFit:true,
         tldrIncludesChristianJudgment:true,issues:accepted?[]:['Unsupported claim']};
       const content=reviewContent??JSON.stringify(result);
       return {choices:[{finish_reason:'stop',message:{content}}],usage:{total_tokens:20}};
     }}};
   }
 }
 const registry={resolveModel:async role=>role+'-test',trackModelCall:(_role,_model,invoke)=>invoke()};
 const modules={
   '@supabase/supabase-js':{createClient:()=>db},openai:OpenAI,dotenv:{config(){}},
   '../prompts':{getDailyNewsSynopsisPrompt:async()=>prompt},
   '../utils/newsBrief':{parseDailyEditionResponse:(_text,tokens,sources)=>({
     synopsis:'Summary',details:largeCopy?'x'.repeat(81000):'Details',
     stories:[{sourceReports:sources,christianAssessment:{scriptureReference:'Micah 6:8'}}],
     thought_to_remember:'Thought',prayer:'Prayer',tokens,
   })},
   '../utils/dailyNewsSources':{fetchDailyBriefSources:async()=>{
     feeds++;
     return empty?[]:[{id:1,title:'Reported story',publisher:'Test',excerpt:'Evidence for review',url:'https://example.com/'+ 'x'.repeat(90000)}];
   }},
   './modelRegistry':registry,'../utils/modelRegistry':registry,
   './discoveryScripture':{scriptureEvidence:()=>({source:{excerpt:'Test scripture'}})},
   '../utils/helpers':{logEvent:async()=>{}},
 };
 function load(file) {
   const module={exports:{}};
   vm.runInNewContext(fs.readFileSync(path.join(__dirname,'..',file),'utf8'),{
     require:name=>{if(!Object.hasOwn(modules,name)) throw new Error('Unexpected dependency '+name);return modules[name];},
     module,process:{env:{}},console:{log(){},error(){}},Date,Buffer,
   });
   return module.exports;
 }
 modules['../utils/newsReaderReview']=load('utils/newsReaderReview.js');
 const run=load('cron/dailyNewsSynopsis.js').generateDailyNewsSynopsisFromLast24h;
 return {run,calls,writes,get feeds(){return feeds;}};
}

test('one UTC claim admits only one worker under overlap, late calls and duplicate cron delivery',async()=>{
 const p=pipeline();
 const results=await Promise.all(Array.from({length:12},()=>p.run()));
 assert.equal(results.filter(r=>r?.skipped).length,11);
 assert.equal(p.feeds,1);
 assert.equal(p.calls.length,2);
 assert.equal(p.writes.filter(w=>w.table==='daily_news_synopses').length,1);
 assert.equal((await p.run()).skipped,true);
 assert.equal(p.calls.length,2);
});
test('existing claims and retired operator recovery switches cannot start a paid attempt',async()=>{
 for (const duplicate of [false,true]) {
   const p=pipeline({duplicate});
   for (const key of ['retryReview','retryFailed','retryInvalidReference','retryAssessmentReview','retryRewrite','retry']) {
     assert.equal((await p.run({[key]:true})).skipped,true);
   }
   if (duplicate) assert.equal((await p.run()).skipped,true);
   assert.equal(p.calls.length,0);assert.equal(p.feeds,0);assert.equal(p.writes.length,0);
 }
});
test('an unavailable budget ledger, missing reports or oversized input causes no paid calls',async()=>{
 for(const opts of [{claimError:new Error('offline')},{empty:true},{prompt:'é'.repeat(40000)}]){
   const p=pipeline(opts);
   await assert.rejects(p.run(),/offline|No fresh|byte budget/);
   assert.equal(p.calls.length,0);
   assert.ok(!p.writes.some(w=>w.table==='daily_news_synopses'));
 }
});
test('a missing model or a timeout still consumes the daily reservation',async()=>{
 for (const draftFailure of [Object.assign(new Error('unknown model'),{status:404}),new Error('timeout')]){
   const p=pipeline({draftFailure});
   await assert.rejects(p.run(),/unknown model|timeout/);
   assert.equal((await p.run()).skipped,true);
   assert.equal((await p.run({retryFailed:true})).skipped,true);
   assert.equal(p.calls.length,1);
   assert.ok(p.writes.some(w=>w.payload.status==='failed'&&w.payload.tokens===null));
 }
});
test('daily generation makes one capped draft and one capped independent review',async()=>{
 const p=pipeline();await p.run();
 assert.deepEqual(p.calls.map(c=>c.max_completion_tokens),[6000,2000]);
 assert.equal(p.calls[0].response_format.json_schema.schema.properties.stories.items.properties.sourceReportIds.maxItems,1);
 const reference=p.calls[0].response_format.json_schema.schema.properties.stories.items.properties.christianAssessment.properties.scriptureReference;
 assert.match('Micah 6:8',new RegExp(reference.pattern));
 assert.doesNotMatch('Micah 6:6-10',new RegExp(reference.pattern));
 assert.ok(p.writes.some(w=>w.payload.status==='completed' && w.payload.tokens===120));
 for(const call of p.calls){
   const content=call.messages[1].content;
   assert.doesNotMatch(content,/example\.com/);
   assert.equal(content.split('Evidence for review').length,2);
 }
 const review=JSON.parse(p.calls[1].messages[1].content);
 assert.deepEqual(review.copy.stories[0].sourceReportIds,[1]);
 assert.equal(review.source[0].id,1);
 const stored=p.writes.find(w=>w.table==='daily_news_synopses').payload[0];
 assert.equal(stored.stories[0].sourceReports[0].url,stored.sources[0].url);
 assert.match(stored.sources[0].url,/^https:\/\/example\.com/);
});
test('an incomplete draft records usage without reviewing or publishing',async()=>{
 const p=pipeline({finishReason:'length'});
 await assert.rejects(p.run(),/completion budget/);
 assert.equal(p.calls.length,1);
 assert.ok(p.writes.some(w=>w.payload.status==='failed'&&w.payload.tokens===100));
 assert.ok(!p.writes.some(w=>w.table==='daily_news_synopses'));
});
test('review rejection, invalid responses, timeouts and oversized copy never trigger rewrites',async()=>{
 for(const [options,expected,known] of [[{accepted:false},2,120],[{reviewContent:'bad json'},2,120],
    [{reviewFailure:new Error('timeout')},2,100],[{largeCopy:true},1,100]]) {
   const p=pipeline(options);
   await assert.rejects(p.run(),/Unsupported claim|JSON|timeout|byte budget/);
   assert.equal((await p.run()).skipped,true);
   assert.equal(p.calls.length,expected);
   assert.ok(p.writes.some(w=>w.payload.status==='failed' && w.payload.tokens===known));
   assert.ok(!p.writes.some(w=>w.table==='daily_news_synopses'));
 }
});
test('email renders the shared edition and safely links to original reporting without article outlooks',()=>{
 const module={exports:{}};
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../services/newsletter.js'),'utf8'),{module,process:{env:{}},Buffer,require:name=> name==='../config/supabase'?{}:name==='resend'?{Resend:class {}}:require(name)});
 const html=module.exports.briefingHtml({date:'2026-11-12',synopsis:{synopsis:'Daily summary',details:'Richer <context>',sources:[{title:'Original',publisher:'Publisher',url:'https://example.com/story'},{title:'Unsafe',url:'javascript:alert(1)'}]},unsubscribeToken:'test'});
 assert.match(html,/Richer &lt;context&gt;/);assert.match(html,/https:\/\/example.com\/story/);assert.doesNotMatch(html,/javascript:|\/article\//);
});
test('edition citations use only supplied report IDs and never invent internal article links',()=>{
 const {parseDailyEditionResponse}=require('../utils/newsBrief');
 const story={headline:'Neighbors share food',summary:'Neighbors organized a food collection for local families.',christianAssessment:{verdict:'aligned',focusType:'reported_conduct',focus:'Sharing food with neighbors',reason:'Practical care for neighbors reflects the call to show mercy.',scriptureReference:'Micah 6:8'},sourceReportIds:[1]};
 const content={synopsis:'Daily',details:'Reporting details',thought_to_remember:'Remember mercy',prayer:'Help us care',stories:[story]};
 const sources=[{id:1,title:'Original',url:'https://example.com/story',publisher:'Publisher'}];
 const parsed=parseDailyEditionResponse(JSON.stringify(content),100,sources);
 assert.equal(parsed.stories[0].sourceReports[0].url,sources[0].url);assert.equal(parsed.stories[0].sourceArticles,undefined);
 assert.throws(()=>parseDailyEditionResponse(JSON.stringify({...content,stories:[{...story,sourceReportIds:[999]}]}),100,sources),/supplied source/);
});
test('queued article and brief rewrites are protected without paid model calls',async()=>{
 const {runReplacements}=require('../services/contentQualityReplacement');
 let paid=0;const jobs=[{id:1,kind:'news'},{id:2,kind:'daily_brief'}],actions=[];
 const db={rpc:async(name,args)=>name==='content_quality_claim'?{data:jobs.shift()||null}:{data:actions.push(args.p_action)}};
 const result=await runReplacements({db,client:{chat:{completions:{create:async()=>{paid++;throw Error('Unexpected paid call');}}}},scanPending:false,limit:3});
 assert.equal(paid,0);assert.equal(result.protected,2);assert.deepEqual(actions,['protected','protected']);
});

test('usage report separates today, missing usage, failures and legacy article creation without writes', async () => {
  const {readNewsUsage}=require('../scripts/newsUsage');
  const rows=[
    {edition_date:'2026-12-03',status:'completed',tokens:13000},
    {edition_date:'2026-12-04',status:'failed',tokens:null},
    {edition_date:'2026-12-05',status:'failed',tokens:0},
    {edition_date:'2026-12-06',status:'started',tokens:null},
    {edition_date:'2027-01-02',status:'failed',tokens:20000},
  ];
  const db={from(table){return {
    select(fields,options){
      if(table==='news_daily_generation_runs')assert.equal(fields,'edition_date,status,tokens');
      else {assert.equal(table,'scriptural_outlooks');assert.deepEqual(options,{head:true,count:'exact'});}
      return this;
    },
    gte(key,val){assert.equal(val,key==='created_at'?'2026-12-03T00:00:00Z':'2026-12-03');return this;},
    lte(key,val){assert.equal(key,'edition_date');assert.equal(val,'2027-01-02');return this;},
    lt(key,val){assert.equal(key,'created_at');assert.equal(val,'2027-01-02T00:00:00Z');return {count:0};},
    order(){return {data:rows};},
  };}};
  const report=await readNewsUsage(db,new Date('2027-01-02T23:59:59Z'));
  assert.equal(report.today.tokens,20000);
  assert.equal(report.last30.reportedTokens,13000);
  assert.equal(report.missingDates,26);
  assert.equal(report.failed.reportedZero,1);
  assert.equal(report.failed.unreported,1);
  assert.equal(report.unfinished.days,1);
  assert.equal(report.legacyArticlesCreated,0);
});
