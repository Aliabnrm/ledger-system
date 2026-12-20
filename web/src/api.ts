export class ApiError extends Error {
  constructor(public status: number, public code: string, public data?: unknown) {
    super(code.replaceAll('_', ' '));
  }
}
export async function request<T>(token: string | null, path: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers);
  if (token) headers.set('Authorization', 'Bearer ' + token);
  if (options.body) headers.set('Content-Type', 'application/json');
  const response = await fetch(path, { ...options, headers, signal: options.signal ?? AbortSignal.timeout(15000) });
  const data = response.status === 204 ? null : await response.json();
  if (!response.ok) throw new ApiError(response.status, data?.error ?? data?.rejectionCode ?? 'request_failed', data);
  return data as T;
}

export function message(error: unknown) {
  if (error instanceof ApiError) {
    const text: Record<string, string> = {
      recipient_unavailable: 'No active account found. Check the username or account ID.',
      cannot_save_recipient: 'Check the recipient and the limit of 100 saved accounts.',
      request_unavailable: 'This request is unavailable. Check its status before trying again.',
      report_unavailable: 'Document unavailable. Check the account, month or file expiry.',
      document_limit: 'You have reached the 100-file request limit. Try again after older jobs expire.',
      hold_unavailable: 'This hold is no longer available. Check its current status.',
      invalid_hold_accounts: 'Choose an active source and an active wallet belonging to another customer.',
      hold_limit: 'This account already has 100 active holds.',
      schedule_in_past: 'Choose a future date and time.',
      invalid_schedule_accounts: 'Choose two different active accounts. The source must be yours.',
      schedule_limit: 'You can have up to 100 active or paused schedules.',
      schedule_changed: 'The schedule changed or the date has passed. Check its current state.',
      rate_limited: 'Too many attempts. Wait a minute and try again.',
      invalid_code: 'That code is invalid or expired. Request a new code.',
      username_taken: 'That username is taken. Try another with the same code.',
      email_unavailable: 'Email delivery is currently unavailable.',
      invalid_credentials: 'Check your sign-in details. After five failed attempts, wait ten minutes.',
      case_changed: 'This case is unavailable or already reviewed. Refresh the queue.',
      rapid_transfers: 'Too many large transfers in one minute. Wait a minute before making a new payment.',
      insufficient_funds: 'This account has insufficient funds.',
      account_suspended: 'An account is suspended. The request was rejected.',
      forbidden: 'Your account does not have permission for this action.',
      refund_exists: 'A refund already exists. A full reversal would return too much.',
      refund_exceeds_remaining: 'This exceeds the remaining refundable amount. Refresh the original payment.',
      daily_limit_exceeded: 'Daily transfer limit reached. It resets at 00:00 UTC.',
      already_reversed: 'This transfer already has a posted reversal.',
      invalid_original: 'Only a posted transfer can be reversed.',
      unauthorized: 'Your session expired. Sign in again.',
      invalid_request: 'Check the fields and try again.',
    };
    return text[error.code] ?? error.message;
  }
  return 'The connection failed. Check your connection and try again.';
}
