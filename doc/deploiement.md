# Déploiement

## 1. Base D1

La base existe déjà : `pokefeet-db`, id `84acd706-cc2c-40c7-92f3-693a5217b723`
(reporté dans `wrangler.toml`). Une seconde base sert aux essais :
`pokefeet-db-test`, id `5f092157-5f69-4506-9e64-db4b4048098e`, liée à `DB_TEST`.
Le jeu la choisit avec l'en-tête `X-Pokefeet-Env: test`. Pour recréer une base
ailleurs :

```bash
npx wrangler d1 create pokefeet-db
# Copier l'id affiché dans `database_id` de wrangler.toml, et le nom exact dans
# `database_name`.
```

## 2. Schéma

```bash
npm run db:init:local        # base locale de `wrangler dev`
npm run db:init              # base distante
npm run db:init:test:local   # base de test locale
npm run db:init:test         # base de test distante
```

Les scripts sont idempotents : ils créent les tables (`01` à `04`, puis
`06-weekly-match.sql` et `08-custom-match.sql`). Deux migrations ne s'appliquent
qu'une seule fois, à la main, sur une base dont la table `userstats` a été créée
avant leurs colonnes :

- `sql/schema/05-userstats-pokefav.sql` ajoute `idpokefav` et `pokefavshiny` ;
- `sql/schema/07-userstats-match.sql` ajoute les quatre compteurs `match_*` du
  Weekly Match public ;
- `sql/schema/09-userstats-pokefav-layout.sql` ajoute `avatar_zoom`,
  `sprite_front`, `sprite_x_pos` et `sprite_y_pos` (mise en page du Pokémon
  favori sur la photo de profil).

Sans la seconde, `GET /profile` et `GET /friends` répondent `500` avec
`no such column: match_played` (visible avec `npx wrangler tail`). En cas de
doute sur l'état :

```bash
npx wrangler d1 execute pokefeet-db --remote --command \
  "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name;"
```

Attendu : `accounts`, `saves`, `userstats`, `friends`, `weekly_match_scores`,
`custom_match`, `custom_match_play` (et les tables internes de D1).

## 3. Développement local

```bash
npm run dev
```

Wrangler affiche l'origine locale (`http://127.0.0.1:8787` par défaut). Les
données sont dans `.wrangler/` (git-ignoré).

Essai manuel :

```bash
curl -s -X POST http://127.0.0.1:8787/saves \
  -H "Content-Type: application/json" \
  -d '{"uuid":"6f9619ff-8b86-4111-b42d-00cf4fc964ff","pseudo":"Ash","save":"POKEFEET_SAVE v3\n---DATA---\n{}\n---HASH---\nabc12345"}'

curl -s "http://127.0.0.1:8787/saves?uuid=6f9619ff-8b86-4111-b42d-00cf4fc964ff"
```

Vérifier aussi le conflit : renvoyer le même pseudo avec un autre UUID doit
répondre `409 { "code": "pseudo_taken" }`.

Le jeu servi localement pointe automatiquement sur `http://127.0.0.1:8787`
(voir `API_URL` de `js/data/cloud-save.js`), et les deux bases `DB` et `DB_TEST`
sont émulates par `.wrangler/`. Pour viser la base de test :

```bash
curl -s -X POST http://127.0.0.1:8787/profile \
  -H "Content-Type: application/json" \
  -H "X-Pokefeet-Env: test" \
  -d '{"uuid":"6f9619ff-8b86-4111-b42d-00cf4fc964ff","pseudo":"Ash","stats":{"level":7}}'
```

Profil public et amis :

```bash
curl -s -X POST http://127.0.0.1:8787/profile \
  -H "Content-Type: application/json" \
  -d '{"uuid":"6f9619ff-8b86-4111-b42d-00cf4fc964ff","pseudo":"Ash","stats":{"level":7,"total_xp":1200,"profile_icon":"shop-scout-1","idpokefav":"25","pokefavshiny":false,"daily_played":12}}'

curl -s "http://127.0.0.1:8787/profile?uuid=6f9619ff-8b86-4111-b42d-00cf4fc964ff"

# Second compte, qui doit aussi publier son profil avant de suivre Ash.
curl -s -X POST http://127.0.0.1:8787/profile \
  -H "Content-Type: application/json" \
  -d '{"uuid":"a3c1f9e2-0b7d-4c2a-9f10-5d6e7a8b9c0d","pseudo":"Misty","stats":{"level":4}}'

curl -s -X POST http://127.0.0.1:8787/friends \
  -H "Content-Type: application/json" \
  -d '{"uuid":"a3c1f9e2-0b7d-4c2a-9f10-5d6e7a8b9c0d","pseudo":"Ash"}'

curl -s "http://127.0.0.1:8787/friends?uuid=a3c1f9e2-0b7d-4c2a-9f10-5d6e7a8b9c0d"

curl -s -X DELETE "http://127.0.0.1:8787/friends?uuid=a3c1f9e2-0b7d-4c2a-9f10-5d6e7a8b9c0d&pseudo=Ash"
```

Sans profil publié, `POST /friends` répond `403 { "code": "no_profile" }` ;
s'ajouter soi-même répond `400 { "code": "self_follow" }`.

## 4. Tests

```bash
npm test
```

Les tests utilisent un faux D1 en mémoire et ne touchent ni la base locale ni la
base distante. Node 22.6+ est requis (`--experimental-strip-types`).

## 5. Déploiement

```bash
npx wrangler login     # une seule fois
npm run deploy
```

Noter l'URL `https://pokefeet-backend.<sous-domaine>.workers.dev` affichée.

## 6. Côté jeu

Dans `projets/pokefeet/js/data/cloud-save.js`, `REMOTE_URL` doit pointer sur
l'URL déployée ; hors de `localhost`/`127.0.0.1`, c'est elle qui est utilisée :

```js
const REMOTE_URL = 'https://pokefeet-backend.jordanmorindev.workers.dev';
```

Puis, dans le jeu :

1. **Paramètres › Profil** : l'UUID est masqué comme un mot de passe, se montre
   avec « Voir l'UUID », se copie et se régénère.
2. **Paramètres › Données › Sauvegarde en ligne** : pseudo + « Envoyer ma
   sauvegarde ». Chaque envoi met aussi le profil à jour ; le bouton
   « Envoyer mon profil » le fait seul.
3. Vérifier en base :

```bash
npx wrangler d1 execute pokefeet-db --remote --command \
  "SELECT uuid, pseudo, created_at FROM accounts ORDER BY created_at DESC LIMIT 5;"
npx wrangler d1 execute pokefeet-db --remote --command \
  "SELECT uuid, byte_size, created_at FROM saves ORDER BY id DESC LIMIT 5;"
npx wrangler d1 execute pokefeet-db --remote --command \
  "SELECT uuid, level, profile_icon, updated_at FROM userstats ORDER BY updated_at DESC LIMIT 5;"
npx wrangler d1 execute pokefeet-db --remote --command \
  "SELECT follower_uuid, followee_uuid, created_at FROM friends LIMIT 5;"
```

4. Conflit de pseudo : envoyer avec un pseudo déjà pris → popup dans le jeu,
   puis soit un autre pseudo, soit annulation (aucune écriture).
5. Récupération : « Récupérer ma sauvegarde » fusionne la sauvegarde en ligne et
   recharge la page.
6. Page **Amis** : sans profil publié, la page propose « Envoyer mon profil ».
   Ensuite, ajouter un ami par pseudo, rafraîchir la grille, ouvrir son détail et
   le retirer (« Ne plus suivre »).

## 7. Sauvegarde et restauration de la base

```bash
npx wrangler d1 export pokefeet-db --remote --output=backup.sql
```

`backup.sql` contient les comptes, les sauvegardes, les profils et les amis : à
conserver hors du dépôt.
