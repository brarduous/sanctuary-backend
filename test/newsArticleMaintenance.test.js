const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

// Exercise the actual CLI entry points with no access to credentials or live clients.
async function load(file, env, {main = true, argv = [], mocks = {}} = {}) {
  const errors = [], imports = [], module = {exports: {}};
  const process = {env, argv, exitCode: 0, exit(code) { this.exitCode = code; }};
  const dependencies = {
    dotenv: {config() {}}, axios: {}, '../utils/newsHtml': {}, '../utils/newsEvidence': {},
    'node:fs': {}, '../utils/modelRegistry': {}, '../utils/audienceContentPolicy': {},
    '../utils/newsReaderCopy': {}, '../utils/newsReaderReview': {}, ...mocks,
  };
  function requireMock(name) {
    imports.push(name);
    if (!Object.hasOwn(dependencies, name)) throw new Error('Unexpected dependency ' + name);
    return dependencies[name];
  }
  if (main) requireMock.main = module;
  await vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), {
    require: requireMock, module, process, URL,
    console: {log() {}, warn() {}, error(error) { errors.push(String(error)); }},
  });
  return {api: module.exports, errors, imports, code: process.exitCode};
}

const approval = {NODE_ENV: 'production', NEWS_BACKFILL_APPROVED: 'recent-24h'};
const enabled = {NEWS_ARTICLE_AI_ENABLED: 'true', OPENAI_API_KEY: 'fixture'};
const copy = 'scripts/refreshNewsReaderCopy.js';
const backfill = 'scripts/backfillRecentNewsVerification.js';
const replay = 'scripts/replayNewsGap.js';

test('maintenance requires exact opt-in before opening any clients, including dry runs', async () => {
  for (const flag of [undefined, 'false', 'TRUE', '1']) {
    const env = {...approval, OPENAI_API_KEY: 'fixture', NEWS_ARTICLE_AI_ENABLED: flag};
    for (const [file, argv] of [[copy, []], [copy, ['--apply']], [backfill, []], [replay, []]]) {
      const {code, imports, errors} = await load(file, env, {argv});
      assert.equal(code, 1, file);
      assert.match(errors.join(), /NEWS_ARTICLE_AI_ENABLED=true/);
      assert.ok(!imports.some(name => ['openai', '../config/supabase', '../cron/generateScripturalOutlook'].includes(name)));
    }
    const {api} = await load(copy, env, {main: false});
    for (const apply of [false, true]) {
      await assert.rejects(api.refreshNewsReaderCopy({apply}), /NEWS_ARTICLE_AI_ENABLED=true/);
    }
  }
});

test('opted-in reader dry run still writes and checks a draft without updating any rows', async () => {
  const calls = [];
  const {api} = await load(copy, enabled, {main: false, mocks: {
    '../utils/modelRegistry': {chatCompletion: async (_, role) => {
      calls.push(role);
      return {choices: [{message: {content: '{}'}}]};
    }},
    '../utils/audienceContentPolicy': {applyAudiencePolicy: () => 'Policy'},
    '../utils/newsReaderCopy': {normalizeNewsReaderCopy: draft => draft},
    '../utils/newsReaderReview': {reviewNewsReaderCopy: () => { calls.push('review'); return {accepted: true}; }},
  }});
  const query = {select() { return this; }, eq() { return this; }, is() { return this; },
    gte() { return this; }, order() { return this; }, limit() { return {data: [{id: 1}]}; }};
  const audit = await api.refreshNewsReaderCopy({db: {from: () => query}, openai: {}});
  assert.deepEqual(calls, ['news_writer', 'review']);
  assert.equal(audit.items[0].accepted, true);
  assert.equal(audit.items[0].applied, false);
});

test('verification still requires production approval and passes a numeric limit with JSON mode', async () => {
  const blocked = await load(backfill, enabled);
  assert.equal(blocked.code, 1);
  assert.match(blocked.errors.join(), /NEWS_BACKFILL_APPROVED/);
  const calls = [];
  const query = {select() { return this; }, gte() { return this; }, order() { return this; },
    limit() { return {data: [{id: 1}]}; }, in() { return {data: []}; }, update() { return this; }, eq() { return {}; }};
  const result = await load(backfill, {...enabled, ...approval}, {mocks: {
    '../config/supabase': {from: () => query}, '../utils/helpers': {},
    '../prompts': {getScripturalOutlookPrompt: () => 'system', getScripturalOutlookArticleInputPrompt: () => 'article'},
    '../cron/generateScripturalOutlook': {
      attachCorroboratingSources: rows => rows,
      callOpenAIAndProcessResult(...args) { calls.push(args); return {}; },
      persistNewsVerification: () => ({confidenceScore: 95}),
    },
  }});
  assert.equal(result.code, 0, result.errors.join());
  assert.deepEqual(calls, [['system', 'article', 10000, 'json_object']]);
});

test('opted-in replay submits the restored articles', async () => {
  const calls = [];
  const query = {select() { return this; }, gte() { return this; }, lt() { return this; }, neq() { return this; },
    order() { return this; }, limit() { return {data: [{canonical_url: 'https://example.test/report'}]}; },
    eq() { return this; }, maybeSingle() { return {data: null}; }};
  const result = await load(replay, enabled, {mocks: {
    '../config/supabase': {from: () => query}, axios: {get: () => ({data: ''})},
    '../utils/newsHtml': {parseNewsHtml: () => ({descriptions: ['news '.repeat(65)], jsonLd: []})},
    '../utils/newsEvidence': {wordCount: text => text.split(' ').length},
    '../cron/generateScripturalOutlook': {generateAndSaveScripturalOutlook: options => calls.push(options)},
  }});
  assert.equal(result.code, 0, result.errors.join());
  assert.equal(calls.length, 1);
  assert.equal(calls[0].articles[0].url, 'https://example.test/report');
});

test('manual clustering retains prior assessments and leaves AI requests pending until opted in', async () => {
  const sources = [1, 2].map(id => ({id, outlook_id: id, publisher: 'Publisher ' + id, url: 'report-' + id, title: 'Story'}));
  const prior = {...sources[0], sourceId: 1, reportingQualityScore: 92, christianVirtuesAlignmentScore: 84};
  const cluster = {id: 1, title: 'Story', canonical_outlook_id: 1, source_comparison: [prior], content_version: 1};
  const calls = [], writes = [];
  const db = {from(table) { return {
    select() { return this; }, eq() { return this; }, in() { return {data: []}; },
    single() { return {data: table === 'news_story_clusters' ? cluster : {}}; },
    order() { return {data: sources}; }, update(values) { writes.push(table); this.values = values; return this; },
    maybeSingle() { return {data: {...cluster, ...this.values}}; },
  }; }};
  const mocks = {
    '../config/supabase': db, crypto: {}, openai: class {}, './newsClusterMatching': {}, './newsTaxonomyRelations': {},
    './modelRegistry': {chatCompletion: (_, role) => { calls.push(role); return {choices: [{message: {content: '{}'}}]}; }},
    './newsReaderReview': {reviewNewsReaderCopy: () => { calls.push('review'); return {accepted: true}; }},
    './newsReaderCopy': {normalizeNewsReaderCopy: draft => draft}, './audienceContentPolicy': {applyAudiencePolicy: () => 'Policy'},
  };
  const env = {OPENAI_API_KEY: 'fixture'};
  const {api} = await load('utils/newsClusters.js', env, {main: false, mocks});
  const updated = await api.refreshCluster(1);
  assert.equal(updated.status, 'corroborated');
  assert.equal(updated.timeline.length, 2);
  assert.equal(updated.source_comparison[0].reportingQualityScore, 92);
  assert.equal(updated.source_comparison[1].sourceId, 2);
  assert.equal(await api.processRequestedClusterRegenerations(), 0);
  assert.deepEqual(writes, ['news_story_clusters']);
  assert.deepEqual(calls, []);
  env.NEWS_ARTICLE_AI_ENABLED = 'true';
  await api.refreshCluster(1);
  assert.deepEqual(calls, ['news_analysis', 'news_analysis', 'review']);
  assert.deepEqual(writes, ['news_story_clusters', 'news_story_clusters', 'scriptural_outlooks']);
});
