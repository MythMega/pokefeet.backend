/**
 * Online saves - regression tests of `POST /saves` and `GET /saves`.
 *
 * The rules these tests keep out: the pseudo is unique across accounts, a push
 * may rename its own account but never take another one's name, only the last 5
 * uploads are kept, and a read never needs anything but the UUID.
 *
 * No test framework was added: `node --test` ships with Node and the Worker has
 * no dependency (see `package.json`). The sources are imported as they are
 * written, thanks to the type stripping of Node, and the database is an
 * in-memory stand-in that applies the same statements, so the assertions are
 * about the behaviour of the routes - not about D1 itself (the real database is
 * checked by hand through `wrangler dev`, see `doc/deploiement.md`).
 *
 * Run with `npm test`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../src/index.ts';
import {
  MAX_SAVE_BYTES,
  PSEUDO_MAX_LENGTH,
  PSEUDO_MIN_LETTERS,
  SAVES_KEPT_PER_ACCOUNT,
  checkPseudo,
  handleSaveRequest,
  normalizePseudo,
  normalizeUuid,
} from '../src/saveService.ts';

const UUID = '6f9619ff-8b86-4111-b42d-00cf4fc964ff';
const OTHER_UUID = 'a3c1f9e2-0b7d-4c2a-9f10-5d6e7a8b9c0d';
const THIRD_UUID = 'f1e2d3c4-b5a6-4978-8a9b-0c1d2e3f4a5b';
const NOW = '2026-11-26 12:00:00';
const SAVE = 'POKEFEET_SAVE v3\nExported: 2026-11-26T12:00:00.000Z\n---DATA---\n{}\n---HASH---\nabc12345\n';

/**
 * In-memory stand-in of D1: applies the statements of the service on two
 * tables and records every prepared statement.
 *
 * @param {{accounts?: Array<{uuid: string, pseudo: string}>, saves?: Array<{uuid: string, save_blob: string}>}} [seed]
 *   Rows present before the test.
 * @returns {{db: object, accounts: Map<string, object>, saves: object[], statements: object[]}} The fake.
 */
function fakeDb(seed = {}) {
  const accounts = new Map(
    (seed.accounts || []).map((account) => [
      account.uuid,
      { uuid: account.uuid, pseudo: account.pseudo, created_at: NOW, updated_at: NOW },
    ])
  );
  const saves = (seed.saves || []).map((save, index) => ({
    id: index + 1,
    uuid: save.uuid,
    save_blob: save.save_blob,
    byte_size: save.save_blob.length,
    created_at: NOW,
  }));
  let nextSaveId = saves.length + 1;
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
        if (/FROM saves WHERE uuid = \?/.test(sql)) {
          const row = saves
            .filter((save) => save.uuid === record.values[0])
            .sort((a, b) => b.id - a.id)[0];
          if (!row) return null;
          if (/SELECT created_at/.test(sql)) return { created_at: row.created_at };
          return { id: row.id, save_blob: row.save_blob, created_at: row.created_at };
        }
        return null;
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
        if (/INSERT INTO saves/.test(sql)) {
          const [uuid, saveBlob, byteSize] = record.values;
          saves.push({
            id: nextSaveId++,
            uuid,
            save_blob: saveBlob,
            byte_size: byteSize,
            created_at: NOW,
          });
          return { success: true, meta: { changes: 1 } };
        }
        if (/DELETE FROM saves/.test(sql)) {
          const uuid = record.values[0];
          const newest = saves
            .filter((save) => save.uuid === uuid)
            .sort((a, b) => b.id - a.id)
            .slice(0, SAVES_KEPT_PER_ACCOUNT)
            .map((save) => save.id);
          const keep = new Set(newest);
          const before = saves.length;
          for (let i = saves.length - 1; i >= 0; i--) {
            if (saves[i].uuid === uuid && !keep.has(saves[i].id)) saves.splice(i, 1);
          }
          return { success: true, meta: { changes: before - saves.length } };
        }
        return { success: true, meta: { changes: 1 } };
      },
    };
    return statement;
  }

  return { db: { prepare }, accounts, saves, statements };
}

/**
 * Builds a POST /saves request.
 *
 * @param {object} body - JSON body.
 * @returns {Request} The request.
 */
function pushRequest(body) {
  return new Request('https://pokefeet.test/saves', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/**
 * Builds a GET /saves request.
 *
 * @param {string} query - Query string without `?`.
 * @returns {Request} The request.
 */
function pullRequest(query) {
  return new Request(`https://pokefeet.test/saves?${query}`);
}

test('a UUID must be a v4 UUID and is normalized to lowercase', () => {
  assert.equal(normalizeUuid(` ${UUID.toUpperCase()} `), UUID);
  assert.equal(normalizeUuid('6f9619ff-8b86-1111-b42d-00cf4fc964ff'), null);
  assert.equal(normalizeUuid('not-a-uuid'), null);
  assert.equal(normalizeUuid(42), null);
  assert.equal(normalizeUuid(undefined), null);
});

test('a pseudo is trimmed, bounded and has no control character', () => {
  assert.equal(normalizePseudo('  Red  '), 'Red');
  assert.equal(normalizePseudo('   '), null);
  assert.equal(normalizePseudo(12), null);
  assert.equal(normalizePseudo('a'.repeat(PSEUDO_MAX_LENGTH)), 'a'.repeat(PSEUDO_MAX_LENGTH));
  assert.equal(normalizePseudo('a'.repeat(PSEUDO_MAX_LENGTH + 1)), null);
  assert.equal(normalizePseudo('Ash\nMisty'), null);
});

test('the first push creates the account and stores the save', async () => {
  const { db, accounts, saves, statements } = fakeDb();

  const result = await handleSaveRequest(pushRequest({ uuid: UUID, pseudo: 'Red', save: SAVE }), db, '/saves');

  assert.equal(result.status, 201);
  assert.equal(result.body.pseudo, 'Red');
  assert.equal(result.body.kept, SAVES_KEPT_PER_ACCOUNT);
  assert.equal(result.body.saved_at, NOW);
  assert.equal(accounts.get(UUID).pseudo, 'Red');
  assert.equal(saves.length, 1);
  assert.equal(saves[0].save_blob, SAVE.trim());
  assert.ok(statements.some(({ sql }) => /INSERT INTO saves/.test(sql)));
  assert.ok(statements.some(({ sql }) => /DELETE FROM saves/.test(sql)));
});

test('a push may rename its own account', async () => {
  const { db, accounts } = fakeDb({ accounts: [{ uuid: UUID, pseudo: 'Red' }] });

  const result = await handleSaveRequest(pushRequest({ uuid: UUID, pseudo: 'Misty', save: SAVE }), db, '/saves');

  assert.equal(result.status, 201);
  assert.equal(accounts.get(UUID).pseudo, 'Misty');
  assert.equal(result.body.pseudo, 'Misty');
});

test('a pure case change of its own pseudo is accepted', async () => {
  const { db, accounts } = fakeDb({ accounts: [{ uuid: UUID, pseudo: 'Red' }] });

  const result = await handleSaveRequest(pushRequest({ uuid: UUID, pseudo: 'red', save: SAVE }), db, '/saves');

  assert.equal(result.status, 201);
  assert.equal(accounts.get(UUID).pseudo, 'red');
});

test("a push cannot take the pseudo of another account, whatever its case", async () => {
  const { db, accounts, saves } = fakeDb({ accounts: [{ uuid: OTHER_UUID, pseudo: 'Red' }] });

  const result = await handleSaveRequest(pushRequest({ uuid: UUID, pseudo: 'red', save: SAVE }), db, '/saves');

  assert.equal(result.status, 409);
  assert.equal(result.body.code, 'pseudo_taken');
  assert.equal(accounts.has(UUID), false);
  assert.equal(saves.length, 0);
});

test('the five newest uploads are kept', async () => {
  const { db, saves } = fakeDb();

  for (let i = 0; i < SAVES_KEPT_PER_ACCOUNT + 2; i++) {
    const result = await handleSaveRequest(
      pushRequest({ uuid: UUID, pseudo: 'Red', save: SAVE + `#${i}` }),
      db,
      '/saves'
    );
    assert.equal(result.status, 201);
  }

  assert.equal(saves.length, SAVES_KEPT_PER_ACCOUNT);
  // The oldest uploads are the ones that were dropped.
  assert.equal(saves[0].save_blob, SAVE + '#2');
});

test('a read returns the newest save and the pseudo', async () => {
  const { db } = fakeDb({
    accounts: [{ uuid: UUID, pseudo: 'Red' }],
    saves: [
      { uuid: UUID, save_blob: SAVE + '#old' },
      { uuid: UUID, save_blob: SAVE + '#new' },
    ],
  });

  const result = await handleSaveRequest(pullRequest(`uuid=${UUID}`), db, '/saves');

  assert.equal(result.status, 200);
  assert.equal(result.body.exists, true);
  assert.equal(result.body.pseudo, 'Red');
  assert.equal(result.body.save, SAVE + '#new');
});

test('an account that never pushed answers exists: false', async () => {
  const { db } = fakeDb();

  const result = await handleSaveRequest(pullRequest(`uuid=${UUID}`), db, '/saves');

  assert.equal(result.status, 200);
  assert.equal(result.body.exists, false);
  assert.equal(result.body.save, null);
  assert.equal(result.body.pseudo, null);
});

test('a read requires a valid UUID', async () => {
  const { db, statements } = fakeDb();

  const missing = await handleSaveRequest(pullRequest(''), db, '/saves');
  const invalid = await handleSaveRequest(pullRequest('uuid=nope'), db, '/saves');

  assert.equal(missing.status, 400);
  assert.equal(invalid.status, 400);
  assert.equal(statements.length, 0);
});

test('a push without a valid pseudo writes nothing', async () => {
  const { db, statements } = fakeDb();

  const result = await handleSaveRequest(pushRequest({ uuid: UUID, pseudo: '   ', save: SAVE }), db, '/saves');

  assert.equal(result.status, 400);
  assert.equal(statements.length, 0);
});

test('a save over 1 MB is refused before any write', async () => {
  const { db, statements } = fakeDb();

  const result = await handleSaveRequest(
    pushRequest({ uuid: UUID, pseudo: 'Red', save: 'a'.repeat(MAX_SAVE_BYTES + 1) }),
    db,
    '/saves'
  );

  assert.equal(result.status, 413);
  assert.equal(statements.length, 0);
});

test('an invalid JSON body answers 400', async () => {
  const { db } = fakeDb();
  const request = new Request('https://pokefeet.test/saves', { method: 'POST', body: '{' });

  const result = await handleSaveRequest(request, db, '/saves');

  assert.equal(result.status, 400);
});

test('the save routes own /saves only', async () => {
  const { db } = fakeDb();

  assert.equal(await handleSaveRequest(pullRequest(`uuid=${UUID}`), db, '/cards'), null);
  assert.equal((await handleSaveRequest(pullRequest(`uuid=${UUID}`), db, '/saves/other')).status, 404);
  assert.equal(
    (await handleSaveRequest(new Request('https://pokefeet.test/saves', { method: 'PUT' }), db, '/saves')).status,
    405
  );
});

test('the worker answers CORS preflight and unknown routes', async () => {
  const { db } = fakeDb();
  const env = { DB: db };

  const preflight = await worker.fetch(
    new Request('https://pokefeet.test/saves', { method: 'OPTIONS' }),
    env
  );
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), '*');

  const unknown = await worker.fetch(new Request('https://pokefeet.test/nope'), env);
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.json()).error, 'Route introuvable.');
});

test('the third UUID can use a free pseudo', async () => {
  const { db, accounts } = fakeDb({ accounts: [{ uuid: OTHER_UUID, pseudo: 'Red' }] });

  const result = await handleSaveRequest(
    pushRequest({ uuid: THIRD_UUID, pseudo: 'Brock', save: SAVE }),
    db,
    '/saves'
  );

  assert.equal(result.status, 201);
  assert.equal(accounts.get(THIRD_UUID).pseudo, 'Brock');
});

test('a reserved pseudo is refused without creating the account', async () => {
  const { db, accounts } = fakeDb();

  const result = await handleSaveRequest(
    pushRequest({ uuid: UUID, pseudo: "Myth'", save: SAVE }),
    db,
    '/saves'
  );

  assert.equal(result.status, 400);
  assert.deepEqual(result.body, {
    code: 'pseudo_forbidden',
    error: "Ce pseudo n'est pas autorisé.",
  });
  assert.equal(accounts.size, 0);
});

test('reserved pseudos ignore case, accents, spaces and symbols', async () => {
  const { db } = fakeDb();

  for (const pseudo of ['ADMIN', 'Pokéfeet', 'moderateur', 'Sacha', 'M O D', 'Mýth']) {
    const result = await handleSaveRequest(
      pushRequest({ uuid: UUID, pseudo, save: SAVE }),
      db,
      '/saves'
    );
    assert.equal(result.status, 400, pseudo);
    assert.equal(result.body.code, 'pseudo_forbidden', pseudo);
  }
});

test('a pseudo needs three letters or digits, symbols excluded', async () => {
  const { db } = fakeDb();

  for (const pseudo of ['ab', 'a-b', '  a  !  ', '..x', '1-2']) {
    const result = await handleSaveRequest(
      pushRequest({ uuid: UUID, pseudo, save: SAVE }),
      db,
      '/saves'
    );
    assert.equal(result.status, 400, pseudo);
    assert.equal(result.body.code, 'pseudo_too_short', pseudo);
  }

  assert.equal(normalizePseudo('a-b'), 'a-b');
  assert.equal(PSEUDO_MIN_LETTERS, 3);
});

test('a pseudo close to a reserved one stays allowed', async () => {
  for (const pseudo of ['Mythique', 'Ashley', 'Modeste', 'Administrateur']) {
    assert.equal(checkPseudo(pseudo), null, pseudo);
  }
});
