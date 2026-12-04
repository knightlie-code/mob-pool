// Public names. The pool never shows, or even receives, a name someone typed or a machine's
// name: a contributor appears only as this, made from the worker id the pool picked at random,
// e.g. w_3f9a2c71b04e -> "steady-numbat-b04e". Node and browser.

const ADJ = ['swift', 'bold', 'quiet', 'lucky', 'steady', 'bright', 'brave', 'nimble',
  'sunny', 'dusty', 'misty', 'plucky', 'jolly', 'keen', 'calm', 'merry'];
const ANIMAL = ['wallaby', 'wombat', 'quokka', 'numbat', 'bilby', 'dingo', 'echidna', 'platypus',
  'possum', 'koala', 'emu', 'galah', 'kookaburra', 'bandicoot', 'quoll', 'cassowary'];

export function publicName(workerId) {
  const h = /^w_([0-9a-f]{12})$/.exec(String(workerId));
  if (!h) return 'contributor';
  const n = (i) => parseInt(h[1].slice(i, i + 2), 16);
  return `${ADJ[n(0) % ADJ.length]}-${ANIMAL[n(2) % ANIMAL.length]}-${h[1].slice(-4)}`;
}

// What kind of client. Beyond this the pool keeps only a cleaned-up chip or card model (src/hardware.js).
export const KINDS = { cpu: 'CPU', gpu: 'GPU', browser: 'Browser' };
