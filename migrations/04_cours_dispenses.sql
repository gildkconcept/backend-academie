-- =============================================================================
-- Migration 04 : cours réellement dispensés (phase 4) + cours planifiés (rappels)
-- Ré-exécutable.
-- =============================================================================
create table if not exists public.taught_courses (
  id            uuid primary key default gen_random_uuid(),
  title         text not null,
  document_id   uuid references public.documents(id) on delete set null, -- support de cours lié, si existant
  taught_on     date not null,        -- date de dispense (ou date prévue)
  starts_at     timestamptz,          -- heure de début (sert aux rappels push)
  status        text not null default 'done' check (status in ('planned', 'done', 'cancelled')),
  level         int,                  -- null = tous les niveaux
  service_id    uuid references public.services(id) on delete set null, -- null = tous les services
  teacher       text,
  session_id    uuid references public.sessions(id) on delete set null, -- séance de présence correspondante
  notes         text,
  academic_year text,
  created_by    uuid,
  updated_by    uuid,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  deleted_at    timestamptz
);
create index if not exists taught_courses_date_idx on public.taught_courses (taught_on desc) where deleted_at is null;
create index if not exists taught_courses_level_idx on public.taught_courses (level, taught_on desc) where deleted_at is null;
create index if not exists taught_courses_planned_idx on public.taught_courses (starts_at) where status = 'planned' and deleted_at is null;
alter table public.taught_courses enable row level security;
