/**
 * Private matches - regression tests.
 *
 * The rules these tests keep out: a code is 12 unambiguous characters and
 * never reused, a match holds 1 to 50 distinct Pokémon, validity goes from 1
 * hour to 7 days, only a published profile can create or play, a finished
 * match refuses new results but keeps its scoreboard readable, and replaying
 * only ever raises a score. No UUID is ever returned, and the list of a random
 * match is drawn by the Worker and released only when a run starts, so its
 * creator cannot read it in advance.
 *
 * Run with `npm test`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../src/index.ts';
import {
  RETENTION_DAYS,
  drawPokemons,
  handleCustomMatchRequest,
  normalizeCode,
  normalizeCount,
  normalizeHours,
  normalizeMode,
  normalizePokemons,
  normalizePool,
  purgeExpiredMatches,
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

  /** Milliseconds of a `YYYY-MM-DD HH:MM:SS` UTC date. */
  function sqlMs(value) {
    const time = Date.parse(String(value).replace(' ', 'T') + 'Z');
    return Number.isFinite(time) ? time : 0;
  }

  /** Codes of the matches closed for more than the retention period. */
  function tooOld() {
    const cutoff = Date.now() - RETENTION_DAYS * 86400000;
    return new Set([...matches.values()].filter((row) => sqlMs(row.ends_at) < cutoff).map((row) => row.code));
  }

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
        if (/SELECT uuid AS uuid, mode AS mode/.test(sql)) {
          const match = matches.get(values[0]);
          return match
            ? {
              uuid: match.uuid,
              mode: match.mode,
              pokemon_ids: match.pokemon_ids,
              pokemon_count: match.pokemon_count,
              ends_at: match.ends_at,
            }
            : null;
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
        if (/DELETE FROM custom_match_play WHERE code IN/.test(sql)) {
          const old = tooOld();
          let removed = 0;
          for (const [key, row] of [...plays]) {
            if (old.has(row.code)) {
              plays.delete(key);
              removed++;
            }
          }
          return { success: true, meta: { changes: removed } };
        }
        if (/DELETE FROM custom_match WHERE ends_at </.test(sql)) {
          const old = tooOld();
          let removed = 0;
          for (const code of old) {
            if (matches.delete(code)) removed++;
          }
          return { success: true, meta: { changes: removed } };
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

  assert.deepEqual(normalizePool(['1', '2', '3']), ['1', '2', '3']);
  assert.equal(normalizePool([]), null);
  assert.equal(normalizePool(['1', '1']), null, 'a catalogue holds distinct identifiers');

  assert.equal(normalizeCount(3, 5), 3);
  assert.equal(normalizeCount(5, 5), 5);
  assert.equal(normalizeCount(6, 5), null, 'the count cannot exceed the catalogue');
  assert.equal(normalizeCount(0, 5), null);
  assert.equal(normalizeCount(1.5, 5), null);

  assert.equal(normalizeHours(1), 1);
  assert.equal(normalizeHours(168), 168);
  assert.equal(normalizeHours(0), null);
  assert.equal(normalizeHours(169), null);
  assert.equal(normalizeHours(1.5), null);
  assert.equal(normalizeHours('24'), 24);
});

test('creating a match needs a published profile', async () => {
  const { db, matches } = fakeDb({ accounts: [{ uuid: UUID, pseudo: 'Red' }] });
  const body = { uuid: UUID, mode: 'random', pool: ['25', '6', '1'], count: 2, hours: 24 };

  const missing = await handleCustomMatchRequest(request('POST', '/matches/custom', body), db, '/matches/custom');
  assert.equal(missing.status, 403);
  assert.equal(missing.body.code, 'no_profile');
  assert.equal(matches.size, 0);
});

test('a created match gets a unique code and its dates', async () => {
  const { db, matches } = fakeDb({
    accounts: [{ uuid: UUID, pseudo: 'Red' }],
    profiles: [UUID],
  });
  const body = (overrides) => ({ ...request('POST', '/matches/custom'), ...overrides });

  const invalid = await handleCustomMatchRequest(
    body({ json: async () => ({ uuid: UUID, mode: 'defined', pokemons: [], hours: 24 }) }),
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
    body({ json: async () => ({ uuid: UUID, mode: 'random', pool: ['1'], count: 1, hours: 1 }) }),
    db,
    '/matches/custom'
  );
  assert.equal(second.status, 201);
  assert.notEqual(second.body.code, created.body.code, 'a code is never reused');
});

test('a code collision is retried, any other insert failure is not', async () => {
  const { db } = fakeDb({ accounts: [{ uuid: UUID, pseudo: 'Red' }], profiles: [UUID] });
  const body = { uuid: UUID, mode: 'random', pool: ['25'], count: 1, hours: 2 };

  /** Database whose insert fails once with the given error, then behaves normally. */
  function failingInsertOnce(message) {
    let attempts = 0;
    const wrapper = {
      attempts: () => attempts,
      prepare(sql) {
        const statement = db.prepare(sql);
        if (!/INSERT INTO custom_match\b/.test(sql)) return statement;
        return {
          bind(...args) {
            return {
              async run() {
                attempts++;
                if (attempts === 1) throw new Error(message);
                return statement.bind(...args).run();
              },
            };
          },
        };
      },
    };
    return wrapper;
  }

  const colliding = failingInsertOnce(
    'D1_ERROR: UNIQUE constraint failed: custom_match.code: SQLITE_CONSTRAINT'
  );
  const created = await handleCustomMatchRequest(
    { ...request('POST', '/matches/custom'), json: async () => body },
    colliding,
    '/matches/custom'
  );
  assert.equal(created.status, 201, 'the second attempt stores the match');
  assert.equal(colliding.attempts(), 2);

  const broken = failingInsertOnce('D1_ERROR: no such table: custom_match: SQLITE_ERROR');
  await assert.rejects(
    handleCustomMatchRequest(
      { ...request('POST', '/matches/custom'), json: async () => body },
      broken,
      '/matches/custom'
    ),
    /no such table/
  );
  assert.equal(broken.attempts(), 1, 'any other failure is not retried');
});

test('reading a match returns its dates and its creator, never the list', async () => {
  const { db } = fakeDb({
    accounts: [{ uuid: UUID, pseudo: 'Red' }],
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
  assert.equal('pokemons' in found.body, false, 'the list is released only on start');
  assert.equal(found.body.initiator, 'Red');
  assert.equal(found.body.ended, false);
  assert.equal(found.body.ends_at, '2099-11-28T10:00:00.000Z');
  assert.equal(found.body.created_by_you, true, 'the creator is recognised without leaking the UUID');
  assert.equal(JSON.stringify(found.body).includes(UUID), false);

  const guest = await handleCustomMatchRequest(
    request('GET', '/matches/custom/ABCDEFGHJKLM?uuid=' + OTHER_UUID),
    db,
    '/matches/custom/ABCDEFGHJKLM'
  );
  assert.equal(guest.body.created_by_you, false);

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
      { uuid: UUID, pseudo: 'Red' },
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
    { pseudo: 'Red', score: 125.5, found: 2 },
  ]);
  assert.deepEqual(board.body.you, { pseudo: 'Red', score: 125.5, found: 2 });
});

test('a finished match refuses results but keeps its scoreboard', async () => {
  const { db, plays } = fakeDb({
    accounts: [{ uuid: UUID, pseudo: 'Red' }],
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
  assert.deepEqual(read.body.entries, [{ pseudo: 'Red', score: 50, found: 1 }]);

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
  const { db } = fakeDb({ accounts: [{ uuid: UUID, pseudo: 'Red' }], profiles: [UUID] });
  const env = { DB: db };

  const created = await worker.fetch(
    { ...request('POST', '/matches/custom'), json: async () => ({ uuid: UUID, mode: 'random', pool: ['25'], count: 1, hours: 2 }) },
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

/** `YYYY-MM-DD HH:MM:SS` for a date offset in days from now. */
function sqlDate(days) {
  return new Date(Date.now() + days * 86400000).toISOString().slice(0, 19).replace('T', ' ');
}

test('the creator of a defined match cannot play it', async () => {
  const { db } = fakeDb({
    accounts: [
      { uuid: UUID, pseudo: 'Red' },
      { uuid: OTHER_UUID, pseudo: 'Misty' },
    ],
    profiles: [UUID, OTHER_UUID],
    matches: [
      {
        code: 'ABCDEFGHJKLM',
        uuid: UUID,
        mode: 'defined',
        pokemon_ids: '25',
        pokemon_count: 1,
        starts_at: sqlDate(-1),
        ends_at: sqlDate(1),
      },
      {
        code: 'BCDEFGHJKLMN',
        uuid: UUID,
        mode: 'random',
        pokemon_ids: '25',
        pokemon_count: 1,
        starts_at: sqlDate(-1),
        ends_at: sqlDate(1),
      },
    ],
  });
  const save = (path, body) => ({ ...request('POST', path), json: async () => body });

  const creator = await handleCustomMatchRequest(
    save('/matches/custom/ABCDEFGHJKLM', { uuid: UUID, score: 120, found: 1 }),
    db,
    '/matches/custom/ABCDEFGHJKLM'
  );
  assert.equal(creator.status, 403);
  assert.equal(creator.body.code, 'creator_cannot_play');

  const peek = await handleCustomMatchRequest(
    save('/matches/custom/ABCDEFGHJKLM/start', { uuid: UUID }),
    db,
    '/matches/custom/ABCDEFGHJKLM/start'
  );
  assert.equal(peek.status, 403, 'the creator cannot read the list either');
  assert.equal(peek.body.code, 'creator_cannot_play');

  const guestStart = await handleCustomMatchRequest(
    save('/matches/custom/ABCDEFGHJKLM/start', { uuid: OTHER_UUID }),
    db,
    '/matches/custom/ABCDEFGHJKLM/start'
  );
  assert.equal(guestStart.status, 200, 'anyone else gets the list by starting');
  assert.deepEqual(guestStart.body.pokemons, ['25']);

  const guest = await handleCustomMatchRequest(
    save('/matches/custom/ABCDEFGHJKLM', { uuid: OTHER_UUID, score: 120, found: 1 }),
    db,
    '/matches/custom/ABCDEFGHJKLM'
  );
  assert.equal(guest.status, 201, 'anyone else can play a defined match');

  const random = await handleCustomMatchRequest(
    save('/matches/custom/BCDEFGHJKLMN', { uuid: UUID, score: 120, found: 1 }),
    db,
    '/matches/custom/BCDEFGHJKLMN'
  );
  assert.equal(random.status, 201, 'a random match stays open to its creator');
});

test('the random list is drawn by the worker and released only on start', async () => {
  const { db, matches } = fakeDb({
    accounts: [
      { uuid: UUID, pseudo: 'Red' },
      { uuid: OTHER_UUID, pseudo: 'Misty' },
    ],
    profiles: [UUID, OTHER_UUID],
  });
  const pool = Array.from({ length: 40 }, (_, position) => String(position + 1));
  const create = (body) => ({ ...request('POST', '/matches/custom'), json: async () => body });

  const created = await handleCustomMatchRequest(
    create({ uuid: UUID, mode: 'random', pool, count: 6, hours: 2 }),
    db,
    '/matches/custom'
  );
  assert.equal(created.status, 201);
  assert.equal(created.body.pokemon_count, 6);
  assert.equal('pokemons' in created.body, false, 'creation never returns the list');

  const drawn = matches.get(created.body.code).pokemon_ids.split(',');
  assert.equal(drawn.length, 6);
  assert.equal(new Set(drawn).size, 6, 'the draw takes distinct Pokémon');
  for (const id of drawn) assert.ok(pool.includes(id), `${id} comes from the catalogue`);

  const path = '/matches/custom/' + created.body.code;
  const read = await handleCustomMatchRequest(request('GET', path), db, path);
  assert.equal(read.status, 200);
  assert.equal('pokemons' in read.body, false, 'reading never returns the list');

  const start = (uuid, target) => ({
    ...request('POST', target),
    json: async () => ({ uuid }),
  });
  const started = await handleCustomMatchRequest(start(OTHER_UUID, path + '/start'), db, path + '/start');
  assert.equal(started.status, 200);
  assert.equal(started.body.pokemon_count, 6);
  assert.deepEqual(started.body.pokemons, drawn, 'the list arrives in playing order');

  const unknown = await handleCustomMatchRequest(
    start(OTHER_UUID, '/matches/custom/ZZZZZZZZZZZZ/start'),
    db,
    '/matches/custom/ZZZZZZZZZZZZ/start'
  );
  assert.equal(unknown.status, 404);

  const another = await handleCustomMatchRequest(
    create({ uuid: UUID, mode: 'random', pool, count: 6, hours: 2 }),
    db,
    '/matches/custom'
  );
  assert.notEqual(
    matches.get(another.body.code).pokemon_ids,
    matches.get(created.body.code).pokemon_ids,
    'two matches draw their own list'
  );

  const tooBig = await handleCustomMatchRequest(
    create({ uuid: UUID, mode: 'random', pool, count: 41, hours: 2 }),
    db,
    '/matches/custom'
  );
  assert.equal(tooBig.status, 400);
  assert.equal(tooBig.body.code, 'invalid_pool');

  const empty = await handleCustomMatchRequest(
    create({ uuid: UUID, mode: 'random', pool: [], count: 3, hours: 2 }),
    db,
    '/matches/custom'
  );
  assert.equal(empty.status, 400);

  const short = drawPokemons(pool, 3);
  assert.equal(short.length, 3);
  assert.equal(new Set(short).size, 3);
  assert.deepEqual(drawPokemons(['25'], 50), ['25'], 'a short catalogue fills what it can');
});

test('matches closed for more than 30 days are purged with their results', async () => {
  const { db, matches, plays } = fakeDb({
    accounts: [{ uuid: UUID, pseudo: 'Red' }],
    profiles: [UUID],
    matches: [
      {
        code: 'ABCDEFGHJKLM',
        uuid: UUID,
        mode: 'random',
        pokemon_ids: '25',
        pokemon_count: 1,
        starts_at: sqlDate(-45),
        ends_at: sqlDate(-40),
      },
      {
        code: 'BCDEFGHJKLMN',
        uuid: UUID,
        mode: 'random',
        pokemon_ids: '25',
        pokemon_count: 1,
        starts_at: sqlDate(-10),
        ends_at: sqlDate(-5),
      },
      {
        code: 'CDEFGHJKLMNP',
        uuid: UUID,
        mode: 'random',
        pokemon_ids: '25',
        pokemon_count: 1,
        starts_at: sqlDate(-1),
        ends_at: sqlDate(1),
      },
    ],
    plays: [
      { code: 'ABCDEFGHJKLM', uuid: UUID, score_cents: 5000, found: 1, played_at: sqlDate(-40) },
      { code: 'BCDEFGHJKLMN', uuid: UUID, score_cents: 4000, found: 1, played_at: sqlDate(-5) },
    ],
  });

  const removed = await purgeExpiredMatches(db);
  assert.equal(removed, 1);
  assert.equal(matches.has('ABCDEFGHJKLM'), false, 'the match closed 40 days ago is gone');
  assert.equal(matches.has('BCDEFGHJKLMN'), true, 'a match closed 5 days ago is kept');
  assert.equal(matches.has('CDEFGHJKLMNP'), true, 'an open match is kept');
  assert.equal(plays.size, 1);
  assert.equal(plays.has(`ABCDEFGHJKLM|${UUID}`), false);
  assert.equal(plays.has(`BCDEFGHJKLMN|${UUID}`), true);

  // A second run has nothing left to delete.
  assert.equal(await purgeExpiredMatches(db), 0);
});
