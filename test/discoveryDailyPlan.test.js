const test=require('node:test'),assert=require('node:assert/strict');
const {buildDailySetPlan}=require('../utils/discoveryDailyPlan');
const {shiftDate}=require('../utils/discoveries');
test('scheduled plans freeze nine distinct chapter options and remain deterministic across two months',()=>{
 for(let i=0;i<60;i++){
  const date=shiftDate('2026-10-30',i),plan=buildDailySetPlan(date);
  assert.deepEqual(plan,buildDailySetPlan(date));
  assert.deepEqual(plan.slots.map(s=>s.targetDifficulty),['easy','moderate','challenging']);
  const sources=plan.slots.flatMap(s=>s.sourceOptions);
  assert.equal(new Set(sources.map(s=>s.sourceReference.replace(/:\d.*$/,''))).size,9);
  assert.ok(sources.every(s=>s.sourceSha256.length===64));
 }
});

test('new plans prioritize chapters absent from the published week',()=>{
 const date='2026-12-23',original=buildDailySetPlan(date);
 const recent=original.slots[0].sourceOptions.map(({sourceReference})=>({content:{scriptureReference:sourceReference}}));
 const revised=buildDailySetPlan(date,undefined,recent);
 const chapters=plan=>plan.slots.flatMap(slot=>slot.sourceOptions.map(option=>option.sourceReference.replace(/:\d.*$/,'')));
 assert.ok(revised.slots[0].sourceOptions.every(option=>!recent.some(row=>row.content.scriptureReference===option.sourceReference)));
 assert.equal(new Set(chapters(revised)).size,9);
 assert.deepEqual(revised,buildDailySetPlan(date,undefined,recent));
});

test('daily reviewers receive the publication threshold and ordinary reviews keep their own rubric',()=>{
 const {REVIEWER,DAILY_REVIEWER}=require('../utils/discoveryModels');
 assert.match(DAILY_REVIEWER,/7\/8 with fairChallenge=2/);
 assert.doesNotMatch(DAILY_REVIEWER,/at least 6\/8/);
 assert.match(REVIEWER,/at least 6\/8/);
});
