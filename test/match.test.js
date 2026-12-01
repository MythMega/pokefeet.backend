/**
 * Weekly Match scores - regression tests.
 *
 * The rules these tests keep out: a week is a Monday, rounds are bounded, only
 * an account that published its public profile can save a score, replaying a
 * round never lowers it, and the leaderboard sums the rounds without leaking
 * any UUID.
 *
 * Run with `npm test`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../src/index.ts';
import { handleMatchRequest, normalizeRounds, normalizeWeek } from '../src/matchService.ts';

const UUID = '6f9619ff-8b86-4111-b42d-00cf4fc964ff';
const OTHER_UUID = 'a3c1f9e2-0b7d-4c2a-9f10-5d6e7a8b9c0d';
const UNKNOWN_UUID = 'f1e2d3c4-b5a6-4978-8a9b-0c1d2e3f4a5b';
/** 2026-11-23 is a Monday. */
const WEEK = '2026-11-23';

/**
 * In-memory stand-in of D1 for the accounts, userstats and match tables.
 *
 * @param {{accounts?: Array<object>, profiles?: string[], scores?: Array<object>}} [seed]
 *   Rows present before the test.
 * @returns {{db: object, scores: Map<string, object>, statements: string[]}} The fake.
 */
function fakeDb(seed = {}) {
  const accounts = new Map(
    (seed.accounts || []).map((account) => [account.uuid, { uuid: account.uuid, pseudo: account.pseudo }])
  );
  const profiles = new Set(seed.profiles || []);
  const scores = new Map();
  for (const row of seed.scores || []) {
    scores.set(`${row.uuid}|${row.week_start}|${row.round_index}`, { ...row });
  }
  const statements = [];

  function prepare(sql) {
    statements.push(sql);
    let values = [];
    const statement = {
      bind(...args) {
        values = args;
        return statement;
      },
      async first() {
        if (/FROM userstats WHERE uuid = \?/.test(sql)) {
          return profiles.has(values[0]) ? { uuid: values[0] } : null;
        }
        return null;
      },
      async run() {
        if (/INSERT INTO weekly_match_scores/.test(sql)) {
          const [uuid, week, index, timeLeft, cents] = values;
          const key = `${uuid}|${week}|${index}`;
          const existing = scores.get(key);
          scores.set(key, {
            uuid,
            week_start: week,
            round_index: index,
            time_left: timeLeft,
            score_cents: existing ? Math.max(existing.score_cents, cents) : cents,
          });
          return { success: true, meta: { changes: 1 } };
        }
        return { success: false, meta: { changes: 0 } };
      },
      async all() {
        if (/FROM weekly_match_scores/.test(sql)) {
          const [week, limit] = values;
          const groups = new Map();
          for (const row of scores.values()) {
            if (row.week_start !== week) continue;
            const account = accounts.get(row.uuid);
            const group = groups.get(row.uuid) || {
              uuid: row.uuid,
              pseudo: account ? account.pseudo : '(inconnu)',
              total_cents: 0,
              best_cents: 0,
              rounds: 0,
            };
            group.total_cents += row.score_cents;
            group.best_cents = Math.max(group.best_cents, row.score_cents);
            group.rounds += 1;
            groups.set(row.uuid, group);
          }
          const results = [...groups.values()]
            .sort((a, b) => b.total_cents - a.total_cents || b.rounds - a.rounds)
            .slice(0, Number(limit));
          return { results };
        }
        return { results: [] };
      },
    };
    return statement;
  }

  return { db: { prepare }, scores, statements };
}

function request(method, path) {
  return { method, url: 'https://pokefeet.test' + path, headers: { get: () => null } };
}

test('a week is the Monday in YYYY-MM-DD form', () => {
  assert.equal(normalizeWeek(WEEK), WEEK);
  assert.equal(normalizeWeek(' 2026-11-23 '), WEEK);
  assert.equal(normalizeWeek('2026-11-24'), null);
  assert.equal(normalizeWeek('2026-02-30'), null);
  assert.equal(normalizeWeek('nope'), null);
});

test('rounds are bounded and unique', () => {
  const rounds = normalizeRounds([
    { index: 0, timeLeft: 97.4, score: 121.75 },
    { index: 1, timeLeft: 0, score: 0 },
  ]);
  assert.deepEqual(rounds, [
    { index: 0, timeLeft: 97.4, score: 121.75 },
    { index: 1, timeLeft: 0, score: 0 },
  ]);
  assert.equal(normalizeRounds([]), null);
  assert.equal(normalizeRounds([{ index: 0, timeLeft: -1, score: 10 }]), null);
  assert.equal(normalizeRounds([{ index: 0, timeLeft: 10, score: -1 }]), null);
  assert.equal(normalizeRounds([{ index: 0, timeLeft: 10, score: 5 }, { index: 0, timeLeft: 10, score: 5 }]), null);
  assert.equal(normalizeRounds([{ index: 1.5, timeLeft: 10, score: 5 }]), null);
});

test('saving a match requires a published public profile', async () => {
  const { db } = fakeDb({ accounts: [{ uuid: UUID, pseudo: 'Red' }] });
  const result = await handleMatchRequest(
    request('POST', '/matches/weekly'),
    db,
    '/matches/weekly'
  );
  assert.equal(result.status, 400);

  const saved = await handleMatchRequest(
    { ...request('POST', '/matches/weekly'), json: async () => ({ uuid: UUID, week: WEEK, rounds: [{ index: 0, timeLeft: 10, score: 12.5 }] }) },
    db,
    '/matches/weekly'
  );
  assert.equal(saved.status, 403);
  assert.equal(saved.body.code, 'no_profile');
});

test('a match saves every round and the leaderboard sums it', async () => {
  const { db, scores } = fakeDb({
    accounts: [
      { uuid: UUID, pseudo: 'Red' },
      { uuid: OTHER_UUID, pseudo: 'Misty' },
    ],
    profiles: [UUID, OTHER_UUID],
  });

  const body = (uuid, rounds) => ({ ...request('POST', '/matches/weekly'), json: async () => ({ uuid, week: WEEK, rounds }) });
  const ash = await handleMatchRequest(body(UUID, [
    { index: 0, timeLeft: 100, score: 125 },
    { index: 1, timeLeft: 80, score: 100 },
  ]), db, '/matches/weekly');
  assert.equal(ash.status, 201);
  assert.equal(ash.body.saved, 2);
  assert.equal(scores.size, 2);

  const misty = await handleMatchRequest(body(OTHER_UUID, [
    { index: 0, timeLeft: 50, score: 62.5 },
  ]), db, '/matches/weekly');
  assert.equal(misty.status, 201);

  const board = await handleMatchRequest(request('GET', `/matches/weekly?week=${WEEK}&uuid=${UUID}`), db, '/matches/weekly');
  assert.equal(board.status, 200);
  assert.equal(board.body.entries.length, 2);
  assert.deepEqual(board.body.entries[0], { pseudo: 'Red', total: 225, best_round: 125, rounds: 2 });
  assert.deepEqual(board.body.you, { pseudo: 'Red', total: 225, best_round: 125, rounds: 2 });
  assert.equal('uuid' in board.body.entries[0], false);
  assert.equal(JSON.stringify(board.body).includes(UUID), false);
});

test('replaying a round keeps the better score', async () => {
  const { db, scores } = fakeDb({
    accounts: [{ uuid: UUID, pseudo: 'Red' }],
    profiles: [UUID],
  });
  const body = (score) => ({ ...request('POST', '/matches/weekly'), json: async () => ({ uuid: UUID, week: WEEK, rounds: [{ index: 0, timeLeft: 10, score }] }) });

  await handleMatchRequest(body(50), db, '/matches/weekly');
  await handleMatchRequest(body(20), db, '/matches/weekly');
  assert.equal(scores.get(`${UUID}|${WEEK}|0`).score_cents, 5000);

  await handleMatchRequest(body(150), db, '/matches/weekly');
  assert.equal(scores.get(`${UUID}|${WEEK}|0`).score_cents, 15000);
});

test('the leaderboard requires a valid Monday and only answers GET/POST', async () => {
  const { db } = fakeDb();

  const badWeek = await handleMatchRequest(request('GET', '/matches/weekly?week=2026-11-24'), db, '/matches/weekly');
  assert.equal(badWeek.status, 400);

  const unknown = await handleMatchRequest(request('GET', '/matches/other'), db, '/matches/other');
  assert.equal(unknown.status, 404);

  const wrongMethod = await handleMatchRequest(request('DELETE', '/matches/weekly'), db, '/matches/weekly');
  assert.equal(wrongMethod.status, 405);
});

test('the worker routes /matches/weekly', async () => {
  const { db } = fakeDb({ accounts: [{ uuid: UUID, pseudo: 'Red' }], profiles: [UUID] });
  const env = { DB: db };

  const board = await worker.fetch(request('GET', `/matches/weekly?week=${WEEK}`), env);
  assert.equal(board.status, 200);
  assert.deepEqual(await board.json(), { week: WEEK, entries: [], you: null });

  const route = await worker.fetch(request('GET', '/matches/nope'), env);
  assert.equal(route.status, 404);
});

test('an unknown uuid cannot read a personal line', async () => {
  const { db } = fakeDb({ accounts: [{ uuid: UUID, pseudo: 'Red' }], profiles: [UUID] });
  const board = await handleMatchRequest(
    request('GET', `/matches/weekly?week=${WEEK}&uuid=${UNKNOWN_UUID}`),
    db,
    '/matches/weekly'
  );
  assert.equal(board.status, 200);
  assert.equal(board.body.you, null);
});
