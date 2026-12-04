/**
 * Public profiles (`userstats`) and friends - regression tests.
 *
 * The rules these tests keep out: the summary has one row per account, the
 * pseudo rules are the same as an online save (unique, case-insensitive, own
 * account can be renamed), a friend must have published their profile, one
 * cannot follow oneself, and `GET /friends` only ever returns the summary - no
 * save content.
 *
 * Run with `npm test`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../src/index.ts';
import { handleFriendsRequest, handleProfileRequest, normalizeStats } from '../src/communityService.ts';

const UUID = '6f9619ff-8b86-4111-b42d-00cf4fc964ff';
const FRIEND_UUID = 'a3c1f9e2-0b7d-4c2a-9f10-5d6e7a8b9c0d';
const SILENT_UUID = 'f1e2d3c4-b5a6-4978-8a9b-0c1d2e3f4a5b';
const NOW = '2026-11-26 12:00:00';

/**
 * In-memory stand-in of D1 for the three tables used by the community routes.
 *
 * @param {{accounts?: Array<object>, userstats?: Array<object>, friends?: Array<object>}} [seed]
 *   Rows present before the test.
 * @returns {{db: object, accounts: Map<string, object>, userstats: Map<string, object>, friends: object[], statements: object[]}} The fake.
 */
function fakeDb(seed = {}) {
  const accounts = new Map(
    (seed.accounts || []).map((account) => [
      account.uuid,
      { uuid: account.uuid, pseudo: account.pseudo, created_at: NOW, updated_at: NOW },
    ])
  );

  const defaults = {
    level: 1,
    total_xp: 0,
    profile_icon: 'level-0',
    idpokefav: null,
    pokefavshiny: 0,
    avatar_zoom: 0,
    sprite_front: null,
    sprite_x_pos: null,
    sprite_y_pos: null,
    daily_played: 0,
    daily_completed: 0,
    daily_perfects: 0,
    weekly_played: 0,
    weekly_completed: 0,
    weekly_perfects: 0,
    marathon_best_score: 0,
    marathon_best_streak: 0,
    challenges_completed: 0,
    dex_found: 0,
  };
  const userstats = new Map(
    (seed.userstats || []).map((row) => [row.uuid, { ...defaults, ...row, updated_at: NOW }])
  );
  const friends = (seed.friends || []).map((row) => ({ ...row, created_at: NOW }));
  const statements = [];

  function prepare(sql) {
    const record = { sql, values: [] };
    statements.push(record);

    const statement = {
      bind(...values) {
        record.values = values;
        return statement;
      },
      async first() {
        if (/FROM accounts WHERE uuid = \?/.test(sql)) {
          const account = accounts.get(record.values[0]);
          return account ? { uuid: account.uuid, pseudo: account.pseudo } : null;
        }
        if (/FROM accounts WHERE pseudo = \?/.test(sql)) {
          const wanted = String(record.values[0]).toLowerCase();
          for (const account of accounts.values()) {
            if (account.pseudo.toLowerCase() === wanted) {
              return { uuid: account.uuid, pseudo: account.pseudo };
            }
          }
          return null;
        }
        if (/SELECT updated_at FROM userstats WHERE uuid = \?/.test(sql)) {
          const row = userstats.get(record.values[0]);
          return row ? { updated_at: row.updated_at } : null;
        }
        if (/FROM userstats WHERE uuid = \?/.test(sql)) {
          const row = userstats.get(record.values[0]);
          return row ? { ...row } : null;
        }
        return null;
      },
      async all() {
        if (/FROM friends f/.test(sql)) {
          // La jointure du service : un ami n'apparait que s'il a un compte et
          // un profil publie, et la liste revient triee par pseudo.
          const follower = record.values[0];
          const results = friends
            .filter((row) => row.follower_uuid === follower)
            .map((row) => {
              const account = accounts.get(row.followee_uuid);
              const stats = userstats.get(row.followee_uuid);
              if (!account || !stats) return null;
              return { pseudo: account.pseudo, ...stats };
            })
            .filter(Boolean)
            .sort((a, b) => a.pseudo.toLowerCase().localeCompare(b.pseudo.toLowerCase()));
          return { results };
        }
        return { results: [] };
      },
      async run() {
        if (/INSERT INTO accounts/.test(sql)) {
          const [uuid, pseudo] = record.values;
          if (accounts.has(uuid)) return { success: false, meta: { changes: 0 } };
          for (const account of accounts.values()) {
            if (account.pseudo.toLowerCase() === String(pseudo).toLowerCase()) {
              return { success: false, meta: { changes: 0 } };
            }
          }
          accounts.set(uuid, { uuid, pseudo, created_at: NOW, updated_at: NOW });
          return { success: true, meta: { changes: 1 } };
        }
        if (/UPDATE accounts/.test(sql)) {
          const [pseudo, uuid] = record.values;
          const account = accounts.get(uuid);
          if (!account) return { success: true, meta: { changes: 0 } };
          account.pseudo = pseudo;
          account.updated_at = NOW;
          return { success: true, meta: { changes: 1 } };
        }
        if (/INSERT INTO userstats/.test(sql)) {
          const values = record.values;
          userstats.set(values[0], {
            uuid: values[0],
            level: values[1],
            total_xp: values[2],
            profile_icon: values[3],
            idpokefav: values[4],
            pokefavshiny: values[5],
            avatar_zoom: values[6],
            sprite_front: values[7],
            sprite_x_pos: values[8],
            sprite_y_pos: values[9],
            daily_played: values[10],
            daily_completed: values[11],
            daily_perfects: values[12],
            weekly_played: values[13],
            weekly_completed: values[14],
            weekly_perfects: values[15],
            match_played: values[16],
            match_found: values[17],
            match_best_round: values[18],
            match_best_score: values[19],
            marathon_best_score: values[20],
            marathon_best_streak: values[21],
            challenges_completed: values[22],
            dex_found: values[23],
            updated_at: NOW,
          });
          return { success: true, meta: { changes: 1 } };
        }
        if (/INSERT OR IGNORE INTO friends/.test(sql)) {
          const [follower, followee] = record.values;
          if (follower === followee) return { success: true, meta: { changes: 0 } };
          const exists = friends.some(
            (row) => row.follower_uuid === follower && row.followee_uuid === followee
          );
          if (exists) return { success: true, meta: { changes: 0 } };
          friends.push({ follower_uuid: follower, followee_uuid: followee, created_at: NOW });
          return { success: true, meta: { changes: 1 } };
        }
        if (/DELETE FROM friends/.test(sql)) {
          const [follower, followee] = record.values;
          const before = friends.length;
          for (let i = friends.length - 1; i >= 0; i--) {
            if (friends[i].follower_uuid === follower && friends[i].followee_uuid === followee) {
              friends.splice(i, 1);
            }
          }
          return { success: true, meta: { changes: before - friends.length } };
        }
        return { success: true, meta: { changes: 1 } };
      },
    };
    return statement;
  }

  return { db: { prepare }, accounts, userstats, friends, statements };
}

function statsBody(overrides = {}) {
  return {
    level: 7,
    total_xp: 1234,
    profile_icon: 'shop-scout-1',
    idpokefav: '25',
    pokefavshiny: true,
    avatar_zoom: true,
    sprite_front: false,
    sprite_x_pos: 2,
    sprite_y_pos: -2,
    daily_played: 12,
    daily_completed: 10,
    daily_perfects: 3,
    weekly_played: 4,
    weekly_completed: 4,
    weekly_perfects: 1,
    marathon_best_score: 88,
    marathon_best_streak: 42,
    challenges_completed: 6,
    dex_found: 151,
    ...overrides,
  };
}

function post(path, body, extraHeaders = {}) {
  return new Request(`https://pokefeet.test${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
    body: JSON.stringify(body),
  });
}

function get(path, extraHeaders = {}) {
  return new Request(`https://pokefeet.test${path}`, { headers: extraHeaders });
}

function remove(path) {
  return new Request(`https://pokefeet.test${path}`, { method: 'DELETE' });
}

test('a summary defaults its counters and refuses invalid values', () => {
  const minimal = normalizeStats({});
  assert.equal(minimal.level, 1);
  assert.equal(minimal.profile_icon, 'level-0');
  assert.equal(minimal.total_xp, 0);
  assert.equal(minimal.daily_played, 0);

  const full = normalizeStats(statsBody());
  assert.equal(full.dex_found, 151);
  assert.equal(full.marathon_best_streak, 42);
  assert.equal(full.idpokefav, '25');
  assert.equal(full.pokefavshiny, true);
  assert.equal(full.avatar_zoom, true);
  assert.equal(full.sprite_front, false);
  assert.equal(full.sprite_x_pos, 2);
  assert.equal(full.sprite_y_pos, -2);
  assert.equal(minimal.idpokefav, null);
  assert.equal(minimal.pokefavshiny, false);
  assert.equal(minimal.avatar_zoom, false);
  assert.equal(minimal.sprite_front, null);
  assert.equal(minimal.sprite_x_pos, null);
  assert.equal(minimal.sprite_y_pos, null);

  // `auto` (and an absent value) keeps the automatic layout of the game.
  assert.equal(normalizeStats({ sprite_front: 'auto' }).sprite_front, null);
  assert.equal(normalizeStats({ sprite_x_pos: 'auto' }).sprite_x_pos, null);
  assert.equal(normalizeStats({ sprite_y_pos: 'auto' }).sprite_y_pos, null);
  assert.equal(normalizeStats({ sprite_x_pos: '-1' }).sprite_x_pos, -1);
  assert.equal(normalizeStats({ avatar_zoom: 1 }).avatar_zoom, true);
  assert.equal(normalizeStats({ avatar_zoom: 'yes' }), null);
  assert.equal(normalizeStats({ sprite_front: 2 }), null);
  assert.equal(normalizeStats({ sprite_front: 'front' }), null);
  assert.equal(normalizeStats({ sprite_x_pos: 3 }), null);
  assert.equal(normalizeStats({ sprite_x_pos: -3 }), null);
  assert.equal(normalizeStats({ sprite_y_pos: -2.5 }), null);

  assert.equal(normalizeStats(null), null);
  assert.equal(normalizeStats([]), null);
  assert.equal(normalizeStats({ level: 0 }), null);
  assert.equal(normalizeStats({ level: 1.5 }), null);
  assert.equal(normalizeStats({ total_xp: -1 }), null);
  assert.equal(normalizeStats({ daily_played: 'much' }), null);
  assert.equal(normalizeStats({ profile_icon: 'not an icon' }), null);
  assert.equal(normalizeStats({ profile_icon: 12 }), null);
  assert.equal(normalizeStats({ idpokefav: 'not an index' }), null);
  assert.equal(normalizeStats({ idpokefav: 25 }), null);
  assert.equal(normalizeStats({ pokefavshiny: 'yes' }), null);
  assert.equal(normalizeStats({ idpokefav: '' }).idpokefav, null);
});

test('POST /profile creates the account and its single stats row', async () => {
  const { db, accounts, userstats, statements } = fakeDb();

  const result = await handleProfileRequest(
    post('/profile', { uuid: UUID, pseudo: 'Red', stats: statsBody() }),
    db,
    '/profile'
  );

  assert.equal(result.status, 201);
  assert.equal(result.body.pseudo, 'Red');
  assert.equal(result.body.level, 7);
  assert.equal(result.body.updated_at, NOW);
  assert.equal(accounts.get(UUID).pseudo, 'Red');
  assert.equal(userstats.size, 1);
  assert.equal(userstats.get(UUID).profile_icon, 'shop-scout-1');
  assert.equal(userstats.get(UUID).idpokefav, '25');
  assert.equal(userstats.get(UUID).pokefavshiny, 1);
  assert.equal(userstats.get(UUID).avatar_zoom, 1);
  assert.equal(userstats.get(UUID).sprite_front, 0);
  assert.equal(userstats.get(UUID).sprite_x_pos, 2);
  assert.equal(userstats.get(UUID).sprite_y_pos, -2);
  assert.equal(userstats.get(UUID).daily_perfects, 3);
  assert.ok(statements.some(({ sql }) => /ON CONFLICT\(uuid\)/.test(sql)));
});

test('a later publish updates the same row and may rename its own account', async () => {
  const { db, accounts, userstats } = fakeDb();

  await handleProfileRequest(
    post('/profile', { uuid: UUID, pseudo: 'Red', stats: statsBody() }),
    db,
    '/profile'
  );
  const result = await handleProfileRequest(
    post('/profile', { uuid: UUID, pseudo: 'Red Jr', stats: statsBody({ level: 9, total_xp: 2222 }) }),
    db,
    '/profile'
  );

  assert.equal(result.status, 201);
  assert.equal(accounts.get(UUID).pseudo, 'Red Jr');
  assert.equal(userstats.size, 1);
  assert.equal(userstats.get(UUID).level, 9);
  assert.equal(userstats.get(UUID).total_xp, 2222);
});

test('publishing under a pseudo owned by another account answers 409', async () => {
  const { db, accounts, userstats } = fakeDb({
    accounts: [{ uuid: FRIEND_UUID, pseudo: 'Misty' }],
    userstats: [{ uuid: FRIEND_UUID, level: 4 }],
  });

  const result = await handleProfileRequest(
    post('/profile', { uuid: UUID, pseudo: 'misty', stats: statsBody() }),
    db,
    '/profile'
  );

  assert.equal(result.status, 409);
  assert.equal(result.body.code, 'pseudo_taken');
  assert.equal(accounts.has(UUID), false);
  assert.equal(userstats.has(UUID), false);
});

test('a publish without a valid summary writes nothing', async () => {
  const { db, statements } = fakeDb();

  const result = await handleProfileRequest(
    post('/profile', { uuid: UUID, pseudo: 'Red', stats: { profile_icon: '!!!' } }),
    db,
    '/profile'
  );

  assert.equal(result.status, 400);
  assert.equal(result.body.code, 'invalid_stats');
  assert.equal(statements.length, 0);
});

test('GET /profile returns the summary, or exists: false before publication', async () => {
  const { db } = fakeDb({
    accounts: [{ uuid: UUID, pseudo: 'Red' }],
    userstats: [{ uuid: UUID, ...statsBody() }],
  });

  const found = await handleProfileRequest(get(`/profile?uuid=${UUID}`), db, '/profile');
  assert.equal(found.status, 200);
  assert.equal(found.body.exists, true);
  assert.equal(found.body.pseudo, 'Red');
  assert.equal(found.body.stats.level, 7);
  assert.equal(found.body.stats.dex_found, 151);
  assert.equal(found.body.stats.idpokefav, '25');
  assert.equal(found.body.stats.pokefavshiny, true);
  assert.equal(found.body.stats.avatar_zoom, true);
  assert.equal(found.body.stats.sprite_front, false);
  assert.equal(found.body.stats.sprite_x_pos, 2);
  assert.equal(found.body.stats.sprite_y_pos, -2);

  const unknown = await handleProfileRequest(get(`/profile?uuid=${SILENT_UUID}`), db, '/profile');
  assert.equal(unknown.status, 200);
  assert.equal(unknown.body.exists, false);
  assert.equal(unknown.body.pseudo, null);
  assert.equal(unknown.body.stats, null);
});

test('adding a friend requires a published profile on both sides', async () => {
  const { db, friends } = fakeDb({
    accounts: [
      { uuid: UUID, pseudo: 'Red' },
      { uuid: FRIEND_UUID, pseudo: 'Misty' },
      { uuid: SILENT_UUID, pseudo: 'Brock' },
    ],
    userstats: [{ uuid: FRIEND_UUID, level: 4 }],
  });

  const noOwnProfile = await handleFriendsRequest(
    post('/friends', { uuid: UUID, pseudo: 'Misty' }),
    db,
    '/friends'
  );
  assert.equal(noOwnProfile.status, 403);
  assert.equal(noOwnProfile.body.code, 'no_profile');

  const noTargetProfile = await handleFriendsRequest(
    post('/friends', { uuid: FRIEND_UUID, pseudo: 'Brock' }),
    db,
    '/friends'
  );
  assert.equal(noTargetProfile.status, 404);
  assert.equal(noTargetProfile.body.code, 'target_no_profile');
  assert.equal(friends.length, 0);
});

test('a player cannot add themselves', async () => {
  const { db, friends } = fakeDb({
    accounts: [{ uuid: UUID, pseudo: 'Red' }],
    userstats: [{ uuid: UUID }],
  });

  const result = await handleFriendsRequest(post('/friends', { uuid: UUID, pseudo: 'red' }), db, '/friends');

  assert.equal(result.status, 400);
  assert.equal(result.body.code, 'self_follow');
  assert.equal(friends.length, 0);
});

test('an unknown pseudo cannot be followed', async () => {
  const { db } = fakeDb({
    accounts: [{ uuid: UUID, pseudo: 'Red' }],
    userstats: [{ uuid: UUID }],
  });

  const result = await handleFriendsRequest(post('/friends', { uuid: UUID, pseudo: 'Nobody' }), db, '/friends');

  assert.equal(result.status, 404);
  assert.equal(result.body.code, 'unknown_pseudo');
});

test('a followed account is listed with its summary and never its save', async () => {
  const { db, friends } = fakeDb({
    accounts: [
      { uuid: UUID, pseudo: 'Red' },
      { uuid: FRIEND_UUID, pseudo: 'Misty' },
      { uuid: SILENT_UUID, pseudo: 'Brock' },
    ],
    userstats: [
      { uuid: UUID, level: 7 },
      { uuid: FRIEND_UUID, ...statsBody({ level: 4, total_xp: 500 }) },
      { uuid: SILENT_UUID, level: 2 },
    ],
  });

  const added = await handleFriendsRequest(
    post('/friends', { uuid: UUID, pseudo: 'Misty' }),
    db,
    '/friends'
  );
  assert.equal(added.status, 201);
  assert.equal(added.body.pseudo, 'Misty');
  assert.equal(friends.length, 1);

  const again = await handleFriendsRequest(post('/friends', { uuid: UUID, pseudo: 'misty' }), db, '/friends');
  assert.equal(again.status, 201);
  assert.equal(friends.length, 1, 'a duplicate follow is idempotent');

  const other = await handleFriendsRequest(post('/friends', { uuid: UUID, pseudo: 'Brock' }), db, '/friends');
  assert.equal(other.status, 201);

  const listed = await handleFriendsRequest(get(`/friends?uuid=${UUID}`), db, '/friends');
  assert.equal(listed.status, 200);
  assert.deepEqual(
    listed.body.friends.map((row) => row.pseudo),
    ['Brock', 'Misty'],
    'the list is sorted by pseudo'
  );
  const friend = listed.body.friends[1];
  assert.equal(friend.pseudo, 'Misty');
  assert.equal(friend.level, 4);
  assert.equal(friend.total_xp, 500);
  assert.equal(friend.dex_found, 151);
  assert.equal(friend.idpokefav, '25');
  assert.equal(friend.pokefavshiny, true);
  assert.equal(friend.avatar_zoom, true);
  assert.equal(friend.sprite_front, false);
  assert.equal(friend.sprite_x_pos, 2);
  assert.equal(friend.sprite_y_pos, -2);
  assert.equal(friend.updated_at, NOW);
  assert.equal('save' in friend, false);
  assert.equal('save_blob' in friend, false);
});

test('unfollowing removes the friend and is idempotent', async () => {
  const { db, friends } = fakeDb({
    accounts: [
      { uuid: UUID, pseudo: 'Red' },
      { uuid: FRIEND_UUID, pseudo: 'Misty' },
    ],
    userstats: [{ uuid: UUID }, { uuid: FRIEND_UUID }],
    friends: [{ follower_uuid: UUID, followee_uuid: FRIEND_UUID }],
  });

  const result = await handleFriendsRequest(remove(`/friends?uuid=${UUID}&pseudo=Misty`), db, '/friends');
  assert.equal(result.status, 200);
  assert.equal(result.body.removed, true);
  assert.equal(friends.length, 0);

  const again = await handleFriendsRequest(remove(`/friends?uuid=${UUID}&pseudo=Misty`), db, '/friends');
  assert.equal(again.status, 200);
  assert.equal(again.body.removed, false);

  const unknown = await handleFriendsRequest(remove(`/friends?uuid=${UUID}&pseudo=Nobody`), db, '/friends');
  assert.equal(unknown.status, 404);

  const listed = await handleFriendsRequest(get(`/friends?uuid=${UUID}`), db, '/friends');
  assert.equal(listed.body.friends.length, 0);
});

test('the community routes own /profile and /friends only', async () => {
  const { db } = fakeDb();

  assert.equal(await handleProfileRequest(get(`/profile?uuid=${UUID}`), db, '/saves'), null);
  assert.equal(await handleFriendsRequest(get(`/friends?uuid=${UUID}`), db, '/profile'), null);
  assert.equal((await handleProfileRequest(get('/profile/extra'), db, '/profile/extra')).status, 404);
  assert.equal(
    (await handleFriendsRequest(new Request('https://pokefeet.test/friends', { method: 'PUT' }), db, '/friends')).status,
    405
  );
  assert.equal((await handleProfileRequest(get('/profile'), db, '/profile')).status, 400);
  assert.equal((await handleFriendsRequest(get('/friends'), db, '/friends')).status, 400);
  assert.equal((await handleFriendsRequest(get('/friends?uuid=nope'), db, '/friends')).status, 400);
});

test('the X-Pokefeet-Env header routes every request to the test database', async () => {
  const production = fakeDb();
  const testing = fakeDb();
  const env = { DB: production.db, DB_TEST: testing.db };
  const header = { 'X-Pokefeet-Env': 'test' };

  const published = await worker.fetch(
    post('/profile', { uuid: UUID, pseudo: 'Red', stats: statsBody() }, header),
    env
  );
  assert.equal(published.status, 201);
  assert.equal(testing.userstats.size, 1, 'the summary lands in the test database');
  assert.equal(production.userstats.size, 0, 'the production database is untouched');

  const read = await worker.fetch(get(`/profile?uuid=${UUID}`, header), env);
  assert.equal((await read.json()).exists, true);

  const missing = await worker.fetch(
    get(`/profile?uuid=${UUID}`, header),
    { DB: production.db }
  );
  assert.equal(missing.status, 503);
  assert.equal((await missing.json()).code, 'no_test_db');
});

test('the worker exposes the new routes and DELETE in CORS', async () => {
  const { db } = fakeDb();
  const env = { DB: db };

  const preflight = await worker.fetch(
    new Request('https://pokefeet.test/friends', { method: 'OPTIONS' }),
    env
  );
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get('Access-Control-Allow-Methods'), /DELETE/);

  const published = await worker.fetch(
    post('/profile', { uuid: UUID, pseudo: 'Red', stats: statsBody() }),
    env
  );
  assert.equal(published.status, 201);

  const own = await worker.fetch(get(`/profile?uuid=${UUID}`), env);
  assert.equal((await own.json()).exists, true);

  const unknown = await worker.fetch(get('/nope'), env);
  assert.equal(unknown.status, 404);
});
