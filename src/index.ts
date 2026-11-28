import { handleSaveRequest } from './saveService.ts';
import { handleFriendsRequest, handleProfileRequest } from './communityService.ts';
import { handleMatchRequest } from './matchService.ts';
import { handleCustomMatchRequest, purgeExpiredMatches } from './customMatchService.ts';

export interface Env {
  DB: D1Database;
  /** Test database, chosen by the game with the `X-Pokefeet-Env: test` header. */
  DB_TEST?: D1Database;
}

/** Header the game sends when "Settings > Developer > use test database" is on. */
const TEST_DB_HEADER = 'X-Pokefeet-Env';

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Pokefeet-Env',
  'Cache-Control': 'no-store',
};

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...CORS_HEADERS,
    },
  });
}

export default {
  /**
   * Nettoyage quotidien : les matchs privés fermés depuis plus de 30 jours
   * sont supprimés avec leurs résultats (trigger de `wrangler.toml`).
   */
  async scheduled(
    _event: { cron: string; scheduledTime: number },
    env: Env,
    ctx: { waitUntil(promise: Promise<unknown>): void }
  ): Promise<void> {
    const cleanups = [purgeExpiredMatches(env.DB)];
    if (env.DB_TEST) cleanups.push(purgeExpiredMatches(env.DB_TEST));
    ctx.waitUntil(Promise.all(cleanups));
  },

  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    // The test database holds disposable data, so the switch needs no secret
    // on this side: only the binding has to exist.
    const wantsTestDb = request.headers.get(TEST_DB_HEADER) === 'test';
    if (wantsTestDb && !env.DB_TEST) {
      return jsonResponse(
        { code: 'no_test_db', error: "La base de données de test n'est pas configurée." },
        503
      );
    }
    const db = wantsTestDb ? env.DB_TEST! : env.DB;

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    try {
      // Each service answers null for a path it does not own.
      const saveResult = await handleSaveRequest(request, db, path);
      if (saveResult) {
        return jsonResponse(saveResult.body, saveResult.status);
      }

      const profileResult = await handleProfileRequest(request, db, path);
      if (profileResult) {
        return jsonResponse(profileResult.body, profileResult.status);
      }

      const friendsResult = await handleFriendsRequest(request, db, path);
      if (friendsResult) {
        return jsonResponse(friendsResult.body, friendsResult.status);
      }

      // Les matchs privés répondent avant le Weekly Match, qui possède tout
      // autre chemin sous `/matches`.
      const customMatchResult = await handleCustomMatchRequest(request, db, path);
      if (customMatchResult) {
        return jsonResponse(customMatchResult.body, customMatchResult.status);
      }

      const matchResult = await handleMatchRequest(request, db, path);
      if (matchResult) {
        return jsonResponse(matchResult.body, matchResult.status);
      }

      return jsonResponse({ error: 'Route introuvable.' }, 404);
    } catch (err) {
      console.error('Erreur Worker:', err);
      return jsonResponse({ error: 'Erreur interne du serveur.' }, 500);
    }
  },
};
