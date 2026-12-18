import { afterEach, expect, test, vi } from 'vitest';
import { emailDelivery } from '../src/mail.js';

afterEach(() => vi.unstubAllGlobals());

test('mail fails closed without configuration and handles provider rejection without exposing secrets', async () => {
  expect(emailDelivery({})).toBeUndefined();
  const fetchMail = vi.fn().mockResolvedValueOnce(new Response(null, { status: 200 }))
    .mockResolvedValueOnce(new Response('private provider details', { status: 403 }));
  vi.stubGlobal('fetch', fetchMail);
  const deliver = emailDelivery({ RESEND_API_KEY: 'test', MAIL_FROM: 'test@example.org' })!;
  await deliver('recipient@example.org', 'register', 'example-code');
  expect(JSON.parse(fetchMail.mock.calls[0][1].body)).toMatchObject({
    to: ['recipient@example.org'], text: expect.stringContaining('example-code'),
  });
  await expect(deliver('recipient@example.org', 'reset', 'example-code')).rejects.toThrow(/^Mail rejected$/);
});
