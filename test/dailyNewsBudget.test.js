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
function pipeline({duplicate=false,accepted=true,existingStatus,existingTokens,existingError,finishReason='stop'}={}) {
 const calls=[],writes=[];
 const db={from(table){return {
   insert(payload){writes.push({table,payload}); if(table==='news_daily_generation_runs')return {error:duplicate ? {code:'23505'}:null};return {select:async()=>({data:[payload]})};},
   update(payload){
     writes.push({table,payload});
     if(payload.status !== 'started') return {eq:async()=>({error:null})};
     const filters={};
     const query={
       eq(key,value){filters[key]=value;return query;},
       like(key,value){filters.prefix=value.slice(0,-1);return query;},
       select(){return query;},
       async maybeSingle(){
         assert.equal(filters.edition_date,new Date().toISOString().slice(0,10));
         assert.equal(filters.status,'failed');
         const eligible=filters.prefix?existingError?.startsWith(filters.prefix):filters.error===undefined?filters.tokens===existingTokens:filters.error===existingError;
         return {data:filters.status===existingStatus && eligible ? {tokens:existingTokens,error:existingError} : null};
       }
     };
     return query;
   }
 };}};
 class OpenAI { constructor(options){assert.equal(options.maxRetries,0);this.chat={completions:{create:async request=>{calls.push(request);return {choices:[{finish_reason:finishReason,message:{content:'{}'}}],usage:{total_tokens:100}};}}};} }
 const module={exports:{}};
 const replacements={
  '@supabase/supabase-js':{createClient:()=>db},openai:OpenAI,dotenv:{config(){}},
  '../prompts':{getDailyNewsSynopsisPrompt:async()=> 'Daily news'},
  '../utils/newsBrief':{parseDailyEditionResponse:()=>({synopsis:'Summary',details:'Details',stories:[],thought_to_remember:'Thought',prayer:'Prayer',tokens:100})},
  '../utils/dailyNewsSources':{fetchDailyBriefSources:async()=>[{title:'Reported story'}]},
  '../utils/newsReaderReview':{reviewNewsReaderCopy:async(client,options)=>{calls.push(options);if(Array.isArray(accepted))return {accepted:accepted.shift(),issues:["Unsupported claim"],tokens:20};return {accepted,issues:accepted?[]:['Unsupported claim'],tokens:20};}},
  '../utils/modelRegistry':{chatCompletion:(client,_workflow,request)=>client.chat.completions.create(request)},
  '../utils/helpers':{logEvent:async()=>{}}
 };
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../cron/dailyNewsSynopsis.js'),'utf8'),{require:name=>{if(!(name in replacements))throw new Error(name);return replacements[name];},module,process:{env:{}},console:{log(){},error(){}},Date});
 return {run:module.exports.generateDailyNewsSynopsisFromLast24h,calls,writes};
}
test('duplicate daily invocation makes no model calls',async()=>{
 const p=pipeline({duplicate:true});await p.run();assert.equal(p.calls.length,0);
});
test('operator retries only a failed zero-token edition',async()=>{
 const failed=pipeline({duplicate:true,existingStatus:'failed',existingTokens:0});
 await failed.run({retryFailed:true});
 assert.equal(failed.calls.length,2);
 assert.ok(failed.writes.some(w=>w.payload.status==='completed' && w.payload.error===null));
 for(const [existingStatus,existingTokens] of [['started',0],['completed',0],['failed',100]]){
   const blocked=pipeline({duplicate:true,existingStatus,existingTokens});
   assert.equal((await blocked.run({retryFailed:true})).skipped,true);
   assert.equal(blocked.calls.length,0);
 }
});
test('explicit reference recovery preserves prior spend and only reclaims the original validation failure',async()=>{
 const options={duplicate:true,existingStatus:'failed',existingTokens:100};
 const exact=pipeline({...options,existingError:'Use a focused Scripture reference for the TLDR assessment.'});
 await exact.run({retryInvalidReference:true});
 assert.ok(exact.writes.some(w=>w.payload.status==='completed' && w.payload.tokens===220));
 const blocked=pipeline({...options,existingError:'Reference recovery failed: invalid reference'});
 assert.equal((await blocked.run({retryInvalidReference:true})).skipped,true);
 assert.equal(blocked.calls.length,0);
});
test('assessment recovery reclaims only the previous reference recovery review failure',async()=>{
 const options={duplicate:true,existingStatus:'failed',existingTokens:220};
 const allowed=pipeline({...options,existingError:'Reference recovery failed: Daily brief failed quality review: refine assessment'});
 await allowed.run({retryAssessmentReview:true});
 assert.ok(allowed.writes.some(w=>w.payload.status==='completed' && w.payload.tokens===340));
 const blocked=pipeline({...options,existingError:'Assessment review recovery failed: Daily brief failed quality review: refine assessment'});
 assert.equal((await blocked.run({retryAssessmentReview:true})).skipped,true);
});
test('daily generation makes one capped draft and one capped review',async()=>{
 const p=pipeline();await p.run();assert.equal(p.calls.length,2);assert.equal(p.calls[0].max_completion_tokens,6000);assert.equal(p.calls[1].maxTokens,2000);
 assert.equal(p.calls[0].response_format.json_schema.schema.properties.stories.items.properties.sourceReportIds.maxItems,1);
 const reference=p.calls[0].response_format.json_schema.schema.properties.stories.items.properties.christianAssessment.properties.scriptureReference;
 assert.match('Micah 6:8',new RegExp(reference.pattern));
 assert.doesNotMatch('Micah 6:6-10',new RegExp(reference.pattern));
 assert.ok(p.writes.some(w=>w.payload.status==='completed' && w.payload.tokens===120));
});
test('an incomplete draft records its usage without reviewing or publishing',async()=>{
 const p=pipeline({finishReason:'length'});
 await assert.rejects(p.run(),/completion budget/);
 assert.equal(p.calls.length,1);
 assert.ok(p.writes.some(w=>w.payload.status==='failed' && w.payload.tokens===100));
 assert.ok(!p.writes.some(w=>w.table==='daily_news_synopses'));
});
test('two rejected reviews preserve previous edition and stop',async()=>{
 const p=pipeline({accepted:false});await assert.rejects(p.run(),/Unsupported claim/);assert.equal(p.calls.length,4);
 assert.match(p.calls[2].messages[1].content,/Unsupported claim/);
 assert.ok(p.writes.some(w=>w.payload.status==="failed" && w.payload.tokens===240));
 assert.ok(!p.writes.some(w=>w.table==='daily_news_synopses'));assert.ok(p.writes.some(w=>w.payload.status==='failed'));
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
test('manual review retry is bounded and accounts for both attempts',async()=>{
 const options={duplicate:true,existingStatus:'failed',existingTokens:150,existingError:'Daily brief failed quality review: unsupported'};
 const p=pipeline({...options,accepted:false});
 await assert.rejects(p.run({retryReview:true}),/Unsupported claim/);
 const failure=p.writes.find(w=>w.payload.status==='failed').payload;
 assert.equal(failure.tokens,270);
 const second=pipeline({...options,existingError:failure.error});
 assert.equal((await second.run({retryReview:true})).skipped,true);
 assert.equal(second.calls.length,0);
});

test('only the independently approved rewrite publishes and both attempts count',async()=>{
 const p=pipeline({accepted:[false,true]});
 await p.run();
 assert.equal(p.calls.length,4);
 assert.equal(p.writes.filter(w=>w.table==='daily_news_synopses').length,1);
 assert.ok(p.writes.some(w=>w.payload.status==='completed' && w.payload.tokens===240));
});

test('guided recovery uses the prior critique once and cannot reclaim itself',async()=>{
 const failed={duplicate:true,existingStatus:'failed',existingTokens:240,existingError:'Editorial recovery failed: Daily brief failed quality review: missing principle'};
 const p=pipeline(failed);
 await p.run({retryRewrite:true});
 assert.match(p.calls[0].messages[1].content,/missing principle/);
 assert.ok(p.writes.some(w=>w.payload.status==='completed' && w.payload.tokens===360));
 const denied=pipeline({...failed,existingError:'Guided rewrite failed: Daily brief failed quality review: missing principle'});
 assert.equal((await denied.run({retryRewrite:true})).skipped,true);
 assert.equal(denied.calls.length,0);
});
