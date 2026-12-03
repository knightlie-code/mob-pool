// Bitcoin puzzle test vectors with exposed/known public keys.
// Small ones (#30-#45) are solvable in seconds and used to verify the whole
// pipeline. #140 is the real production target: pubkey exposed 2019-06-01,
// prize 14 BTC, still unsolved.

export const PUZZLES = {
  30: { bits: 30, pub: '030d282cf2ff536d2c42f105d0b8588821a915dc3f9a05bd98bb23af67a2e92a5b', key: 0x3d94cd64n },
  32: { bits: 32, pub: '0209c58240e50e3ba3f833c82655e8725c037a2294e14cf5d73a5df8d56159de69', key: 0xb862a62en },
  35: { bits: 35, pub: '02f6a8148a62320e149cb15c544fe8a25ab483a0095d2280d03b8a00a7feada13d', key: 0x4aed21170n },
  40: { bits: 40, pub: '03a2efa402fd5268400c77c20e574ba86409ededee7c4020e4b9f0edbee53de0d4', key: 0xe9ae4933d6n },
  45: { bits: 45, pub: '033f688bae8321b8e02b7e6c0a55c2515fb25ab97d85fda842449f7bfa04e128c3', key: 0x122fca143c05n },
  // Production target, 14 BTC, unsolved. Public key exposed on-chain by the
  // spend in block 578,732 (2019-06-01, tx 17e4e323cfbc68d7...); it hashes to
  // the puzzle address below, which the coordinator re-checks at startup.
  140: { bits: 140, pub: '031f6a332d3c5c4f2de2378c012f429cd109ba07d69690c6c701b6bb87860d6640',
    address: '1QKBaU6WAeycb3DbKbLBkX7vJiaS8r42Xo', key: null },
};

export function getPuzzle(id) {
  const p = PUZZLES[id];
  if (!p) throw new Error(`unknown puzzle ${id}`);
  return p;
}
