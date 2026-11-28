/**
 * Private matches - regression tests.
 *
 * The rules these tests keep out: a code is 12 unambiguous characters and
 * never reused, a match holds 1 to 50 distinct Pokémon, validity goes from 1
 * hour to 7 days, only a published profile can create or play, a finished
 * match refuses new results but keeps its scoreboard readable, and replaying
 * only ever raises a score. No UUID is ever returned.
 *
 * Run with `npm test`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../src/index.ts';
import {
  handleCustomMatchRequest,
  normalizeCode,
  normalizeHours,
  normalizeMode,
  normalizePokemons,
} from '../src/customMatchService.ts';

const UUID = '6f9619ff-8b86-4111-b42d-00cf4fc964ff';
const OTHER_UUID = 'a3c1f9e2-0b7d-4c2a-9f10-5d6e7a8b9c0d';

/**
 * In-memory stand-in of D1 for the accounts, userstats, custom_match and
 * custom_match_play tables.
 *
 * @param {{accounts?: Array<object>, profiles?: string[], matches?: Array<object>, plays?: Array<object>}} [seed]
 *   Rows present before the test.
 * @returns {{db: object, matches: Map<string, object>, plays: Map<string, object>}} The fake.
 */
function fakeDb(seed = {}) {
  const accounts = new Map(
    (seed.accounts || []).map((account) => [account.uuid, { uuid: account.uuid, pseudo: account.pseudo }])
  );
  const profiles = new Set(seed.profiles || []);
  const matches = new Map((seed.matches || []).map((row) => [row.code, { ...row }]));
  const plays = new Map();
  for (const row of seed.plays || []) plays.set(`${row.code}|${row.uuid}`, { ...row });

  function prepare(sql) {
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
        if (/FROM custom_match c/.test(sql)) {
          const match = matches.get(values[0]);
          if (!match) return null;
          const account = accounts.get(match.uuid);
          return { ...match, initiator: account ? account.pseudo : null };
        }
        if (/SELECT pokemon_count AS pokemon_count/.test(sql)) {
          const match = matches.get(values[0]);
          return match ? { pokemon_count: match.pokemon_count, ends_at: match.ends_at } : null;
        }
        return null;
      },
      async run() {
        if (/INSERT INTO custom_match\b/.test(sql)) {
          const [code, uuid, mode, ids, count, startsAt, endsAt] = values;
          if (matches.has(code)) {
            throw new Error('UNIQUE constraint failed: custom_match.code');
          }
          matches.set(code, {
            code,
            uuid,
            mode,
            pokemon_ids: ids,
            pokemon_count: count,
            starts_at: startsAt,
            ends_at: endsAt,
          });
          return { success: true, meta: { changes: 1 } };
        }
        if (/INSERT INTO custom_match_play/.test(sql)) {
          const [code, uuid, cents, found] = values;
          const key = `${code}|${uuid}`;
          const existing = plays.get(key);
          plays.set(key, {
            code,
            uuid,
            score_cents: existing ? Math.max(existing.score_cents, cents) : cents,
            found: existing && existing.score_cents >= cents ? existing.found : found,
            played_at: '2026-11-28 12:00:00',
          });
          return { success: true, meta: { changes: 1 } };
        }
        return { success: false, meta: { changes: 0 } };
      },
      async all() {
        if (/FROM custom_match_play p/.test(sql)) {
          const [code, limit] = values;
          const rows = [...plays.values()]
            .filter((row) => row.code === code)
            .map((row) => ({
              uuid: row.uuid,
              pseudo: accounts.get(row.uuid)?.pseudo || '(inconnu)',
              score_cents: row.score_cents,
              found: row.found,
              played_at: row.played_at,
            }))
            .sort((a, b) => b.score_cents - a.score_cents || b.found - a.found);
          return { results: rows.slice(0, Number(limit)) };
        }
        return { results: [] };
      },
    };
    return statement;
  }

  return { db: { prepare }, matches, plays };
}

function request(method, path, body) {
  const init = { method, url: 'https://pokefeet.test' + path, headers: { get: () => null } };
  if (body !== undefined) init.json = async () => body;
  return init;
}

test('codes are 12 unambiguous characters', () => {
  assert.equal(normalizeCode('abcdefghjklm'), 'ABCDEFGHJKLM');
  assert.equal(normalizeCode('ABCDEFGHJKLM'), 'ABCDEFGHJKLM');
  assert.equal(normalizeCode('ABCDEFGHJKLI'), null, 'I is not in the alphabet');
  assert.equal(normalizeCode('ABCDEFGHJKL0'), null, '0 is not in the alphabet');
  assert.equal(normalizeCode('ABCDEFGHJK'), null);
  assert.equal(normalizeCode('ABCDEFGHJKLMN'), null);
  assert.equal(normalizeCode(null), null);
});

test('the creation mode, the list and the duration are bounded', () => {
  assert.equal(normalizeMode('random'), 'random');
  assert.equal(normalizeMode('defined'), 'defined');
  assert.equal(normalizeMode('other'), null);

  assert.deepEqual(normalizePokemons(['25', 6, '3-M']), ['25', '6', '3-M']);
  assert.deepEqual(normalizePokemons([1]), ['1']);
  assert.equal(normalizePokemons([]), null);
  assert.equal(normalizePokemons(Array.from({ length: 51 }, (_, i) => String(i))), null);
  assert.equal(normalizePokemons(['25', '25']), null, 'duplicates are refused');
  assert.equal(normalizePokemons(['']), null);
  assert.equal(normalizePokemons([null]), null);

  assert.equal(normalizeHours(1), 1);
  assert.equal(normalizeHours(168), 168);
  assert.equal(normalizeHours(0), null);
  assert.equal(normalizeHours(169), null);
  assert.equal(normalizeHours(1.5), null);
  assert.equal(normalizeHours('24'), 24);
});

test('creating a match needs a published profile', async () => {
  const { db, matches } = fakeDb({ accounts: [{ uuid: UUID, pseudo: 'Ash' }] });
  const body = { uuid: UUID, mode: 'random', pokemons: ['25', '6'], hours: 24 };

  const missing = await handleCustomMatchRequest(request('POST', '/matches/custom', body), db, '/matches/custom');
  assert.equal(missing.status, 403);
  assert.equal(missing.body.code, 'no_profile');
  assert.equal(matches.size, 0);
});

test('a created match gets a unique code and its dates', async () => {
  const { db, matches } = fakeDb({
    accounts: [{ uuid: UUID, pseudo: 'Ash' }],
    profiles: [UUID],
  });
  const body = (overrides) => ({ ...request('POST', '/matches/custom'), ...overrides });

  const invalid = await handleCustomMatchRequest(
    body({ json: async () => ({ uuid: UUID, mode: 'random', pokemons: [], hours: 24 }) }),
    db,
    '/matches/custom'
  );
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.code, 'invalid_pokemons');

  const created = await handleCustomMatchRequest(
    body({ json: async () => ({ uuid: UUID, mode: 'defined', pokemons: ['25', '6', '3-M'], hours: 12 }) }),
    db,
    '/matches/custom'
  );
  assert.equal(created.status, 201);
  assert.match(created.body.code, /^[A-HJ-NP-Z2-9]{12}$/);
  assert.equal(created.body.mode, 'defined');
  assert.equal(created.body.pokemon_count, 3);
  assert.equal(matches.size, 1);
  assert.equal(matches.get(created.body.code).pokemon_ids, '25,6,3-M');

  const stored = matches.get(created.body.code);
  const hours = (Date.parse(stored.ends_at.replace(' ', 'T') + 'Z') - Date.parse(stored.starts_at.replace(' ', 'T') + 'Z')) / 3600000;
  assert.equal(hours, 12);

  const second = await handleCustomMatchRequest(
    body({ json: async () => ({ uuid: UUID, mode: 'random', pokemons: ['1'], hours: 1 }) }),
    db,
    '/matches/custom'
  );
  assert.equal(second.status, 201);
  assert.notEqual(second.body.code, created.body.code, 'a code is never reused');
});

test('reading a match returns its list, its dates and its creator', async () => {
  const { db } = fakeDb({
    accounts: [{ uuid: UUID, pseudo: 'Ash' }],
    profiles: [UUID],
    matches: [{
      code: 'ABCDEFGHJKLM',
      uuid: UUID,
      mode: 'defined',
      pokemon_ids: '25,6',
      pokemon_count: 2,
      starts_at: '2026-11-28 10:00:00',
      ends_at: '2099-11-28 10:00:00',
    }],
  });

  const found = await handleCustomMatchRequest(
    request('GET', '/matches/custom/abcdefghjklm?uuid=' + UUID),
    db,
    '/matches/custom/abcdefghjklm'
  );
  assert.equal(found.status, 200);
  assert.equal(found.body.code, 'ABCDEFGHJKLM');
  assert.deepEqual(found.body.pokemons, ['25', '6']);
  assert.equal(found.body.initiator, 'Ash');
  assert.equal(found.body.ended, false);
  assert.equal(found.body.ends_at, '2099-11-28T10:00:00.000Z');
  assert.equal(JSON.stringify(found.body).includes(UUID), false);

  const missing = await handleCustomMatchRequest(
    request('GET', '/matches/custom/ZZZZZZZZZZZZ'),
    db,
    '/matches/custom/ZZZZZZZZZZZZ'
  );
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, 'match_not_found');

  const bad = await handleCustomMatchRequest(request('GET', '/matches/custom/nope'), db, '/matches/custom/nope');
  assert.equal(bad.status, 400);
});

test('a result needs a profile and is kept once per player', async () => {
  const { db, plays } = fakeDb({
    accounts: [
      { uuid: UUID, pseudo: 'Ash' },
      { uuid: OTHER_UUID, pseudo: 'Misty' },
    ],
    profiles: [UUID, OTHER_UUID],
    matches: [{
      code: 'ABCDEFGHJKLM',
      uuid: UUID,
      mode: 'random',
      pokemon_ids: '25,6',
      pokemon_count: 2,
      starts_at: '2026-11-28 10:00:00',
      ends_at: '2099-11-28 10:00:00',
    }],
  });
  const path = '/matches/custom/ABCDEFGHJKLM';
  const save = (body) => ({ ...request('POST', path), json: async () => body });

  const tooMany = await handleCustomMatchRequest(save({ uuid: UUID, score: 10, found: 3 }), db, path);
  assert.equal(tooMany.status, 400);

  const ash = await handleCustomMatchRequest(save({ uuid: UUID, score: 125.5, found: 2 }), db, path);
  assert.equal(ash.status, 201);
  await handleCustomMatchRequest(save({ uuid: UUID, score: 40, found: 1 }), db, path);
  assert.equal(plays.get(`${path.slice(-12)}|${UUID}`).score_cents, 12550);
  assert.equal(plays.get(`${path.slice(-12)}|${UUID}`).found, 2);

  await handleCustomMatchRequest(save({ uuid: OTHER_UUID, score: 200, found: 2 }), db, path);
  const board = await handleCustomMatchRequest(request('GET', `${path}?uuid=${UUID}`), db, path);
  assert.equal(board.status, 200);
  assert.deepEqual(board.body.entries, [
    { pseudo: 'Misty', score: 200, found: 2 },
    { pseudo: 'Ash', score: 125.5, found: 2 },
  ]);
  assert.deepEqual(board.body.you, { pseudo: 'Ash', score: 125.5, found: 2 });
});

test('a finished match refuses results but keeps its scoreboard', async () => {
  const { db, plays } = fakeDb({
    accounts: [{ uuid: UUID, pseudo: 'Ash' }],
    profiles: [UUID],
    matches: [{
      code: 'ABCDEFGHJKLM',
      uuid: UUID,
      mode: 'random',
      pokemon_ids: '25',
      pokemon_count: 1,
      starts_at: '2020-01-01 10:00:00',
      ends_at: '2020-01-01 11:00:00',
    }],
    plays: [{ code: 'ABCDEFGHJKLM', uuid: UUID, score_cents: 5000, found: 1, played_at: '2020-01-01 10:30:00' }],
  });
  const path = '/matches/custom/ABCDEFGHJKLM';

  const read = await handleCustomMatchRequest(request('GET', path), db, path);
  assert.equal(read.status, 200);
  assert.equal(read.body.ended, true);
  assert.deepEqual(read.body.entries, [{ pseudo: 'Ash', score: 50, found: 1 }]);

  const late = await handleCustomMatchRequest(
    { ...request('POST', path), json: async () => ({ uuid: UUID, score: 100, found: 1 }) },
    db,
    path
  );
  assert.equal(late.status, 410);
  assert.equal(late.body.code, 'match_over');
  assert.equal(plays.get(`${path.slice(-12)}|${UUID}`).score_cents, 5000);
});

test('the worker routes the private match before the weekly match', async () => {
  const { db } = fakeDb({ accounts: [{ uuid: UUID, pseudo: 'Ash' }], profiles: [UUID] });
  const env = { DB: db };

  const created = await worker.fetch(
    { ...request('POST', '/matches/custom'), json: async () => ({ uuid: UUID, mode: 'random', pokemons: ['25'], hours: 2 }) },
    env
  );
  assert.equal(created.status, 201);
  const { code } = await created.json();

  const read = await worker.fetch(request('GET', `/matches/custom/${code}`), env);
  assert.equal(read.status, 200);
  assert.equal((await read.json()).pokemon_count, 1);

  const weekly = await worker.fetch(request('GET', '/matches/weekly?week=2026-11-23'), env);
  assert.equal(weekly.status, 200, 'the weekly route still answers');

  const unknown = await worker.fetch(request('GET', '/matches/other'), env);
  assert.equal(unknown.status, 404);
});
