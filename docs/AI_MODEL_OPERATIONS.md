# AI model assignments and error alerts

The backend reads `ai_model_assignments` using its Supabase service role. Update the row for a specific workflow to change its model without deploying. Running processes refresh assignments within one minute and use their last successful assignments or bundled defaults during a database outage. For Chat Completions, images, and file transcription, an unavailable custom model can fall back to the bundled default. General and personalized devotionals use `devotional_quality_runtime` and its existing editorial promotion policy.

The daily model-health job checks provider access and reports retirement dates within 30 days when OpenAI returns that metadata. Configure `GEMINI_API_KEY` on the job if the deployed backend uses Gemini. Compare candidate and current outputs against the same editorial checks and representative inputs before promoting an assignment. Metadata checks verify access to a model ID. Exercise each endpoint with its production request shape in staging before promotion.

## Rollout

1. Apply and verify the migration in staging. Follow [production migration safety](PRODUCTION_MIGRATION_SAFETY.md) for the production rollout.
2. Set `OPERATIONAL_ALERT_EMAIL`, `OPERATIONAL_ALERT_FROM` (a verified Resend sender), and `RESEND_API_KEY` on the API service and the monitored jobs. Render services managed outside the blueprint need these settings configured separately.
3. Exercise an alert from staging with the intended recipient's approval. Verify the email and the matching `operational_errors` row. Run `node cron/checkAiModels.js` with the same provider project credentials as the deployed jobs.
4. Verify daily news generation and review, trivia generation and both reviews, devotional generation, artwork, and file transcription on representative staging inputs.

Alerts cover API server errors, tracked model-call failures, and failed monitored cron exits. Email groups identical workflow, status, code, and model combinations by UTC hour. Database events retain request IDs for diagnosis. Alert messages exclude prompts, request bodies, and raw provider messages.
