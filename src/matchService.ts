/**
 * Weekly Match (public) - Pokefeet backend.
 *
 * A Weekly Match is the weekly list of 20 Pokémon played against the clock:
 * the game computes the score of every round (seconds left × points per
 * second), and this service stores it so all players share one leaderboard.
 *
 * ROUTES (`/matches/weekly`)
 *   `POST /matches/weekly` with `{ uuid, week, count?, rounds: [{ index,
 *   timeLeft, score }] }` stores one row per round in `weekly_match_scores`.
 *   The account must have published its public profile (`userstats` row): a
 *   match is public by definition, so `403 code: "no_profile"` answers
 *   otherwise. One match per week and per player: a round already stored is
 *   never replaced (`ON CONFLICT ... DO NOTHING`), and `index` must stay below
 *   the number of rounds of the match, so a replay cannot change the
 *   leaderboard.
 *
 *   `GET /matches/weekly?week=&uuid=` returns the leaderboard of the week
 *   (pseudo, total, best round, rounds played) and, when `uuid` is given, the
 *   caller's own line. No UUID is ever returned.
 *
 * The client chooses the number of rounds, the timer and the points per second
 * in `settings/config.json`; the Worker validates the received values with
 * generous bounds and never recomputes them.
 *
 * Reference: `sql/schema/06-weekly-match.sql`, `sql/schema/07-userstats-match.sql`
 * and `doc/api.md`.
 */
import { normalizeUuid } from './saveService.ts';
import type { SaveRouteResult } from './saveService.ts';

/** A week is identified by its Monday, as `YYYY-MM-DD`. */
const WEEK_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** Bounds accepted from the game; the real values live in `config.json`. */
export const MAX_ROUNDS = 100;
export const MAX_TIME_LEFT = 3600;
export const MAX_ROUND_SCORE = 10000;

/**
 * Number of Pokémon of one weekly match. Mirrors `weeklyMatch.pokemonCount` of
 * the game's `settings/config.json`; the game sends it as `count` and the
 * Worker caps it here, so a client cannot store more rounds than a match. Keep
 * both values in sync when the match size changes.
 */
export const WEEKLY_MATCH_ROUNDS = 20;

/** Leaderboard rows returned by `GET /matches/weekly`. */
export const LEADERBOARD_SIZE = 100;

/** One round as sent by the game. */
export interface MatchRound {
  index: number;
  timeLeft: number;
  score: number;
}

/** One leaderboard line. */
export interface MatchEntry {
  pseudo: string;
  total: number;
  best_round: number;
  rounds: number;
}

/** Row read from the leaderboard query. */
interface LeaderboardRow {
  uuid: string;
  pseudo: string;
  total_cents: number;
  best_cents: number;
  rounds: number;
}

/** Own line of a player who is not part of the leaderboard page. */
interface OwnRow {
  pseudo: string;
  total_cents: number;
  best_cents: number;
  rounds: number;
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
 * Reads the Monday that identifies a week.
 *
 * @param {unknown} value - Raw query or body value.
 * @returns {string|null} The `YYYY-MM-DD` Monday, or null when invalid.
 */
export function normalizeWeek(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const week = value.trim();
  if (!WEEK_PATTERN.test(week)) return null;
  const date = new Date(week + 'T00:00:00Z');
  if (Number.isNaN(date.getTime())) return null;
  if (date.toISOString().slice(0, 10) !== week) return null;
  if (date.getUTCDay() !== 1) return null;
  return week;
}

/**
 * Validates the rounds sent by the game.
 *
 * @param {unknown} value - `rounds` field of the body.
 * @param {number} [limit] - Number of rounds of the match; indices must stay below.
 * @returns {MatchRound[]|null} The rounds, or null when one is invalid.
 */
export function normalizeRounds(value: unknown, limit: number = MAX_ROUNDS): MatchRound[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_ROUNDS) return null;
  const rounds: MatchRound[] = [];
  const seen = new Set<number>();
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const item = raw as Record<string, unknown>;
    const index = readNumber(item.index, 0, Math.max(0, limit - 1));
    const timeLeft = readNumber(item.timeLeft, 0, MAX_TIME_LEFT);
    const score = readNumber(item.score, 0, MAX_ROUND_SCORE);
    if (index === null || !Number.isInteger(index)) return null;
    if (timeLeft === null || score === null) return null;
    if (seen.has(index)) return null;
    seen.add(index);
    rounds.push({ index, timeLeft, score });
  }
  return rounds;
}

/** Score in hundredths, the integer stored by the schema. */
function scoreCents(score: number): number {
  return Math.round(score * 100);
}

/** Score in points, read back from the database. */
function scorePoints(cents: number): number {
  return Math.round(cents) / 100;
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
 * `POST /matches/weekly` - stores the rounds of a public match.
 *
 * @param {D1Database} db - D1 binding.
 * @param {Record<string, unknown>} body - Request body.
 * @returns {Promise<SaveRouteResult>} The result.
 */
async function saveMatch(db: D1Database, body: Record<string, unknown>): Promise<SaveRouteResult> {
  const uuid = normalizeUuid(body.uuid);
  const week = normalizeWeek(body.week);
  const count = body.count === undefined || body.count === null
    ? WEEKLY_MATCH_ROUNDS
    : readNumber(body.count, 1, WEEKLY_MATCH_ROUNDS);

  if (!uuid) {
    return { status: 400, body: { error: "Le champ 'uuid' doit être un UUID v4 valide." } };
  }
  if (!week) {
    return {
      status: 400,
      body: { error: "Le champ 'week' doit être le lundi du match (AAAA-MM-JJ)." },
    };
  }
  if (count === null || !Number.isInteger(count)) {
    return {
      status: 400,
      body: {
        code: 'invalid_count',
        error: `Le champ 'count' doit être un entier entre 1 et ${WEEKLY_MATCH_ROUNDS}.`,
      },
    };
  }
  const rounds = normalizeRounds(body.rounds, count);
  if (!rounds) {
    return {
      status: 400,
      body: { code: 'invalid_rounds', error: "Le champ 'rounds' est invalide." },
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
        error: "Envoyez votre profil en ligne avant de jouer un match public.",
      },
    };
  }

  // Un seul match par semaine : un round déjà stocké n'est jamais remplacé, et
  // les rounds du match en cours sont les seuls que le joueur peut encore
  // écrire (`index` < count). Un renvoi réseau est donc idempotent.
  const stored = await db
    .prepare('SELECT round_index FROM weekly_match_scores WHERE uuid = ? AND week_start = ?')
    .bind(uuid, week)
    .all<{ round_index: number }>();
  const known = new Set((stored.results ?? []).map((row) => Number(row.round_index)));
  const fresh = rounds.filter((round) => !known.has(round.index));

  for (const round of fresh) {
    await db
      .prepare(
        `INSERT INTO weekly_match_scores
           (uuid, week_start, round_index, time_left, score_cents)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(uuid, week_start, round_index) DO NOTHING`
      )
      .bind(uuid, week, round.index, round.timeLeft, scoreCents(round.score))
      .run();
  }

  return { status: 201, body: { week, saved: fresh.length } };
}

/**
 * `GET /matches/weekly?week=&uuid=` - leaderboard of one week.
 *
 * @param {Request} request - Incoming request.
 * @param {D1Database} db - D1 binding.
 * @returns {Promise<SaveRouteResult>} The result.
 */
async function readLeaderboard(request: Request, db: D1Database): Promise<SaveRouteResult> {
  const url = new URL(request.url);
  const week = normalizeWeek(url.searchParams.get('week'));
  if (!week) {
    return {
      status: 400,
      body: { error: "Le paramètre 'week' doit être le lundi du match (AAAA-MM-JJ)." },
    };
  }
  const uuid = normalizeUuid(url.searchParams.get('uuid'));

  const rows = await db
    .prepare(
      `SELECT s.uuid AS uuid, a.pseudo AS pseudo,
              SUM(s.score_cents) AS total_cents,
              MAX(s.score_cents) AS best_cents,
              COUNT(*) AS rounds
         FROM weekly_match_scores s
         JOIN accounts a ON a.uuid = s.uuid
        WHERE s.week_start = ?
        GROUP BY s.uuid, a.pseudo
        ORDER BY total_cents DESC, rounds DESC, a.pseudo ASC
        LIMIT ?`
    )
    .bind(week, LEADERBOARD_SIZE)
    .all<LeaderboardRow>();

  const entries: MatchEntry[] = [];
  let you: MatchEntry | null = null;
  for (const row of rows.results ?? []) {
    const entry: MatchEntry = {
      pseudo: row.pseudo,
      total: scorePoints(Number(row.total_cents)),
      best_round: scorePoints(Number(row.best_cents)),
      rounds: Number(row.rounds),
    };
    if (uuid && row.uuid === uuid) you = entry;
    entries.push(entry);
  }

  // Le joueur peut être hors du top `LEADERBOARD_SIZE` : sa ligne est relue à
  // part. Sans elle le jeu ne saurait pas que la semaine est déjà jouée et
  // autoriserait une relance après un rechargement.
  if (uuid && !you) {
    const own = await db
      .prepare(
        `SELECT a.pseudo AS pseudo,
                SUM(s.score_cents) AS total_cents,
                MAX(s.score_cents) AS best_cents,
                COUNT(*) AS rounds
           FROM weekly_match_scores s
           JOIN accounts a ON a.uuid = s.uuid
          WHERE s.week_start = ? AND s.uuid = ?
          GROUP BY a.pseudo`
      )
      .bind(week, uuid)
      .first<OwnRow>();
    if (own) {
      you = {
        pseudo: own.pseudo,
        total: scorePoints(Number(own.total_cents)),
        best_round: scorePoints(Number(own.best_cents)),
        rounds: Number(own.rounds),
      };
    }
  }

  return { status: 200, body: { week, entries, you } };
}

/**
 * Answers the `/matches/weekly` route.
 *
 * @param {Request} request - Incoming request.
 * @param {D1Database} db - D1 binding.
 * @param {string} path - Normalized pathname (no trailing slash).
 * @returns {Promise<SaveRouteResult|null>} The result, or null when the path is not a match route.
 */
export async function handleMatchRequest(
  request: Request,
  db: D1Database,
  path: string
): Promise<SaveRouteResult | null> {
  if (!path.startsWith('/matches')) return null;
  if (path !== '/matches/weekly') return { status: 404, body: { error: 'Route introuvable.' } };

  if (request.method === 'GET') return readLeaderboard(request, db);
  if (request.method !== 'POST') {
    return { status: 405, body: { error: 'Méthode non autorisée.' } };
  }

  const body = await readBody(request);
  if (!body) return { status: 400, body: { error: 'JSON invalide.' } };
  return saveMatch(db, body);
}
