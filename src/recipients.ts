import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { Pool } from 'pg';

const uuid = { type: 'string', format: 'uuid' };
const object = (properties: Record<string, object>) => ({
  type: 'object', additionalProperties: false, required: Object.keys(properties), properties,
});
const params = object({ id: uuid });
type Target = { Params: { id: string } };
type NewRequest = { id: string; accountId: string; amountCents: string };
export type RequestPayment = { kind: 'request'; requestId: string; sourceAccountId: string };

export function installRecipients(app: FastifyInstance, pool: Pool,
  authenticate: (request: FastifyRequest, reply: FastifyReply) => Promise<void>,
  pay: (request: FastifyRequest, reply: FastifyReply, payment: RequestPayment) => Promise<unknown>) {
  const auth = { onRequest: authenticate };
  const limited = { ...auth, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } };
  app.post<{ Body: { username?: string; accountId?: string } }>('/recipients/resolve', {
    ...limited, schema: { body: { oneOf: [
      object({ username: { type: 'string', pattern: '^[a-z0-9_]{1,64}$' } }), object({ accountId: uuid }),
    ] } },
  }, async (request, reply) => {
    const { username, accountId } = request.body;
    const result = await pool.query('SELECT ledger.resolve_recipient($1,$2,$3) AS card',
      [request.actorId, username ?? null, accountId ?? null]);
    return result.rows[0].card ?? reply.code(404).send({ error: 'recipient_unavailable' });
  });
  app.get('/recipients', auth, async request => {
    const result = await pool.query('SELECT ledger.recipient_list($1) AS recipients', [request.actorId]);
    return result.rows[0].recipients;
  });
  app.post<{ Body: { accountId: string } }>('/recipients', {
    ...limited, schema: { body: object({ accountId: uuid }) },
  }, async (request, reply) => {
    const result = await pool.query('SELECT ledger.change_recipient($1,$2,true) AS saved',
      [request.actorId, request.body.accountId]);
    return result.rows[0].saved ? reply.code(204).send() : reply.code(409).send({ error: 'cannot_save_recipient' });
  });
  app.delete<Target>('/recipients/:id', { ...auth, schema: { params } }, async (request, reply) => {
    await pool.query('SELECT ledger.change_recipient($1,$2,false)', [request.actorId, request.params.id]);
    return reply.code(204).send();
  });

  app.post<{ Body: NewRequest }>('/payment-requests', {
    ...limited, schema: { body: object({
      id: { type: 'string', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' },
      accountId: uuid, amountCents: { type: 'string', pattern: '^[1-9][0-9]{0,18}$' },
    }) },
  }, async (request, reply) => {
    const { id, accountId, amountCents } = request.body;
    if (BigInt(amountCents) > 9223372036854775807n) return reply.code(400).send({ error: 'invalid_amount' });
    const result = await pool.query('SELECT ledger.create_request($1,$2,$3,$4) AS card',
      [request.actorId, id, accountId, amountCents]);
    const card = result.rows[0].card;
    return card ? reply.code(201).send(card) : reply.code(409).send({ error: 'request_unavailable' });
  });
  app.get('/payment-requests', auth, async request => {
    const result = await pool.query('SELECT ledger.read_requests($1,NULL) AS cards', [request.actorId]);
    return result.rows[0].cards;
  });
  app.get<Target>('/payment-requests/:id', { ...limited, schema: { params } }, async (request, reply) => {
    const result = await pool.query('SELECT ledger.read_requests($1,$2) AS card', [request.actorId, request.params.id]);
    return result.rows[0].card ?? reply.code(404).send({ error: 'request_unavailable' });
  });
  app.delete<Target>('/payment-requests/:id', { ...auth, schema: { params } }, async (request, reply) => {
    const result = await pool.query('SELECT ledger.cancel_request($1,$2) AS cancelled',
      [request.actorId, request.params.id]);
    return result.rows[0].cancelled ? reply.code(204).send() : reply.code(409).send({ error: 'request_unavailable' });
  });
  app.post<Target & { Body: { sourceAccountId: string } }>('/payment-requests/:id/pay', {
    ...auth, schema: { params, body: object({ sourceAccountId: uuid }) },
  }, (request, reply) => pay(request, reply, {
    kind: 'request', requestId: request.params.id, sourceAccountId: request.body.sourceAccountId,
  }));
}
