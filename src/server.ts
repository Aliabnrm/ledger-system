import pg from 'pg';
import { buildApp } from './app.js';
import type { DemoUser } from './auth.js';

const { Pool } = pg;
if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL');
let users: DemoUser[] = [];
if (process.env.DEMO_MODE === 'true' && process.env.DEMO_USERS_BASE64) {
  users = JSON.parse(Buffer.from(process.env.DEMO_USERS_BASE64, 'base64').toString('utf8'));
  if (!Array.isArray(users) || users.some(user => !user.token || !user.id)) {
    throw new Error('Invalid demo identities');
  }
}
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const app = buildApp(pool, users);
app.addHook('onClose', async () => pool.end());
await app.listen({ host: '127.0.0.1', port: Number(process.env.PORT ?? 3000) });
