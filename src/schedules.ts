import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { databaseCode } from './payment.js';

type Plan = {
  id: string; sourceAccountId: string; destinationAccountId: string; amountCents: string;
  firstAt: string; frequency: 'once' | 'daily' | 'weekly' | 'monthly';
};
const uuid = { type: 'string', format: 'uuid' };
const fields = {
  id: { type: 'string', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' },
  sourceAccountId: uuid, destinationAccountId: uuid,
  amountCents: { type: 'string', pattern: '^[1-9][0-9]{0,18}$' },
  firstAt: { type: 'string', format: 'date-time', pattern: '^20[0-9]{2}-.+T[0-9]{2}:[0-9]{2}:[0-5][0-9](\\.[0-9]{1,3})?Z$' },
  frequency: { type: 'string', enum: ['once','daily','weekly','monthly'] },
};

export function installSchedules(app: FastifyInstance, pool: Pool,
  authenticate: (request: FastifyRequest, reply: FastifyReply) => Promise<void>) {
  const auth = { onRequest: authenticate };
  app.get('/schedules', auth, async request =>
    (await pool.query('SELECT ledger.list_schedules($1) AS plans', [request.actorId])).rows[0].plans);
  app.post<{ Body: Plan }>('/schedules', {
    ...auth, config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    schema: { body: { type: 'object', additionalProperties: false, properties: fields, required: Object.keys(fields) } },
  }, async (request, reply) => {
    const p = request.body;
    if (BigInt(p.amountCents) > 9223372036854775807n) return reply.code(400).send({ error: 'invalid_amount' });
    try {
      const result = await pool.query('SELECT ledger.create_schedule($1,$2,$3,$4,$5,$6,$7) AS plan',
        [request.actorId,p.id,p.sourceAccountId,p.destinationAccountId,p.amountCents,p.firstAt,p.frequency]);
      const plan = result.rows[0].plan;
      return plan ? reply.code(201).send(plan) : reply.code(409).send({ error: 'idempotency_conflict' });
    } catch (error) {
      switch (databaseCode(error)) {
        case 'P1012': return reply.code(422).send({ error: 'schedule_in_past' });
        case 'P1013': return reply.code(422).send({ error: 'invalid_schedule_accounts' });
        case 'P1014': return reply.code(409).send({ error: 'schedule_limit' });
        default: throw error;
      }
    }
  });
  app.patch<{ Params: { id: string }; Body: { action: string; version: number } }>('/schedules/:id', {
    ...auth, schema: {
      params: { type: 'object', properties: { id: uuid }, required: ['id'] },
      body: { type: 'object', required: ['action','version'], additionalProperties: false, properties: {
        action: { type: 'string', enum: ['pause','resume','cancel'] },
        version: { type: 'integer', minimum: 1, maximum: 2147483647 },
      } },
    },
  }, async (request, reply) => {
    const result = await pool.query('SELECT ledger.control_schedule($1,$2,$3,$4) AS plan',
      [request.actorId,request.params.id,request.body.action,request.body.version]);
    return result.rows[0].plan ?? reply.code(409).send({ error: 'schedule_changed' });
  });
}

export async function processSchedule(pool: Pool) {
  return (await pool.query('SELECT ledger.run_schedule() AS result')).rows[0].result;
}
