const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { PGlite } = require('@electric-sql/pglite');
const { DEFAULT_MODELS } = require('../utils/modelRegistry');

const root = path.resolve(__dirname, '..');

function loadModule(file, globals) {
  const module = { exports: {} };
  vm.runInNewContext(readFileSync(path.join(root, file), 'utf8'), {
    module, AbortSignal, console: { error() {} }, ...globals,
  });
  return module.exports;
}

test('database model overrides cache and fall back when provider rejects the model', async () => {
  let reads = 0;
  const alerts = [];
  const db = { from: () => ({
    select: () => ({
      abortSignal: async () => {
        reads++;
        return { data: [{ workflow: 'chat', model: 'custom-model' }] };
      },
    }),
  }) };
  const { resolveModel, runModel } = loadModule('utils/modelRegistry.js', {
    process: { env: {} },
    require: name => name === '../config/supabase' ? db : {
      reportOperationalError: async (...args) => alerts.push(args),
    },
  });
  assert.deepEqual(await Promise.all([resolveModel('chat'), resolveModel('chat')]), ['custom-model', 'custom-model']);
  assert.equal(reads, 1);

  const used = [];
  await runModel('chat', async model => {
    used.push(model);
    if (model === 'custom-model') throw Object.assign(new Error('Unavailable'), { code: 'model_not_found' });
  });
  assert.deepEqual(used, ['custom-model', DEFAULT_MODELS.chat]);
  assert.equal(alerts[0][2].model, 'custom-model');

  await assert.rejects(runModel('chat', async () => { throw new Error('Network failure'); }), /Network failure/);
});

test('operational reporting stores request IDs and sends deduplicated redacted email even if storage fails', async () => {
  const events = [];
  const mail = [];
  const db = { from: () => ({
    insert: event => ({
      abortSignal: async () => {
        events.push(event);
        return { error: new Error('Database unavailable') };
      },
    }),
  }) };
  const { reportOperationalError } = loadModule('utils/operationalErrors.js', {
    process: { env: {
      OPERATIONAL_ALERT_EMAIL: 'owner@example.com',
      OPERATIONAL_ALERT_FROM: 'alerts@example.com',
      RESEND_API_KEY: 'test-key',
    } },
    require: name => name === '../config/supabase' ? db : require(name),
    fetch: async (_url, opts) => { mail.push(opts); return { ok: true }; },
  });
  const error = Object.assign(new Error('Private prompt and email address'), { status: 404, code: 'model_not_found' });
  await reportOperationalError('quality', error, { model: 'unknown-model', requestId: 'req_1' });
  await reportOperationalError('quality', error, { model: 'unknown-model', requestId: 'req_2' });
  assert.equal(events[0].request_id, 'req_1');
  assert.equal(mail.length, 2);
  assert.equal(mail[0].headers['Idempotency-Key'], mail[1].headers['Idempotency-Key']);
  assert.match(mail[0].body, /unknown-model/);
  assert.doesNotMatch(mail[0].body, /Private prompt|req_1|test-key/);
});

test('migration matches runtime defaults, upgrades deprecated devotional models and restricts table access', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      create role anon; create role authenticated; create role service_role;
      create table devotional_quality_runtime (
        id integer primary key, revision integer not null default 0,
        general_model text not null, personalized_model text not null, updated_at timestamptz
      );
      insert into devotional_quality_runtime values (1, 4, 'gpt-5-mini', 'gpt-6-astra', now());
    `);
    await db.exec(readFileSync(path.join(root, 'supabase/migrations/20261214120000_ai_model_assignments.sql'), 'utf8'));
    const { rows } = await db.query('select workflow, model from ai_model_assignments');
    assert.deepEqual(Object.fromEntries(rows.map(row => [row.workflow, row.model])), DEFAULT_MODELS);
    const { rows: devotional } = await db.query('select revision, general_model, personalized_model from devotional_quality_runtime');
    assert.deepEqual(devotional[0], { revision: 5, general_model: 'gpt-6.2-sol', personalized_model: 'gpt-6-astra' });
    await db.exec('set role anon');
    await assert.rejects(db.query('select * from ai_model_assignments'), /permission denied/);
    await assert.rejects(db.query('select * from operational_errors'), /permission denied/);
    await db.exec('reset role');
    await db.query("insert into operational_errors (workflow, code) values ('quality', 'fixture')");
    await db.exec(readFileSync(path.join(root, 'supabase/rollbacks/20261214120000.sql'), 'utf8'));
    assert.equal((await db.query('select general_model from devotional_quality_runtime')).rows[0].general_model, 'gpt-6.1-sol');
    assert.equal((await db.query('select workflow from operational_errors')).rows[0].workflow, 'quality');
    assert.equal((await db.query('select count(*)::int as count from ai_model_assignments')).rows[0].count, Object.keys(DEFAULT_MODELS).length);
  } finally {
    await db.close();
  }
});
