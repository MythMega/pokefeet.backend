-- =============================================================================
-- Friends (follows) - Pokefeet
--
-- Apply with:
--   npx wrangler d1 execute pokefeet-db --file=./sql/schema/04-friends.sql --remote
--   npx wrangler d1 execute pokefeet-db --file=./sql/schema/04-friends.sql --local
--
-- Reference: `src/communityService.ts` and `doc/api.md`.
--
-- This script is idempotent (`IF NOT EXISTS`). It depends on `accounts`
-- (`01-accounts.sql`) and `userstats` (`03-userstats.sql`): a follow only
-- exists between two accounts whose profile has been published.
-- =============================================================================

-- Directed follow: `follower_uuid` sees the profile summary of `followee_uuid`.
--
-- The primary key makes a follow unique and idempotent (adding the same friend
-- twice changes nothing), and the CHECK forbids following oneself at the
-- database level as well as in the route. Both sides are deleted in cascade
-- with their account.
CREATE TABLE IF NOT EXISTS friends (
  follower_uuid TEXT NOT NULL,
  followee_uuid TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (follower_uuid, followee_uuid),
  CHECK (follower_uuid <> followee_uuid),
  FOREIGN KEY (follower_uuid) REFERENCES accounts(uuid) ON DELETE CASCADE,
  FOREIGN KEY (followee_uuid) REFERENCES accounts(uuid) ON DELETE CASCADE
);

-- The list of a player's friends is read by follower; this index also serves
-- account deletion (rows where the player is followed).
CREATE INDEX IF NOT EXISTS idx_friends_followee ON friends(followee_uuid);
