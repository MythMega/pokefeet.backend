-- =============================================================================
-- Private Match (match privé) - Pokefeet
--
-- Apply with:
--   npx wrangler d1 execute pokefeet-db --file=./sql/schema/08-custom-match.sql --remote
--   npx wrangler d1 execute pokefeet-db --file=./sql/schema/08-custom-match.sql --local
--
-- Reference: `src/customMatchService.ts` and `doc/api.md`.
--
-- This script is idempotent (`IF NOT EXISTS`) and depends on `accounts`
-- (`01-accounts.sql`). A match is created by a player, shared as a 12-character
-- code, and played in `match.html?code=…` until it expires.
-- =============================================================================

-- One private match.
--
-- `code` is the share code (12 characters, unambiguous alphabet) and the only
-- key players ever see. `uuid` is the creator, `mode` says whether the list was
-- random or chosen Pokémon by Pokémon. `pokemon_ids` is the comma-separated
-- list of `Index` values in playing order: the Worker never interprets it, the
-- game maps it back to its own Pokémon data. `starts_at` / `ends_at` are UTC
-- `YYYY-MM-DD HH:MM:SS`, `ends_at` being chosen when the match is created
-- (1 h to 7 days).
CREATE TABLE IF NOT EXISTS custom_match (
  code TEXT PRIMARY KEY
    CHECK (length(code) = 12),
  uuid TEXT NOT NULL,
  mode TEXT NOT NULL
    CHECK (mode IN ('random', 'defined')),
  pokemon_ids TEXT NOT NULL
    CHECK (length(pokemon_ids) > 0),
  pokemon_count INTEGER NOT NULL
    CHECK (pokemon_count BETWEEN 1 AND 50),
  starts_at TEXT NOT NULL,
  ends_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (uuid) REFERENCES accounts(uuid) ON DELETE CASCADE
);

-- Reading a match by its code already uses the primary key; this index only
-- speeds up a later cleanup of expired matches.
CREATE INDEX IF NOT EXISTS idx_custom_match_ends
  ON custom_match(ends_at);

-- One result per player and per match.
--
-- `score_cents` is the total score in hundredths (exact sums and comparisons),
-- `found` the number of Pokémon guessed out of `custom_match.pokemon_count`.
-- Replaying only ever keeps the better score (see the upsert of
-- `src/customMatchService.ts`).
CREATE TABLE IF NOT EXISTS custom_match_play (
  code TEXT NOT NULL,
  uuid TEXT NOT NULL,
  score_cents INTEGER NOT NULL
    CHECK (score_cents >= 0),
  found INTEGER NOT NULL
    CHECK (found BETWEEN 0 AND 50),
  played_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (code, uuid),
  FOREIGN KEY (code) REFERENCES custom_match(code) ON DELETE CASCADE,
  FOREIGN KEY (uuid) REFERENCES accounts(uuid) ON DELETE CASCADE
);

-- Scoreboard of one match: every result of one code.
CREATE INDEX IF NOT EXISTS idx_custom_match_play_code
  ON custom_match_play(code, score_cents DESC);
