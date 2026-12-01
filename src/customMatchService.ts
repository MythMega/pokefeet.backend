/**
 * Private Match (match privé) - Pokefeet backend.
 *
 * A private match is a list of 1 to 50 Pokémon - drawn by the Worker or chosen
 * Pokémon by Pokémon - shared as a 12-character code.
 * It plays exactly like the Weekly Match - same timer, same scoring, hints
 * costing time - but only the people who have the code can join it, and it
 * closes on its own after a duration picked between 1 hour and 7 days.
 *
 * ROUTES (`/matches/custom`)
 *   `POST /matches/custom` with `{ uuid, mode, hours }` creates the match. The
 *   account must have published its public profile: the scoreboard shows its
 *   pseudo, so `403 code: "no_profile"` answers otherwise. The Worker stores
 *   the creation date and the end date (now + hours) and answers a code unique
 *   across the table.
 *
 *   `mode: "random"` sends the catalogue (`pool`) and the wanted size
 *   (`count`): the Worker draws the list itself, so the creator's browser never
 *   knows it. `mode: "defined"` sends the list it picked (`pokemons`); its
 *   creator organises the match but cannot play it, for the same reason.
 *
 *   `GET /matches/custom/:code?uuid=` returns the match (mode, size, dates,
 *   creator pseudo), the scoreboard of every player and, when `uuid` is given,
 *   the caller's own line. The list is never part of the answer: it is
 *   released by `start` only. No UUID is ever returned.
 *
 *   `POST /matches/custom/:code/start` with `{ uuid }` answers the ordered
 *   list to a player starting a run - the only moment it is disclosed.
 *
 *   `POST /matches/custom/:code` with `{ uuid, score, found }` saves one
 *   player's result once, at the end of their run. The creator of a `defined`
 *   match cannot play it (`403 code: "creator_cannot_play"`): they already
 *   know the list. A finished match answers `410 code: "match_over"`;
 *   replaying only ever raises the stored score.
 *
 *   `purgeExpiredMatches` deletes the matches closed for more than
 *   `RETENTION_DAYS` days; the daily cron trigger calls it for both databases.
 *
 * The game owns the playing rules (timer, points per second, penalties) in
 * `settings/config.json`; the Worker only bounds what it receives and never
 * recomputes a score.
 *
 * Reference: `sql/schema/08-custom-match.sql` and `doc/api.md`.
 */
import { normalizeUuid } from './saveService.ts';
import type { SaveRouteResult } from './saveService.ts';

/** A match holds at most 50 Pokémon. */
export const MAX_POKEMONS = 50;

/** Largest catalogue a `random` match may draw from (the whole game). */
export const MAX_POOL = 5000;

/** Smallest and largest accepted validity, in hours (1 hour to 7 days). */
export const MIN_DURATION_HOURS = 1;
export const MAX_DURATION_HOURS = 168;

/** Total score of a run, in points. */
export const MAX_PLAY_SCORE = 100000;

/** Length of the share code, in characters. */
export const CODE_LENGTH = 12;

/**
 * A closed match is kept this many days, so its scoreboard stays readable for
 * a while, then the scheduled cleanup deletes it (and its results).
 */
export const RETENTION_DAYS = 30;

/**
 * Alphabet of the code: digits and letters that cannot be confused when read
 * aloud or copied by hand (no `0`, `1`, `I` or `O`). It holds exactly 32
 * characters so the modulo of a random byte stays uniform.
 */
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_PATTERN = /^[A-HJ-NP-Z2-9]{12}$/;

/** Leaderboard rows returned with a match. */
export const LEADERBOARD_SIZE = 100;

/** Attempts before giving up on finding a free code. */
const CODE_ATTEMPTS = 5;

/** One leaderboard line. */
export interface CustomMatchEntry {
  pseudo: string;
  score: number;
  found: number;
}

/** Row read by the match query. */
interface CustomMatchRow {
  code: string;
  uuid: string;
  mode: string;
  pokemon_count: number;
  starts_at: string;
  ends_at: string;
  initiator: string | null;
}

/** Row the start and result routes need to let a player play. */
interface CustomMatchPlayRow {
  uuid: string;
  mode: string;
  pokemon_ids: string;
  pokemon_count: number;
  ends_at: string;
}

/** Row read by the scoreboard query. */
interface CustomMatchScoreRow {
  uuid: string;
  pseudo: string;
  score_cents: number;
  found: number;
}

/**
 * Reads one finite number inside a range.
 *
 * @param {unknown} value - Raw body value.
 * @param {number} min - Smallest accepted value.
 * @param {number} max - Largest accepted value.
 * @returns {number|null} The number, or null when it is out of range.
 */
function readNumber(value: unknown, min: number, max: number): number | null {
  const number = typeof value === 'number'
    ? value
    : (typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN);
  if (!Number.isFinite(number)) return null;
  if (number < min || number > max) return null;
  return number;
}

/**
 * Reads the share code of a match.
 *
 * @param {unknown} value - Raw path segment.
 * @returns {string|null} The uppercase code, or null when invalid.
 */
export function normalizeCode(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const code = value.trim().toUpperCase();
  return CODE_PATTERN.test(code) ? code : null;
}

/**
 * Reads the creation mode: the list was drawn at random, or chosen.
 *
 * @param {unknown} value - Raw body value.
 * @returns {string|null} `random`, `defined`, or null when invalid.
 */
export function normalizeMode(value: unknown): string | null {
  return value === 'random' || value === 'defined' ? value : null;
}

/**
 * Reads a list of Pokémon identifiers.
 *
 * Identifiers are the `Index` values of the game (`25`, `3-M`), kept in the
 * order they arrive. The Worker never checks them against a Pokédex: it only
 * requires non-empty, distinct identifiers, `max` at most.
 *
 * @param {unknown} value - Raw list.
 * @param {number} max - Largest accepted length.
 * @returns {string[]|null} The identifiers, or null when invalid.
 */
function readIds(value: unknown, max: number): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > max) return null;
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    const text = typeof raw === 'number' ? String(raw) : raw;
    if (typeof text !== 'string') return null;
    const id = text.trim();
    if (!id || id.length > 40) return null;
    if (seen.has(id)) return null;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

/**
 * Reads the list of a `defined` match, in playing order.
 *
 * @param {unknown} value - `pokemons` field of the body.
 * @returns {string[]|null} The identifiers, or null when invalid.
 */
export function normalizePokemons(value: unknown): string[] | null {
  return readIds(value, MAX_POKEMONS);
}

/**
 * Reads the catalogue a `random` match draws from.
 *
 * @param {unknown} value - `pool` field of the body.
 * @returns {string[]|null} The identifiers, or null when invalid.
 */
export function normalizePool(value: unknown): string[] | null {
  return readIds(value, MAX_POOL);
}

/**
 * Reads how many Pokémon a `random` match holds.
 *
 * @param {unknown} value - `count` field of the body.
 * @param {number} poolSize - Length of the received catalogue.
 * @returns {number|null} The count, or null when out of range.
 */
export function normalizeCount(value: unknown, poolSize: number): number | null {
  const count = readNumber(value, 1, Math.min(MAX_POKEMONS, poolSize));
  if (count === null || !Number.isInteger(count)) return null;
  return count;
}

/**
 * Draws `count` distinct identifiers from `pool`, in playing order.
 *
 * The draw uses `crypto.getRandomValues` (Fisher-Yates with rejection
 * sampling), so the browser that sent the catalogue cannot predict it: it
 * learns the list only when it starts a run.
 *
 * @param {string[]} pool - Catalogue to draw from.
 * @param {number} count - How many Pokémon the match holds.
 * @returns {string[]} The drawn identifiers, in playing order.
 */
export function drawPokemons(pool: string[], count: number): string[] {
  const copy = pool.slice();
  const total = Math.min(count, copy.length);
  for (let i = 0; i < total; i++) {
    const j = i + randomBelow(copy.length - i);
    const swap = copy[i];
    copy[i] = copy[j];
    copy[j] = swap;
  }
  return copy.slice(0, total);
}

/**
 * Uniform random integer below `bound`.
 *
 * @param {number} bound - Exclusive upper bound.
 * @returns {number} A number from 0 to `bound - 1`.
 */
function randomBelow(bound: number): number {
  const bytes = new Uint32Array(1);
  const limit = Math.floor(0x100000000 / bound) * bound;
  let value = 0;
  do {
    crypto.getRandomValues(bytes);
    value = bytes[0];
  } while (value >= limit);
  return value % bound;
}

/**
 * Reads the validity chosen at creation, in hours.
 *
 * @param {unknown} value - `hours` field of the body.
 * @returns {number|null} The whole number of hours, or null when out of range.
 */
export function normalizeHours(value: unknown): number | null {
  const hours = readNumber(value, MIN_DURATION_HOURS, MAX_DURATION_HOURS);
  if (hours === null || !Number.isInteger(hours)) return null;
  return hours;
}

/** Score in hundredths, the integer stored by the schema. */
function scoreCents(score: number): number {
  return Math.round(score * 100);
}

/** Score in points, read back from the database. */
function scorePoints(cents: number): number {
  return Math.round(cents) / 100;
}

/** Date and time in the `YYYY-MM-DD HH:MM:SS` UTC form SQLite stores. */
function sqlDateTime(date: Date): string {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

/** ISO date read back from a SQLite `YYYY-MM-DD HH:MM:SS` string. */
function isoDateTime(value: string): string {
  return new Date(value.replace(' ', 'T') + 'Z').toISOString();
}

/** Milliseconds of a SQLite `YYYY-MM-DD HH:MM:SS` string, or 0 when unreadable. */
function sqlTime(value: string): number {
  const time = Date.parse(value.replace(' ', 'T') + 'Z');
  return Number.isFinite(time) ? time : 0;
}

/**
 * Draws one share code. Every character is picked from the unambiguous
 * alphabet, so a code can be typed from a screenshot without mistakes.
 *
 * @returns {string} A 12-character code.
 */
function randomCode(): string {
  const bytes = new Uint8Array(CODE_LENGTH);
  crypto.getRandomValues(bytes);
  let code = '';
  for (const byte of bytes) code += CODE_ALPHABET[byte % CODE_ALPHABET.length];
  return code;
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

/** 404 answer shared by the routes that take a code. */
function matchNotFound(): SaveRouteResult {
  return {
    status: 404,
    body: { code: 'match_not_found', error: 'Ce match privé n’existe pas ou a été supprimé.' },
  };
}

/** 410 answer: a closed match keeps its scoreboard readable. */
function matchOver(): SaveRouteResult {
  return {
    status: 410,
    body: { code: 'match_over', error: 'Ce match privé est terminé : son scoreboard reste lisible.' },
  };
}

/** 403 answer: the creator of a defined match already knows the list. */
function creatorBlocked(): SaveRouteResult {
  return {
    status: 403,
    body: {
      code: 'creator_cannot_play',
      error: 'Le créateur d’un match défini ne peut pas y participer : partagez son code.',
    },
  };
}

/**
 * Reads the match a player is about to play or to score.
 *
 * @param {D1Database} db - D1 binding.
 * @param {string} code - Match code.
 * @returns {Promise<CustomMatchPlayRow|null>} The match, or null when unknown.
 */
async function findMatch(db: D1Database, code: string): Promise<CustomMatchPlayRow | null> {
  return db
    .prepare(
      `SELECT uuid AS uuid, mode AS mode, pokemon_ids AS pokemon_ids,
              pokemon_count AS pokemon_count, ends_at AS ends_at
         FROM custom_match WHERE code = ?`
    )
    .bind(code)
    .first<CustomMatchPlayRow>();
}

/**
 * Vrai quand une insertion a echoue sur la cle primaire `code`.
 *
 * SQLite nomme la colonne en conflit (`UNIQUE constraint failed:
 * custom_match.code`) et D1 ne leve que ce message : toute autre erreur (base
 * indisponible, table absente) doit remonter au lieu d'etre reessayee.
 *
 * @param {unknown} error - Erreur levee par `statement.run()`.
 * @returns {boolean} True quand le code tire etait deja pris.
 */
function isCodeCollision(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /UNIQUE constraint failed: custom_match\.code\b/.test(message);
}

/**
 * Finds a code that no match uses yet and inserts the match with it.
 *
 * A collision is practically impossible with 32^12 codes, but the primary key
 * makes it harmless: the insert is simply retried with another code, and only
 * for that collision - any other failure is thrown to the caller.
 *
 * @param {D1Database} db - D1 binding.
 * @param {string} uuid - Creator.
 * @param {string} mode - `random` or `defined`.
 * @param {string[]} pokemons - Ordered Pokémon identifiers.
 * @param {string} startsAt - Creation time, SQLite form.
 * @param {string} endsAt - Closing time, SQLite form.
 * @returns {Promise<string|null>} The code, or null when no code could be stored.
 */
async function insertMatch(
  db: D1Database,
  uuid: string,
  mode: string,
  pokemons: string[],
  startsAt: string,
  endsAt: string
): Promise<string | null> {
  for (let attempt = 0; attempt < CODE_ATTEMPTS; attempt++) {
    const code = randomCode();
    try {
      await db
        .prepare(
          `INSERT INTO custom_match
             (code, uuid, mode, pokemon_ids, pokemon_count, starts_at, ends_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(code, uuid, mode, pokemons.join(','), pokemons.length, startsAt, endsAt)
        .run();
      return code;
    } catch (error) {
      // Code déjà pris : on en tire un autre. Toute autre erreur remonte.
      if (!isCodeCollision(error)) throw error;
    }
  }
  return null;
}

/**
 * `POST /matches/custom` - creates a private match.
 *
 * @param {D1Database} db - D1 binding.
 * @param {Record<string, unknown>} body - Request body.
 * @returns {Promise<SaveRouteResult>} The result.
 */
async function createMatch(db: D1Database, body: Record<string, unknown>): Promise<SaveRouteResult> {
  const uuid = normalizeUuid(body.uuid);
  const mode = normalizeMode(body.mode);
  const hours = normalizeHours(body.hours);

  if (!uuid) {
    return { status: 400, body: { error: "Le champ 'uuid' doit être un UUID v4 valide." } };
  }
  if (!mode) {
    return {
      status: 400,
      body: { code: 'invalid_mode', error: "Le champ 'mode' doit valoir 'random' ou 'defined'." },
    };
  }
  if (hours === null) {
    return {
      status: 400,
      body: {
        code: 'invalid_hours',
        error: `Le champ 'hours' doit être un entier entre ${MIN_DURATION_HOURS} et ${MAX_DURATION_HOURS}.`,
      },
    };
  }

  let pokemons: string[];
  if (mode === 'random') {
    // Le jeu envoie le catalogue, jamais la liste : le tirage se fait ici.
    const pool = normalizePool(body.pool);
    const count = normalizeCount(body.count, pool ? pool.length : 0);
    if (!pool || count === null) {
      return {
        status: 400,
        body: {
          code: 'invalid_pool',
          error: `Le champ 'pool' doit lister 1 à ${MAX_POOL} identifiants distincts et 'count' un entier entre 1 et ${MAX_POKEMONS}.`,
        },
      };
    }
    pokemons = drawPokemons(pool, count);
  } else {
    const chosen = normalizePokemons(body.pokemons);
    if (!chosen) {
      return {
        status: 400,
        body: {
          code: 'invalid_pokemons',
          error: `Le champ 'pokemons' doit lister 1 à ${MAX_POKEMONS} identifiants distincts.`,
        },
      };
    }
    pokemons = chosen;
  }

  const profile = await db
    .prepare('SELECT uuid FROM userstats WHERE uuid = ?')
    .bind(uuid)
    .first<{ uuid: string }>();
  if (!profile) {
    return {
      status: 403,
      body: {
        code: 'no_profile',
        error: "Envoyez votre profil en ligne avant de créer un match privé.",
      },
    };
  }

  const now = new Date();
  const ends = new Date(now.getTime() + hours * 3600 * 1000);
  const startsAt = sqlDateTime(now);
  const endsAt = sqlDateTime(ends);
  const code = await insertMatch(db, uuid, mode, pokemons, startsAt, endsAt);
  if (!code) {
    return {
      status: 503,
      body: { code: 'no_code', error: "Impossible de générer un code de match, réessayez." },
    };
  }

  return {
    status: 201,
    body: {
      code,
      mode,
      pokemon_count: pokemons.length,
      starts_at: isoDateTime(startsAt),
      ends_at: isoDateTime(endsAt),
    },
  };
}

/**
 * Reads the scoreboard of a match.
 *
 * @param {D1Database} db - D1 binding.
 * @param {string} code - Match code.
 * @param {string|null} uuid - Reader, used to mark their own line.
 * @returns {Promise<{entries: CustomMatchEntry[], you: CustomMatchEntry|null}>} The board.
 */
async function readBoard(
  db: D1Database,
  code: string,
  uuid: string | null
): Promise<{ entries: CustomMatchEntry[]; you: CustomMatchEntry | null }> {
  const rows = await db
    .prepare(
      `SELECT p.uuid AS uuid, a.pseudo AS pseudo,
              p.score_cents AS score_cents, p.found AS found
         FROM custom_match_play p
         JOIN accounts a ON a.uuid = p.uuid
        WHERE p.code = ?
        ORDER BY p.score_cents DESC, p.found DESC, p.played_at ASC
        LIMIT ?`
    )
    .bind(code, LEADERBOARD_SIZE)
    .all<CustomMatchScoreRow>();

  const entries: CustomMatchEntry[] = [];
  let you: CustomMatchEntry | null = null;
  for (const row of rows.results ?? []) {
    const entry: CustomMatchEntry = {
      pseudo: row.pseudo,
      score: scorePoints(Number(row.score_cents)),
      found: Number(row.found),
    };
    if (uuid && row.uuid === uuid) you = entry;
    entries.push(entry);
  }
  return { entries, you };
}

/**
 * `GET /matches/custom/:code?uuid=` - one match and its scoreboard.
 *
 * @param {Request} request - Incoming request.
 * @param {D1Database} db - D1 binding.
 * @param {string} code - Match code.
 * @returns {Promise<SaveRouteResult>} The result.
 */
async function readMatch(
  request: Request,
  db: D1Database,
  code: string
): Promise<SaveRouteResult> {
  const uuid = normalizeUuid(new URL(request.url).searchParams.get('uuid'));
  const match = await db
    .prepare(
      `SELECT c.code AS code, c.uuid AS uuid, c.mode AS mode,
              c.pokemon_count AS pokemon_count,
              c.starts_at AS starts_at, c.ends_at AS ends_at,
              a.pseudo AS initiator
         FROM custom_match c
         LEFT JOIN accounts a ON a.uuid = c.uuid
        WHERE c.code = ?`
    )
    .bind(code)
    .first<CustomMatchRow>();

  if (!match) return matchNotFound();

  const board = await readBoard(db, code, uuid);
  return {
    status: 200,
    body: {
      code: match.code,
      mode: match.mode,
      pokemon_count: Number(match.pokemon_count),
      initiator: match.initiator || '',
      starts_at: isoDateTime(match.starts_at),
      ends_at: isoDateTime(match.ends_at),
      ended: sqlTime(match.ends_at) <= Date.now(),
      created_by_you: Boolean(uuid && uuid === match.uuid),
      entries: board.entries,
      you: board.you,
    },
  };
}

/**
 * `POST /matches/custom/:code/start` - releases the list to a player.
 *
 * The list is kept out of every other answer, so nobody - the creator of a
 * `random` match included - can read it before starting a run.
 *
 * @param {D1Database} db - D1 binding.
 * @param {string} code - Match code.
 * @param {Record<string, unknown>} body - Request body.
 * @returns {Promise<SaveRouteResult>} The result.
 */
async function startMatch(
  db: D1Database,
  code: string,
  body: Record<string, unknown>
): Promise<SaveRouteResult> {
  const uuid = normalizeUuid(body.uuid);
  if (!uuid) {
    return { status: 400, body: { error: "Le champ 'uuid' doit être un UUID v4 valide." } };
  }

  const match = await findMatch(db, code);
  if (!match) return matchNotFound();
  if (sqlTime(match.ends_at) <= Date.now()) return matchOver();
  if (match.mode === 'defined' && match.uuid === uuid) return creatorBlocked();

  const profile = await db
    .prepare('SELECT uuid FROM userstats WHERE uuid = ?')
    .bind(uuid)
    .first<{ uuid: string }>();
  if (!profile) {
    return {
      status: 403,
      body: {
        code: 'no_profile',
        error: "Envoyez votre profil en ligne avant de jouer un match privé.",
      },
    };
  }

  return {
    status: 200,
    body: {
      code,
      pokemon_count: Number(match.pokemon_count),
      pokemons: String(match.pokemon_ids).split(',').filter(Boolean),
    },
  };
}

/**
 * `POST /matches/custom/:code` - saves one player's result.
 *
 * @param {D1Database} db - D1 binding.
 * @param {string} code - Match code.
 * @param {Record<string, unknown>} body - Request body.
 * @returns {Promise<SaveRouteResult>} The result.
 */
async function savePlay(
  db: D1Database,
  code: string,
  body: Record<string, unknown>
): Promise<SaveRouteResult> {
  const uuid = normalizeUuid(body.uuid);
  const score = readNumber(body.score, 0, MAX_PLAY_SCORE);
  const found = readNumber(body.found, 0, MAX_POKEMONS);

  if (!uuid) {
    return { status: 400, body: { error: "Le champ 'uuid' doit être un UUID v4 valide." } };
  }
  if (score === null) {
    return {
      status: 400,
      body: { code: 'invalid_score', error: `Le champ 'score' doit être entre 0 et ${MAX_PLAY_SCORE}.` },
    };
  }
  if (found === null || !Number.isInteger(found)) {
    return {
      status: 400,
      body: { code: 'invalid_found', error: "Le champ 'found' doit être un entier positif." },
    };
  }

  const match = await findMatch(db, code);
  if (!match) return matchNotFound();
  if (sqlTime(match.ends_at) <= Date.now()) return matchOver();
  // Le créateur d'un match défini connaît la liste : il organise le match mais
  // ne peut pas y participer.
  if (match.mode === 'defined' && match.uuid === uuid) return creatorBlocked();
  if (found > Number(match.pokemon_count)) {
    return {
      status: 400,
      body: { code: 'invalid_found', error: 'Le champ \'found\' dépasse le nombre de Pokémon du match.' },
    };
  }

  const profile = await db
    .prepare('SELECT uuid FROM userstats WHERE uuid = ?')
    .bind(uuid)
    .first<{ uuid: string }>();
  if (!profile) {
    return {
      status: 403,
      body: {
        code: 'no_profile',
        error: "Envoyez votre profil en ligne avant de jouer un match privé.",
      },
    };
  }

  await db
    .prepare(
      `INSERT INTO custom_match_play (code, uuid, score_cents, found)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(code, uuid) DO UPDATE SET
         score_cents = MAX(custom_match_play.score_cents, excluded.score_cents),
         found = CASE
           WHEN excluded.score_cents > custom_match_play.score_cents THEN excluded.found
           ELSE custom_match_play.found
         END,
         played_at = datetime('now')`
    )
    .bind(code, uuid, scoreCents(score), found)
    .run();

  return {
    status: 201,
    body: { code, score, found, saved: true },
  };
}

/**
 * Deletes the matches closed for more than `RETENTION_DAYS` days, and their
 * results. Called by the daily cron trigger, so the tables do not grow with
 * matches nobody can play any more. The results are removed first: the
 * cleanup stays correct even if foreign keys are not enforced.
 *
 * @param {D1Database} db - D1 binding.
 * @returns {Promise<number>} Number of deleted matches.
 */
export async function purgeExpiredMatches(db: D1Database): Promise<number> {
  const limit = `datetime('now', '-${RETENTION_DAYS} days')`;
  await db
    .prepare(`DELETE FROM custom_match_play WHERE code IN (SELECT code FROM custom_match WHERE ends_at < ${limit})`)
    .run();
  const result = await db
    .prepare(`DELETE FROM custom_match WHERE ends_at < ${limit}`)
    .run();
  return Number(result.meta?.changes ?? 0);
}

/**
 * Answers the `/matches/custom` routes.
 *
 * @param {Request} request - Incoming request.
 * @param {D1Database} db - D1 binding.
 * @param {string} path - Normalized pathname (no trailing slash).
 * @returns {Promise<SaveRouteResult|null>} The result, or null when the path is not a private match route.
 */
export async function handleCustomMatchRequest(
  request: Request,
  db: D1Database,
  path: string
): Promise<SaveRouteResult | null> {
  const prefix = '/matches/custom';
  if (path !== prefix && !path.startsWith(prefix + '/')) return null;

  if (path === prefix) {
    if (request.method !== 'POST') {
      return { status: 405, body: { error: 'Méthode non autorisée.' } };
    }
    const body = await readBody(request);
    if (!body) return { status: 400, body: { error: 'JSON invalide.' } };
    return createMatch(db, body);
  }

  const segments = path.slice(prefix.length + 1).split('/');
  const code = normalizeCode(segments[0]);
  if (!code) {
    return {
      status: 400,
      body: { code: 'invalid_code', error: 'Le code d’un match privé fait 12 caractères.' },
    };
  }
  const action = segments[1];
  if (segments.length > 2 || (action !== undefined && action !== 'start')) {
    return { status: 404, body: { error: 'Route introuvable.' } };
  }

  if (action === 'start') {
    if (request.method !== 'POST') {
      return { status: 405, body: { error: 'Méthode non autorisée.' } };
    }
    const body = await readBody(request);
    if (!body) return { status: 400, body: { error: 'JSON invalide.' } };
    return startMatch(db, code, body);
  }

  if (request.method === 'GET') return readMatch(request, db, code);
  if (request.method !== 'POST') {
    return { status: 405, body: { error: 'Méthode non autorisée.' } };
  }

  const body = await readBody(request);
  if (!body) return { status: 400, body: { error: 'JSON invalide.' } };
  return savePlay(db, code, body);
}
