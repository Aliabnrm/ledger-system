import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { databaseCode, validPaymentKey } from './payment.js';

type Authorization = { id: string; sourceAccountId: string; destinationAccountId: string; amountCents: string };
const uuid = { type: 'string', format: 'uuid' };
const fields = {
  id: { type: 'string', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' },
  sourceAccountId: uuid, destinationAccountId: uuid,
  amountCents: { type: 'string', pattern: '^[1-9][0-9]{0,18}$' },
};

export function installHolds(app: FastifyInstance, pool: Pool,
  authenticate: (request: FastifyRequest, reply: FastifyReply) => Promise<void>) {
  const auth = { onRequest: authenticate };
  const limited = { ...auth, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } };
  app.get('/holds', auth, async request =>
    (await pool.query('SELECT ledger.list_holds($1) AS holds',[request.actorId])).rows[0].holds);
  app.post<{ Body: Authorization }>('/holds', {
    ...limited, schema: { body: { type: 'object', additionalProperties: false, properties: fields, required: Object.keys(fields) } },
  }, async (request, reply) => {
    const { id, sourceAccountId, destinationAccountId, amountCents } = request.body;
    if (BigInt(amountCents) > 9223372036854775807n) return reply.code(400).send({ error: 'invalid_amount' });
    try {
      const { rows: [row] } = await pool.query('SELECT ledger.authorize_hold($1,$2,$3,$4,$5) AS hold',
        [request.actorId,id,sourceAccountId,destinationAccountId,amountCents]);
      if (!row.hold) return reply.code(409).send({ error: 'idempotency_conflict' });
      if (row.hold.state === 'declined') return reply.code(422).send({ error: 'insufficient_funds' });
      return reply.code(201).send(row.hold);
    } catch (error) {
      switch (databaseCode(error)) {
        case 'P1013': return reply.code(422).send({ error: 'invalid_hold_accounts' });
        case 'P1015': return reply.code(409).send({ error: 'hold_limit' });
        default: throw error;
      }
    }
  });
  for (const action of ['capture','cancel']) {
    app.post<{ Params: { id: string } }>('/holds/:id/' + action, {
      ...limited, schema: {
        params: { type: 'object', properties: { id: uuid }, required: ['id'] },
        body: { type: 'object', properties: {}, additionalProperties: false },
      },
    }, async (request, reply) => {
      const key = request.headers['idempotency-key'];
      if (action === 'capture' && !validPaymentKey(key)) {
        return reply.code(400).send({ error: 'invalid_idempotency_key' });
      }
      const { rows: [row] } = await pool.query('SELECT ledger.finish_hold($1,$2,$3,$4) AS hold',
        [request.actorId,request.params.id,action,key ?? null]);
      if (!row.hold || row.hold.state === 'expired') return reply.code(409).send({ error: 'hold_unavailable' });
      if (row.hold.error) return reply.code(422).send(row.hold);
      return row.hold;
    });
  }
}
