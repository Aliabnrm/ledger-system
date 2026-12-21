// Run in a disposable Compose project. Replays the same transfer after a restart.
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
const {alice,bob} = JSON.parse(await readFile('/state/.demo-web.json','utf8'));
const base = 'http://127.0.0.1:3000';
const headers = {'content-type':'application/json'};
async function post(path,body,extra={}) {
  const res=await fetch(base+path,{method:'POST',headers:{...headers,...extra},body:JSON.stringify(body)});
  assert.ok(res.ok,path+' returned '+res.status);
  return res.json();
}
assert.ok((await fetch(base+'/ui/')).ok);
const session=await post('/sessions',{username:alice.username,password:alice.password});
headers.authorization='Bearer '+session.token;
try {
  const transfer=()=>post('/transfers',{sourceAccountId:alice.accountId,destinationAccountId:bob.accountId,
    amountCents:'3000',currency:'USD'},{'idempotency-key':'compose-smoke-v1'});
  const first=await transfer();
  assert.deepEqual(await transfer(),first);
  const account=await (await fetch(base+'/accounts/'+alice.accountId,{headers})).json();
  assert.equal(account.balanceCents,'7000');
  const job=await post('/documents',{accountId:alice.accountId,month:new Date().toISOString().slice(0,7)});
  for(let i=0;i<40;i++){
    await delay(500);
    const file=await fetch(base+'/documents/'+job.id+'/pdf',{headers});
    if (file.ok) {
      assert.equal(Buffer.from(await file.arrayBuffer()).subarray(0,5).toString(),'%PDF-');
      console.log('OK: login, transfer, retry, balance and worker PDF');
      break;
    }
    if(i===39) throw new Error('PDF timeout');
  }
} finally {
  await fetch(base+'/sessions/current',{method:'DELETE',headers:{authorization:headers.authorization}});
}
