// Read-only UTC usage summary. No calls to generation, publishing or email.
const DAY = 86400000;

function summarize(rows) {
  const totals = rows.filter(row => Number.isSafeInteger(row.tokens) && row.tokens >= 0).map(row => row.tokens);
  return {
    days: rows.length,
    reportedTokens: totals.reduce((sum, value) => sum + value, 0),
    highestDailyTotal: totals.length ? Math.max(...totals) : null,
    unreported: rows.length - totals.length,
    reportedZero: totals.filter(value => value === 0).length,
  };
}

async function readNewsUsage(db, now = new Date()) {
  const day = now.toISOString().slice(0, 10);
  const start = new Date(now.getTime() - 30 * DAY).toISOString().slice(0, 10);
  const { data, error } = await db.from('news_daily_generation_runs')
    .select('edition_date,status,tokens').gte('edition_date', start).lte('edition_date', day)
    .order('edition_date', { ascending: true });
  if (error) throw error;
  const closed = data.filter(row => row.edition_date < day);
  const legacy = await db.from('scriptural_outlooks').select('id', { head: true, count: 'exact' })
    .gte('created_at', start + 'T00:00:00Z').lt('created_at', day + 'T00:00:00Z');
  if (legacy.error) throw legacy.error;
  return {
    checkedAt: now.toISOString(), start, exclusiveEnd: day,
    last30: summarize(closed),
    missingDates: 30 - closed.length,
    published: summarize(closed.filter(row => row.status === 'completed')),
    failed: summarize(closed.filter(row => row.status === 'failed')),
    unfinished: summarize(closed.filter(row => row.status === 'started')),
    legacyArticlesCreated: legacy.count,
    today: data.find(row => row.edition_date === day) ?? null,
    note: 'Reported tokens include inputs and completions. They may omit failed calls. Zero and missing totals do not prove zero spend. For billed credits use the provider usage report.',
  };
}

if (require.main === module) {
  readNewsUsage(require('../config/supabase'))
    .then(summary => console.log(JSON.stringify(summary, null, 2)))
    .catch(() => { console.error('Unable to verify News usage. Check database access.'); process.exitCode = 1; });
}
module.exports = { readNewsUsage };
