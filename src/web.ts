import type { FastifyInstance } from 'fastify';
import staticFiles from '@fastify/static';
import { fileURLToPath } from 'node:url';

export async function installWeb(app: FastifyInstance) {
  await app.register(staticFiles, {
    root: fileURLToPath(new URL('../web/dist/', import.meta.url)),
    prefix: '/ui/',
    setHeaders(response) {
      response.header('Content-Security-Policy',
        "default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
      response.header('X-Content-Type-Options', 'nosniff');
      response.header('Referrer-Policy', 'no-referrer');
    },
  });
  app.get('/', (_, reply) => reply.redirect('/ui/'));
}
