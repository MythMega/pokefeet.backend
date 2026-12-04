# API — sauvegarde en ligne

Base URL : `https://pokefeet-backend.jordanmorindev.workers.dev`

Aucune clé API ni en-tête d'authentification : **l'UUID du compte est le
justificatif**. Il est généré par le jeu, stocké dans le cookie `pk_account_uuid`
et écrit dans chaque fichier de sauvegarde.

## Règles générales

1. **CORS** : `Access-Control-Allow-Origin: *`, méthodes `GET, POST, DELETE,
   OPTIONS`, en-têtes `Content-Type` et `X-Pokefeet-Env`. `Cache-Control:
   no-store` sur toutes les réponses.
2. **Format d'erreur** : `{ "error": "message" }`, plus `code: "pseudo_taken"`
   sur le conflit de pseudo.
3. **UUID** : UUID v4, accepté en minuscules comme en majuscules, normalisé en
   minuscules. Toute autre forme répond `400`.
4. **Pseudo** : 1 à 30 caractères après `trim`, sans caractère de contrôle,
   unique en base **sans tenir compte de la casse** (`Ash` et `ash` sont le même
   pseudo). Il peut être changé à chaque envoi, tant qu'il est libre.
   Il doit aussi contenir au moins 3 lettres ou chiffres (espaces et symboles
   non compris) et ne pas figurer dans `banned_names.json` : cette liste est
   comparée sans casse, sans accents, sans espaces ni symboles (`Myth'` et
   `myth` sont la même entrée). Un pseudo trop court répond `400
   code: "pseudo_too_short"`, un pseudo réservé `400 code:
   "pseudo_forbidden"`.
5. **Sauvegarde** : texte non vide, ≤ 1 000 000 caractères. Le Worker ne
   l'interprète jamais : le jeu vérifie le hash et l'UUID avant de l'importer.
6. **Rétention** : les 5 envois les plus récents d'un compte sont conservés ; les
   plus anciens sont supprimés après chaque insertion.

---

## 1. Envoyer une sauvegarde

- **Méthode** : `POST`
- **URL** : `/saves`
- **En-tête** : `Content-Type: application/json`

### Corps

```json
{
  "uuid": "6f9619ff-8b86-4111-b42d-00cf4fc964ff",
  "pseudo": "Ash",
  "save": "POKEFEET_SAVE v3\nExported: 2026-11-26T12:00:00.000Z\n---DATA---\n{…}\n---HASH---\nabc12345\n"
}
```

### Réponse `201 Created`

```json
{
  "saved_at": "2026-11-26 12:00:00",
  "pseudo": "Ash",
  "kept": 5
}
```

- Le compte est créé au premier envoi, avec le pseudo fourni.
- Un envoi ultérieur du même UUID peut changer le pseudo : c'est le pseudo
  renvoyé par la réponse qui fait foi côté jeu.
- `saved_at` est l'heure **du serveur**, au format `YYYY-MM-DD HH:MM:SS` (UTC).

### Erreurs

| Code | Cas |
| --- | --- |
| `400` | `uuid` absent ou non v4, `pseudo` vide/trop long/avec caractère de contrôle, `code: "pseudo_too_short"` ou `code: "pseudo_forbidden"`, `save` vide, JSON invalide |
| `409` | `code: "pseudo_taken"` — le pseudo appartient à un autre UUID |
| `413` | sauvegarde au-delà de 1 000 000 caractères |
| `405` | méthode autre que `GET`/`POST`/`OPTIONS` |

Exemple de conflit :

```json
{
  "code": "pseudo_taken",
  "error": "Ce pseudo est déjà utilisé par un autre compte."
}
```

Le jeu ouvre alors une popup : choisir un autre pseudo (nouvel envoi) ou annuler.
Rien n'est écrit tant que le pseudo n'est pas accepté.

---

## 2. Récupérer la dernière sauvegarde

- **Méthode** : `GET`
- **URL** : `/saves?uuid=<uuid>`

### Réponse `200 OK`

```json
{
  "exists": true,
  "pseudo": "Ash",
  "saved_at": "2026-11-26 12:00:00",
  "save": "POKEFEET_SAVE v3\n…"
}
```

Compte sans envoi (réponse normale, pas une erreur) :

```json
{
  "exists": false,
  "pseudo": null,
  "saved_at": null,
  "save": null
}
```

Un UUID inconnu répond aussi `200 { exists: false }` : l'API ne distingue pas
« compte inconnu » de « compte sans sauvegarde ».

### Erreurs

| Code | Cas |
| --- | --- |
| `400` | `uuid` absent, vide ou non v4 |
| `405` | méthode autre que `GET`/`POST`/`OPTIONS` |

---

## 3. Publier ou lire un profil

Le profil est un résumé **`userstats`** : une seule ligne par compte, jamais la
sauvegarde. Il est créé ou remplacé par `POST /profile` et lu par
`GET /profile?uuid=`.

### 3.1 Publier / mettre à jour

- **Méthode** : `POST`
- **URL** : `/profile`

```json
{
  "uuid": "6f9619ff-8b86-4111-b42d-00cf4fc964ff",
  "pseudo": "Ash",
  "stats": {
    "level": 7,
    "total_xp": 1234,
    "profile_icon": "shop-scout-1",
    "idpokefav": "25",
    "pokefavshiny": true,
    "avatar_zoom": true,
    "sprite_front": false,
    "sprite_x_pos": 2,
    "sprite_y_pos": -2,
    "daily_played": 12,
    "daily_completed": 10,
    "daily_perfects": 3,
    "weekly_played": 4,
    "weekly_completed": 4,
    "weekly_perfects": 1,
    "marathon_best_score": 88,
    "marathon_best_streak": 42,
    "challenges_completed": 6,
    "dex_found": 151
  }
}
```

Tous les compteurs de `stats` sont facultatifs (défaut `0`), `level` vaut `1`
par défaut et `profile_icon` vaut `level-0`. Un compteur présent doit être un
entier positif ou nul ; `profile_icon` doit suivre `[a-z0-9][a-z0-9-]{0,63}`.

`idpokefav` est l'index du Pokémon favori dans le Pokédex (`25`, `3-M`,
`6-M-X`), ou `null` quand aucun n'est choisi ; il suit
`[a-z0-9][a-z0-9-]{0,15}`. `pokefavshiny` est un booléen qui indique la forme
chromatique de ce même Pokémon.

La mise en page de ce sprite accompagne le résumé :

| Champ | Valeurs | Rôle |
| --- | --- | --- |
| `avatar_zoom` | booléen | `true` agrandit le sprite sur la photo. |
| `sprite_front` | `true`, `false`, `null`/`"auto"` | Plan du sprite : devant la photo, derrière, ou automatique. |
| `sprite_x_pos` | `-2` … `2`, `null`/`"auto"` | Ancre horizontale : `-2` gauche, `0` centre, `2` droite. |
| `sprite_y_pos` | `-2` … `2`, `null`/`"auto"` | Ancre verticale : `-2` bas, `0` milieu, `2` haut. |

`null` (ou `"auto"`) est la valeur par défaut et laisse le jeu placer le
sprite tout seul. Un champ absent garde cette valeur automatique ; une valeur
hors de ces bornes rend le résumé invalide (`400 invalid_stats`).

Réponse `201 Created` :

```json
{ "pseudo": "Ash", "level": 7, "updated_at": "2026-11-26 12:00:00" }
```

Le compte est créé au premier envoi, avec les mêmes règles de pseudo que
`POST /saves` (unique sans tenir compte de la casse, renommage de son propre
compte autorisé).

| Code | Cas |
| --- | --- |
| `400` | UUID invalide, pseudo absent/invalide (dont `code: "pseudo_too_short"` et `code: "pseudo_forbidden"`), `stats` invalide (`code: "invalid_stats"`), JSON invalide |
| `409` | `code: "pseudo_taken"` — le pseudo appartient à un autre UUID |
| `405` | méthode autre que `GET`/`POST`/`OPTIONS` |

### 3.2 Lire un profil

- **Méthode** : `GET`
- **URL** : `/profile?uuid=<uuid>`

```json
{
  "exists": true,
  "pseudo": "Ash",
  "stats": {
    "level": 7,
    "total_xp": 1234,
    "profile_icon": "shop-scout-1",
    "idpokefav": "25",
    "pokefavshiny": true,
    "avatar_zoom": true,
    "sprite_front": false,
    "sprite_x_pos": 2,
    "sprite_y_pos": -2,
    "daily_played": 12,
    "daily_completed": 10,
    "daily_perfects": 3,
    "weekly_played": 4,
    "weekly_completed": 4,
    "weekly_perfects": 1,
    "marathon_best_score": 88,
    "marathon_best_streak": 42,
    "challenges_completed": 6,
    "dex_found": 151,
    "updated_at": "2026-11-26 12:00:00"
  }
}
```

Un compte qui n'a jamais publié répond `200 { "exists": false, "pseudo":
null, "stats": null }`.

---

## 4. Amis

Un ami est un **abonnement dirigé** : suivre quelqu'un permet de lire sa ligne
`userstats`, jamais sa sauvegarde. Il faut avoir publié son propre profil et la
personne visée doit avoir publié le sien.

### 4.1 Suivre un ami

- **Méthode** : `POST`
- **URL** : `/friends`

```json
{ "uuid": "6f9619ff-8b86-4111-b42d-00cf4fc964ff", "pseudo": "Misty" }
```

Ici `pseudo` est celui de la personne à suivre. Réponse `201` :

```json
{ "pseudo": "Misty", "level": 4 }
```

Suivre deux fois la même personne ne change rien (idempotent).

| Code | Cas |
| --- | --- |
| `400` | UUID/pseudo invalide, `code: "self_follow"` (soi-même) |
| `403` | `code: "no_profile"` — l'appelant n'a pas publié son profil |
| `404` | `code: "unknown_pseudo"` ou `code: "target_no_profile"` |

### 4.2 Lister ses amis

- **Méthode** : `GET`
- **URL** : `/friends?uuid=<uuid>`

```json
{
  "friends": [
    {
      "pseudo": "Misty",
      "level": 4,
      "total_xp": 500,
      "profile_icon": "challenge-venimous-1",
      "idpokefav": "25",
      "pokefavshiny": true,
    "avatar_zoom": true,
    "sprite_front": false,
    "sprite_x_pos": 2,
    "sprite_y_pos": -2,
      "daily_played": 20,
      "daily_completed": 18,
      "daily_perfects": 5,
      "weekly_played": 6,
      "weekly_completed": 5,
      "weekly_perfects": 2,
      "marathon_best_score": 90,
      "marathon_best_streak": 51,
      "challenges_completed": 9,
      "dex_found": 210,
      "updated_at": "2026-11-26 12:00:00"
    }
  ]
}
```

La réponse ne contient aucun champ de sauvegarde.

### 4.3 Ne plus suivre

- **Méthode** : `DELETE`
- **URL** : `/friends?uuid=<uuid>&pseudo=<pseudo>`

```json
{ "ok": true, "removed": true }
```

`removed: false` quand la personne n'était pas suivie ; un pseudo inconnu
répond `404 { "code": "unknown_pseudo" }`.

---

## 5. Base de données de test

Le Worker peut exposer une seconde base D1 (`DB_TEST`) pour les essais. Le jeu
l'active dans **Paramètres › Développeur** (mot de passe demandé à chaque
activation) et ajoute alors cet en-tête à **toutes** ses requêtes :

```
X-Pokefeet-Env: test
```

Le Worker répond `503 { "code": "no_test_db" }` quand l'en-tête est présent
mais que la liaison `DB_TEST` n'existe pas. Sans l'en-tête, rien ne change :
la base de production `DB` est utilisée.

## 6. Hors périmètre

- Pas de liste des comptes, pas de recherche publique par pseudo, pas de suppression.
- Pas de version antérieure exposée : seule la dernière sauvegarde est lue.
- Aucun contenu de sauvegarde n'est renvoyé par une autre route.
- Pas de demandes d'amis, de likes ni d'échanges : un ami est un abonnement
  unilatéral, supprimable à tout moment.
- Aucune authentification : l'UUID est le seul justificatif, pour le profil et
  les amis comme pour les sauvegardes.

## 7. Côté jeu

`js/data/cloud-save.js` :

- `push(pseudo)` → `DataManager.createSaveText()` puis `POST /saves` ;
- `pull()` → `GET /saves`, puis `DataManager.importSaveText()` qui vérifie le
  hash FNV-1a et l'UUID du compte avant toute fusion.

Le pseudo saisi dans **Paramètres › Données › Sauvegarde en ligne** sert à
l'envoi ; il est recopié dans `pk_pseudo` après un succès. L'UUID affiché dans
**Paramètres › Profil** peut être copié et régénéré (avec avertissement).

`js/data/cloud-profile.js` appelle les routes de profil et d'amis :

- `send(pseudo)` → `POST /profile` (bouton **Envoyer mon profil** et chaque
  envoi de sauvegarde en ligne) ;
- `getOwn()` → `GET /profile?uuid=` ;
- `addFriend(pseudo)` → `POST /friends`, `listFriends()` → `GET /friends`,
  `removeFriend(pseudo)` → `DELETE /friends`.

`js/data/profile-summary.js` produit le résumé `userstats` ; il ne lit jamais
le fichier de sauvegarde, seulement les compteurs locaux (IndexedDB, cookies).
Les erreurs sont montrées dans la popup `PokefeetModal` du jeu.

---

## Weekly Match

Le **Weekly Match** est la liste weekly (20 Pokémon, seed `match-<lundi>`) jouée
contre la montre. Le score d'un round vaut `secondes restantes × points par
seconde` (1,25 par défaut) ; le jeu envoie les valeurs, le Worker les borne.

### `POST /matches/weekly` — enregistrer des rounds

```json
{
  "uuid": "6f9619ff-8b86-4111-b42d-00cf4fc964ff",
  "week": "2026-11-23",
  "count": 20,
  "rounds": [
    { "index": 0, "timeLeft": 97.4, "score": 121.75 },
    { "index": 1, "timeLeft": 0, "score": 0 }
  ]
}
```

- `week` est le **lundi** de la semaine (`AAAA-MM-JJ`).
- `count` (facultatif, défaut 20) : nombre de Pokémon du match ; `index` doit
  rester strictement inférieur, et la valeur est plafonnée à 20.
- `rounds` : 1 à 100 entrées, `index` entier unique, `timeLeft` 0–3600,
  `score` 0–10000. Les scores sont stockés en centièmes.
- Le compte doit avoir publié son profil (`userstats`), sinon `403
  code: "no_profile"`.
- **Un seul match par semaine et par joueur** : un round déjà enregistré n'est
  jamais remplacé (`saved` ne compte que les nouveaux), et le joueur ne peut
  pas dépasser `count` rounds pour la semaine. Un renvoi réseau est donc
  idempotent, une relance ne change aucun score.

Réponse `201` : `{ "week": "2026-11-23", "saved": 2 }`.

### `GET /matches/weekly?week=<lundi>&uuid=<uuid>` — scoreboard

```json
{
  "week": "2026-11-23",
  "entries": [
    { "pseudo": "Ash", "total": 225, "best_round": 125, "rounds": 2 }
  ],
  "you": { "pseudo": "Ash", "total": 225, "best_round": 125, "rounds": 2 }
}
```

`uuid` est optionnel : il ne sert qu'à renvoyer la ligne du joueur dans `you`.
Aucun UUID n'est renvoyé. Sans profil publié, `POST` répond `403` ; la lecture
du scoreboard reste publique.

`you.rounds` est le nombre de rounds déjà enregistrés : quand il atteint le
nombre de Pokémon du match, le joueur a terminé son match de la semaine et le
jeu bloque toute relance.

### Compteurs `userstats`

`match_played`, `match_found`, `match_best_round` et `match_best_score` sont
envoyés avec le résumé du profil (`POST /profile`) et visibles dans le détail
d'un ami.

### Erreurs

| Code | Cas |
| --- | --- |
| `400` | `uuid` invalide, `week` qui n'est pas un lundi, `rounds` invalide |
| `403` | `code: "no_profile"` — profil public non publié |
| `404` | route `/matches/...` inconnue |
| `405` | méthode autre que `GET`/`POST` |

Le jeu appelle ces routes depuis `js/data/cloud-match.js`.

---

## Match privé

Un **match privé** rejoue les règles du Weekly Match (même chronomètre, même
barème, mêmes pénalités) sur une liste de 1 à 50 Pokémon, tirée au hasard par le
Worker ou choisie un par un dans l'ordre de jeu. Il est partagé par un code de
12 caractères (alphabet sans `0`, `1`, `I` ni `O`) et ferme tout seul après une
durée choisie entre 1 heure et 7 jours.

La liste n'est renvoyée par aucune route de lecture : seul `POST
/matches/custom/<code>/start` la dévoile, au moment où un joueur lance sa
partie. Ainsi le créateur d'un match `random` ne peut pas la lire à l'avance,
comme celui d'un match `defined`, qui ne peut pas y participer du tout.

### `POST /matches/custom` — créer un match

Deux modes, deux corps de requête. Le mode **défini** envoie la liste choisie :

```json
{
  "uuid": "6f9619ff-8b86-4111-b42d-00cf4fc964ff",
  "mode": "defined",
  "pokemons": ["25", "6", "3-M"],
  "hours": 24
}
```

Le mode **aléatoire** n'envoie que le catalogue et la taille : le Worker tire la
liste lui-même, donc le navigateur du créateur ne la connaît pas.

```json
{
  "uuid": "6f9619ff-8b86-4111-b42d-00cf4fc964ff",
  "mode": "random",
  "pool": ["1", "2", "3", "…"],
  "count": 10,
  "hours": 24
}
```

- `mode` : `random` (liste tirée par le Worker) ou `defined` (liste choisie).
- `pokemons` (défini) : 1 à 50 identifiants `Index` distincts, dans l'ordre de
  jeu ; le Worker ne les valide pas contre un Pokédex.
- `pool` (aléatoire) : jusqu'à 5000 identifiants distincts, le catalogue du jour.
- `count` (aléatoire) : 1 à 50, au plus la taille du `pool`.
- `hours` : entier de 1 à 168 ; `ends_at` vaut `starts_at + hours`.
- Le compte doit avoir publié son profil (`403 code: "no_profile"`).
- La réponse ne contient jamais la liste, seulement `pokemon_count`.

Réponse `201` :

```json
{
  "code": "E9HFQ9QSH9G9",
  "mode": "defined",
  "pokemon_count": 3,
  "starts_at": "2026-11-28T19:30:15.000Z",
  "ends_at": "2026-11-29T19:30:15.000Z"
}
```

Le code est tiré aléatoirement puis réessayé en cas de collision : deux matchs
ne partagent jamais un code. Sans code libre après cinq essais, la réponse est
`503 code: "no_code"`.

### `GET /matches/custom/<code>?uuid=<uuid>` — match et scoreboard

```json
{
  "code": "E9HFQ9QSH9G9",
  "mode": "defined",
  "pokemon_count": 3,
  "initiator": "Ash",
  "starts_at": "2026-11-28T19:30:15.000Z",
  "ends_at": "2026-11-29T19:30:15.000Z",
  "ended": false,
  "created_by_you": false,
  "entries": [{ "pseudo": "Ash", "score": 225, "found": 2 }],
  "you": null
}
```

`ended` est calculé à la lecture. Un match terminé reste lisible : seul son
scoreboard répond encore. Aucun UUID n'est renvoyé, seulement le pseudo du
créateur et ceux des joueurs. La liste des Pokémon n'est pas là non plus : voir
`start`.

### `POST /matches/custom/<code>/start` — dévoiler la liste

```json
{ "uuid": "6f9619ff-8b86-4111-b42d-00cf4fc964ff" }
```

Réponse `200` :

```json
{ "code": "E9HFQ9QSH9G9", "pokemon_count": 3, "pokemons": ["25", "6", "3-M"] }
```

C'est la seule route qui renvoie la liste, dans l'ordre de jeu : elle répond au
moment où le joueur commence sa partie, ce qui interdit de la lire à l'avance.
Match fermé : `410`. Créateur d'un match `defined` : `403
code: "creator_cannot_play"`.

### `POST /matches/custom/<code>` — enregistrer un résultat

```json
{ "uuid": "6f9619ff-8b86-4111-b42d-00cf4fc964ff", "score": 1470.11, "found": 10 }
```

- Un seul résultat par joueur et par match.
- `found` ne peut pas dépasser `pokemon_count`.
- **Le créateur d'un match `defined` ne peut pas y participer** : il a choisi
  la liste, il organise la partie pour ceux qui ont le code (`403 code:
  "creator_cannot_play"`). Un match `random` reste ouvert à son créateur.
- Match fermé : `410 code: "match_over"`.
- Profil non publié : `403 code: "no_profile"`.
- Rejouer ne fait que relever le score ; le nombre de trouvés suit le meilleur
  score.

Réponse `201` : `{ "code": "…", "score": 1470.11, "found": 10, "saved": true }`.

### Erreurs

| Code | Cas |
| --- | --- |
| `400` | code, `mode`, `pokemons`, `pool`, `count`, `hours`, `score` ou `found` invalide |
| `403` | `code: "no_profile"` — profil public non publié |
| `403` | `code: "creator_cannot_play"` — créateur d'un match `defined` |
| `404` | `code: "match_not_found"` — code inconnu |
| `405` | méthode autre que `GET`/`POST` |
| `410` | `code: "match_over"` — match fermé |
| `503` | `code: "no_code"` — aucun code libre trouvé |

`GET` renvoie aussi `created_by_you` (vrai quand l'UUID transmis est celui du
créateur), ce qui permet au jeu de bloquer sa participation sans jamais
exposer l'UUID.

### Nettoyage

Un match fermé reste lisible **30 jours** (`RETENTION_DAYS` dans
`src/customMatchService.ts`), puis le trigger quotidien de `wrangler.toml`
(4 h 17 UTC) le supprime avec ses résultats, dans la base principale comme dans
la base de test (`purgeExpiredMatches`). Sans ce nettoyage, `custom_match` et
`custom_match_play` grossiraient indéfiniment.

Le jeu appelle ces routes depuis `js/data/cloud-match.js` (page `match.html`).
