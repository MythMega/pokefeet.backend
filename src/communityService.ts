/**
 * Public profile summary and friends - Pokefeet backend.
 *
 * PROFILE (`/profile`)
 *   `POST /profile` creates or updates the single `userstats` row of an account.
 *   The body carries the same `uuid`/`pseudo` pair as `POST /saves`; the account
 *   is created or renamed by the shared `upsertAccount`, so the pseudo rules
 *   (unique, case-insensitive, rename of one's own account only) are identical
 *   on both routes. The game sends a summary only - level, total XP, profile
 *   icon and counters - never the save file.
 *
 *   `GET /profile?uuid=` answers `exists: false` for an account that never
 *   published, exactly like `GET /saves`.
 *
 * FRIENDS (`/friends`)
 *   A follow is directed and stored in the `friends` table. Adding a friend
 *   requires:
 *     - a valid UUID whose account already published its profile;
 *     - the pseudo of an existing account that also published its profile;
 *     - a different account (self-follow is refused).
 *   `GET /friends?uuid=` returns the `userstats` rows of the followed accounts,
 *   never their saves. `DELETE /friends?uuid=&pseudo=` removes the follow.
 *
 * Reference: `sql/schema/03-userstats.sql`, `sql/schema/04-friends.sql` and
 * `doc/api.md`.
 */
import {
  checkPseudo,
  normalizePseudo,
  normalizeUuid,
  readAccountByPseudo,
  readAccountByUuid,
  upsertAccount,
} from './saveService.ts';
import type { SaveRouteResult } from './saveService.ts';

/** Identifier shape accepted for a profile icon of `data/profile_icons.json`. */
export const PROFILE_ICON_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/i;

/** Pokédex index of the favourite Pokémon (`Index` of `data/mons/`). */
export const POKEFAV_PATTERN = /^[a-z0-9][a-z0-9-]{0,15}$/i;

/** Upper bounds of the counters: a corrupted client cannot write overflow. */
const LEVEL_MAX = 10000;
const TOTAL_XP_MAX = 1000000000;
const COUNTER_MAX = 1000000000;

/** One published profile, as stored in `userstats`. */
export interface UserStats {
  level: number;
  total_xp: number;
  profile_icon: string;
  /** Favourite Pokémon: Pokédex index, or null. */
  idpokefav: string | null;
  /** True when the favourite Pokémon is the shiny form. */
  pokefavshiny: boolean;
  /** True when the favourite sprite is enlarged on the profile picture. */
  avatar_zoom: boolean;
  /** `null` = automatic, `true` in front of the picture, `false` behind it. */
  sprite_front: boolean | null;
  /** `null` = automatic, else -2 (left) … 2 (right). */
  sprite_x_pos: number | null;
  /** `null` = automatic, else -2 (bottom) … 2 (top). */
  sprite_y_pos: number | null;
  daily_played: number;
  daily_completed: number;
  daily_perfects: number;
  weekly_played: number;
  weekly_completed: number;
  weekly_perfects: number;
  match_played: number;
  match_found: number;
  match_best_round: number;
  match_best_score: number;
  marathon_best_score: number;
  marathon_best_streak: number;
  challenges_completed: number;
  dex_found: number;
}

/** A `userstats` row plus its server timestamp. */
export interface UserStatsRow extends UserStats {
  updated_at: string;
}

/** Columns stored as integers that the API exposes as booleans. */
interface BooleanColumns {
  pokefavshiny: number;
  avatar_zoom: number;
  sprite_front: number | null;
}

/** The same row as SQLite stores it: booleans are integers. */
interface UserStatsDbRow
  extends Omit<UserStatsRow, 'pokefavshiny' | 'avatar_zoom' | 'sprite_front'>,
    BooleanColumns {}

/** A `userstats` row joined to the pseudo of its account. */
interface FriendDbRow
  extends Omit<FriendSummary, 'pokefavshiny' | 'avatar_zoom' | 'sprite_front'>,
    BooleanColumns {}

/** A friend as returned by `GET /friends`. */
export interface FriendSummary extends UserStatsRow {
  pseudo: string;
}

const COUNTER_FIELDS: Array<[
  Exclude<keyof UserStats, 'profile_icon' | 'idpokefav' | 'pokefavshiny'>,
  number,
]> = [
  ['total_xp', TOTAL_XP_MAX],
  ['daily_played', COUNTER_MAX],
  ['daily_completed', COUNTER_MAX],
  ['daily_perfects', COUNTER_MAX],
  ['weekly_played', COUNTER_MAX],
  ['weekly_completed', COUNTER_MAX],
  ['weekly_perfects', COUNTER_MAX],
  ['match_played', COUNTER_MAX],
  ['match_found', COUNTER_MAX],
  ['match_best_round', COUNTER_MAX],
  ['match_best_score', COUNTER_MAX],
  ['marathon_best_score', COUNTER_MAX],
  ['marathon_best_streak', COUNTER_MAX],
  ['challenges_completed', COUNTER_MAX],
  ['dex_found', COUNTER_MAX],
];

const SELECT_FIELDS = [
  'level',
  'total_xp',
  'profile_icon',
  'idpokefav',
  'pokefavshiny',
  'avatar_zoom',
  'sprite_front',
  'sprite_x_pos',
  'sprite_y_pos',
  'daily_played',
  'daily_completed',
  'daily_perfects',
  'weekly_played',
  'weekly_completed',
  'weekly_perfects',
  'match_played',
  'match_found',
  'match_best_round',
  'match_best_score',
  'marathon_best_score',
  'marathon_best_streak',
  'challenges_completed',
  'dex_found',
  'updated_at',
].join(', ');

/** The same columns, qualified for a join whose `userstats` alias is `s`. */
const SELECT_STATS_FIELDS = SELECT_FIELDS.split(', ')
  .map((field) => `s.${field}`)
  .join(', ');

/**
 * Reads one bounded integer.
 *
 * @param {unknown} value - Raw value from the body.
 * @param {number} min - Smallest accepted value.
 * @param {number} max - Largest accepted value.
 * @returns {number|null} The integer, or null when it is not one.
 */
function readInteger(value: unknown, min: number, max: number): number | null {
  const number = typeof value === 'number'
    ? value
    : (typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN);
  if (!Number.isFinite(number) || !Number.isInteger(number)) return null;
  if (number < min || number > max) return null;
  return number;
}

/**
 * Reads one sprite anchor.
 *
 * @param {unknown} value - Raw value from the body.
 * @returns {number|null|undefined} The anchor, null for `auto`, undefined when invalid.
 */
function readSpritePosition(value: unknown): number | null | undefined {
  if (value === undefined || value === null || value === 'auto') return null;
  return readInteger(value, -2, 2) ?? undefined;
}

/**
 * Validates the summary sent by the game.
 *
 * Every counter is optional and defaults to 0; a present value must be a
 * non-negative integer. `level` defaults to 1 and `profile_icon` to `level-0`.
 * The favourite layout accepts `null` or `"auto"` for "automatic".
 *
 * @param {unknown} value - `stats` field of the request body.
 * @returns {UserStats|null} The normalized summary, or null when invalid.
 */
export function normalizeStats(value: unknown): UserStats | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;

  const stats: UserStats = {
    level: 1,
    total_xp: 0,
    profile_icon: 'level-0',
    idpokefav: null,
    pokefavshiny: false,
    avatar_zoom: false,
    sprite_front: null,
    sprite_x_pos: null,
    sprite_y_pos: null,
    daily_played: 0,
    daily_completed: 0,
    daily_perfects: 0,
    weekly_played: 0,
    weekly_completed: 0,
    weekly_perfects: 0,
    match_played: 0,
    match_found: 0,
    match_best_round: 0,
    match_best_score: 0,
    marathon_best_score: 0,
    marathon_best_streak: 0,
    challenges_completed: 0,
    dex_found: 0,
  };

  if (raw.level !== undefined && raw.level !== null) {
    const level = readInteger(raw.level, 1, LEVEL_MAX);
    if (level === null) return null;
    stats.level = level;
  }

  for (const [field, max] of COUNTER_FIELDS) {
    if (raw[field] === undefined || raw[field] === null) continue;
    const counter = readInteger(raw[field], 0, max);
    if (counter === null) return null;
    stats[field] = counter;
  }

  if (raw.profile_icon !== undefined && raw.profile_icon !== null) {
    if (typeof raw.profile_icon !== 'string') return null;
    const icon = raw.profile_icon.trim();
    if (!PROFILE_ICON_PATTERN.test(icon)) return null;
    stats.profile_icon = icon;
  }

  // `idpokefav` empty or absent means "no favourite"; anything else must be a
  // Pokédex index such as `25`, `3-M` or `6-M-X`.
  if (raw.idpokefav !== undefined && raw.idpokefav !== null && raw.idpokefav !== '') {
    if (typeof raw.idpokefav !== 'string') return null;
    const favorite = raw.idpokefav.trim();
    if (!favorite || !POKEFAV_PATTERN.test(favorite)) return null;
    stats.idpokefav = favorite;
  }

  if (raw.pokefavshiny !== undefined && raw.pokefavshiny !== null) {
    const shiny = raw.pokefavshiny;
    if (typeof shiny !== 'boolean' && shiny !== 0 && shiny !== 1) return null;
    stats.pokefavshiny = Boolean(shiny);
  }

  if (raw.avatar_zoom !== undefined && raw.avatar_zoom !== null) {
    const zoom = raw.avatar_zoom;
    if (typeof zoom !== 'boolean' && zoom !== 0 && zoom !== 1) return null;
    stats.avatar_zoom = Boolean(zoom);
  }

  // `sprite_front` is tri-state: true in front, false behind, absent/null/auto
  // keeps the automatic rule of the game.
  if (raw.sprite_front !== undefined && raw.sprite_front !== null && raw.sprite_front !== 'auto') {
    const front = raw.sprite_front;
    if (typeof front !== 'boolean' && front !== 0 && front !== 1) return null;
    stats.sprite_front = Boolean(front);
  }

  const x = readSpritePosition(raw.sprite_x_pos);
  if (x === undefined) return null;
  stats.sprite_x_pos = x;

  const y = readSpritePosition(raw.sprite_y_pos);
  if (y === undefined) return null;
  stats.sprite_y_pos = y;

  return stats;
}

/**
 * Converts the integer columns of a row to the booleans of the API.
 *
 * @param {BooleanColumns} row - Row as SQLite returns it.
 * @returns {{pokefavshiny: boolean, avatar_zoom: boolean, sprite_front: boolean|null}} The API values.
 */
function rowBooleans(row: BooleanColumns) {
  return {
    pokefavshiny: Boolean(row.pokefavshiny),
    avatar_zoom: Boolean(row.avatar_zoom),
    sprite_front: row.sprite_front === null || row.sprite_front === undefined
      ? null
      : Boolean(row.sprite_front),
  };
}

/**
 * Reads the published profile of one account.
 *
 * @param {D1Database} db - D1 binding.
 * @param {string} uuid - Account UUID.
 * @returns {Promise<UserStatsRow|null>} The row, or null when nothing was published.
 */
async function readUserStats(db: D1Database, uuid: string): Promise<UserStatsRow | null> {
  const row = await db
    .prepare(`SELECT ${SELECT_FIELDS} FROM userstats WHERE uuid = ?`)
    .bind(uuid)
    .first<UserStatsDbRow>();
  if (!row) return null;
  return { ...row, ...rowBooleans(row) };
}

/**
 * Creates or replaces the profile row of an account.
 *
 * @param {D1Database} db - D1 binding.
 * @param {string} uuid - Account UUID.
 * @param {UserStats} stats - Normalized summary.
 * @returns {Promise<string|null>} The server timestamp of the write.
 */
async function saveUserStats(db: D1Database, uuid: string, stats: UserStats): Promise<string | null> {
  await db
    .prepare(
      `INSERT INTO userstats (
         uuid, level, total_xp, profile_icon, idpokefav, pokefavshiny,
         avatar_zoom, sprite_front, sprite_x_pos, sprite_y_pos,
         daily_played, daily_completed, daily_perfects,
         weekly_played, weekly_completed, weekly_perfects,
         match_played, match_found, match_best_round, match_best_score,
         marathon_best_score, marathon_best_streak,
         challenges_completed, dex_found, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(uuid) DO UPDATE SET
         level = excluded.level,
         total_xp = excluded.total_xp,
         profile_icon = excluded.profile_icon,
         idpokefav = excluded.idpokefav,
         pokefavshiny = excluded.pokefavshiny,
         avatar_zoom = excluded.avatar_zoom,
         sprite_front = excluded.sprite_front,
         sprite_x_pos = excluded.sprite_x_pos,
         sprite_y_pos = excluded.sprite_y_pos,
         daily_played = excluded.daily_played,
         daily_completed = excluded.daily_completed,
         daily_perfects = excluded.daily_perfects,
         weekly_played = excluded.weekly_played,
         weekly_completed = excluded.weekly_completed,
         weekly_perfects = excluded.weekly_perfects,
         match_played = excluded.match_played,
         match_found = excluded.match_found,
         match_best_round = excluded.match_best_round,
         match_best_score = excluded.match_best_score,
         marathon_best_score = excluded.marathon_best_score,
         marathon_best_streak = excluded.marathon_best_streak,
         challenges_completed = excluded.challenges_completed,
         dex_found = excluded.dex_found,
         updated_at = datetime('now')`
    )
    .bind(
      uuid,
      stats.level,
      stats.total_xp,
      stats.profile_icon,
      stats.idpokefav,
      stats.pokefavshiny ? 1 : 0,
      stats.avatar_zoom ? 1 : 0,
      stats.sprite_front === null ? null : (stats.sprite_front ? 1 : 0),
      stats.sprite_x_pos,
      stats.sprite_y_pos,
      stats.daily_played,
      stats.daily_completed,
      stats.daily_perfects,
      stats.weekly_played,
      stats.weekly_completed,
      stats.weekly_perfects,
      stats.match_played,
      stats.match_found,
      stats.match_best_round,
      stats.match_best_score,
      stats.marathon_best_score,
      stats.marathon_best_streak,
      stats.challenges_completed,
      stats.dex_found
    )
    .run();

  const row = await db
    .prepare('SELECT updated_at FROM userstats WHERE uuid = ?')
    .bind(uuid)
    .first<{ updated_at: string }>();
  return row?.updated_at ?? null;
}

/**
 * Reads the JSON body of a request.
 *
 * @param {Request} request - Incoming request.
 * @returns {Promise<Record<string, unknown>|null>} The body, or null when invalid.
 */
async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed = await request.json<unknown>();
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * `POST /profile` - publishes or updates the summary of an account.
 *
 * @param {D1Database} db - D1 binding.
 * @param {Record<string, unknown>} body - Request body.
 * @returns {Promise<SaveRouteResult>} The result.
 */
async function publishProfile(db: D1Database, body: Record<string, unknown>): Promise<SaveRouteResult> {
  const uuid = normalizeUuid(body.uuid);
  const pseudo = normalizePseudo(body.pseudo);
  const stats = normalizeStats(body.stats);

  if (!uuid) {
    return { status: 400, body: { error: "Le champ 'uuid' doit être un UUID v4 valide." } };
  }
  if (!pseudo) {
    return { status: 400, body: { error: "Le champ 'pseudo' est requis (1 à 30 caractères)." } };
  }
  const pseudoIssue = checkPseudo(pseudo);
  if (pseudoIssue) {
    return { status: 400, body: pseudoIssue };
  }
  if (!stats) {
    return {
      status: 400,
      body: { code: 'invalid_stats', error: "Le résumé 'stats' est invalide." },
    };
  }

  const account = await upsertAccount(db, uuid, pseudo);
  if (!account.ok) {
    return {
      status: 409,
      body: {
        code: 'pseudo_taken',
        error: 'Ce pseudo est déjà utilisé par un autre compte.',
      },
    };
  }

  const updatedAt = await saveUserStats(db, uuid, stats);
  return {
    status: 201,
    body: {
      pseudo,
      level: stats.level,
      updated_at: updatedAt,
    },
  };
}

/**
 * `GET /profile?uuid=` - public summary of one account.
 *
 * @param {Request} request - Incoming request.
 * @param {D1Database} db - D1 binding.
 * @returns {Promise<SaveRouteResult>} The result.
 */
async function readProfile(request: Request, db: D1Database): Promise<SaveRouteResult> {
  const url = new URL(request.url);
  const uuid = normalizeUuid(url.searchParams.get('uuid'));
  if (!uuid) {
    return { status: 400, body: { error: "Le paramètre 'uuid' doit être un UUID v4 valide." } };
  }

  const account = await readAccountByUuid(db, uuid);
  const stats = account ? await readUserStats(db, uuid) : null;

  return {
    status: 200,
    body: {
      exists: Boolean(account && stats),
      pseudo: account?.pseudo ?? null,
      stats: stats ?? null,
    },
  };
}

/**
 * `GET /friends?uuid=` - summaries of the followed accounts.
 *
 * @param {Request} request - Incoming request.
 * @param {D1Database} db - D1 binding.
 * @returns {Promise<SaveRouteResult>} The result.
 */
async function listFriends(request: Request, db: D1Database): Promise<SaveRouteResult> {
  const url = new URL(request.url);
  const uuid = normalizeUuid(url.searchParams.get('uuid'));
  if (!uuid) {
    return { status: 400, body: { error: "Le paramètre 'uuid' doit être un UUID v4 valide." } };
  }

  // One query for the whole list: reading each friend separately cost two
  // round trips per followed account. The joins drop an account that never
  // published its profile, exactly like the previous loop did.
  const rows = await db
    .prepare(
      `SELECT a.pseudo AS pseudo, ${SELECT_STATS_FIELDS}
         FROM friends f
         JOIN accounts a ON a.uuid = f.followee_uuid
         JOIN userstats s ON s.uuid = f.followee_uuid
        WHERE f.follower_uuid = ?
        ORDER BY a.pseudo COLLATE NOCASE ASC`
    )
    .bind(uuid)
    .all<FriendDbRow>();

  const friends: FriendSummary[] = (rows.results ?? []).map((row) => ({
    ...row,
    ...rowBooleans(row),
  }));

  return { status: 200, body: { friends } };
}

/**
 * `POST /friends` - follows the account that owns a pseudo.
 *
 * @param {D1Database} db - D1 binding.
 * @param {Record<string, unknown>} body - Request body.
 * @returns {Promise<SaveRouteResult>} The result.
 */
async function addFriend(db: D1Database, body: Record<string, unknown>): Promise<SaveRouteResult> {
  const uuid = normalizeUuid(body.uuid);
  const pseudo = normalizePseudo(body.pseudo);

  if (!uuid) {
    return { status: 400, body: { error: "Le champ 'uuid' doit être un UUID v4 valide." } };
  }
  if (!pseudo) {
    return { status: 400, body: { error: "Le champ 'pseudo' est requis (1 à 30 caractères)." } };
  }

  const ownStats = await readUserStats(db, uuid);
  if (!ownStats) {
    return {
      status: 403,
      body: {
        code: 'no_profile',
        error: "Envoyez votre profil en ligne avant d'ajouter des amis.",
      },
    };
  }

  const target = await readAccountByPseudo(db, pseudo);
  if (!target) {
    return {
      status: 404,
      body: { code: 'unknown_pseudo', error: 'Aucun compte ne porte ce pseudo.' },
    };
  }
  if (target.uuid.toLowerCase() === uuid) {
    return {
      status: 400,
      body: { code: 'self_follow', error: 'Vous ne pouvez pas vous ajouter vous-même.' },
    };
  }

  const targetStats = await readUserStats(db, target.uuid);
  if (!targetStats) {
    return {
      status: 404,
      body: {
        code: 'target_no_profile',
        error: "Cette personne n'a pas encore envoyé son profil en ligne.",
      },
    };
  }

  await db
    .prepare('INSERT OR IGNORE INTO friends (follower_uuid, followee_uuid) VALUES (?, ?)')
    .bind(uuid, target.uuid)
    .run();

  return {
    status: 201,
    body: { pseudo: target.pseudo, level: targetStats.level },
  };
}

/**
 * `DELETE /friends?uuid=&pseudo=` - stops following a pseudo.
 *
 * @param {Request} request - Incoming request.
 * @param {D1Database} db - D1 binding.
 * @returns {Promise<SaveRouteResult>} The result.
 */
async function removeFriend(request: Request, db: D1Database): Promise<SaveRouteResult> {
  const url = new URL(request.url);
  const uuid = normalizeUuid(url.searchParams.get('uuid'));
  const pseudo = normalizePseudo(url.searchParams.get('pseudo'));

  if (!uuid) {
    return { status: 400, body: { error: "Le paramètre 'uuid' doit être un UUID v4 valide." } };
  }
  if (!pseudo) {
    return { status: 400, body: { error: "Le paramètre 'pseudo' est requis." } };
  }

  const target = await readAccountByPseudo(db, pseudo);
  if (!target) {
    return {
      status: 404,
      body: { code: 'unknown_pseudo', error: 'Aucun compte ne porte ce pseudo.' },
    };
  }

  const result = await db
    .prepare('DELETE FROM friends WHERE follower_uuid = ? AND followee_uuid = ?')
    .bind(uuid, target.uuid)
    .run();

  return {
    status: 200,
    body: { ok: true, removed: Boolean(result.meta?.changes) },
  };
}

/**
 * Answers the `/profile` routes.
 *
 * @param {Request} request - Incoming request.
 * @param {D1Database} db - D1 binding.
 * @param {string} path - Normalized pathname (no trailing slash).
 * @returns {Promise<SaveRouteResult|null>} The result, or null when the path is not a profile route.
 */
export async function handleProfileRequest(
  request: Request,
  db: D1Database,
  path: string
): Promise<SaveRouteResult | null> {
  if (!path.startsWith('/profile')) return null;
  if (path !== '/profile') return { status: 404, body: { error: 'Route introuvable.' } };

  if (request.method === 'GET') return readProfile(request, db);
  if (request.method !== 'POST') {
    return { status: 405, body: { error: 'Méthode non autorisée.' } };
  }

  const body = await readBody(request);
  if (!body) return { status: 400, body: { error: 'JSON invalide.' } };
  return publishProfile(db, body);
}

/**
 * Answers the `/friends` routes.
 *
 * @param {Request} request - Incoming request.
 * @param {D1Database} db - D1 binding.
 * @param {string} path - Normalized pathname (no trailing slash).
 * @returns {Promise<SaveRouteResult|null>} The result, or null when the path is not a friends route.
 */
export async function handleFriendsRequest(
  request: Request,
  db: D1Database,
  path: string
): Promise<SaveRouteResult | null> {
  if (!path.startsWith('/friends')) return null;
  if (path !== '/friends') return { status: 404, body: { error: 'Route introuvable.' } };

  if (request.method === 'GET') return listFriends(request, db);
  if (request.method === 'DELETE') return removeFriend(request, db);
  if (request.method !== 'POST') {
    return { status: 405, body: { error: 'Méthode non autorisée.' } };
  }

  const body = await readBody(request);
  if (!body) return { status: 400, body: { error: 'JSON invalide.' } };
  return addFriend(db, body);
}
