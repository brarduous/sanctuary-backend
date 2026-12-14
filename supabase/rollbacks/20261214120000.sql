begin;

-- Keep assignments and incident history available for review and redeployment.
-- The previous application ignores these two tables.
alter table public.devotional_quality_runtime
  alter column general_model set default 'gpt-6.1-sol',
  alter column personalized_model set default 'gpt-6.1-sol';

-- The previous application only accepts the older supported model IDs.
update public.devotional_quality_runtime
set general_model = case when general_model in ('gpt-6.2-sol', 'gpt-6.3-astra') then 'gpt-6.1-sol' else general_model end,
    personalized_model = case when personalized_model in ('gpt-6.2-sol', 'gpt-6.3-astra') then 'gpt-6.1-sol' else personalized_model end,
    revision = revision + 1,
    updated_at = now()
where general_model in ('gpt-6.2-sol', 'gpt-6.3-astra') or personalized_model in ('gpt-6.2-sol', 'gpt-6.3-astra');

commit;
