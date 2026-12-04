-- =============================================================================
-- Public profile summary ("userstats") - Pokefeet
--
-- Apply with:
--   npx wrangler d1 execute pokefeet-db --file=./sql/schema/03-userstats.sql --remote
--   npx wrangler d1 execute pokefeet-db --file=./sql/schema/03-userstats.sql --local
--
-- Reference: `src/communityService.ts` and `doc/api.md`.
--
-- This script is idempotent (`IF NOT EXISTS`). It depends on the `accounts`
-- table of `01-accounts.sql`: one row here per account, updated in place by
-- `POST /profile`. The full save is never stored in this table.
-- =============================================================================

-- One published profile per account: every counter lives on the same row.
--
-- `profile_icon` is an identifier of `data/profile_icons.json` in the game.
-- The counters are the summary that friends download; they are written by the
-- game and only bounded here (never parsed from the save). `updated_at` is the
-- server clock, so a friend can tell how fresh the numbers are.
CREATE TABLE IF NOT EXISTS userstats (
  uuid TEXT PRIMARY KEY,
  level INTEGER NOT NULL DEFAULT 1 CHECK (level >= 1),
  total_xp INTEGER NOT NULL DEFAULT 0 CHECK (total_xp >= 0),
  profile_icon TEXT NOT NULL DEFAULT 'level-0'
    CHECK (length(profile_icon) BETWEEN 1 AND 64),
  -- Pokémon favori : index du Pokédex (`25`, `3-M`, `6-M-X`), null si aucun.
  -- `pokefavshiny` indique la forme chromatique du même Pokémon.
  idpokefav TEXT
    CHECK (idpokefav IS NULL OR length(idpokefav) BETWEEN 1 AND 16),
  pokefavshiny INTEGER NOT NULL DEFAULT 0 CHECK (pokefavshiny IN (0, 1)),
  -- Mise en page du favori : `avatar_zoom` agrandit le sprite, `sprite_front`
  -- le passe devant la photo (`NULL` = automatique) et `sprite_*_pos` l'ancre
  -- dans le cercle, de -2 (gauche ou bas) à 2 (droite ou haut), `NULL` =
  -- automatique. Voir `09-userstats-pokefav-layout.sql`.
  avatar_zoom INTEGER NOT NULL DEFAULT 0 CHECK (avatar_zoom IN (0, 1)),
  sprite_front INTEGER CHECK (sprite_front IS NULL OR sprite_front IN (0, 1)),
  sprite_x_pos INTEGER
    CHECK (sprite_x_pos IS NULL OR sprite_x_pos BETWEEN -2 AND 2),
  sprite_y_pos INTEGER
    CHECK (sprite_y_pos IS NULL OR sprite_y_pos BETWEEN -2 AND 2),
  daily_played INTEGER NOT NULL DEFAULT 0 CHECK (daily_played >= 0),
  daily_completed INTEGER NOT NULL DEFAULT 0 CHECK (daily_completed >= 0),
  daily_perfects INTEGER NOT NULL DEFAULT 0 CHECK (daily_perfects >= 0),
  weekly_played INTEGER NOT NULL DEFAULT 0 CHECK (weekly_played >= 0),
  weekly_completed INTEGER NOT NULL DEFAULT 0 CHECK (weekly_completed >= 0),
  weekly_perfects INTEGER NOT NULL DEFAULT 0 CHECK (weekly_perfects >= 0),
  -- Weekly Match public : matchs terminés, Pokémon trouvés et records.
  match_played INTEGER NOT NULL DEFAULT 0 CHECK (match_played >= 0),
  match_found INTEGER NOT NULL DEFAULT 0 CHECK (match_found >= 0),
  match_best_round INTEGER NOT NULL DEFAULT 0 CHECK (match_best_round >= 0),
  match_best_score INTEGER NOT NULL DEFAULT 0 CHECK (match_best_score >= 0),
  marathon_best_score INTEGER NOT NULL DEFAULT 0 CHECK (marathon_best_score >= 0),
  marathon_best_streak INTEGER NOT NULL DEFAULT 0 CHECK (marathon_best_streak >= 0),
  challenges_completed INTEGER NOT NULL DEFAULT 0 CHECK (challenges_completed >= 0),
  dex_found INTEGER NOT NULL DEFAULT 0 CHECK (dex_found >= 0),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (uuid) REFERENCES accounts(uuid) ON DELETE CASCADE
);
