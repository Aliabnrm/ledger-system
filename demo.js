// A visual model of a single request. The real transaction runs in PostgreSQL.
const element = id => document.getElementById(id);
const storageKey = 'ledger.retry.v1';
function load() {
  try {
    const state = JSON.parse(sessionStorage.getItem(storageKey));
    if (state && /^[a-f0-9]{8}$/.test(state.key) && [0,1,2].includes(state.attempts)) return state;
  } catch { /* Storage may be disabled in a private tab. */ }
  return fresh();
}
function fresh() {
  return { key: crypto.randomUUID().slice(0,8), attempts: 0 };
}
let state = load();
const steps = [
  ['Send $30', 'Send $30 from Alice to Bob. We’ll drop the response right after the payment posts.', 'Ready'],
  ['Retry original request', 'Confirmation lost. Check the journal, then retry with the same key. You can even reload first.', 'Posted'],
  ['Start over', 'The same key returned the original result. Alice was charged once and Bob received $30.', 'Balanced']
];
function render() {
  const { key, attempts } = state;
  const [label, hint, badge] = steps[attempts];
  const posted = attempts > 0;
  element('alice').textContent = posted ? '$70.00' : '$100.00';
  element('bob').textContent = posted ? '$30.00' : '$0.00';
  element('action').textContent = label;
  element('step').textContent = 'STEP 0' + (attempts+1) + ' / 03';
  element('hint').textContent = hint;
  element('key').textContent = 'pay-' + key;
  element('attempts').textContent = attempts;
  element('posted').textContent = Number(posted);
  element('entries').hidden = !posted;
  element('empty').hidden = posted;
  element('badge').textContent = badge;
  try { sessionStorage.setItem(storageKey, JSON.stringify(state)); }
  catch { element('hint').textContent += ' Storage disabled. Stay on this page.'; }
}
element('reset').onclick = () => { state = fresh(); render(); };
element('action').onclick = () => {
  if (state.attempts === 2) state = fresh();
  else state.attempts++;
  render();
};
render();
