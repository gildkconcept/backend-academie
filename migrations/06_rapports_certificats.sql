-- =============================================================================
-- Migration 06 : rapports automatiques (phase 5) + certificats / attestations (phase 6)
-- Ré-exécutable.
-- =============================================================================
create table if not exists public.generated_reports (
  id          bigint generated always as identity primary key,
  kind        text not null,          -- weekly | monthly | manual
  period_key  text not null,          -- ex. 2026-W49, 2026-11
  title       text not null,
  period_from date,
  period_to   date,
  filters     jsonb,
  data        jsonb not null,
  created_by  uuid,
  created_at  timestamptz not null default now()
);
create unique index if not exists generated_reports_auto_key on public.generated_reports (kind, period_key) where kind <> 'manual';
create index if not exists generated_reports_created_idx on public.generated_reports (created_at desc);
alter table public.generated_reports enable row level security;

create sequence if not exists public.certificate_number_seq;

create table if not exists public.certificates (
  id             uuid primary key default gen_random_uuid(),
  number         text not null unique,       -- ex. AG-CERT-2026-000012
  student_id     uuid not null references public.students(id) on delete cascade,
  kind           text not null default 'attestation' check (kind in ('attestation', 'certificate')),
  program_title  text not null,
  level          int,
  academic_year  text,
  status         text not null default 'pending' check (status in ('pending', 'issued', 'revoked', 'rejected')),
  criteria       jsonb,                      -- résultats au moment de la décision (présence, moyenne...)
  token_hash     text unique,                -- QR de vérification (empreinte, jamais en clair)
  token_enc      text,
  issued_at      timestamptz,
  issued_by      uuid,
  revoked_at     timestamptz,
  revoked_by     uuid,
  revoked_reason text,
  created_by     uuid,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);
-- Pas deux certificats valides ou en attente pour le même étudiant, niveau et type
create unique index if not exists certificates_active_key
  on public.certificates (student_id, coalesce(level, -1), kind) where status in ('pending', 'issued');
create index if not exists certificates_student_idx on public.certificates (student_id);
create index if not exists certificates_status_idx on public.certificates (status, created_at desc);
alter table public.certificates enable row level security;

create or replace function public.next_certificate_number()
returns text language sql as $$
  select 'AG-CERT-' || to_char(now(), 'YYYY') || '-' || lpad(nextval('public.certificate_number_seq')::text, 6, '0');
$$;
revoke all on function public.next_certificate_number() from public;
do $$ begin
  revoke all on function public.next_certificate_number() from anon, authenticated;
  grant execute on function public.next_certificate_number() to service_role;
  grant usage on sequence public.certificate_number_seq to service_role;
exception when undefined_object then null; end $$;
