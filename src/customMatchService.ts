/**
 * Private Match (match privé) - Pokefeet backend.
 *
 * A private match is a list of 1 to 50 Pokémon chosen when the match is
 * created (random or Pokémon by Pokémon) and shared as a 12-character code.
 * It plays exactly like the Weekly Match - same timer, same scoring, hints
 * costing time - but only the people who have the code can join it, and it
 * closes on its own after a duration picked between 1 hour and 7 days.
 *
 * ROUTES (`/matches/custom`)
 *   `POST /matches/custom` with `{ uuid, mode, pokemons: [id], hours }` creates
 *   the match. The account must have published its public profile: the
 *   scoreboard shows its pseudo, so `403 code: "no_profile"` answers otherwise.
 *   The Worker stores the creation date and the end date (now + hours) and
 *   answers a code unique across the table.
 *
 *   `GET /matches/custom/:code?uuid=` returns the match (mode, Pokémon order,
 *   dates, creator pseudo), the scoreboard of every player and, when `uuid` is
 *   given, the caller's own line. No UUID is ever returned.
 *
 *   `POST /matches/custom/:code` with `{ uuid, score, found }` saves one
 *   player's result once, at the end of their run. A finished match answers
 *   `410 code: "match_over"`; replaying only ever raises the stored score.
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

/** Smallest and largest accepted validity, in hours (1 hour to 7 days). */
export const MIN_DURATION_HOURS = 1;
export const MAX_DURATION_HOURS = 168;

/** Total score of a run, in points. */
export const MAX_PLAY_SCORE = 100000;

/** Length of the share code, in characters. */
export const CODE_LENGTH = 12;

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
  pokemon_ids: string;
  pokemon_count: number;
  starts_at: string;
  ends_at: string;
  initiator: string | null;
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
 * Reads the Pokémon list of a match.
 *
 * Identifiers are the `Index` values of the game (`25`, `3-M`), kept in
 * playing order. The Worker never checks them against a Pokédex: it only
 * requires 1 to 50 non-empty, distinct identifiers.
 *
 * @param {unknown} value - `pokemons` field of the body.
 * @returns {string[]|null} The identifiers, or null when invalid.
 */
export function normalizePokemons(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_POKEMONS) return null;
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

/**
 * Finds a code that no match uses yet and inserts the match with it.
 *
 * A collision is practically impossible with 32^12 codes, but the primary key
 * makes it harmless: the insert is simply retried with another code.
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
    } catch {
      // Code déjà pris : on en tire un autre.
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
  const pokemons = normalizePokemons(body.pokemons);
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
  if (!pokemons) {
    return {
      status: 400,
      body: {
        code: 'invalid_pokemons',
        error: `Le champ 'pokemons' doit lister 1 à ${MAX_POKEMONS} identifiants distincts.`,
      },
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
              c.pokemon_ids AS pokemon_ids, c.pokemon_count AS pokemon_count,
              c.starts_at AS starts_at, c.ends_at AS ends_at,
              a.pseudo AS initiator
         FROM custom_match c
         LEFT JOIN accounts a ON a.uuid = c.uuid
        WHERE c.code = ?`
    )
    .bind(code)
    .first<CustomMatchRow>();

  if (!match) {
    return {
      status: 404,
      body: { code: 'match_not_found', error: 'Ce match privé n’existe pas ou a été supprimé.' },
    };
  }

  const board = await readBoard(db, code, uuid);
  return {
    status: 200,
    body: {
      code: match.code,
      mode: match.mode,
      pokemons: String(match.pokemon_ids).split(',').filter(Boolean),
      pokemon_count: Number(match.pokemon_count),
      initiator: match.initiator || '',
      starts_at: isoDateTime(match.starts_at),
      ends_at: isoDateTime(match.ends_at),
      ended: sqlTime(match.ends_at) <= Date.now(),
      entries: board.entries,
      you: board.you,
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

  const match = await db
    .prepare(
      `SELECT pokemon_count AS pokemon_count, ends_at AS ends_at
         FROM custom_match WHERE code = ?`
    )
    .bind(code)
    .first<{ pokemon_count: number; ends_at: string }>();
  if (!match) {
    return {
      status: 404,
      body: { code: 'match_not_found', error: 'Ce match privé n’existe pas ou a été supprimé.' },
    };
  }
  if (sqlTime(match.ends_at) <= Date.now()) {
    return {
      status: 410,
      body: { code: 'match_over', error: 'Ce match privé est terminé : son scoreboard reste lisible.' },
    };
  }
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

  const code = normalizeCode(path.slice(prefix.length + 1));
  if (!code) {
    return {
      status: 400,
      body: { code: 'invalid_code', error: 'Le code d’un match privé fait 12 caractères.' },
    };
  }

  if (request.method === 'GET') return readMatch(request, db, code);
  if (request.method !== 'POST') {
    return { status: 405, body: { error: 'Méthode non autorisée.' } };
  }

  const body = await readBody(request);
  if (!body) return { status: 400, body: { error: 'JSON invalide.' } };
  return savePlay(db, code, body);
}
