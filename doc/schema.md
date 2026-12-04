# Schéma D1

Cinq tables, dans `sql/schema/`. Les scripts sont idempotents
(`IF NOT EXISTS`) : les rejouer ne perd aucune donnée. Appliquer
`01-accounts.sql` avant les autres (clé étrangère), `02-saves.sql`,
`03-userstats.sql`, `04-friends.sql` puis `06-weekly-match.sql` et
`08-custom-match.sql`.

## `accounts`

| Colonne | Type | Rôle |
| --- | --- | --- |
| `uuid` | `TEXT PRIMARY KEY` | UUID v4 généré par le jeu. Seul identifiant d'écriture et de lecture. |
| `pseudo` | `TEXT NOT NULL COLLATE NOCASE UNIQUE` | Nom affiché, 1 à 30 caractères. Unique sans tenir compte de la casse. |
| `created_at` | `TEXT NOT NULL DEFAULT (datetime('now'))` | Date de création, heure serveur. |
| `updated_at` | `TEXT NOT NULL DEFAULT (datetime('now'))` | Dernier changement de pseudo. |

La contrainte `UNIQUE` crée son propre index : la vérification d'un pseudo à
l'envoi est indexée, aucune index supplémentaire n'est nécessaire.

## `saves`

| Colonne | Type | Rôle |
| --- | --- | --- |
| `id` | `INTEGER PRIMARY KEY AUTOINCREMENT` | Ordre d'arrivée : deux envois dans la même seconde restent ordonnés. |
| `uuid` | `TEXT NOT NULL` | Propriétaire, `REFERENCES accounts(uuid) ON DELETE CASCADE`. |
| `save_blob` | `TEXT NOT NULL CHECK (length(save_blob) > 0)` | Le fichier `.txt` **tel quel**, sans transformation. |
| `byte_size` | `INTEGER NOT NULL CHECK (byte_size > 0)` | Longueur du texte, pour auditer une ligne sans la lire. |
| `created_at` | `TEXT NOT NULL DEFAULT (datetime('now'))` | Heure serveur de l'envoi. |

Index `idx_saves_uuid` sur `(uuid, id DESC)` : lecture de la dernière
sauvegarde et élagage à 5 restent indexés.

## `userstats`

Une seule ligne par compte : le profil public, mis à jour sur place par
`POST /profile`.

| Colonne | Type | Rôle |
| --- | --- | --- |
| `uuid` | `TEXT PRIMARY KEY` | Propriétaire, `REFERENCES accounts(uuid) ON DELETE CASCADE`. |
| `level` | `INTEGER NOT NULL DEFAULT 1` | Niveau courant. |
| `total_xp` | `INTEGER NOT NULL DEFAULT 0` | XP totale. |
| `profile_icon` | `TEXT NOT NULL DEFAULT 'level-0'` | Identifiant de `data/profile_icons.json`. |
| `idpokefav` | `TEXT NULL` | Index du Pokémon favori (`25`, `3-M`, `6-M-X`), `NULL` si aucun. |
| `pokefavshiny` | `INTEGER NOT NULL DEFAULT 0` | `1` quand le favori est chromatique, `0` sinon. |
| `avatar_zoom` | `INTEGER NOT NULL DEFAULT 0` | `1` quand le sprite du favori est agrandi sur la photo. |
| `sprite_front` | `INTEGER NULL` | `1` devant la photo, `0` derrière, `NULL` = automatique (un petit sprite passe devant). |
| `sprite_x_pos` | `INTEGER NULL` | Ancre horizontale : `-2` gauche, `-1` un peu à gauche, `0` centre, `1` un peu à droite, `2` droite ; `NULL` = automatique. |
| `sprite_y_pos` | `INTEGER NULL` | Ancre verticale : `-2` bas, `-1` un peu au-dessus, `0` milieu, `1` un peu plus haut, `2` haut ; `NULL` = automatique. |
| `daily_played`, `daily_completed`, `daily_perfects` | `INTEGER NOT NULL DEFAULT 0` | Compteurs Daily. |
| `weekly_played`, `weekly_completed`, `weekly_perfects` | `INTEGER NOT NULL DEFAULT 0` | Compteurs Weekly. |
| `marathon_best_score`, `marathon_best_streak` | `INTEGER NOT NULL DEFAULT 0` | Records Marathon. |
| `challenges_completed` | `INTEGER NOT NULL DEFAULT 0` | Challenges bonus terminés. |
| `dex_found` | `INTEGER NOT NULL DEFAULT 0` | Pokémon enregistrés. |
| `updated_at` | `TEXT NOT NULL DEFAULT (datetime('now'))` | Heure serveur du dernier envoi. |

Aucun texte de sauvegarde n'est stocké ici. Les compteurs sont bornés par le
Worker (entiers positifs) et par des `CHECK` en base.

Sur une base créée avant l'ajout du Pokémon favori, rejouer
`05-userstats-pokefav.sql` une seule fois : il ajoute `idpokefav` et
`pokefavshiny` par `ALTER TABLE` (SQLite n'a pas de `ADD COLUMN IF NOT EXISTS`,
un second passage échoue sans rien modifier).

Même règle pour `09-userstats-pokefav-layout.sql`, qui ajoute `avatar_zoom`,
`sprite_front`, `sprite_x_pos` et `sprite_y_pos`. Sans lui, `GET /profile` et
`GET /friends` répondent `500` avec `no such column: avatar_zoom`.

## `friends`

| Colonne | Type | Rôle |
| --- | --- | --- |
| `follower_uuid` | `TEXT NOT NULL` | Joueur qui suit, `REFERENCES accounts(uuid) ON DELETE CASCADE`. |
| `followee_uuid` | `TEXT NOT NULL` | Joueur suivi, `REFERENCES accounts(uuid) ON DELETE CASCADE`. |
| `created_at` | `TEXT NOT NULL DEFAULT (datetime('now'))` | Heure serveur de l'ajout. |

Clé primaire `(follower_uuid, followee_uuid)` : suivre deux fois ne crée pas de
doublon. `CHECK (follower_uuid <> followee_uuid)` interdit de se suivre
soi-même. Index `idx_friends_followee` pour la lecture inverse et la suppression
en cascade.

## Règles garanties par le Worker

- Un pseudo appartient à **un seul** UUID, casse ignorée. Changer la casse de son
  propre pseudo est accepté ; prendre le pseudo d'un autre compte répond `409`.
- Une suppression de compte (`DELETE FROM accounts WHERE uuid = …`) supprime ses
  sauvegardes par cascade.
- Après chaque insertion, `trimSaves` ne garde que les 5 `id` les plus grands du
  compte.
- Taille maximale d'une sauvegarde : 1 000 000 caractères (`MAX_SAVE_BYTES`).
  D1 documente une limite de 2 000 000 octets par ligne ; une ligne contient
  aussi `uuid`, `byte_size` et `created_at`, d'où la marge de moitié.
- Un `POST /profile` met à jour la ligne `userstats` du compte, jamais une
  deuxième ligne ; le pseudo suit les mêmes règles que la sauvegarde en ligne.
- Un ami ne peut être ajouté que si les deux comptes ont publié leur profil.
  `GET /friends` ne renvoie que `userstats`, jamais `saves`.

## Maintenance

```sql
-- Comptes et nombre de sauvegardes
SELECT a.uuid, a.pseudo, COUNT(s.id) AS saves
FROM accounts a LEFT JOIN saves s ON s.uuid = a.uuid
GROUP BY a.uuid ORDER BY a.created_at DESC;

-- Supprimer un compte et ses sauvegardes (cascade)
DELETE FROM accounts WHERE uuid = '6f9619ff-8b86-4111-b42d-00cf4fc964ff';

-- Profils publiés et nombre d'amis
SELECT a.pseudo, u.level, u.profile_icon, u.updated_at,
       (SELECT COUNT(*) FROM friends f WHERE f.follower_uuid = a.uuid) AS following
FROM accounts a JOIN userstats u ON u.uuid = a.uuid
ORDER BY u.updated_at DESC;

-- Vérifier l'unicité des pseudos (doit renvoyer 0 ligne)
SELECT lower(pseudo), COUNT(*) FROM accounts GROUP BY lower(pseudo) HAVING COUNT(*) > 1;

-- Vérifier qu'aucun compte ne se suit lui-même (doit renvoyer 0 ligne)
SELECT * FROM friends WHERE follower_uuid = followee_uuid;
```

## `weekly_match_scores`

Scores du Weekly Match public, une ligne par compte, semaine et round.

| Colonne | Type | Rôle |
| --- | --- | --- |
| `uuid` | `TEXT NOT NULL` | Joueur, `REFERENCES accounts(uuid) ON DELETE CASCADE`. |
| `week_start` | `TEXT NOT NULL` | Lundi du match (`2026-11-23`). |
| `round_index` | `INTEGER NOT NULL` | Round 0 à 99. |
| `time_left` | `REAL NOT NULL` | Secondes restantes à la trouvaille (`0` si temps écoulé). |
| `score_cents` | `INTEGER NOT NULL` | Score en centièmes (`secondes × points/seconde`). |
| `created_at` | `TEXT NOT NULL` | Heure serveur du dernier envoi du round. |

Clé primaire `(uuid, week_start, round_index)` : un round est écrit une seule
fois, le premier score reste (`ON CONFLICT ... DO NOTHING`), et `round_index`
reste sous la taille du match : un joueur enregistre un seul match par
semaine. Index `idx_weekly_match_week` sur `(week_start, uuid)` pour le
scoreboard.

`06-weekly-match.sql` crée cette table (idempotent). `07-userstats-match.sql`
ajoute les quatre colonnes `match_*` aux bases existantes ; une base neuve les
reçoit de `03-userstats.sql`.

## `custom_match`

Un match privé, partagé par son code.

| Colonne | Type | Rôle |
| --- | --- | --- |
| `code` | `TEXT PRIMARY KEY` | Code de partage à 12 caractères, sans `0`, `1`, `I` ni `O`. |
| `uuid` | `TEXT NOT NULL` | Créateur, `REFERENCES accounts(uuid) ON DELETE CASCADE`. |
| `mode` | `TEXT NOT NULL` | `random` (liste tirée par le Worker) ou `defined` (liste choisie). |
| `pokemon_ids` | `TEXT NOT NULL` | Identifiants `Index` séparés par des virgules, dans l'ordre de jeu. |
| `pokemon_count` | `INTEGER NOT NULL` | Nombre de Pokémon, 1 à 50. |
| `starts_at` | `TEXT NOT NULL` | Date de lancement (`AAAA-MM-JJ HH:MM:SS`, UTC). |
| `ends_at` | `TEXT NOT NULL` | Date de fermeture, de 1 h à 7 jours après le lancement. |
| `created_at` | `TEXT NOT NULL` | Heure serveur de création. |

Le Worker ne relit `pokemon_ids` que pour la renvoyer au jeu, et uniquement sur
`POST /matches/custom/<code>/start` : aucune lecture de match ne la contient. Il
ne la revalide pas contre un Pokédex. Index `idx_custom_match_ends` sur
`ends_at`, utile au nettoyage des matchs fermés.

## `custom_match_play`

Un résultat par joueur et par match.

| Colonne | Type | Rôle |
| --- | --- | --- |
| `code` | `TEXT NOT NULL` | Match, `REFERENCES custom_match(code) ON DELETE CASCADE`. |
| `uuid` | `TEXT NOT NULL` | Joueur, `REFERENCES accounts(uuid) ON DELETE CASCADE`. |
| `score_cents` | `INTEGER NOT NULL` | Score total en centièmes. |
| `found` | `INTEGER NOT NULL` | Pokémon trouvés, 0 à 50, au plus `pokemon_count`. |
| `played_at` | `TEXT NOT NULL` | Heure serveur du résultat. |

Clé primaire `(code, uuid)` : rejouer met à jour la ligne, et le Worker garde
le meilleur score. Index `idx_custom_match_play_code` sur
`(code, score_cents DESC)` pour le scoreboard.

`08-custom-match.sql` crée ces deux tables (idempotent).

Les matchs fermés depuis plus de **30 jours** sont supprimés avec leurs
résultats par le trigger quotidien du Worker (`purgeExpiredMatches`), sinon les
deux tables grossiraient sans fin.
