-- =============================================================================
-- Migration 05 : notifications push sur téléphone + rappels
-- Ré-exécutable.
-- =============================================================================
create table if not exists public.push_subscriptions (
  endpoint     text primary key,
  user_id      uuid not null,
  user_role    text,
  p256dh       text not null,
  auth         text not null,
  user_agent   text,
  created_at   timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);
create index if not exists push_subscriptions_user_idx on public.push_subscriptions (user_id);
alter table public.push_subscriptions enable row level security;

-- Rappels déjà envoyés (évite d'envoyer deux fois le même rappel)
create table if not exists public.reminders_sent (
  kind       text not null,     -- course | exam
  ref_id     text not null,
  offset_h   int  not null,
  sent_at    timestamptz not null default now(),
  recipients int,
  primary key (kind, ref_id, offset_h)
);
alter table public.reminders_sent enable row level security;

-- Les nouveaux types de notifications (alerte, système, rappel, certificat...)
-- ne doivent pas être refusés par une ancienne contrainte sur la colonne type.
do $$
declare c record;
begin
  for c in
    select con.conname from pg_constraint con
     where con.conrelid = 'public.notifications'::regclass and con.contype = 'c'
       and pg_get_constraintdef(con.oid) ilike '%type%'
  loop
    execute format('alter table public.notifications drop constraint %I', c.conname);
  end loop;
end $$;
