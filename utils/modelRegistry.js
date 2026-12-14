const { reportOperationalError } = require('./operationalErrors');

const DEFAULT_MODELS = Object.freeze({
  chat: 'gpt-6.2-sol',
  moderation: 'gpt-6-luna',
  quality: 'gpt-6.2-sol',
  news_writer: 'gpt-6.2-sol',
  news_reviewer: 'gpt-6.3-astra',
  news_analysis: 'gpt-6.2-sol',
  discovery_writer: 'gpt-6.2-sol',
  discovery_verifier: 'gpt-6.2-sol',
  discovery_adversarial: 'gpt-6.3-astra',
  editorial_review: 'gpt-6.3-astra',
  replacement_writer: 'gpt-6.2-sol',
  replacement_escalation: 'gpt-6.3-astra',
  openai_image: 'gpt-image-2.6-sunburst',
  image_validation: 'gpt-6.2-sol',
  gemini_image: 'gemini-nano-banana-3',
  transcription: 'gpt-transcribe',
});

const CACHE_MS = 60_000;
let snapshot;
let inFlight;

async function fetchModelAssignments(db) {
  const { data, error } = await db.from('ai_model_assignments')
    .select('workflow,model').abortSignal(AbortSignal.timeout(3000));
  if (error) throw error;
  return Object.fromEntries(data.map(({ workflow, model }) => [workflow, model]));
}

async function loadAssignments() {
  if (snapshot?.expiresAt > Date.now()) return snapshot.models;
  if (!inFlight) {
    inFlight = (async () => {
      try {
        const models = await fetchModelAssignments(require('../config/supabase'));
        snapshot = { models, expiresAt: Date.now() + CACHE_MS };
      } catch (error) {
        snapshot = { models: snapshot?.models || {}, expiresAt: Date.now() + CACHE_MS };
        await reportOperationalError('model_registry', error);
      }
      return snapshot.models;
    })().finally(() => { inFlight = undefined; });
  }
  return inFlight;
}

async function resolveModel(workflow, localModel = DEFAULT_MODELS[workflow]) {
  if (!Object.hasOwn(DEFAULT_MODELS, workflow)) throw new Error('Unknown AI workflow: ' + workflow);
  if (process.env.NODE_TEST_CONTEXT) return localModel;
  const models = await loadAssignments();
  return models[workflow] || localModel;
}

async function trackModelCall(workflow, model, invoke) {
  try {
    return await invoke();
  } catch (error) {
    await reportOperationalError(workflow, error, { model });
    throw error;
  }
}

async function runModel(workflow, invoke) {
  const model = await resolveModel(workflow);
  try {
    return await invoke(model);
  } catch (error) {
    await reportOperationalError(workflow, error, { model });
    const fallback = DEFAULT_MODELS[workflow];
    if (model === fallback || (error.status !== 404 && error.code !== 'model_not_found')) throw error;
    return trackModelCall(workflow, fallback, () => invoke(fallback));
  }
}

// The workflows use the same completion interface with or without a database assignment.
function chatCompletion(client, workflow, request, options) {
  return runModel(workflow, model => client.chat.completions.create({
    ...request,
    model,
  }, options));
}

module.exports = { DEFAULT_MODELS, fetchModelAssignments, resolveModel, runModel, trackModelCall, chatCompletion };
