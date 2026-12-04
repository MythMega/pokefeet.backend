-- =============================================================================
-- Full reset of the D1 schema - Pokefeet
--
-- DESTRUCTIVE: this script drops every table of the project and recreates them
-- empty. All the accounts, saves, profiles, follows, Weekly Match scores and
-- private matches are lost. There is no undo. Take a backup first if the
-- database holds anything worth keeping:
--
--   npx wrangler d1 export pokefeet-db --remote --output=./pokefeet-backup.sql
--
-- Apply with (both databases are independent):
--
--   npx wrangler d1 execute pokefeet-db --file=./sql/reset.sql --local
--   npx wrangler d1 execute pokefeet-db --file=./sql/reset.sql --remote
--   npx wrangler d1 execute pokefeet-db-test --file=./sql/reset.sql --local
--   npx wrangler d1 execute pokefeet-db-test --file=./sql/reset.sql --remote
--
-- The script is self-contained: it does not need `sql/schema/*.sql` after it,
-- and it is idempotent (running it twice just rebuilds the same empty schema).
-- Keep the definitions below in sync with `sql/schema/`; `doc/schema.md` is the
-- reference for the columns.
-- =============================================================================

-- Drops go from the children to the parent (`accounts`), so no foreign key is
-- ever violated. `sqlite_sequence` (used by `saves`) and the D1 bookkeeping
-- tables are left alone: SQLite clears the sequence entry of a dropped table
-- by itself.
DROP TABLE IF EXISTS custom_match_play;
DROP TABLE IF EXISTS custom_match;
DROP TABLE IF EXISTS weekly_match_scores;
DROP TABLE IF EXISTS friends;
DROP TABLE IF EXISTS saves;
DROP TABLE IF EXISTS userstats;
DROP TABLE IF EXISTS accounts;

-- --- 01-accounts.sql -------------------------------------------------------

CREATE TABLE IF NOT EXISTS accounts (
  uuid TEXT PRIMARY KEY,
  pseudo TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK (length(pseudo) BETWEEN 1 AND 30),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- --- 02-saves.sql ----------------------------------------------------------

CREATE TABLE IF NOT EXISTS saves (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uuid TEXT NOT NULL,
  save_blob TEXT NOT NULL CHECK (length(save_blob) > 0),
  byte_size INTEGER NOT NULL CHECK (byte_size > 0),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (uuid) REFERENCES accounts(uuid) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_saves_uuid ON saves(uuid, id DESC);

-- --- 03-userstats.sql (including the counters of 07-userstats-match.sql) ---

CREATE TABLE IF NOT EXISTS userstats (
  uuid TEXT PRIMARY KEY,
  level INTEGER NOT NULL DEFAULT 1 CHECK (level >= 1),
  total_xp INTEGER NOT NULL DEFAULT 0 CHECK (total_xp >= 0),
  profile_icon TEXT NOT NULL DEFAULT 'level-0'
    CHECK (length(profile_icon) BETWEEN 1 AND 64),
  idpokefav TEXT
    CHECK (idpokefav IS NULL OR length(idpokefav) BETWEEN 1 AND 16),
  pokefavshiny INTEGER NOT NULL DEFAULT 0 CHECK (pokefavshiny IN (0, 1)),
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

-- --- 04-friends.sql --------------------------------------------------------

CREATE TABLE IF NOT EXISTS friends (
  follower_uuid TEXT NOT NULL,
  followee_uuid TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (follower_uuid, followee_uuid),
  CHECK (follower_uuid <> followee_uuid),
  FOREIGN KEY (follower_uuid) REFERENCES accounts(uuid) ON DELETE CASCADE,
  FOREIGN KEY (followee_uuid) REFERENCES accounts(uuid) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_friends_followee ON friends(followee_uuid);

-- --- 06-weekly-match.sql ---------------------------------------------------

CREATE TABLE IF NOT EXISTS weekly_match_scores (
  uuid TEXT NOT NULL,
  week_start TEXT NOT NULL
    CHECK (length(week_start) = 10),
  round_index INTEGER NOT NULL
    CHECK (round_index BETWEEN 0 AND 99),
  time_left REAL NOT NULL
    CHECK (time_left >= 0 AND time_left <= 3600),
  score_cents INTEGER NOT NULL
    CHECK (score_cents >= 0 AND score_cents <= 1000000),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (uuid, week_start, round_index),
  FOREIGN KEY (uuid) REFERENCES accounts(uuid) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_weekly_match_week
  ON weekly_match_scores(week_start, uuid);

-- --- 08-custom-match.sql ---------------------------------------------------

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

CREATE INDEX IF NOT EXISTS idx_custom_match_ends
  ON custom_match(ends_at);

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

CREATE INDEX IF NOT EXISTS idx_custom_match_play_code
  ON custom_match_play(code, score_cents DESC);
