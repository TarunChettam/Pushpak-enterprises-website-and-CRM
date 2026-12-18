// Shared setup for the CRM Edge Functions: one Postgres pool per instance and
// the functions/index.js runtime bundled into crm-runtime.js.
import pg from 'npm:pg@8';
import { createCrmRuntime, HTTP_STATUS } from './crm-runtime.js';

const pool = new pg.Pool({ connectionString: Deno.env.get('SUPABASE_DB_URL'), max: 3 });
export const rt = createCrmRuntime({ pool });
export { HTTP_STATUS };

export const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
}

// The gateway has already verified the JWT signature (verify_jwt = true);
// this only reads its claims.
export function claims(req: Request): Record<string, any> {
  const h = req.headers.get('Authorization') || '';
  const t = h.startsWith('Bearer ') ? h.slice(7) : '';
  const part = t.split('.')[1];
  if (!part) return {};
  try {
    return JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/')));
  } catch {
    return {};
  }
}

export const isService = (req: Request) => claims(req).role === 'service_role';
