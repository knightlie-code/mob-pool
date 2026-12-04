// What hardware a contributor runs, as the leaderboard shows it: "Apple M4", "RTX 4080",
// "2x RTX 3090", "Mac" for a browser. Node and browser.
//
// The pool must never learn a computer's name (it often has the owner's name in it), so the
// label is rebuilt from known model patterns, never copied: a chip or card the patterns don't
// know comes out as just the maker ("Intel") or nothing, and any other text, such as a hostname,
// is dropped. Clients clean the label before sending it, and the server cleans it again,
// because an old or modified client may send anything.

const tidy = (s) => String(s ?? '').slice(0, 200)
  .replace(/\((?:R|TM|C)\)|®|™/gi, ' ').replace(/[\s_]+/g, ' ').trim();

// A model number: at least three digits, with the letters makers put around them
// (7950X, 5800X3D, N4020, E5-2690, W-2295, 8375C). Never a word on its own.
const MODEL = /^(?:[A-Z]{1,2}\d?-|[A-Z])?\d{3,5}[A-Z]{0,3}\d?[A-Z]{0,2}$/i;
const WORDS = Object.fromEntries(['Ultra', 'Threadripper', 'PRO', 'AI', 'Max', 'Max+', 'HX',
  'Platinum', 'Gold', 'Silver', 'Bronze'].map((w) => [w.toLowerCase(), w]));

// After a family word, keep the tokens that belong to the model name and stop at the first
// that doesn't ("CPU", "16-Core", "@", "with", a hostname...).
function modelTokens(s, family) {
  const t = s.replace(/\bCPU\b/gi, ' ').split(/\s+/);
  const at = t.findIndex((w) => w.toLowerCase() === family.toLowerCase());
  if (at < 0) return null;
  const out = [];
  for (const w of t.slice(at + 1, at + 6)) {
    const l = w.toLowerCase();
    if (WORDS[l]) out.push(WORDS[l]);
    else if (/^[3579]$/.test(w)) out.push(w);                          // Core Ultra 7, Ryzen 9
    else if (/^i[3579]-\d{3,5}[A-Z]{0,3}$/i.test(w)) out.push('i' + w.slice(1).toUpperCase());
    else if (/^v\d$/i.test(w) && out.length) out.push(l);              // Xeon E5-2690 v4
    else if (MODEL.test(w)) out.push(w.toUpperCase());
    else break;
  }
  return out;
}

export function cpuModel(raw) {
  const s = tidy(raw);
  let m;
  if ((m = /\bApple[ -]?(M\d{1,2})(?:[ -]?(Pro|Max|Ultra))?\b/i.exec(s)))
    return `Apple ${m[1].toUpperCase()}${m[2] ? ' ' + m[2][0].toUpperCase() + m[2].slice(1).toLowerCase() : ''}`;
  if ((m = /\bSnapdragon[ -]?X[ -]?(Elite|Plus)\b/i.exec(s))) return `Snapdragon X ${m[1][0].toUpperCase()}${m[1].slice(1).toLowerCase()}`;
  if ((m = /\bNeoverse[ -]?([NVE]\d)\b/i.exec(s))) return `Arm Neoverse ${m[1].toUpperCase()}`;
  if ((m = /\bCortex[ -]?(A\d{2,3})\b/i.exec(s))) return `Arm Cortex-${m[1].toUpperCase()}`;
  for (const [maker, family] of [['Intel', 'Core'], ['Intel', 'Xeon'], ['Intel', 'Celeron'], ['Intel', 'Pentium'],
    ['AMD', 'Ryzen'], ['AMD', 'EPYC'], ['AMD', 'Athlon']]) {
    const tok = modelTokens(s, family);
    if (!tok) continue;
    // a family with no model number reads as just the family ("Intel Xeon")
    const named = tok.some((w) => /\d{3}/.test(w));
    return [maker, family, ...(named ? tok : [])].join(' ');
  }
  if (/\bIntel\b/i.test(s)) return 'Intel';
  if (/\bAMD\b/i.test(s)) return 'AMD';
  return '';
}

export function gpuModel(raw) {
  const s = tidy(raw).replace(/\b(?:NVIDIA|GeForce|AMD|ATI)\b/gi, ' ').replace(/\s+/g, ' ');
  const laptop = /\b(?:Laptop|Mobile|Max-Q)\b/i.test(s) ? ' Laptop' : '';
  let m;
  if ((m = /\bRTX[ -]?PRO[ -]?(\d{4})\b/i.exec(s))) return `RTX PRO ${m[1]}`;
  if ((m = /\bRTX[ -]?(A\d{3,4})\b/i.exec(s))) return `RTX ${m[1].toUpperCase()}${laptop}`;
  if ((m = /\bRTX[ -]?(\d{4})[ -]?Ada\b/i.exec(s))) return `RTX ${m[1]} Ada`;
  if ((m = /\bQuadro[ -]?(RTX[ -]?)?([A-Z]?\d{3,4})\b/i.exec(s))) return `Quadro ${m[1] ? 'RTX ' : ''}${m[2].toUpperCase()}`;
  if ((m = /\bTITAN[ -]?(RTX|V|Xp|X|Z|Black)\b/i.exec(s)))
    return `TITAN ${{ rtx: 'RTX', v: 'V', xp: 'Xp', x: 'X', z: 'Z', black: 'Black' }[m[1].toLowerCase()]}`;
  if ((m = /\b(RTX|GTX|GT)[ -]?(\d{3,4})(?:[ -]?(Ti))?(?:[ -]?(SUPER))?\b/i.exec(s)))
    return [m[1].toUpperCase(), m[2], m[3] && 'Ti', m[4] && 'SUPER'].filter(Boolean).join(' ') + laptop;
  if ((m = /\b(G[HB]\d{3}|[ABHLTPV]\d{1,3}[SG]?)\b/.exec(s))) return m[1];          // A100, H100, L40S, T4
  if ((m = /\bRadeon[ -]?(?:(RX|Pro)[ -]?)?(\d{3,4}M?)(?:[ -]?(XTX|XT|GRE))?\b/i.exec(s)))
    return ['Radeon', m[1] && (m[1].toUpperCase() === 'RX' ? 'RX' : 'Pro'), m[2].toUpperCase(), m[3] && m[3].toUpperCase()].filter(Boolean).join(' ');
  return '';
}

// A browser says only what kind of device it is on.
export const BROWSER_DEVICES = ['iPhone', 'iPad', 'Android', 'ChromeOS', 'Mac', 'Windows', 'Linux'];
export function browserDevice(platform, userAgent = '', touchPoints = 0) {
  const s = `${String(platform ?? '').slice(0, 100)} ${String(userAgent ?? '').slice(0, 400)}`;
  if (/iPhone|iPod/.test(s)) return 'iPhone';
  if (/iPad/.test(s) || (/Mac/.test(s) && touchPoints > 1)) return 'iPad';
  if (/Android/.test(s)) return 'Android';
  if (/CrOS|Chrome ?OS/i.test(s)) return 'ChromeOS';
  if (/Mac/.test(s)) return 'Mac';
  if (/Win/.test(s)) return 'Windows';
  if (/Linux/.test(s)) return 'Linux';
  return '';
}

// The label the pool stores and shows. `raw` is one string, or a list for a rig with several
// GPUs; the same model is counted ("2x RTX 3090"), different ones joined ("RTX 4090 + RTX 3090").
export function hardwareLabel(kind, raw) {
  const items = (Array.isArray(raw) ? raw : [raw]).slice(0, 16);
  const clean = kind === 'gpu' ? gpuModel : kind === 'browser' ? (r) => browserDevice(r) : cpuModel;
  const names = (kind === 'gpu' ? items : items.slice(0, 1)).map(clean).filter(Boolean);
  const count = new Map();
  for (const n of names) count.set(n, (count.get(n) || 0) + 1);
  return [...count].map(([n, c]) => (c > 1 ? `${c}x ${n}` : n)).join(' + ');
}
