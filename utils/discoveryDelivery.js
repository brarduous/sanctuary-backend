const {date,localDate}=require('./discoveries');
function recycleForDate(runtime,day,through=process.env.DISCOVERY_RECYCLE_THROUGH){
 return Boolean(runtime?.recycle_unplayed_sets && (!through || (date(through) && day<=through)));
}
function publicTriviaStatus(data,presentationDate){
 const {enabled,items}=data || {};
 if(!enabled)return {status:'disabled',reason:'Public rollout disabled; no availability claim.'};
 const complete=Array.isArray(items) && items.length===3 &&
  new Set(items.map(item=>item?.id).filter(Boolean)).size===3 &&
  items.every(item=>item.publicationDate===presentationDate) &&
  [1,2,3].every(position=>items.some(item=>item.setPosition===position));
 const sourceDate=complete && items[0].sourcePublicationDate;
 const fallback=date(sourceDate) && sourceDate<presentationDate &&
  items.every(item=>item.sourcePublicationDate===sourceDate);
 return {
  status:complete?'pass':'fail',visibleItems:Array.isArray(items)?items.length:0,
  ...(fallback?{reviewedFallback:true,sourceDate}:{})
 };
}
// A planned delivery is a complete previously published set, never a new publication.
async function scheduledFallback(db,day) {
 const read=async query=>{const {data,error}=await query;if(error)throw error;return data;};
 const rows=await read(db.from('discovery_delivery_items').select('publication_date,source_publication_date,discovery_id,revision,position').eq('publication_date',day));
 const source=rows[0]?.source_publication_date;
 if(rows.length!==3 || !date(source) || source>=day ||
    !rows.every(row=>row.source_publication_date===source) ||
    ![1,2,3].every(position=>rows.some(row=>row.position===position)))return [];
 const ids=rows.map(row=>row.discovery_id);
 if(new Set(ids).size!==3)return [];
 const [parents,revisions]=await Promise.all([
  read(db.from('discoveries').select('id,withdrawn,correction_notice').in('id',ids)),
  read(db.from('discovery_revisions').select('discovery_id,revision').in('discovery_id',ids))
 ]);
 return rows.every(row=>parents.some(p=>p.id===row.discovery_id && !p.withdrawn && !p.correction_notice) &&
  revisions.some(r=>r.discovery_id===row.discovery_id && r.revision===row.revision))
  ? rows.sort((a,b)=>a.position-b.position):[];
}
async function withScheduledFallbacks(db,status){
 if(!status?.exhaustedDates?.length)return status;
 const settings=await db.from('discovery_runtime_settings').select('enabled,recycle_unplayed_sets').eq('singleton',true).maybeSingle();
 if(settings.error)throw settings.error;
 if(!settings.data?.enabled || !settings.data.recycle_unplayed_sets)return status;
 const scheduledFallbacks={};
 for(const day of status.exhaustedDates){
  if(!status.missingDates.includes(day))continue;
  const rows=await scheduledFallback(db,day);
  if(rows.length)scheduledFallbacks[day]=rows[0].source_publication_date;
 }
 return {...status,scheduledFallbacks};
}
async function completionDate(db,userId,timeZone){
 if(timeZone)return localDate(new Date(),String(timeZone));
 const r=await db.from('user_profiles').select('notification_time_zone').eq('user_id',userId).maybeSingle();
 if(r.error&&!['42703','PGRST204'].includes(r.error.code))throw r.error;
 return localDate(new Date(),r.data?.notification_time_zone||'America/New_York');
}
async function deliveryHistory(db,dates){
 const rows=[];
 const unique=[...new Set(dates.filter(Boolean))];
 for(let offset=0;offset<unique.length;offset+=100){
  const r=await db.from('discovery_delivery_items').select('publication_date,discovery_id,source_publication_date').in('publication_date',unique.slice(offset,offset+100));
  if(r.error){if(['42P01','PGRST205'].includes(r.error.code))return [];throw r.error;}
  rows.push(...(r.data||[]));
 }
 return rows;
}
function participationDate(row,deliveries){
 const original=row.original_puzzle_date||row.puzzle_date;
 if(![1,2,3].includes(row.set_position)||!['answered','revealed'].includes(row.mode))return null;
 if(original===row.local_date)return row.local_date;
 return deliveries.some(item=>item.publication_date===row.local_date&&item.discovery_id===row.discovery_id&&item.source_publication_date===original)?row.local_date:null;
}
// Presentation aliases never replace canonical award identity or play dates.
async function presentCompletions(db,rows,today){
 const deliveries=await deliveryHistory(db,[today,...rows.map(row=>row.local_date)]);
 const active=new Map(deliveries.filter(row=>row.publication_date===today).map(row=>[row.discovery_id,row.source_publication_date]));
 return rows.map(row=>{
  const original=row.original_puzzle_date||row.puzzle_date;
  return {...row,original_puzzle_date:original,daily_play_date:participationDate(row,deliveries),...(active.has(row.discovery_id)&&original===active.get(row.discovery_id)?{puzzle_date:today}:{})};
 });
}
module.exports={scheduledFallback,withScheduledFallbacks,recycleForDate,publicTriviaStatus,presentCompletions,completionDate,deliveryHistory,participationDate};
