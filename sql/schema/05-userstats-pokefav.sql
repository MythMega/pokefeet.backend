-- =============================================================================
-- Favourite Pokémon columns - Pokefeet
--
-- Migration for a `userstats` table created before `03-userstats.sql` gained
-- the two columns. Run it ONCE on each existing database:
--
--   npx wrangler d1 execute pokefeet-db --file=./sql/schema/05-userstats-pokefav.sql --remote
--   npx wrangler d1 execute pokefeet-db --file=./sql/schema/05-userstats-pokefav.sql --local
--
-- A fresh database already gets both columns from `03-userstats.sql`; this
-- script is then unnecessary. SQLite has no `ADD COLUMN IF NOT EXISTS`, so
-- replaying it fails with "duplicate column name" without touching any data.
-- =============================================================================

-- Pokédex index of the favourite Pokémon, empty (NULL) when none is chosen.
ALTER TABLE userstats ADD COLUMN idpokefav TEXT;

-- 1 when the favourite Pokémon is the shiny form, 0 otherwise.
ALTER TABLE userstats ADD COLUMN pokefavshiny INTEGER NOT NULL DEFAULT 0;
