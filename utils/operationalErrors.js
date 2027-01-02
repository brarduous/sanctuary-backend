const { createHash } = require('node:crypto');

function safeField(value) {
  const text = String(value ?? '');
  return /^[a-zA-Z0-9_./: -]{1,160}$/.test(text) ? text : undefined;
}

// Only render known check names, numeric observations and calendar dates.
// Exception messages and child output can contain credentials or reader data.
function formatAlert(event, hour, diagnostic = {}) {
  const {workflow,code,status,model}=event;
  const lines=[];
  const addDates = dates => {
    const valid=Array.isArray(dates) ? dates.filter(d=>typeof d==='string' && /^\d{4}-\d{2}-\d{2}$/.test(d)) : [];
    if(valid.length)lines.push('Trivia needs a reviewed set for '+valid.join(', ')+'. Check exhausted attempts and available unplayed sets.');
  };
  if(workflow==='cron/dailyNewsSynopsis.js'){
    switch(diagnostic.reason){
      case 'review': lines.push('Daily News failed independent editorial review. The previous edition remains in place. Inspect the rejected claims in Render. No paid retry will run.'); break;
      case 'sources': lines.push('Daily News received no fresh excerpts. Check publisher feeds before the next edition.'); break;
      case 'reference': lines.push('Daily News used an invalid Scripture reference. Check the cited verse before the next edition.'); break;
      default: lines.push('Daily News generation failed. Check the edition status and model logs. Keep the daily reservation in place.');
    }
  }
  if(workflow==='cron/generateDiscoveries.js'){
    addDates(diagnostic.missing);
    if(!lines.length)lines.push('Trivia generation or delivery verification failed. Check the daily set and public bundle.');
  }
  if(workflow==='cron/appQuality.js'){
    const checks=diagnostic.checks || {};
    for(const [key,label] of Object.entries({public_brief:'Daily News',public_trivia:'Public Trivia',public_devotional:'Public devotional',devotional_runway:'Devotional schedule'})){
      const check=checks[key];
      if(!['warn','fail'].includes(check?.status))continue;
      if(key==='public_brief' && Number.isFinite(check.ageHours))lines.push('Daily News is '+Math.floor(check.ageHours)+' hours old. Check the latest edition and editorial review.');
      else lines.push(label+' check returned '+check.status+'. Verify availability and scheduled content.');
    }
    const trivia=checks.trivia_runway;
    if(Array.isArray(trivia?.missingDates))addDates(trivia.missingDates.filter(day=>!trivia.scheduledFallbacks?.[day]));
    if(diagnostic.privacy==='fail')lines.push('Privacy check failed. Review the app quality report immediately.');
    if(!lines.length)lines.push(diagnostic.kind==='content'?'Weekly editorial review needs attention. Inspect the content quality report.':'App quality verification failed. Check the probe results in Render.');
  }
  if(!lines.length)lines.push(workflow+' failed ('+code+').');
  const subject='Sanctuary — '+lines[0].split('. ')[0];
  const text=[...lines,'','Open Render logs for '+workflow+' during '+hour.replace('T',' ')+':00 UTC.',
    [code,status && 'status '+status,model].filter(Boolean).join(' · ')].join('\n');
  return {subject,text};
}

async function reportOperationalError(workflow, error, context = {}) {
  if (process.env.NODE_TEST_CONTEXT) return;
  const status = Number(error?.status) || undefined;
  const code = safeField(error?.code) || safeField(error?.name) || 'Error';
  const model = safeField(context.model);
  const requestId = safeField(context.requestId || error?.request_id);
  const event = { workflow: safeField(workflow) || 'backend', code, status, model, request_id: requestId };
  console.error('[Operational error]', JSON.stringify(event));

  const persist = async () => {
    const { error: dbError } = await require('../config/supabase').from('operational_errors')
      .insert(event).abortSignal(AbortSignal.timeout(3000));
    if (dbError) throw dbError;
  };
  const email = async () => {
    const to = process.env.OPERATIONAL_ALERT_EMAIL;
    const from = process.env.OPERATIONAL_ALERT_FROM;
    if (!to || !from || !process.env.RESEND_API_KEY) return;
    // Keep the message identical for a fingerprint within its deduplication window.
    const { request_id, ...group } = event;
    const hour = new Date().toISOString().slice(0, 13);
    const {subject,text} = formatAlert(group,hour,context.diagnostic);
    const key = createHash('sha256').update(text).digest('hex');
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + process.env.RESEND_API_KEY,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'sanctuary-error-' + key,
      },
      body: JSON.stringify({ from, to: [to], subject, text }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error('Resend status ' + response.status);
  };
  const outcomes = await Promise.allSettled([persist(), email()]);
  outcomes.forEach((outcome, index) => {
    if (outcome.status === 'rejected') {
      console.error('[Operational error reporting failed]', index === 0 ? 'database' : 'email');
    }
  });
}

module.exports = { reportOperationalError, formatAlert };
