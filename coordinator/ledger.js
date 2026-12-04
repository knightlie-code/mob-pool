// Signed statements about the point log (coordinator/store.js), so a contributor can prove
// what the pool told them. Ed25519; the public key is published at /api/ledger.
//
//   head     "the first <bytes> bytes of dps.log (<lines> points) have SHA-256 <sha256>"
//   receipt  the same, plus "and <dps> of those points, <work> jumps, are credited to <worker>"
//
// Both name the puzzle and the blinded target, so a statement from one pool cannot be passed
// off as one from another. tools/audit.js checks them against the published log.

import crypto from 'crypto';

export function headMessage(h) {
  return ['kangaroo-pool head v1', h.puzzle, h.target, h.bytes, h.lines, h.sha256, h.at].join('|');
}

export function receiptMessage(r) {
  return ['kangaroo-pool receipt v1', r.puzzle, r.target, r.bytes, r.lines, r.sha256, r.at,
    r.worker, r.dps, r.work].join('|');
}

export function newSigningKey() {
  return crypto.generateKeyPairSync('ed25519').privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
}

export function signer(pkcs8Base64) {
  const key = crypto.createPrivateKey({ key: Buffer.from(pkcs8Base64, 'base64'), format: 'der', type: 'pkcs8' });
  const publicKey = crypto.createPublicKey(key).export({ format: 'jwk' }).x;   // base64url, 32 bytes
  return { publicKey, sign: (msg) => crypto.sign(null, Buffer.from(msg), key).toString('base64') };
}

export function verify(msg, sig, publicKey) {
  try {
    const key = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: publicKey }, format: 'jwk' });
    return crypto.verify(null, Buffer.from(msg), key, Buffer.from(String(sig), 'base64'));
  } catch { return false; }
}
