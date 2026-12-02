-- =============================================================================
-- Migration 03 : alertes d'absentéisme et de décrochage (phase 3)
-- Ré-exécutable.
-- =============================================================================
create table if not exists public.student_alerts (
  id                   bigint generated always as identity primary key,
  student_id           uuid not null references public.students(id) on delete cascade,
  kind                 text not null check (kind in ('consecutive_absences', 'low_attendance', 'low_grades')),
  severity             text not null default 'warning' check (severity in ('warning', 'critical')),
  reason               text not null,
  absences_count       int,
  consecutive_absences int,
  attendance_rate      numeric,
  grade_average        numeric,
  last_absence_date    date,
  status               text not null default 'open' check (status in ('open', 'in_progress', 'resolved')),
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  last_detected_at     timestamptz not null default now(),
  handled_by           uuid,
  handled_at           timestamptz,
  resolved_by          uuid,
  resolved_at          timestamptz
);
-- Pas deux alertes ouvertes du même type pour le même étudiant
create unique index if not exists student_alerts_open_key
  on public.student_alerts (student_id, kind) where status <> 'resolved';
create index if not exists student_alerts_status_idx on public.student_alerts (status, created_at desc);

create table if not exists public.student_alert_notes (
  id          bigint generated always as identity primary key,
  alert_id    bigint not null references public.student_alerts(id) on delete cascade,
  author_id   uuid,
  author_name text,
  note        text not null,
  created_at  timestamptz not null default now()
);
create index if not exists student_alert_notes_alert_idx on public.student_alert_notes (alert_id, created_at);

alter table public.student_alerts      enable row level security;
alter table public.student_alert_notes enable row level security;

-- Absences consécutives (depuis la dernière présence) et taux de présence, par étudiant
create or replace function public.student_absence_streaks()
returns table (student_id uuid, consecutive_absences bigint, total bigint, attended bigint, absences bigint, last_absence date)
language sql stable as $$
  with ordered as (
    select a.student_id, a.status, a.date,
           row_number() over (partition by a.student_id order by a.date desc nulls last, a.scanned_at desc nulls last) as rn
      from public.attendance a
     where a.student_id is not null
  )
  select o.student_id,
         coalesce(min(o.rn) filter (where o.status in ('present', 'late')) - 1, count(*)) as consecutive_absences,
         count(*) as total,
         count(*) filter (where o.status in ('present', 'late')) as attended,
         count(*) filter (where o.status = 'absent') as absences,
         max(o.date) filter (where o.status = 'absent') as last_absence
    from ordered o
   group by o.student_id;
$$;

revoke all on function public.student_absence_streaks() from public;
do $$ begin
  revoke all on function public.student_absence_streaks() from anon, authenticated;
  grant execute on function public.student_absence_streaks() to service_role;
exception when undefined_object then null; end $$;
