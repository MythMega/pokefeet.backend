-- =============================================================================
-- Favourite Pokémon layout - Pokefeet
--
-- Migration for a `userstats` table created before `03-userstats.sql` gained
-- the four layout columns. Run it ONCE on each existing database:
--
--   npx wrangler d1 execute pokefeet-db --file=./sql/schema/09-userstats-pokefav-layout.sql --remote
--   npx wrangler d1 execute pokefeet-db --file=./sql/schema/09-userstats-pokefav-layout.sql --local
--
-- A fresh database already gets the columns from `03-userstats.sql`; this
-- script is then unnecessary. SQLite has no `ADD COLUMN IF NOT EXISTS`, so
-- replaying it fails with "duplicate column name" without touching any data.
-- Without it, `GET /profile` and `GET /friends` answer `500` with
-- "no such column: avatar_zoom".
-- =============================================================================

-- 1 when the favourite sprite is enlarged on the profile picture.
ALTER TABLE userstats ADD COLUMN avatar_zoom INTEGER NOT NULL DEFAULT 0;

-- 1 in front of the picture, 0 behind, NULL = automatic (small sprites are
-- drawn in front).
ALTER TABLE userstats ADD COLUMN sprite_front INTEGER;

-- Horizontal anchor: -2 left, -1 slightly left, 0 centre, 1 slightly right,
-- 2 right. NULL = automatic (centred for a small sprite, right for a big one).
ALTER TABLE userstats ADD COLUMN sprite_x_pos INTEGER;

-- Vertical anchor: -2 bottom, -1 slightly up, 0 middle, 1 slightly up from the
-- middle, 2 top. NULL = automatic (bottom of the circle).
ALTER TABLE userstats ADD COLUMN sprite_y_pos INTEGER;
