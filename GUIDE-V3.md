# Académie de la Grâce — mise en place de la version 3.0

Ce guide explique comment passer la version 3.0 en production. Rien n'a été mis en production : tout est à faire dans l'ordre ci-dessous, de préférence un soir où peu d'étudiants sont connectés. Compter environ 1 heure.

## Ce que contient la version 3.0

**Fondations (stabilité et sécurité)**
- Le site tient plus de 1000 personnes connectées en même temps. Avant, la limite de requêtes était comptée par adresse IP, et tous les visiteurs passent par Vercel avec la même IP, donc tout le monde était bloqué en même temps. Elle est maintenant comptée par personne. S'y ajoutent : le backend en cluster pm2 (2 processus), des index en base, la compression, un seul signal « en ligne » par onglet au lieu de deux, et le serveur ne s'arrête plus sur une erreur imprévue.
- La connexion passe par un cookie sécurisé (httpOnly) : le jeton n'est plus lisible par le JavaScript de la page. Les personnes déjà connectées basculent toutes seules, sans devoir se reconnecter.
- Le GPS est obligatoire pour pointer avec le code. Le serveur vérifie la distance au lieu du cours en tenant compte de la précision du téléphone.
- Les absents sont marqués de façon fiable par une tâche automatique, même si le serveur redémarre.
- Un même étudiant ne peut être pointé qu'une fois par séance, même si le code et la carte sont utilisés au même moment. C'est garanti par la base.
- Journal des modifications : qui a modifié quoi, et quand.
- Sauvegarde automatique de la base chaque nuit.

**Phases 1 à 8**
1. Dossier numérique de l'étudiant : identité, matricule, présences, résultats, cours suivis, documents consultés, historique. Accessible à l'étudiant (« Mon dossier ») et aux admins (recherche, filtre « en difficulté »).
2. Carte étudiante à QR code sécurisé : jeton aléatoire, empreinte en base, chiffré. La carte peut être suspendue, réactivée, révoquée ou remplacée (nouveau QR). Elle a une page publique de vérification et un scanner admin sur téléphone (pointage QR_SCAN, une fois par séance).
3. Alertes de décrochage : absences répétées, taux de présence faible, mauvaises notes. Suivi avec statut et observations, seuils réglables, analyse automatique chaque jour.
4. Cours dispensés (Pédagogie), côté admin et côté étudiant. Un cours « planifié » avec une heure déclenche des rappels push.
5. Rapports Étudiants, Présences, Pédagogie et Administration, exportables en PDF et Excel. Rapports automatiques chaque semaine et chaque mois.
6. Attestations et certificats en PDF avec QR de vérification. Une attestation est préparée automatiquement à la fin d'un niveau (validation par un superadmin, réglable).
7. Surveillance technique : état des services, erreurs, tâches automatiques, sauvegardes, journal.
8. Assistant pédagogique IA (Claude), qui s'appuie sur les sources choisies par l'administration. Il est fermé par défaut, avec une limite par jour et un budget mensuel.
- Notifications push sur le téléphone : rappels de cours et d'examens, annonces, attestations.
- Mode hors ligne : pages déjà visitées, documents gardés sur le téléphone, derniers cours et dossier.

## Étape 1 — Base de données (Supabase)

Dans Supabase, ouvrir **SQL Editor** et exécuter les fichiers du dossier `backend-academie-main/migrations/`, **dans l'ordre**, un par un :

`01_fondations.sql` → `02_cartes_presences.sql` → `03_alertes.sql` → `04_cours_dispenses.sql` → `05_notifications_push.sql` → `06_rapports_certificats.sql` → `07_surveillance_journal.sql` → `08_assistant_ia.sql` → `09_photo_admins.sql`

Chaque fichier peut être relancé sans risque s'il s'arrête en cours de route. La migration 01 supprime d'éventuels doublons de présence (même étudiant, même séance) avant de poser la règle d'unicité. La migration 02 active la sécurité RLS sur toutes les tables : le site n'est pas touché, car le backend utilise la clé service_role.

## Étape 2 — Variables du backend (fichier `.env` sur le VPS)

À **ajouter** (les autres restent inchangées) :

| Variable | Valeur | Rôle |
|---|---|---|
| `NODE_ENV` | `production` | Obligatoire : cookies sécurisés, messages d'erreur discrets |
| `JWT_SECRET` | une longue valeur aléatoire (`openssl rand -hex 48`) | L'actuelle est trop faible. La changer déconnecte tout le monde une fois |
| `CARD_TOKEN_KEY` | `openssl rand -hex 32`, **à garder précieusement** | Chiffre les QR des cartes. Si elle change, il faut régénérer les cartes |
| `FRONTEND_URL` | l'adresse du site, ex. `https://www.academiedelagrace.org` | Autorise le site à envoyer des requêtes (protection CSRF) |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | `npx web-push generate-vapid-keys` | Notifications push |
| `VAPID_SUBJECT` | `mailto:` suivi d'une adresse de contact | Exigé par les navigateurs pour le push |
| `SUPABASE_DB_URL` | Supabase → Project Settings → Database → Connection string (URI) | Sauvegardes de la nuit |
| `GEMINI_API_KEY` | clé gratuite de aistudio.google.com (« Get API key ») | Assistant IA avec Gemini (facultatif, offre gratuite) |
| `ANTHROPIC_API_KEY` | clé de console.anthropic.com | Assistant IA avec Claude (facultatif, payant) |
| `APP_TIMEZONE` | `Africa/Abidjan` (ou le fuseau de l'Académie) | Heure des rappels |

Facultatives : `WEB_CONCURRENCY` (nombre de processus, 2 par défaut), `BACKUP_DIR`, `BACKUP_KEEP_DAYS` (14), `COOKIE_SAMESITE`/`COOKIE_DOMAIN` (inutiles si le site appelle l'API par `/api` comme aujourd'hui), `CARD_VERIFY_SHOW_PHOTO=false` pour masquer la photo sur la page publique.

**Sécurité** : la clé `service_role` Supabase a été partagée dans une conversation. Il est prudent de la régénérer (Supabase → Project Settings → API) et de mettre la nouvelle dans le `.env`.

## Étape 3 — Backend sur le VPS

```bash
cd ~/backend-academie-main          # dossier du backend sur le VPS
# copier les nouveaux fichiers (sauf .env et node_modules)
npm install                         # installe les nouvelles dépendances
npm test                            # 13 tests, doivent tous passer
sudo apt install -y postgresql-client   # pg_dump pour les sauvegardes (version >= celle de Supabase)
node scripts/backup-db.js           # premier essai de sauvegarde

pm2 delete backend-academie         # ancien processus (mode fork)
pm2 start ecosystem.config.js --env production
pm2 save
pm2 logs academie-backend --lines 50   # vérifier : pas d'erreur au démarrage
```

Le backend écoute toujours sur le port 3001. Les tâches automatiques ne tournent que dans un seul des deux processus.

## Étape 4 — Site (Vercel)

1. Envoyer le dossier `academie-de-la-grace-main` mis à jour sur GitHub. Vercel redéploie tout seul.
2. Aucune nouvelle variable n'est nécessaire côté Vercel. Garder `BACKEND_URL` / `NEXT_PUBLIC_API_URL` comme aujourd'hui.
3. Le site doit être en **https** : le GPS, le push et le mode hors ligne l'exigent.

## Étape 5 — Vérifications après mise en ligne

- [ ] Connexion étudiant et admin. Dans le navigateur (F12 → Application → Cookies), un cookie `token` « HttpOnly » apparaît.
- [ ] Code de présence : le téléphone demande la position. Avec la position refusée, le message demande d'activer la localisation.
- [ ] Même étudiant pointé par code puis par carte : la seconde tentative affiche « déjà présent ».
- [ ] Admin → Cartes : suspendre une carte, puis la scanner → « Carte suspendue ». Réactiver. Ouvrir le QR → page « Carte valide ».
- [ ] Admin → Alertes → « Analyser maintenant ».
- [ ] Admin → Cours dispensés : ajouter un cours. Côté étudiant, il apparaît dans « Cours ».
- [ ] Admin → Rapports : afficher, télécharger le PDF et l'Excel.
- [ ] Admin → Attestations : délivrer une attestation, télécharger le PDF, scanner son QR.
- [ ] Étudiant : « Activer les notifications », puis « Tester ». Sur iPhone, il faut d'abord ajouter le site à l'écran d'accueil (iOS 16.4+).
- [ ] Étudiant → Documents → « Hors ligne », puis passer en mode avion : le document s'ouvre encore.
- [ ] Admin → Surveillance : tout est vert. Le lendemain, l'onglet Sauvegardes montre la sauvegarde de la nuit.
- [ ] Assistant IA (si une clé est fournie) : Admin → Assistant IA → ajouter une source, ouvrir l'assistant, puis poser une question côté étudiant.

## Réglages utiles (dans le site, menu « Suivi et pilotage »)

- **Alertes** : nombre d'absences, taux minimal, moyenne minimale, message bienveillant à l'étudiant (désactivé par défaut).
- **Attestations** : délivrance automatique en fin de niveau, validation obligatoire, critères, nom du signataire.
- **Réglages** : mois de début de l'année académique (septembre), heures des rappels (24 h et 1 h avant), rapports automatiques.
- **Assistant IA** : ouverture, modèle (Claude Opus 5.5 par défaut, Sonnet 5.5 ou Haiku 5.5 moins chers), questions par jour, budget mensuel en dollars.

## Choix faits (modifiables)

- Matricule = numéro de carte existant (AG-000123).
- Année académique de septembre à août.
- « Inactif » = étudiant supprimé (corbeille).
- Le scan de carte et la gestion des cartes sont réservés au superadmin. Les comptes « responsable de service » ne sont pas concernés pour l'instant.
- Pas d'espace parents.

## En cas de problème

- Retour en arrière du site : sur Vercel, « Promote » sur le déploiement précédent.
- Retour en arrière du backend : remettre l'ancien dossier puis `pm2 start server.js --name backend-academie`. Les migrations ne suppriment aucune donnée existante, à part les doublons de présence de l'étape 1.
- Détail des erreurs : `pm2 logs academie-backend`, et la page Surveillance du site.
