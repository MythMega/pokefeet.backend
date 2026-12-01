# pokefeet-backend

Worker Cloudflare + base D1 de la **sauvegarde en ligne** de Pokefeet : le joueur
envoie le fichier `.txt` exporté par le jeu, un autre appareil le récupère et le
fusionne. Le Worker ne stocke que trois choses : l'UUID du compte, son pseudo et
le texte de la sauvegarde, tel quel.

| Partie | Emplacement |
| --- | --- |
| Worker (ce dépôt) | `C:\Users\mythm\source\repos\pokefeet-backend` |
| Jeu (site statique) | `C:\Users\mythm\source\repos\mythmega.github.io\projets\pokefeet` |
| Base D1 | `pokefeet-db` — `84acd706-cc2c-40c7-92f3-693a5217b723` |

## Routes

| Route | Corps / paramètres | Réponse |
| --- | --- | --- |
| `POST /saves` | `{ uuid, pseudo, save }` | `201 { saved_at, pseudo, kept: 5 }` |
| `GET /saves?uuid=<uuid>` | — | `200 { exists, pseudo, saved_at, save }` |
| `POST /profile` | `{ uuid, pseudo, stats }` | `201 { pseudo, level, updated_at }` |
| `GET /profile?uuid=<uuid>` | — | `200 { exists, pseudo, stats }` |
| `POST /friends` | `{ uuid, pseudo }` (pseudo de l'ami) | `201 { pseudo, level }` |
| `GET /friends?uuid=<uuid>` | — | `200 { friends: [userstats + pseudo] }` |
| `DELETE /friends?uuid=<uuid>&pseudo=<pseudo>` | — | `200 { ok, removed }` |

- `409 { code: "pseudo_taken" }` : le pseudo demandé appartient à un autre UUID.
  Le jeu ouvre alors une popup pour choisir un autre pseudo ou annuler l'envoi.
- Profil : une seule ligne `userstats` par compte, remplacée par
  `POST /profile`. Aucun texte de sauvegarde n'y est stocké.
- Amis : suivre exige que les deux comptes aient publié leur profil ;
  `GET /friends` ne renvoie que les résumés, jamais les sauvegardes. S'ajouter
  soi-même répond `400 { code: "self_follow" }`.
- `400` champ invalide, `404` route inconnue, `405` méthode refusée, `413`
  sauvegarde au-delà de 1 Mo.
- Le pseudo peut être modifié à chaque envoi, tant qu'il reste libre. Il est
  unique en base, sans tenir compte de la casse.
- Un pseudo doit contenir au moins 3 lettres ou chiffres (hors espaces et
  symboles). Les noms de `banned_names.json` sont refusés : `400
  code: "pseudo_forbidden"`.
- L'UUID est le seul identifiant d'écriture **et** de lecture : un UUID seul ne
  révèle jamais le pseudo d'un autre compte, mais il donne accès à sa sauvegarde.
  C'est un secret, au même titre qu'un mot de passe.

Détail complet : [`doc/api.md`](doc/api.md). Tables et règles : [`doc/schema.md`](doc/schema.md).

## Structure

```text
pokefeet-backend/
├── banned_names.json       # pseudos réservés (comparés sans casse ni accent)
├── src/
│   ├── index.ts            # point d'entrée HTTP, CORS, routage
│   ├── saveService.ts      # validation, comptes, sauvegardes, élagage à 5
│   ├── communityService.ts # profils `userstats` et amis (follows)
│   └── env.d.ts            # types Workers minimalistes (aucune dépendance)
├── sql/schema/
│   ├── 01-accounts.sql  # uuid (PK), pseudo unique sans casse
│   ├── 02-saves.sql     # blob, taille, date serveur, index (uuid, id DESC)
│   ├── 03-userstats.sql # une ligne de résumé par compte
│   └── 04-friends.sql   # follows dirigés, PK (follower, followee)
├── test/saves.test.js      # tests de régression (node --test, faux D1)
├── test/community.test.js  # profils et amis
├── doc/
│   ├── api.md          # contrat HTTP complet
│   ├── schema.md       # tables et règles de données
│   └── deploiement.md  # création D1, schéma, déploiement, vérifications
├── package.json
├── tsconfig.json
└── wrangler.toml
```

## Démarrage

Node 22.6 ou plus récent est nécessaire pour les tests (type stripping), et
`npx wrangler` pour le reste. Aucune dépendance npm n'est installée.

```bash
# 1. Créer la base (une seule fois), puis reporter son id dans wrangler.toml.
npx wrangler d1 create pokefeet-db

# 2. Appliquer le schéma (local puis distant).
npm run db:init:local
npm run db:init

# 3. Lancer le Worker en local.
npm run dev

# 4. Tests.
npm test

# 5. Déployer (après avoir remplacé l'URL dans js/data/cloud-save.js du jeu).
npm run deploy
```

Les commandes détaillées, les vérifications `curl` et la mise à jour de l'URL
côté jeu sont dans [`doc/deploiement.md`](doc/deploiement.md).

## Côté jeu

- `js/data/account.js` génère et conserve l'UUID (`pk_account_uuid`) ;
- `js/data/data-manager.js` écrit `account.uuid` dans chaque export et refuse un
  fichier qui porte un autre UUID (`checkSaveOwnership`) ;
- `js/data/cloud-save.js` appelle ce Worker (`POST /saves`, `GET /saves`) ;
- `js/features/settings/account-settings.js` branche les boutons de la page
  **Paramètres** (copier/régénérer l'UUID, envoyer/récupérer, popup de conflit).

`MAX_SAVE_BYTES` (1 000 000) est défini à l'identique dans `src/saveService.ts` et
dans `js/data/cloud-save.js` : le client refuse avant d'envoyer, le Worker refuse
avant d'écrire.

Le profil public et les amis sont dans `js/data/cloud-profile.js` et
`js/features/friends/friends.js` (page `amis.html`) ; `js/core/profile-icons.js`
gère les photos de profil et leurs conditions de déblocage.

## Limites connues

- Un UUID perdu (cookies effacés) ne peut pas être retrouvé : le compte en ligne
  devient inaccessible. C'est pourquoi le jeu permet de copier l'UUID.
- Aucun compte n'est supprimable depuis le jeu ; la suppression se fait en base
  (`DELETE FROM accounts WHERE uuid = '…'`, sauvegardes, profil et amis suivent
  en cascade).
- Pas de demandes d'amis, de likes ni d'échanges : un ami est un abonnement
  unilatéral, retirable depuis son détail dans la page Amis.
- Les cinq dernières sauvegardes sont conservées, sans restauration d'une version
  antérieure depuis l'interface.
