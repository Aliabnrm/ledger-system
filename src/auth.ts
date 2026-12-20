import type { Enrollment } from './mail.js';
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { Pool } from 'pg';

export type DemoUser = { token: string; id: string };

export function passwordHash(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 },
      (error, key) => error ? reject(error) : resolve(key));
  });
}

export function digest(token: string) {
  return createHash('sha256').update(token).digest();
}

export function bearer(request: FastifyRequest) {
  return /^Bearer ([^\s]+)$/i.exec(request.headers.authorization ?? '')?.[1];
}

export function installAuth(app: FastifyInstance, pool: Pool, demoUsers: DemoUser[]) {
  const identities = new Map(demoUsers.map(user => [user.token, user.id]));
  app.decorateRequest('actorId', '');
  app.addHook('onRequest', async (_, reply) => { reply.header('Cache-Control', 'no-store'); });

  app.delete('/sessions/current', async (request, reply) => {
    const token = bearer(request);
    if (!token) return reply.code(401).send({ error: 'unauthorized' });
    const { rows: [result] } = await pool.query('SELECT ledger.end_session($1) AS revoked', [digest(token)]);
    if (!result.revoked) return reply.code(401).send({ error: 'unauthorized' });
    return reply.code(204).send();
  });

  async function authenticate(request: FastifyRequest, reply: FastifyReply) {
    const token = bearer(request);
    if (!token) return reply.code(401).send({ error: 'unauthorized' });
    const actor = identities.get(token) ??
      (await pool.query('SELECT ledger.session_user($1) AS id', [digest(token)])).rows[0].id;
    if (!actor) return reply.code(401).send({ error: 'unauthorized' });
    request.actorId = actor;
  }
  app.get('/sessions/current', { onRequest: authenticate }, async request => {
    const { rows: [row] } = await pool.query('SELECT ledger.user_profile($1) AS user', [request.actorId]);
    return row.user;
  });
  return authenticate;
}

export function installLogin(app: FastifyInstance, pool: Pool, options: Enrollment) {
  const dummySalt = randomBytes(16);
  app.post<{ Body: { username: string; password: string; code?: string } }>('/sessions', {
    config: { rateLimit: { max: 15, timeWindow: '1 minute' } },
    schema: { body: {
      type: 'object', required: ['username', 'password'], additionalProperties: false,
      properties: {
        code: { type: 'string', pattern: '^[A-Za-z0-9_-]{32}$' },
        username: { type: 'string', pattern: '^[a-z0-9_]{1,64}$' },
        password: { type: 'string', minLength: 1, maxLength: 256 },
      },
    } },
  }, async (request, reply) => {
    const { username, password } = request.body;
    const { rows: [user] } = await pool.query('SELECT * FROM ledger.lookup_login($1)', [username]);
    const candidate = await passwordHash(password, user?.salt ?? dummySalt);
    if (!user) return reply.code(401).send({ error: 'invalid_credentials' });
    const token = randomBytes(32).toString('base64url');
    const code = randomBytes(24).toString('base64url');
    const { rows: [{ result }] } = await pool.query('SELECT ledger.sign_in($1,$2,$3,$4,$5,$6) AS result',
      [user.user_id, user.salt, timingSafeEqual(candidate, user.password_hash), digest(token),
        request.body.code ? digest(request.body.code) : null, digest(code)]);
    if (!result) return reply.code(401).send({ error: 'invalid_credentials' });
    if (result.address) {
      if (!options.deliver) return reply.code(503).send({ error: 'email_unavailable' });
      try { await options.deliver(result.address, 'login', code); }
      catch { return reply.code(503).send({ error: 'email_unavailable' }); }
      return reply.code(202).send({ delivery: options.sandbox ? 'local' : 'email' });
    }
    return reply.code(201).send({ token, expiresAt: result.expiry });
  });
}
