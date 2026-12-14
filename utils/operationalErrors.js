const { createHash } = require('node:crypto');

function safeField(value) {
  const text = String(value ?? '');
  return /^[a-zA-Z0-9_./: -]{1,160}$/.test(text) ? text : undefined;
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
    const text = JSON.stringify({ ...group, hour_utc: hour }, null, 2);
    const key = createHash('sha256').update(text).digest('hex');
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + process.env.RESEND_API_KEY,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'sanctuary-error-' + key,
      },
      body: JSON.stringify({ from, to: [to], subject: 'Sanctuary error in ' + event.workflow, text }),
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

module.exports = { reportOperationalError };
