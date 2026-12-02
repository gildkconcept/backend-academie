-- 09 : photo de profil des comptes admin.
-- Le code enregistre la photo des admins dans users.profile_image_url, mais cette
-- colonne n'existait pas : l'envoi de photo et l'enregistrement du profil admin échouaient.
-- Peut être relancé sans risque.
alter table public.users add column if not exists profile_image_url text;
