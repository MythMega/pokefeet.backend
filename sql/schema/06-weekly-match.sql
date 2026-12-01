-- =============================================================================
-- Weekly Match scores - Pokefeet
--
-- Apply with:
--   npx wrangler d1 execute pokefeet-db --file=./sql/schema/06-weekly-match.sql --remote
--   npx wrangler d1 execute pokefeet-db --file=./sql/schema/06-weekly-match.sql --local
--
-- Reference: `src/matchService.ts` and `doc/api.md`.
--
-- One row per account, week and round. This script is idempotent
-- (`IF NOT EXISTS`); it depends on `accounts` (`01-accounts.sql`). The four
-- `userstats` counters of the mode are added by `07-userstats-match.sql`.
-- =============================================================================

-- The score of one round of one player's public match.
--
-- `week_start` is the Monday that identifies the weekly list (`2026-11-23`).
-- `round_index` is 0-based, up to 99. `time_left` is the number of seconds
-- remaining when the Pokémon was found (0 when the timer ran out) and
-- `score_cents` is that time multiplied by the points-per-second setting,
-- stored in hundredths so the leaderboard sum stays exact.
--
-- The primary key makes a round unique: the first score written for a round is
-- final (`ON CONFLICT ... DO NOTHING`), and `round_index` must stay below the
-- number of Pokémon of the match, so a player stores one match per week
-- (see `src/matchService.ts`).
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

-- Leaderboard of one week: every round of every account, grouped by account.
CREATE INDEX IF NOT EXISTS idx_weekly_match_week
  ON weekly_match_scores(week_start, uuid);
