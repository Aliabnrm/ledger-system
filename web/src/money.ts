export function cents(input: string) {
  const match = /^(0|[1-9][0-9]*)(?:\.([0-9]{1,2}))?$/.exec(input.trim());
  if (!match) throw new Error('Enter dollars with up to two decimal places.');
  const value = BigInt(match[1]) * 100n + BigInt((match[2] ?? '').padEnd(2, '0'));
  if (value < 1n || value > 9223372036854775807n) throw new Error('Enter a positive amount within the account limit.');
  return value.toString();
}
export function money(input: string | bigint | null) {
  if (input === null) return '—';
  const value = BigInt(input);
  const absolute = value < 0n ? -value : value;
  return `${value < 0n ? '-' : ''}$${(absolute / 100n).toLocaleString('en-US')}.${(absolute % 100n).toString().padStart(2, '0')}`;
}
export const shortId = (id: string | null) => id ? id.slice(0, 8) + '…' + id.slice(-4) : 'Platform cash';
export const date = (value: string) => new Date(value).toLocaleString(undefined, {
  month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit',
});
