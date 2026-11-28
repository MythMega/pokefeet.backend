-- =============================================================================
-- Weekly Match counters - Pokefeet
--
-- Migration for a `userstats` table created before `03-userstats.sql` gained
-- the four `match_*` columns. Run it ONCE on each existing database:
--
--   npx wrangler d1 execute pokefeet-db --file=./sql/schema/07-userstats-match.sql --remote
--   npx wrangler d1 execute pokefeet-db --file=./sql/schema/07-userstats-match.sql --local
--
-- A fresh database already gets the columns from `03-userstats.sql`; this
-- script is then unnecessary and fails on the first `ALTER` with "duplicate
-- column name" without touching any data. Apply `06-weekly-match.sql` first.
-- =============================================================================

-- Public matches completed (each completed match counts once).
ALTER TABLE userstats ADD COLUMN match_played INTEGER NOT NULL DEFAULT 0;

-- Pokémon found across public matches.
ALTER TABLE userstats ADD COLUMN match_found INTEGER NOT NULL DEFAULT 0;

-- Best score of a single round (integer points).
ALTER TABLE userstats ADD COLUMN match_best_round INTEGER NOT NULL DEFAULT 0;

-- Best total score of a completed match (integer points).
ALTER TABLE userstats ADD COLUMN match_best_score INTEGER NOT NULL DEFAULT 0;
