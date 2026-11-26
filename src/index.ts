import { handleSaveRequest } from './saveService.ts';
import { handleFriendsRequest, handleProfileRequest } from './communityService.ts';

export interface Env {
  DB: D1Database;
}

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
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
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    try {
      // Each service answers null for a path it does not own.
      const saveResult = await handleSaveRequest(request, env.DB, path);
      if (saveResult) {
        return jsonResponse(saveResult.body, saveResult.status);
      }

      const profileResult = await handleProfileRequest(request, env.DB, path);
      if (profileResult) {
        return jsonResponse(profileResult.body, profileResult.status);
      }

      const friendsResult = await handleFriendsRequest(request, env.DB, path);
      if (friendsResult) {
        return jsonResponse(friendsResult.body, friendsResult.status);
      }

      return jsonResponse({ error: 'Route introuvable.' }, 404);
    } catch (err) {
      console.error('Erreur Worker:', err);
      return jsonResponse({ error: 'Erreur interne du serveur.' }, 500);
    }
  },
};
