begin;

create table if not exists public.ai_model_assignments (
  workflow text primary key,
  model text not null check (model ~ '^[a-zA-Z0-9_./:-]{1,160}$')
);

create table if not exists public.operational_errors (
  id bigint generated always as identity primary key,
  occurred_at timestamptz not null default now(),
  workflow text not null,
  code text not null,
  status integer,
  model text,
  request_id text
);

alter table public.ai_model_assignments enable row level security;
alter table public.operational_errors enable row level security;
revoke all on public.ai_model_assignments, public.operational_errors from public, anon, authenticated;
grant select, insert, update, delete on public.ai_model_assignments to service_role;
grant select, insert, delete on public.operational_errors to service_role;

insert into public.ai_model_assignments (workflow, model) values
  ('chat', 'gpt-6.2-sol'),
  ('moderation', 'gpt-6-luna'),
  ('quality', 'gpt-6.2-sol'),
  ('news_writer', 'gpt-6.2-sol'),
  ('news_reviewer', 'gpt-6.3-astra'),
  ('news_analysis', 'gpt-6.2-sol'),
  ('discovery_writer', 'gpt-6.2-sol'),
  ('discovery_verifier', 'gpt-6.2-sol'),
  ('discovery_adversarial', 'gpt-6.3-astra'),
  ('editorial_review', 'gpt-6.3-astra'),
  ('replacement_writer', 'gpt-6.2-sol'),
  ('replacement_escalation', 'gpt-6.3-astra'),
  ('openai_image', 'gpt-image-2.6-sunburst'),
  ('image_validation', 'gpt-6.2-sol'),
  ('gemini_image', 'gemini-nano-banana-3'),
  ('transcription', 'gpt-transcribe') on conflict (workflow) do nothing;

alter table public.devotional_quality_runtime
  alter column general_model set default 'gpt-6.2-sol',
  alter column personalized_model set default 'gpt-6.2-sol';

update public.devotional_quality_runtime
set general_model = case when general_model in ('gpt-4o', 'gpt-5-mini') then 'gpt-6.2-sol' else general_model end,
    personalized_model = case when personalized_model in ('gpt-4o', 'gpt-5-mini') then 'gpt-6.2-sol' else personalized_model end,
    revision = revision + 1,
    updated_at = now()
where general_model in ('gpt-4o', 'gpt-5-mini') or personalized_model in ('gpt-4o', 'gpt-5-mini');

commit;
