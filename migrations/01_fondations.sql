-- =============================================================================
-- Migration 01 : fondations (version 3.0)
-- À exécuter dans Supabase > SQL Editor, AVANT de déployer le nouveau backend.
-- Ré-exécutable sans risque (IF NOT EXISTS partout). Ne supprime aucune donnée
-- utile : les seuls doublons retirés (online_users) sont des lignes techniques.
-- =============================================================================

-- Petite aide : crée un index seulement si la table et les colonnes existent
-- (le schéma de production n'est pas versionné, on reste prudent).
create or replace function pg_temp.safe_index(p_name text, p_table text, p_cols text[], p_def text)
returns void language plpgsql as $$
declare missing int;
begin
  if to_regclass('public.' || p_table) is null then
    raise notice 'Index % ignoré : table % absente', p_name, p_table;
    return;
  end if;
  select count(*) into missing from unnest(p_cols) c
   where not exists (select 1 from information_schema.columns
                      where table_schema = 'public' and table_name = p_table and column_name = c);
  if missing > 0 then
    raise notice 'Index % ignoré : colonne(s) absente(s) dans %', p_name, p_table;
    return;
  end if;
  execute format('create index if not exists %I on public.%I %s', p_name, p_table, p_def);
end $$;

-- -----------------------------------------------------------------------------
-- 1. Réglages de l'application (seuils d'alerte, année académique, IA...)
-- -----------------------------------------------------------------------------
create table if not exists public.app_settings (
  key        text primary key,
  value      jsonb not null,
  updated_at timestamptz not null default now(),
  updated_by uuid
);

-- -----------------------------------------------------------------------------
-- 2. Tâches automatiques : une ligne par exécution (sert de verrou entre
--    plusieurs processus du backend, et d'historique pour la surveillance)
-- -----------------------------------------------------------------------------
create table if not exists public.job_runs (
  job         text not null,
  run_key     text not null,
  status      text not null default 'running',   -- running | success | error
  started_at  timestamptz not null default now(),
  finished_at timestamptz,
  details     jsonb,
  error       text,
  primary key (job, run_key)
);
create index if not exists job_runs_started_idx on public.job_runs (started_at desc);

-- -----------------------------------------------------------------------------
-- 3. Utilisateurs en ligne : une seule ligne par utilisateur, mise à jour en
--    UNE requête (avant : 4 requêtes + une mise à jour de toute la table à
--    chaque battement de cœur de chaque utilisateur).
-- -----------------------------------------------------------------------------
delete from public.online_users a
 using public.online_users b
 where a.user_id = b.user_id
   and (coalesce(a.last_seen, 'epoch') < coalesce(b.last_seen, 'epoch')
        or (coalesce(a.last_seen, 'epoch') = coalesce(b.last_seen, 'epoch') and a.ctid < b.ctid));

create unique index if not exists online_users_user_id_key on public.online_users (user_id);
create index if not exists online_users_online_idx on public.online_users (is_online, last_seen desc);

create or replace function public.touch_online_user(
  p_user_id uuid, p_user_name text, p_user_role text, p_profile_image_url text,
  p_service_id uuid, p_level int, p_branch text, p_current_page text
) returns table (connected_at timestamptz, last_seen timestamptz)
language sql as $$
  insert into public.online_users as o
    (user_id, user_name, user_role, profile_image_url, service_id, level, branch,
     is_online, connected_at, last_seen, current_page)
  values
    (p_user_id, p_user_name, p_user_role, p_profile_image_url, p_service_id, p_level, p_branch,
     true, now(), now(), p_current_page)
  on conflict (user_id) do update set
    user_name         = excluded.user_name,
    user_role         = excluded.user_role,
    profile_image_url = coalesce(excluded.profile_image_url, o.profile_image_url),
    service_id        = coalesce(excluded.service_id, o.service_id),
    level             = coalesce(excluded.level, o.level),
    branch            = coalesce(excluded.branch, o.branch),
    current_page      = excluded.current_page,
    connected_at      = case when o.is_online then o.connected_at else now() end,
    is_online         = true,
    last_seen         = now()
  returning o.connected_at, o.last_seen;
$$;

-- -----------------------------------------------------------------------------
-- 4. Marquage des absents fiable : la séance garde la trace du marquage.
--    Une tâche du backend traite chaque minute les séances expirées non
--    marquées (avant : minuteur en mémoire perdu à chaque redémarrage).
-- -----------------------------------------------------------------------------
alter table public.sessions add column if not exists absent_marked_at timestamptz;

-- Les anciennes séances sont considérées comme déjà traitées
-- (on ne marque pas d'absents rétroactivement sur l'historique).
update public.sessions
   set absent_marked_at = coalesce(expires_at, now())
 where absent_marked_at is null
   and (expires_at is null or expires_at < now() - interval '30 minutes');

create index if not exists sessions_pending_absent_idx
  on public.sessions (expires_at) where absent_marked_at is null;

-- -----------------------------------------------------------------------------
-- 5. Index pour les lectures fréquentes (sans eux, chaque requête lit toute
--    la table : c'est ce qui sature la base quand beaucoup de monde est connecté)
-- -----------------------------------------------------------------------------
do $$ begin
  perform pg_temp.safe_index('attendance_session_idx',        'attendance',    array['session_id'],              '(session_id)');
  perform pg_temp.safe_index('attendance_student_date_idx',   'attendance',    array['student_id','date'],       '(student_id, date desc)');
  perform pg_temp.safe_index('attendance_date_idx',           'attendance',    array['date'],                    '(date)');
  perform pg_temp.safe_index('sessions_date_idx',             'sessions',      array['date'],                    '(date)');
  perform pg_temp.safe_index('sessions_code_idx',             'sessions',      array['code'],                    '(code)');
  perform pg_temp.safe_index('sessions_expires_idx',          'sessions',      array['expires_at'],              '(expires_at)');
  perform pg_temp.safe_index('students_service_idx',          'students',      array['service_id'],              '(service_id)');
  perform pg_temp.safe_index('students_level_idx',            'students',      array['level','deleted_at'],      '(level) where deleted_at is null');
  perform pg_temp.safe_index('students_username_idx',         'students',      array['username'],                '(username)');
  perform pg_temp.safe_index('notifications_user_created_idx','notifications', array['user_id','created_at'],    '(user_id, created_at desc)');
  perform pg_temp.safe_index('notifications_user_unread_idx', 'notifications', array['user_id','is_read'],       '(user_id) where is_read = false');
  perform pg_temp.safe_index('quiz_results_student_idx',      'quiz_results',  array['student_id'],              '(student_id)');
  perform pg_temp.safe_index('quiz_results_quiz_idx',         'quiz_results',  array['quiz_id'],                 '(quiz_id)');
  perform pg_temp.safe_index('quizzes_level_idx',             'quizzes',       array['level'],                   '(level)');
  perform pg_temp.safe_index('documents_level_idx',           'documents',     array['level'],                   '(level)');
  perform pg_temp.safe_index('document_downloads_student_idx','document_downloads', array['student_id'],         '(student_id)');
  perform pg_temp.safe_index('level_history_student_idx',     'student_level_history', array['student_id'],      '(student_id)');
  perform pg_temp.safe_index('chat_messages_group_created_idx','chat_messages', array['group_id','created_at'],  '(group_id, created_at desc)');
  perform pg_temp.safe_index('student_badges_student_idx',    'student_badges', array['student_id'],             '(student_id)');
end $$;

-- -----------------------------------------------------------------------------
-- 6. SÉCURITÉ : activer la RLS sur toutes les tables du schéma public.
--    Le backend utilise la clé service_role, qui n'est PAS concernée par la RLS :
--    il continue de fonctionner normalement. En revanche, la clé « anon »
--    (publique, présente dans scripts/load-test.js) ne peut plus lire ni
--    modifier les tables (mots de passe hachés, téléphones, présences...).
-- -----------------------------------------------------------------------------
do $$
declare t record;
begin
  for t in select tablename from pg_tables where schemaname = 'public' loop
    execute format('alter table public.%I enable row level security', t.tablename);
  end loop;
end $$;

-- Les fonctions ajoutées par la v3 ne sont appelables que par le backend
revoke all on function public.touch_online_user(uuid, text, text, text, uuid, int, text, text) from public;
do $$ begin
  execute 'revoke all on function public.touch_online_user(uuid, text, text, text, uuid, int, text, text) from anon, authenticated';
  execute 'grant execute on function public.touch_online_user(uuid, text, text, text, uuid, int, text, text) to service_role';
exception when undefined_object then null; end $$;
