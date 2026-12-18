import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { Pool } from 'pg';
import { digest, passwordHash } from './auth.js';
import { databaseCode } from './payment.js';
import type { Enrollment } from './mail.js';

function fields(properties: Record<string, object>) {
  return { body: { type: 'object', additionalProperties: false, required: Object.keys(properties), properties } };
}

type Confirmation = { code: string; username?: string; password: string };
export function installIdentity(app: FastifyInstance, pool: Pool, options: Enrollment,
  authenticate: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>) {
  for (const purpose of ['register', 'reset'] as const) {
    const register = purpose === 'register';
    const path = register ? '/registrations' : '/password-resets';
    app.post<{ Body: { email: string } }>(path, {
      config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
      schema: fields({ email: { type: 'string', format: 'email', maxLength: 254 } }),
    }, async (request, reply) => {
      if (!options.deliver) return reply.code(503).send({ error: 'email_unavailable' });
      const email = request.body.email.toLowerCase();
      const code = randomBytes(24).toString('base64url');
      const result = await pool.query('SELECT ledger.issue_code($1,$2,$3) AS eligible', [email, purpose, digest(code)]);
      // Do not wait for an external mail server only on eligible addresses.
      if (result.rows[0].eligible) {
        void options.deliver(email, purpose, code).catch(() => request.log.error('Identity mail delivery failed'));
      }
      return reply.code(202).send({ delivery: options.sandbox ? 'local' : 'email' });
    });

    app.post<{ Body: Confirmation }>(path + '/confirm', {
      config: { rateLimit: { max: 12, timeWindow: '1 minute' } },
      schema: fields({
        code: { type: 'string', pattern: '^[A-Za-z0-9_-]{32}$' },
        password: { type: 'string', minLength: 15, maxLength: 256, pattern: '\\S' },
        ...(register ? { username: { type: 'string', pattern: '^[a-z0-9_]{3,32}$' } } : {}),
      }),
    }, async (request, reply) => {
      const { code, username, password } = request.body;
      const salt = randomBytes(16);
      const hash = await passwordHash(password, salt);
      try {
        const result = register
          ? await pool.query('SELECT ledger.register_customer($1,$2,$3,$4,$5) AS wallet',
            [digest(code), username, salt, hash, !!options.sandbox])
          : await pool.query('SELECT ledger.reset_password($1,$2,$3) AS changed', [digest(code), salt, hash]);
        const { wallet, changed } = result.rows[0];
        if (!wallet && !changed) return reply.code(400).send({ error: 'invalid_code' });
        return wallet ? reply.code(201).send({ accountId: wallet }) : reply.code(204).send();
      } catch (error) {
        if (databaseCode(error) === '23505') return reply.code(409).send({ error: 'username_taken' });
        throw error;
      }
    });
  }
  app.patch<{ Body: { displayName: string } }>('/profile', {
    onRequest: authenticate,
    schema: fields({ displayName: { type: 'string', maxLength: 60, pattern: '\\S' } }),
  }, async request => {
    const result = await pool.query('SELECT ledger.rename_profile($1,$2) AS profile',
      [request.actorId, request.body.displayName.trim()]);
    return result.rows[0].profile;
  });
}
