-- =============================================================================
-- Migration 07 : centre de surveillance technique + journal des modifications
-- Ré-exécutable.
-- =============================================================================

-- Incidents et anomalies techniques. Jamais de mot de passe, de jeton ni de
-- donnée personnelle sensible dans ces colonnes (filtré côté backend).
create table if not exists public.system_events (
  id          bigint generated always as identity primary key,
  created_at  timestamptz not null default now(),
  type        text not null,            -- server_error | job_failure | db_down | service_down | error_spike | slow | backup
  severity    text not null default 'error', -- info | warning | error | critical
  service     text,
  message     text,
  details     jsonb,
  resolved_at timestamptz
);
create index if not exists system_events_created_idx on public.system_events (created_at desc);
create index if not exists system_events_type_idx on public.system_events (type, created_at desc);

-- Mesures minute par minute (une ligne par processus du backend)
create table if not exists public.metrics_snapshots (
  id          bigint generated always as identity primary key,
  created_at  timestamptz not null default now(),
  instance    text,
  requests    int,
  avg_ms      int,
  status_4xx  int,
  status_5xx  int,
  auth_failures int,
  db_ok       boolean,
  db_ms       int,
  storage_ok  boolean,
  memory_mb   int,
  details     jsonb
);
create index if not exists metrics_snapshots_created_idx on public.metrics_snapshots (created_at desc);

-- Journal des modifications : qui a modifié quoi, et quand
create table if not exists public.audit_log (
  id          bigint generated always as identity primary key,
  created_at  timestamptz not null default now(),
  actor_id    uuid,
  actor_role  text,
  actor_name  text,
  action      text not null,          -- ex. student.update, card.revoke, attendance.assisted
  entity      text,                   -- ex. student, card, session
  entity_id   text,
  method      text,
  path        text,
  status      int,
  summary     text,
  changes     jsonb                   -- champs modifiés (jamais de mot de passe ni de jeton)
);
create index if not exists audit_log_created_idx on public.audit_log (created_at desc);
create index if not exists audit_log_entity_idx on public.audit_log (entity, entity_id, created_at desc);
create index if not exists audit_log_actor_idx on public.audit_log (actor_id, created_at desc);

alter table public.system_events     enable row level security;
alter table public.metrics_snapshots enable row level security;
alter table public.audit_log         enable row level security;
