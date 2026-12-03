// Herd bank client, shared by the browser worker, the CPU worker and the GPU
// bridge (fetch + TextEncoder, so it runs in Node 18+ and every browser).
// A pool without a bank (older coordinator) answers 404; callers treat any
// failure as "no walks to take" and carry on with fresh ones.

import { packKangaroos, unpackKangaroos } from './rck.js';

async function post(server, path, body, type = 'application/json') {
  const res = await fetch(server + path, { method: 'POST', headers: { 'Content-Type': type }, body });
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    const e = new Error(`${path} -> ${res.status} ${j.error || ''}`.trim());
    e.status = res.status;
    throw e;
  }
  return res;
}

// -> packed records (Uint8Array), at most `tame` tame and `wild` wild walks
export async function bankTakeRaw(server, creds, herd, tame, wild) {
  const res = await post(server, '/api/bank/take',
    JSON.stringify({ workerId: creds.workerId, token: creds.token, herd, tame, wild }));
  return new Uint8Array(await res.arrayBuffer());
}

// -> [{ d, type, flag }]
export async function bankTake(server, creds, herd, tame, wild) {
  return unpackKangaroos(await bankTakeRaw(server, creds, herd, tame, wild));
}

// Body for /api/bank/sync: one JSON line, then the packed walks.
// list: [{ d, type, flag }], or records already packed (Uint8Array).
export function syncBody(creds, herd, list, release) {
  const head = new TextEncoder().encode(JSON.stringify({ workerId: creds.workerId, token: creds.token, herd, release: !!release }) + '\n');
  const recs = list instanceof Uint8Array ? list : packKangaroos(list);
  const body = new Uint8Array(head.length + recs.length);
  body.set(head, 0);
  body.set(recs, head.length);
  return body;
}

// Replace the bank's copy of this herd with `list` (walks or packed records); release: hand it back.
export async function bankSync(server, creds, herd, list, release = false) {
  const res = await post(server, '/api/bank/sync', syncBody(creds, herd, list, release), 'application/octet-stream');
  return res.json();
}

// -> { name: walks the bank holds for this worker under that name }
export async function bankCheck(server, creds, herds) {
  const res = await post(server, '/api/bank/check', JSON.stringify({ workerId: creds.workerId, token: creds.token, herds }));
  return (await res.json()).held || {};
}
