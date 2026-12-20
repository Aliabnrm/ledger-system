export type User = { id: string; role: 'customer' | 'admin'; username: string; email?: string; displayName?: string; verifiedAt?: string };
export type Account = { id: string; status: 'active' | 'suspended'; balanceCents: string; heldCents: string; availableCents: string; currency: string; ownerName: string };
export type Operation = {
  id: string; type: 'deposit' | 'transfer' | 'reversal'; status: 'posted' | 'rejected';
  amountCents: string | null; currency: string; createdAt: string;
  sourceAccountId: string | null; destinationAccountId: string | null;
  rejectionCode: string | null; originalId: string | null; reversalId: string | null;
};
export type Detail = Operation & {
  journalId: string | null; reason?: string; actorId?: string;
  entries: { side: string; amountCents: string; accountId: string | null; kind: string }[];
};
export type Recipient = { username: string | null; accountId: string };
export type Intent = { hold?: Hold; recipient?: Recipient; key: string; path: string; body: Record<string, string>; description: string };

export type Hold = {
  id: string; amountCents: string; direction: 'incoming' | 'outgoing';
  state: 'authorized' | 'captured' | 'expired' | 'cancelled' | 'declined';
  source: Recipient; destination: Recipient; createdAt: string; expiresAt: string; operationId: string | null;
};
