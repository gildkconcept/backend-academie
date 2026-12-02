-- =============================================================================
-- Migration 08 : assistant pédagogique IA (phase 8)
-- Ré-exécutable.
-- =============================================================================
create table if not exists public.ai_sources (
  id            uuid primary key default gen_random_uuid(),
  title         text not null,
  kind          text not null default 'text' check (kind in ('document', 'text', 'bible', 'lesson')),
  document_id   uuid references public.documents(id) on delete set null, -- document de la bibliothèque
  level         int,                   -- null = tous les niveaux
  enabled       boolean not null default true,
  status        text not null default 'ready' check (status in ('processing', 'ready', 'error')),
  error         text,
  content_chars int not null default 0,
  created_by    uuid,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

create table if not exists public.ai_chunks (
  id        bigint generated always as identity primary key,
  source_id uuid not null references public.ai_sources(id) on delete cascade,
  position  int not null,
  content   text not null,
  tsv       tsvector generated always as (to_tsvector('french', content)) stored
);
create index if not exists ai_chunks_tsv_idx on public.ai_chunks using gin (tsv);
create index if not exists ai_chunks_source_idx on public.ai_chunks (source_id, position);

create table if not exists public.ai_conversations (
  id         uuid primary key default gen_random_uuid(),
  student_id uuid not null,
  title      text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);
create index if not exists ai_conversations_student_idx on public.ai_conversations (student_id, updated_at desc) where deleted_at is null;

create table if not exists public.ai_messages (
  id              bigint generated always as identity primary key,
  conversation_id uuid not null references public.ai_conversations(id) on delete cascade,
  student_id      uuid not null,
  role            text not null check (role in ('user', 'assistant')),
  content         text not null,
  sources         jsonb,
  model           text,
  input_tokens    int,
  output_tokens   int,
  cost_usd        numeric(10, 6),
  created_at      timestamptz not null default now()
);
create index if not exists ai_messages_conversation_idx on public.ai_messages (conversation_id, created_at);
create index if not exists ai_messages_student_day_idx on public.ai_messages (student_id, created_at desc);
create index if not exists ai_messages_created_idx on public.ai_messages (created_at desc);

alter table public.ai_sources       enable row level security;
alter table public.ai_chunks        enable row level security;
alter table public.ai_conversations enable row level security;
alter table public.ai_messages      enable row level security;

-- Recherche plein texte (français) dans les sources autorisées et actives
create or replace function public.ai_search(p_query text, p_level int default null, p_limit int default 6)
returns table (chunk_id bigint, source_id uuid, source_title text, source_kind text, content text, rank real)
language sql stable as $$
  with q as (
    select case
             when websearch_to_tsquery('french', p_query)::text = '' then null
             else to_tsquery('french', replace(websearch_to_tsquery('french', p_query)::text, ' & ', ' | '))
           end as query
  )
  select c.id, s.id, s.title, s.kind, c.content, ts_rank_cd(c.tsv, q.query) as rank
    from q, public.ai_chunks c
    join public.ai_sources s on s.id = c.source_id
   where q.query is not null
     and s.enabled and s.status = 'ready'
     and (s.level is null or p_level is null or s.level = p_level)
     and c.tsv @@ q.query
   order by rank desc
   limit greatest(1, least(p_limit, 12));
$$;
revoke all on function public.ai_search(text, int, int) from public;
do $$ begin
  revoke all on function public.ai_search(text, int, int) from anon, authenticated;
  grant execute on function public.ai_search(text, int, int) to service_role;
exception when undefined_object then null; end $$;
