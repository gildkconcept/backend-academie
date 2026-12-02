-- =============================================================================
-- Migration 02 : carte étudiante sécurisée + pointage unique (phases 1 et 2)
-- À exécuter APRÈS 01_fondations.sql. Ré-exécutable.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- A. PRÉSENCES : une seule ligne par étudiant et par séance, quelle que soit
--    la méthode (code, scan QR, saisie manuelle, absence automatique).
-- -----------------------------------------------------------------------------

-- Qui a enregistré la présence (administrateur qui a scanné ou saisi)
alter table public.attendance add column if not exists recorded_by uuid;

-- Sauvegarde des doublons AVANT de les retirer (rien n'est perdu)
create table if not exists public.attendance_duplicates_backup (like public.attendance);
alter table public.attendance_duplicates_backup add column if not exists backed_up_at timestamptz default now();

with ranked as (
  select ctid as row_ctid,
         row_number() over (
           partition by student_id, session_id
           order by case status when 'present' then 1 when 'late' then 2 when 'absent' then 4 else 3 end,
                    scanned_at nulls last,
                    ctid
         ) as rn
    from public.attendance
   where student_id is not null and session_id is not null
), dups as (
  select row_ctid from ranked where rn > 1
), saved as (
  insert into public.attendance_duplicates_backup
  select a.*, now() from public.attendance a where a.ctid in (select row_ctid from dups)
  returning 1
)
delete from public.attendance where ctid in (select row_ctid from dups);

create unique index if not exists attendance_student_session_key
  on public.attendance (student_id, session_id);

-- Méthodes de pointage autorisées. Valeurs en base (inchangées pour ne rien casser) :
--   code      = CODE    (l'étudiant saisit le code)
--   card      = QR_SCAN (l'administrateur scanne la carte)
--   manual    = saisie par l'administrateur (présence assistée)
--   auto_mark = absence posée automatiquement à l'expiration de la séance
do $$
declare c record;
begin
  for c in
    select con.conname from pg_constraint con
     where con.conrelid = 'public.attendance'::regclass and con.contype = 'c'
       and pg_get_constraintdef(con.oid) ilike '%method%'
  loop
    execute format('alter table public.attendance drop constraint %I', c.conname);
  end loop;
end $$;
alter table public.attendance add constraint attendance_method_check
  check (method is null or method in ('code', 'card', 'manual', 'auto_mark')) not valid;

-- Enregistrement ATOMIQUE d'une présence, utilisé par le code ET par le scan.
-- Résultat : recorded | upgraded (une absence automatique devient présence) | already
create or replace function public.record_attendance(
  p_student_id uuid, p_session_id uuid, p_date date, p_method text,
  p_status text default 'present', p_recorded_by uuid default null,
  p_lat double precision default null, p_lng double precision default null
) returns table (outcome text, previous_status text, previous_method text, previous_at timestamptz, recorded_at timestamptz)
language plpgsql as $$
declare
  v_prev record;
  v_removed int := 0;
  v_now timestamptz := now();
  v_constraint text;
begin
  select a.status, a.method, a.scanned_at into v_prev
    from public.attendance a
   where a.student_id = p_student_id and a.session_id = p_session_id and a.status <> 'absent'
   limit 1;
  if found then
    return query select 'already'::text, v_prev.status, v_prev.method, v_prev.scanned_at, null::timestamptz;
    return;
  end if;

  delete from public.attendance a
   where a.student_id = p_student_id and a.session_id = p_session_id and a.status = 'absent';
  get diagnostics v_removed = row_count;

  begin
    insert into public.attendance (student_id, session_id, status, date, scanned_at, method, recorded_by, student_lat, student_lng)
    values (p_student_id, p_session_id, p_status, p_date, v_now, p_method, p_recorded_by, p_lat, p_lng);
  exception when unique_violation then
    get stacked diagnostics v_constraint = constraint_name;
    if v_constraint <> 'attendance_student_session_key' then
      raise;  -- autre doublon (ex. classement) : on remonte l'erreur
    end if;
    -- Pointage simultané par un autre appareil : la présence existe déjà
    select a.status, a.method, a.scanned_at into v_prev
      from public.attendance a
     where a.student_id = p_student_id and a.session_id = p_session_id
     limit 1;
    return query select 'already'::text, v_prev.status, v_prev.method, v_prev.scanned_at, null::timestamptz;
    return;
  end;

  return query select (case when v_removed > 0 then 'upgraded' else 'recorded' end)::text,
                      null::text, null::text, null::timestamptz, v_now;
end $$;

-- Statistiques de présence par étudiant (une seule requête au lieu de lire
-- toute la table attendance dans le backend)
create or replace function public.student_attendance_stats(p_student_ids uuid[] default null)
returns table (student_id uuid, total bigint, present bigint, late bigint, absent bigint,
               by_code bigint, by_card bigint, by_manual bigint, last_absence date, last_presence date)
language sql stable as $$
  select a.student_id,
         count(*),
         count(*) filter (where a.status = 'present'),
         count(*) filter (where a.status = 'late'),
         count(*) filter (where a.status = 'absent'),
         count(*) filter (where a.status in ('present','late') and a.method = 'code'),
         count(*) filter (where a.status in ('present','late') and a.method = 'card'),
         count(*) filter (where a.status in ('present','late') and a.method = 'manual'),
         max(a.date) filter (where a.status = 'absent'),
         max(a.date) filter (where a.status in ('present','late'))
    from public.attendance a
   where a.student_id is not null
     and (p_student_ids is null or a.student_id = any(p_student_ids))
   group by a.student_id;
$$;

-- Moyennes des quiz / examens / notes manuelles par étudiant
create or replace function public.student_quiz_stats(p_student_ids uuid[] default null)
returns table (student_id uuid, results bigint, average numeric, last_result_at timestamptz, low_results bigint)
language sql stable as $$
  select r.student_id, count(*), round(avg(r.percentage)::numeric, 1), max(r.submitted_at),
         count(*) filter (where r.percentage < 50)
    from public.quiz_results r
   where r.student_id is not null and r.percentage is not null
     and (p_student_ids is null or r.student_id = any(p_student_ids))
   group by r.student_id;
$$;

-- -----------------------------------------------------------------------------
-- B. CARTE ÉTUDIANTE : jeton haché, suspension, renouvellement, historique
-- -----------------------------------------------------------------------------
alter table public.student_cards add column if not exists token_hash       text;
alter table public.student_cards add column if not exists token_enc        text;  -- jeton chiffré (AES-256-GCM) pour réafficher le QR à l'étudiant
alter table public.student_cards add column if not exists suspended_at     timestamptz;
alter table public.student_cards add column if not exists suspended_reason text;
alter table public.student_cards add column if not exists renewed_at       timestamptz;
alter table public.student_cards add column if not exists token_version    int not null default 1;
alter table public.student_cards alter column verify_token drop not null;

-- Les jetons déjà distribués restent valides : on calcule leur empreinte.
-- (Le backend les chiffre puis efface la version en clair au démarrage.)
update public.student_cards
   set token_hash = encode(sha256(convert_to(verify_token, 'UTF8')), 'hex')
 where verify_token is not null and token_hash is null;

create unique index if not exists student_cards_token_hash_key on public.student_cards (token_hash);

do $$
declare c record;
begin
  for c in
    select con.conname from pg_constraint con
     where con.conrelid = 'public.student_cards'::regclass and con.contype = 'c'
       and pg_get_constraintdef(con.oid) ilike '%status%'
  loop
    execute format('alter table public.student_cards drop constraint %I', c.conname);
  end loop;
end $$;
alter table public.student_cards add constraint student_cards_status_check
  check (status in ('active', 'suspended', 'revoked'));

create table if not exists public.card_events (
  id         bigint generated always as identity primary key,
  card_id    text,
  student_id uuid not null,
  action     text not null,      -- created | suspended | reactivated | revoked | renewed | secured
  reason     text,
  actor_id   uuid,
  actor_role text,
  created_at timestamptz not null default now()
);
-- Anciens jetons remplacés (perte, compromission) : la vérification publique
-- répond « carte révoquée » au lieu de « introuvable ».
create table if not exists public.card_revoked_tokens (
  token_hash text primary key,
  student_id uuid not null,
  revoked_at timestamptz not null default now(),
  reason     text
);
alter table public.card_revoked_tokens enable row level security;

create index if not exists card_events_student_idx on public.card_events (student_id, created_at desc);
alter table public.card_events enable row level security;
alter table public.attendance_duplicates_backup enable row level security;

-- Seul le backend (service_role) appelle ces fonctions
do $$
declare f text;
begin
  foreach f in array array[
    'public.record_attendance(uuid, uuid, date, text, text, uuid, double precision, double precision)',
    'public.student_attendance_stats(uuid[])',
    'public.student_quiz_stats(uuid[])'
  ] loop
    execute format('revoke all on function %s from public', f);
    begin
      execute format('revoke all on function %s from anon, authenticated', f);
      execute format('grant execute on function %s to service_role', f);
    exception when undefined_object then null;
    end;
  end loop;
end $$;
