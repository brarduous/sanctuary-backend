# Daily edition and News usage

One stored edition serves every reader. Opening Home, refreshing News, browsing earlier editions, visiting the web page and reading a newsletter do not generate articles. The archive still displays existing articles.

## Daily spending policy

| Step | Limit per UTC edition |
| --- | --- |
| Reserve | One insert in `news_daily_generation_runs` before reading publisher feeds. A duplicate key stops the worker even if an earlier attempt failed. A database error stops it too. |
| Gather evidence | Up to 24 deduplicated RSS excerpts of 900 characters each, plus titles, publishers, IDs and publication times. Keep full URLs for readers. Omit them from both model requests. |
| Write | One model request with at most 6,000 completion tokens. The serialized request before the model name must fit in 64 KiB. |
| Review | One independent check with at most 2,000 completion tokens. The serialized request before the model name must fit in 80 KiB. Send every report once and identify each citation by ID. |
| Publish | Only an approved draft can replace the previous edition. A rejection, timeout, malformed result or failed write ends the attempt. No automatic rewrite, operator retry or SDK retry. |

The daily maximum is **8,000 completion tokens**, including reasoning. Input is additional. Request bytes are a bound on the data sent, not an estimate of tokens. Both steps use the assigned model with a three-minute timeout and no second provider request for a missing model. This policy applies to the daily job. It does not set a dollar or provider-wide credit limit.

## Operations

1. Keep the existing unique UTC date key from `supabase/migrations/20261112120000_news_daily_budget.sql`. This change needs no additional migration, claim reset or scheduler change. Do not delete a claim to repeat a paid attempt.
2. Use the existing `sanctuary-daily-news-overview` at 11:00 UTC. Keep the old article worker suspended. Its default entry point delegates to the daily job and uses the same reservation. Avoid running the legacy entry point as a health check because it can consume the day's reservation.
3. Keep `NEWS_ARTICLE_AI_ENABLED` unset or false. Explicitly enabling it allows separately billed article generation, verification backfills, reader copy repair, cluster analysis and historical replay outside the daily cap. A repair preview can spend credits even without writing results.
4. Investigate failed reviews and feed problems before the next edition. All retired `--retry*` flags now return without calling a model, including on a new date. A timeout or missing usage never frees the reservation.
5. In an authorized backend environment, run `node scripts/newsUsage.js` to read 30 closed UTC dates and today separately. Compare published, failed, unfinished, missing and legacy article counts. The report reads only run metadata and a count of legacy articles. It makes no model calls.
6. Compare the totals against provider usage by model. The ledger counts returned input and completion tokens, including malformed review responses. It may only have partial usage after a failure. A missing or zero amount does not establish a free attempt. A daily total above 8,000 including inputs does not itself indicate a retry.

## Offline verification

Run `node --test test/dailyNewsBudget.test.js test/newsReaderReview.test.js test/newsArticleMaintenance.test.js` from the backend. The tests use model doubles and no production data. They exercise concurrent workers, previously failed reservations, retired recovery paths, missing models, timeouts, source attribution and full independent review.

## November 12 rollout verification

The release is based on current production `origin/main`, preserving the newer reported-conduct assessment and reader-correction policy. Each daily story cites supplied publisher report IDs; these become external report links rather than invented internal article IDs. The general content auditor excludes news and daily briefs in the default mode, and queued news rewrites are protected without model calls. Other content continues its existing quality process.

Production Supabase PITR was available and a private snapshot of all 940 daily summaries was saved before the migration. An isolated PostgreSQL rehearsal verified repeat application, existing-row retention, uniqueness of daily claims, and denied anonymous access. The additive migration was applied and recorded as version `20261112120000`; all 940 summaries remained. Application rollback retains the additive schema and edition history.

The existing `sanctuary-scriptural-outlook-cron` is suspended. The existing `sanctuary-daily-news-overview` replaces its former three-times-daily schedule with `0 11 * * *`. No additional daily cron service is created. The public news website uses the brief as its homepage; the previous feed lives at `/archive`. Both daily readers and the newsletter share the stored edition.
