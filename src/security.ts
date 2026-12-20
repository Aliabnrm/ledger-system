import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { digest, bearer } from './auth.js';
import type { Enrollment } from './mail.js';

const id = { type: 'string', format: 'uuid' };
const params = { type: 'object', required: ['id'], properties: { id } };
const reason = { type: 'string', pattern: '\\S', maxLength: 500 };
const body = (properties: Record<string, object>, required = Object.keys(properties)) =>
  ({ type: 'object', properties, required, additionalProperties: false });

export function installSecurity(app: FastifyInstance, pool: Pool, options: Enrollment,
  authenticate: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>) {
  const auth = { onRequest: authenticate };
  const limited = { ...auth, config: { rateLimit: { max: 10, timeWindow: '1 minute' } } };
  const session = (request: FastifyRequest) => digest(bearer(request)!);
  app.get('/security', auth, async (request, reply) => {
    const { rows: [row] } = await pool.query('SELECT ledger.security_overview($1) AS overview', [session(request)]);
    return row.overview ?? reply.code(401).send({ error: 'unauthorized' });
  });
  app.post<{ Body: { sessionId?: string } }>('/security/revoke', {
    ...limited, schema: { body: body({ sessionId: id }, []) },
  }, async (request, reply) => {
    const { rows: [row] } = await pool.query('SELECT ledger.revoke_sessions($1,$2) AS count',
      [session(request), request.body.sessionId ?? null]);
    return row.count === null ? reply.code(401).send({ error: 'unauthorized' }) : row;
  });
  app.post<{ Body: { code?: string } }>('/security/email-check', {
    ...limited, schema: { body: body({ code: { type: 'string', pattern: '^[A-Za-z0-9_-]{32}$' } }, []) },
  }, async (request, reply) => {
    const supplied = request.body.code;
    if (!options.deliver) return reply.code(503).send({ error: 'email_unavailable' });
    const code = supplied ?? randomBytes(24).toString('base64url');
    const { rows: [row] } = await pool.query('SELECT ledger.email_check_change($1,$2,$3) AS result',
      [session(request), digest(code), !!supplied]);
    if (!row.result) return reply.code(400).send({ error: 'invalid_code' });
    if (supplied) return { enabled: row.result === 'true' };
    try { await options.deliver(row.result, 'security', code); }
    catch { return reply.code(503).send({ error: 'email_unavailable' }); }
    return reply.code(202).send({ delivery: options.sandbox ? 'local' : 'email' });
  });

  app.post<{ Params: { id: string }; Body: { reason: string } }>('/transfers/:id/report', {
    ...limited, schema: { params, body: body({ reason }) },
  }, async (request, reply) => {
    const { rows: [row] } = await pool.query('SELECT ledger.report_transfer($1,$2,$3) AS id',
      [request.actorId, request.params.id, request.body.reason.trim()]);
    return row.id ? row : reply.code(404).send({ error: 'transfer_unavailable' });
  });
  app.get<{ Querystring: { state?: string } }>('/admin/risk', {
    ...auth, schema: { querystring: body({ state: { type: 'string', enum: ['open','reviewed'] } }, []) },
  }, async request => (await pool.query('SELECT ledger.risk_queue($1,$2) AS cases',
    [request.actorId, request.query.state === 'reviewed'])).rows[0].cases);
  app.post<{ Params: { id: string }; Body: { decision: string; reason: string } }>('/admin/risk/:id/review', {
    ...auth, schema: { params, body: body({ reason, decision: { type: 'string', enum: ['close','suspend'] } }) },
  }, async (request, reply) => {
    const { rows: [row] } = await pool.query('SELECT ledger.review_case($1,$2,$3,$4) AS reviewed',
      [request.actorId, request.params.id, request.body.decision, request.body.reason.trim()]);
    return row.reviewed ? row : reply.code(409).send({ error: 'case_changed' });
  });
}
