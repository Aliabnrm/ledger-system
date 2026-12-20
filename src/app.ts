import { installSecurity } from './security.js';
import { installHolds } from './holds.js';
import { installSchedules } from './schedules.js';
import { installReporting } from './reporting.js';
import { installRecipients, type RequestPayment } from './recipients.js';
import rateLimit from '@fastify/rate-limit';
import { installIdentity } from './identity.js';
import type { Enrollment } from './mail.js';
import Fastify, { type FastifyRequest, type FastifyReply } from 'fastify';
import { installAuth, installLogin, type DemoUser } from './auth.js';
import type { Pool } from 'pg';
import { databaseCode, paymentStatus, postPayment as executePayment, validPaymentKey } from './payment.js';


type PaymentBody = { sourceAccountId?: string; destinationAccountId: string; amountCents: string; currency: 'USD' };
type AccountRow = { id: string; status: string; currency: string; balance_cents: string; held_cents: string; available_cents: string; owner_name?: string };

declare module 'fastify' {
  interface FastifyRequest {
    actorId: string;
  }
}

export function buildApp(pool: Pool, users: DemoUser[] = [], logger = true, enrollment: Enrollment = {}) {
  const app = Fastify({
    logger: logger && { serializers: { req: (req: FastifyRequest) => ({
      method: req.method, path: req.url.split('?')[0].replace(/^(\/payment-requests\/)[^/]+/, '$1:id'),
    }) } },
    bodyLimit: 10240,
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false } },
  });
  const authenticate = installAuth(app, pool, users);
  app.addHook('onRequest', async (request, reply) => {
    reply.header('X-Request-Id', request.id);
  });

  const uuidSchema = { type: 'string', format: 'uuid' };

  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    if (databaseCode(error) === '42501') return reply.code(403).send({ error: 'forbidden' });
    if (error.statusCode === 429) return reply.code(429).send({ error: 'rate_limited' });
    if (error.statusCode && error.statusCode < 500) {
      return reply.code(error.statusCode).send({ error: 'invalid_request' });
    }
    request.log.error({ requestId: request.id }, 'Request failed');
    return reply.code(503).send({ error: 'service_unavailable' });
  });

  function accountResponse(row: AccountRow) {
    return { id: row.id, status: row.status, currency: row.currency, balanceCents: row.balance_cents,
      heldCents: row.held_cents, availableCents: row.available_cents };
  }

  app.get('/dashboard', {
    onRequest: authenticate,
    schema: { querystring: { type: 'object', additionalProperties: false, properties: {} } },
  }, async (request, reply) => {
    const { rows: [row] } = await pool.query('SELECT ledger.customer_dashboard($1) AS dashboard', [request.actorId]);
    if (!row.dashboard) return reply.code(403).send({ error: 'forbidden' });
    return row.dashboard;
  });

  app.get('/accounts', { onRequest: authenticate }, async request => {
    const result = await pool.query<AccountRow>('SELECT * FROM ledger.account_funds($1,NULL)', [request.actorId]);
    return { accounts: result.rows.map(row => ({ ...accountResponse(row), ownerName: row.owner_name })) };
  });

  app.post('/accounts', {
    onRequest: authenticate,
    schema: { body: { type: 'object', additionalProperties: false } },
  }, async (request, reply) => {
    try {
      const { rows: [account] } = await pool.query<{ id: string }>(
        'SELECT ledger.open_account($1) AS id', [request.actorId],
      );
      return reply.code(201).header('Location', `/accounts/${account.id}`).send(account);
    } catch (error) {
      if (error instanceof Error && error.message === 'forbidden') return reply.code(403).send({ error: 'forbidden' });
      request.log.error(error);
      return reply.code(503).send({ error: 'account_creation_result_unknown' });
    }
  });

  app.get<{ Params: { id: string } }>('/accounts/:id', {
    onRequest: authenticate,
    schema: {
      params: { type: 'object', required: ['id'], properties: { id: uuidSchema } },
    },
  }, async (request, reply) => {
    try {
      const { rows: [account] } = await pool.query<AccountRow>(
        'SELECT * FROM ledger.account_funds($1,$2)', [request.actorId, request.params.id],
      );
      if (!account) return reply.code(404).send({ error: 'account_not_found' });
      return reply.send(accountResponse(account));
    } catch (error) {
      request.log.error(error);
      return reply.code(503).send({ error: 'database_unavailable' });
    }
  });

  app.patch<{ Params: { id: string }; Body: { status: 'active' | 'suspended'; reason: string } }>(
    '/accounts/:id/status', {
      onRequest: authenticate,
      schema: {
        params: { type: 'object', required: ['id'], properties: { id: uuidSchema } },
        body: {
          type: 'object', additionalProperties: false, required: ['status', 'reason'],
          properties: {
            status: { type: 'string', enum: ['active', 'suspended'] },
            reason: { type: 'string', pattern: '\\S' },
          },
        },
      },
    }, async (request, reply) => {
      const { id } = request.params;
      const { status, reason } = request.body;
      try {
        await pool.query('SELECT ledger.set_account_status($1,$2,$3,$4)',
          [request.actorId, id, status, reason.trim()]);
        return { id, status };
      } catch (error) {
        if (error instanceof Error && error.message === 'forbidden') {
          return reply.code(403).send({ error: 'forbidden' });
        }
        if (error instanceof Error && error.message === 'account_not_found') {
          return reply.code(404).send({ error: 'account_not_found' });
        }
        throw error;
      }
    },
  );

  app.get('/admin/reconciliation', { onRequest: authenticate }, async (request, reply) => {
    try {
      const { rows: [row] } = await pool.query('SELECT ledger.reconciliation_report($1) AS report', [request.actorId]);
      request.log.info({ mismatchCount: row.report.mismatchCount }, 'Balance reconciliation');
      return row.report;
    } catch (error) {
      if (databaseCode(error) === '42501') return reply.code(403).send({ error: 'forbidden' });
      throw error;
    }
  });

  app.get<{ Querystring: { accountId?: string; operationId?: string; limit?: string } }>(
    '/admin/audit', {
      onRequest: authenticate,
      schema: { querystring: { type: 'object', additionalProperties: false, properties: {
        accountId: uuidSchema, operationId: uuidSchema, limit: { type: 'string', pattern: '^([1-9][0-9]?|100)$' },
      } } },
    }, async (request, reply) => {
      const { accountId, operationId, limit = '50' } = request.query;
      try {
        const { rows: [row] } = await pool.query('SELECT ledger.audit_report($1,$2,$3,$4) AS events',
          [request.actorId, accountId ?? null, operationId ?? null, limit]);
        return { events: row.events };
      } catch (error) {
        if (databaseCode(error) === '42501') return reply.code(403).send({ error: 'forbidden' });
        throw error;
      }
    },
  );

  const idParams = { type: 'object', required: ['id'], properties: { id: uuidSchema } };
  app.get<{ Params: { id: string } }>('/operations/:id/receipt', {
    onRequest: authenticate, schema: { params: idParams },
  }, async (request, reply) => {
    const { rows: [row] } = await pool.query('SELECT ledger.read_receipt($1,$2) AS receipt',
      [request.actorId, request.params.id]);
    return row.receipt ?? reply.code(404).send({ error: 'receipt_not_found' });
  });

  app.get('/admin/receipts/failed', { onRequest: authenticate }, async request => {
    const { rows: [row] } = await pool.query('SELECT ledger.failed_receipts($1) AS events', [request.actorId]);
    return row;
  });

  app.post<{ Params: { id: string } }>('/admin/receipts/:id/retry', {
    onRequest: authenticate, schema: { params: idParams },
  }, async (request, reply) => {
    const { rows: [row] } = await pool.query('SELECT ledger.retry_receipt($1,$2) AS queued',
      [request.actorId, request.params.id]);
    if (!row.queued) return reply.code(404).send({ error: 'failed_event_not_found' });
    return reply.code(202).send(row);
  });

  const cents = { type: 'string', pattern: '^(0|[1-9][0-9]{0,18})$' };
  app.get<{ Params: { id: string }; Querystring: Record<string, string> }>('/accounts/:id/operations', {
    onRequest: authenticate,
    schema: {
      params: idParams,
      querystring: {
        type: 'object', additionalProperties: false,
        properties: {
          from: { type: 'string', format: 'date-time' }, to: { type: 'string', format: 'date-time' },
          status: { type: 'string', enum: ['posted', 'rejected'] },
          type: { type: 'string', enum: ['deposit', 'transfer', 'reversal', 'refund'] },
          minCents: cents, maxCents: cents, cursor: uuidSchema,
          limit: { type: 'string', pattern: '^([1-9][0-9]?|100)$' },
        },
      },
    },
  }, async (request, reply) => {
    const { minCents = '0', maxCents = '9223372036854775807' } = request.query;
    if (BigInt(minCents) > BigInt(maxCents) || BigInt(maxCents) > 9223372036854775807n) {
      return reply.code(400).send({ error: 'invalid_amount_range' });
    }
    try {
      const { rows: [row] } = await pool.query('SELECT ledger.account_history($1,$2,$3) AS page',
        [request.actorId, request.params.id, request.query]);
      return row.page ?? reply.code(404).send({ error: 'account_not_found' });
    } catch (error) {
      if (error instanceof Error && 'code' in error && ['22023', '22007', '22008'].includes(String(error.code))) {
        return reply.code(400).send({ error: 'invalid_filter' });
      }
      throw error;
    }
  });

  app.get<{ Params: { id: string } }>('/operations/:id', {
    onRequest: authenticate, schema: { params: idParams },
  }, async (request, reply) => {
    const { rows: [row] } = await pool.query('SELECT ledger.operation_detail($1,$2) AS detail',
      [request.actorId, request.params.id]);
    return row.detail ?? reply.code(404).send({ error: 'operation_not_found' });
  });

  app.post<{ Params: { id: string }; Body: { reason: string } }>('/transfers/:id/reversals', {
    onRequest: authenticate,
    schema: {
      params: idParams,
      body: {
        type: 'object', additionalProperties: false, required: ['reason'],
        properties: { reason: { type: 'string', pattern: '\\S' } },
      },
    },
  }, (request, reply) => postPayment(request, reply, {
    kind: 'reversal', originalId: request.params.id, reason: request.body.reason.trim(),
  }));

  const paymentFields = {
    destinationAccountId: uuidSchema,
    amountCents: { type: 'string', pattern: '^[1-9][0-9]{0,18}$' },
    currency: { type: 'string', const: 'USD' },
  };
  app.post<{ Params: { id: string }; Body: { amountCents: string; reason: string } }>('/transfers/:id/refunds', {
    onRequest: authenticate,
    schema: {
      params: idParams,
      body: {
        type: 'object', additionalProperties: false, required: ['amountCents', 'reason'],
        properties: { amountCents: paymentFields.amountCents, reason: { type: 'string', pattern: '\\S', maxLength: 500 } },
      },
    },
  }, (request, reply) => postPayment(request, reply, {
    kind: 'refund', originalId: request.params.id, amountCents: request.body.amountCents, reason: request.body.reason.trim(),
  }));

  for (const kind of ['transfer', 'deposit'] as const) {
    const properties = kind === 'transfer' ? { ...paymentFields, sourceAccountId: uuidSchema } : paymentFields;
    app.post<{ Body: PaymentBody }>(`/${kind}s`, {
      onRequest: authenticate,
      schema: {
        body: { type: 'object', additionalProperties: false, required: Object.keys(properties), properties },
      },
    }, (request, reply) => postPayment(request, reply, { ...request.body, kind }));
  }

  async function postPayment(
    request: FastifyRequest, reply: FastifyReply,
    payment: RequestPayment | (PaymentBody & { kind: 'deposit' | 'transfer' })
      | { kind: 'refund'; originalId: string; reason: string; amountCents: string } | { kind: 'reversal'; originalId: string; reason: string },
  ) {
    const { kind } = payment;
    const key = request.headers['idempotency-key'];
    if (!validPaymentKey(key)) {
      return reply.code(400).send({ error: 'invalid_idempotency_key' });
    }
    if (kind !== 'reversal' && kind !== 'request' && BigInt(payment.amountCents) > 9223372036854775807n) {
      return reply.code(400).send({ error: 'invalid_amount' });
    }
    const started = performance.now();
    let retries = 0;
    const result = await executePayment(pool,
      kind === 'request' ? [request.actorId, key, payment.requestId, payment.sourceAccountId] :
      kind === 'reversal' || kind === 'refund'
        ? [request.actorId, key, kind, null, null, kind === 'refund' ? payment.amountCents : null, payment.originalId, payment.reason, 'USD']
        : [request.actorId, key, kind, payment.sourceAccountId ?? null, payment.destinationAccountId,
          payment.amountCents, null, null, payment.currency],
      code => { retries++; request.log.warn({ kind, code, retries }, 'Retrying aborted payment'); }, kind === 'request' ? 'pay_request' : 'post_operation');

    if (result.error === 'request_unavailable') return reply.code(409).send({ error: result.error });
    if (result.error === 'forbidden') return reply.code(403).send({ error: result.error });
    if (result.error === 'idempotency_conflict') return reply.code(409).send({ error: result.error });
    if (result.error === 'database_unavailable') return reply.code(503).send({ error: result.error });
    if (result.error === 'payment_result_unknown') {
      request.log.warn({ kind, code: result.code, retries }, 'Payment result uncertain');
      return reply.code(503).send({ error: `${kind}_result_unknown`, message: 'Retry the same request with the same idempotency key.' });
    }
    const { id, outcome, rejection_code: rejectionCode } = result.payment;
    request.log.info({ kind, operationId: id, outcome, rejectionCode, retries, durationMs: performance.now() - started },
      'Payment completed');
    return reply.code(paymentStatus(result.payment)).send({ id, outcome, rejectionCode });
  }
  app.register(async scope => {
    await scope.register(rateLimit, { global: false });
    installLogin(scope, pool, enrollment);
    installSecurity(scope, pool, enrollment, authenticate);
    installSchedules(scope, pool, authenticate);
    installHolds(scope, pool, authenticate);
    installReporting(scope, pool, authenticate);
    installRecipients(scope, pool, authenticate, postPayment);
    installIdentity(scope, pool, enrollment, authenticate);
  });
  return app;
}
