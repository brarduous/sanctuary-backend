require('dotenv').config();
const { GoogleGenAI } = require('@google/genai');
const openai = require('../config/openai');
const db = require('../config/supabase');
const { loadRuntime } = require('../utils/devotionalQuality');
const { DEFAULT_MODELS, fetchModelAssignments } = require('../utils/modelRegistry');
const { reportOperationalError } = require('../utils/operationalErrors');

async function checkModels() {
  const [assignments, devotional] = await Promise.all([fetchModelAssignments(db), loadRuntime(db)]);
  const workflows = {
    ...DEFAULT_MODELS,
    ...assignments,
    general_devotional: devotional.general_model,
    personalized_devotional: devotional.personalized_model,
  };
  const gemini = process.env.GEMINI_API_KEY
    ? new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY, httpOptions: { timeout: 10000 } }) : null;
  const models = new Map();
  for (const [workflow, model] of Object.entries(workflows)) {
    if (!models.has(model)) models.set(model, []);
    models.get(model).push(workflow);
  }
  for (const [model, workflows] of models) {
    try {
      if (workflows.includes('gemini_image')) {
        if (gemini) await gemini.models.get({ model });
        continue;
      }
      const info = await openai.models.retrieve(model, { timeout: 10000, maxRetries: 1 });
      const shutdown = typeof info.shutdown_date === 'number'
        ? info.shutdown_date * 1000 : Date.parse(info.shutdown_date);
      if (shutdown <= Date.now() + 30 * 86400000) {
        throw Object.assign(new Error('Model retirement within 30 days'), { code: 'MODEL_RETIRING' });
      }
    } catch (error) {
      process.exitCode = 1;
      await reportOperationalError('model_health', error, { model });
    }
  }
}

checkModels().catch(async error => {
  await reportOperationalError('model_health', error);
  process.exitCode = 1;
});
