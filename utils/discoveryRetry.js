const { isDeepStrictEqual } = require('node:util');
const { shiftDate, validateContent } = require('./discoveries');
const { assessCandidate, POLICY } = require('./discoveryAccuracy');
const { chapterOf, buildDailySetPlan } = require('./discoveryDailyPlan');
const { loadCorpus, scriptureEvidence, sha, normalize } = require('./discoveryScripture');
const { configFromEnv } = require('./discoveryCurriculum');
const { resolveModel } = require('./modelRegistry');

const mismatch = 'daily_set_difficulty_mismatch';
const fields = 'publication_date,epoch,position,attempt,status,reason_codes,verification,source_sha256';
const unwrap = result => { if (result.error) throw result.error; return result.data; };

// The publication RPC binds the exact canonical week. Also show the editors
// what players will actually see on dates covered by an older reviewed set.
async function scheduledNeighbors(db, date, weekContext) {
  const dates = Array.from({ length: 13 }, (_, i) => shiftDate(date, i - 6))
    .filter(day => day !== date && !weekContext.some(row => row.date === day));
  if (!dates.length) return [];
  const result = await db.from('discovery_delivery_items')
    .select('publication_date,source_publication_date,position,discovery_id,revision').in('publication_date', dates);
  if (['42P01', 'PGRST205'].includes(result.error?.code)) return [];
  const rows = unwrap(result);
  if (!rows.length) return [];
  const revisions = unwrap(await db.from('discovery_revisions').select('discovery_id,revision,content')
    .in('discovery_id', [...new Set(rows.map(row => row.discovery_id))]));
  return rows.map(row => ({
    date: row.publication_date, sourceDate: row.source_publication_date, position: row.position,
    content: revisions.find(r => r.discovery_id === row.discovery_id && r.revision === row.revision)?.content,
  })).filter(row => row.content).sort((a, b) => a.date.localeCompare(b.date) || a.position - b.position);
}

// The independent reviewers never see a target. Their original raw assessments
// can support a different slot, but never erase an evidence or craft rejection.
function reassessPlacement(row, { corpus, recent, config }) {
  const v = row?.verification;
  if (row?.status !== 'rejected' || !isDeepStrictEqual(row.reason_codes, [mismatch]) ||
      !isDeepStrictEqual(v?.reasons, [mismatch]) || v.accepted !== false || v.policyVersion !== POLICY ||
      !v.candidateContent || !Array.isArray(v.reviews) || v.reviews.length !== 2 ||
      !v.reviews.every(r => config.reviewModels.includes(r.requestedModel))) return null;
  try {
    const content = validateContent(v.candidateContent);
    const evidence = scriptureEvidence(content.scriptureReference, corpus);
    if (sha(content) !== v.candidateSha256 || evidence.corpusSha256 !== v.corpusSha256 ||
        evidence.sourceSha256 !== row.source_sha256 || v.sourceSha256 !== row.source_sha256) return null;
    const verification = assessCandidate(content, evidence, v.reviews, {
      dailySet: true, targetDifficulty: v.difficulty?.level, recent,
      minimumScore: Math.max(config.minimumScore, v.minimumScore),
    });
    if (!verification.accepted || !isDeepStrictEqual(v.difficulty, verification.difficulty)) return null;
    const origin = { date: row.publication_date, epoch: row.epoch, position: row.position,
      attempt: row.attempt, candidateSha256: v.candidateSha256 };
    verification.generation = v.generation;
    verification.candidateContent = content;
    verification.reusedFrom = origin;
    return { content, verification, origin };
  } catch {
    // Old or malformed audits are ineligible. Never send them back for a new verdict.
    return null;
  }
}

// A previously accepted question already has an immutable revision and review.
// Only retain it for the same day and position, never after a set-level rejection.
async function loadRetained(db, date, slot, { corpus, recent, config }) {
  const source = slot.sourceOptions[0], origin = source.retain;
  const row = unwrap(await db.from('discovery_daily_attempts').select('*')
    .eq('publication_date', date).eq('position', slot.position).eq('epoch', origin.epoch)
    .eq('attempt', origin.attempt).eq('status', 'accepted').eq('discovery_id', origin.discoveryId).maybeSingle());
  const v = row?.verification;
  if (!v?.accepted || !v.candidateContent || v.candidateSha256 !== origin.candidateSha256 ||
      row.source_sha256 !== source.sourceSha256 || !v.reviews?.every(r => config.reviewModels.includes(r.requestedModel))) return null;
  const revision = unwrap(await db.from('discovery_revisions').select('content')
    .eq('discovery_id', row.discovery_id).eq('revision', 1).maybeSingle());
  const parent = unwrap(await db.from('discoveries').select('withdrawn,correction_notice').eq('id', row.discovery_id).maybeSingle());
  if (!parent || parent.withdrawn || parent.correction_notice || !isDeepStrictEqual(revision?.content, row.content)) return null;
  const evidence = scriptureEvidence(source.sourceReference, corpus);
  const content = validateContent(v.candidateContent);
  if (sha(content) !== origin.candidateSha256 || !isDeepStrictEqual({ ...content, difficulty: v.difficulty }, row.content)) return null;
  const checked = assessCandidate(content, evidence, v.reviews, {
    dailySet: true, targetDifficulty: slot.targetDifficulty, minimumScore: Math.max(config.minimumScore, v.minimumScore),
    recent: recent.filter(item => !isDeepStrictEqual(item, row.content)),
  });
  if (!checked.accepted || !isDeepStrictEqual(checked.difficulty, v.difficulty)) return null;
  unwrap(await db.rpc('discovery_validate_set_candidate', {
    p_content: row.content, p_verification: v, source_hash: row.source_sha256,
    expected_reference: source.sourceReference, p_corpus_sha256: corpus.sha256, p_difficulty: slot.targetDifficulty,
  }));
  return { content, verification: { ...v, retainedFrom: origin }, discoveryId: row.discovery_id };
}

async function recoveryPlan({ db, date, corpus, weekContext, recent, config, previous = [], job }) {
  const rows = unwrap(await db.from('discovery_daily_attempts').select(fields)
    .eq('status', 'rejected').eq('reason_codes', JSON.stringify([mismatch]))
    .gte('publication_date', shiftDate(date, -30)).lte('publication_date', date)
    .order('publication_date', { ascending: false }).order('epoch', { ascending: false })
    .order('position').order('attempt').limit(60));
  const chapters = new Set(weekContext.map(row => row.content?.scriptureReference).filter(Boolean).map(chapterOf));
  const answers = new Set(), saved = {};
  if (job?.status === 'exhausted' && !job.set_review) {
    const accepted = unwrap(await db.from('discovery_daily_attempts').select('*')
      .eq('publication_date', date).eq('epoch', job.epoch).eq('status', 'accepted'));
    for (const row of accepted) {
      const slot = job.plan.slots[row.position - 1], source = slot.sourceOptions[row.attempt - 1];
      if (chapters.has(chapterOf(source.sourceReference))) continue;
      const retain = { epoch: job.epoch, attempt: row.attempt, discoveryId: row.discovery_id,
        candidateSha256: row.verification.candidateSha256 };
      const option = { sourceReference: source.sourceReference, sourceSha256: source.sourceSha256,
        angle: 'Retain the original reviewed revision for this date and slot.', retain };
      const retained = await loadRetained(db, date, { ...slot, sourceOptions: [option] }, { corpus, recent, config });
      if (!retained) continue;
      saved[slot.targetDifficulty] = option;
      chapters.add(chapterOf(source.sourceReference));
      answers.add(normalize(row.content.choices.find(c => c.id === row.content.correctOptionId).text));
    }
  }
  for (const row of rows) {
    const level = row.verification?.difficulty?.level;
    if (saved[level]) continue;
    const candidate = reassessPlacement(row, { corpus, recent, config });
    if (!candidate) continue;
    const { content, origin } = candidate;
    const chapter = chapterOf(content.scriptureReference);
    const answer = normalize(content.choices.find(c => c.id === content.correctOptionId).text);
    if (chapters.has(chapter) || answers.has(answer)) continue;
    chapters.add(chapter);
    answers.add(answer);
    saved[level] = { sourceReference: content.scriptureReference, sourceSha256: row.source_sha256,
      angle: 'Use the original independently assessed manuscript in its measured tier.', reuse: origin };
  }
  return buildDailySetPlan(date, corpus, weekContext, { saved, previous });
}

async function loadPlacement(db, origin, options) {
  const row = unwrap(await db.from('discovery_daily_attempts').select(fields)
    .eq('publication_date', origin.date).eq('epoch', origin.epoch)
    .eq('position', origin.position).eq('attempt', origin.attempt).maybeSingle());
  const candidate = reassessPlacement(row, options);
  return candidate && isDeepStrictEqual(candidate.origin, origin) ? candidate : null;
}

async function buildRetryPlan(db, date) {
  const job = unwrap(await db.from('discovery_daily_jobs').select('status,plan,retry_history,epoch,set_review')
    .eq('publication_date', date).maybeSingle());
  if (job?.status !== 'exhausted') throw Object.assign(new Error('Only an exhausted day can be retried.'), { status: 409 });
  const week = unwrap(await db.rpc('discovery_daily_week_context', { p_date: date }));
  const scheduled = await scheduledNeighbors(db, date, week);
  const revisions = unwrap(await db.from('discovery_revisions').select('content').order('created_at', { ascending: false }).limit(1000));
  const reviewModels = await Promise.all([resolveModel('discovery_verifier'), resolveModel('discovery_adversarial')]);
  return recoveryPlan({
    db, date, job, corpus: loadCorpus(), config: { ...configFromEnv(), reviewModels }, recent: revisions.map(r => r.content),
    weekContext: [...week, ...scheduled], previous: [job.plan, ...job.retry_history.map(entry => entry.plan)],
  });
}

module.exports = { buildRetryPlan, recoveryPlan, reassessPlacement, loadPlacement, loadRetained, scheduledNeighbors };
