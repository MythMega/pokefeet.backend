-- =============================================================================
-- Online save backups ("Sauvegarde en ligne") - Pokefeet
--
-- Apply with:
--   npx wrangler d1 execute pokefeet-db --file=./sql/schema/02-saves.sql --remote
--   npx wrangler d1 execute pokefeet-db --file=./sql/schema/02-saves.sql --local
--
-- Reference: `src/saveService.ts` and `doc/api.md`.
--
-- This script is idempotent (`IF NOT EXISTS`): running it twice never loses a
-- backup. It depends on the `accounts` table of `01-accounts.sql`.
-- =============================================================================

-- One uploaded save. The file itself is stored as-is: the text of a
-- `POKEFEET_SAVE v3` export, so a download can be imported by the game with no
-- transformation.
--
-- `byte_size` is the length of that text, kept so a row can be audited without
-- reading it. `created_at` is written by the SERVER clock: the date shown by the
-- game is the date of the upload, never the clock of the device that sent it.
--
-- The UUID is a foreign key: deleting the account also deletes its backups.
CREATE TABLE IF NOT EXISTS saves (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uuid TEXT NOT NULL,
  save_blob TEXT NOT NULL CHECK (length(save_blob) > 0),
  byte_size INTEGER NOT NULL CHECK (byte_size > 0),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (uuid) REFERENCES accounts(uuid) ON DELETE CASCADE
);

-- Reads the backups of one account, newest first (the download asks for the
-- last one), and supports the trim that keeps only the 5 newest rows.
CREATE INDEX IF NOT EXISTS idx_saves_uuid ON saves(uuid, id DESC);
