import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { Pool } from 'pg';
import { databaseCode } from './payment.js';

export function installReporting(app: FastifyInstance, pool: Pool,
  authenticate: (request: FastifyRequest, reply: FastifyReply) => Promise<void>) {
  const auth = { onRequest: authenticate };
  const uuid = { type: 'string', format: 'uuid' };
  app.get('/notifications', auth, async request =>
    (await pool.query('SELECT ledger.inbox($1) AS inbox', [request.actorId])).rows[0].inbox);
  app.post<{ Body: { operationId?: string } }>('/notifications/read', {
    ...auth, schema: { body: { type: 'object', additionalProperties: false, properties: { operationId: uuid } } },
  }, async (request, reply) => {
    await pool.query('SELECT ledger.mark_notifications($1,$2)', [request.actorId, request.body.operationId ?? null]);
    return reply.code(204).send();
  });
  app.get('/documents', auth, async request =>
    (await pool.query('SELECT ledger.list_documents($1) AS jobs', [request.actorId])).rows[0].jobs);
  app.post<{ Body: { operationId?: string; accountId?: string; month?: string } }>('/documents', {
    ...auth, config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    schema: { body: { oneOf: [
      { type: 'object', additionalProperties: false, required: ['operationId'], properties: { operationId: uuid } },
      { type: 'object', additionalProperties: false, required: ['accountId','month'], properties: {
        accountId: uuid, month: { type: 'string', pattern: '^20[0-9]{2}-(0[1-9]|1[0-2])$' },
      } },
    ] } },
  }, async (request, reply) => {
    const { operationId, accountId, month } = request.body;
    try {
      const { rows: [job] } = await pool.query('SELECT ledger.queue_document($1,$2,$3,$4) AS id',
        [request.actorId, accountId ?? null, month ?? null, operationId ?? null]);
      if (!job.id) return reply.code(404).send({ error: 'report_unavailable' });
      return reply.code(202).send(job);
    } catch (e) {
      if (databaseCode(e) === 'P1011') return reply.code(429).send({ error: 'document_limit' });
      throw e;
    }
  });
  app.get<{ Params: { id: string; format: 'pdf'|'csv' } }>('/documents/:id/:format', {
    ...auth, schema: { params: { type: 'object', required: ['id','format'], properties: {
      id: uuid, format: { type: 'string', enum: ['pdf','csv'] },
    } } },
  }, async (request, reply) => {
    const { id, format } = request.params;
    const { rows: [row] } = await pool.query('SELECT ledger.download_document($1,$2,$3) AS content',
      [request.actorId, id, format]);
    if (!row.content) return reply.code(404).send({ error: 'report_unavailable' });
    return reply.header('Content-Disposition', `attachment; filename="ledger-${id}.${format}"`)
      .header('X-Content-Type-Options','nosniff')
      .type(format === 'pdf' ? 'application/pdf' : 'text/csv; charset=utf-8').send(row.content);
  });
}
