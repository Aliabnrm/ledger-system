import { writeFile } from 'node:fs/promises';

export type Delivery = (email: string, purpose: 'register' | 'reset' | 'login' | 'security', code: string) => Promise<void>;
export type Enrollment = { deliver?: Delivery; sandbox?: boolean };

export function emailDelivery(env: NodeJS.ProcessEnv): Delivery | undefined {
  if (env.DEMO_MODE === 'true') {
    return async (email, purpose, code) => {
      await writeFile('.local-mail.txt', [email, purpose, code, 'Expires in 15 minutes.'].join('\n') + '\n', { mode: 0o600 });
    };
  }
  const { RESEND_API_KEY, MAIL_FROM } = env;
  if (!RESEND_API_KEY || !MAIL_FROM) return undefined;
  return async (email, purpose, code) => {
    const subject = purpose === 'login' ? 'Confirm your Ledger sign-in'
      : purpose === 'security' ? 'Confirm a change to Ledger sign-in protection'
      : purpose === 'register' ? 'Verify your Ledger email' : 'Reset your Ledger password';
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST', signal: AbortSignal.timeout(8000),
      headers: { Authorization: 'Bearer ' + RESEND_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: MAIL_FROM, to: [email], subject,
        text: subject + '\n\n' + code + '\n\nExpires in 15 minutes. Never share this code. Ignore this email if you did not request it.' }),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error('Mail rejected');
  };
}
