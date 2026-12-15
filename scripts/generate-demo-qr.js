// Generates public/images/demo-qr.svg: a version-1 QR code holding only the inert text below.
// No payment instruction, merchant, personal data or credential is encoded. Run: node scripts/generate-demo-qr.js
const fs = require('fs');
const path = require('path');

const PAYLOAD = 'VOUCH-DEMO-QR-1';
const SIZE = 21, DATA_CODEWORDS = 19, EC_CODEWORDS = 7;

// GF(256), x^8+x^4+x^3+x^2+1
const EXP = new Array(512), LOG = new Array(256);
for (let i = 0, x = 1; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 256) x ^= 0x11d; }
for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

function generator(degree) {
  let g = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(g.length + 1).fill(0);
    g.forEach((c, j) => { next[j] ^= c; next[j + 1] ^= mul(c, EXP[i]); });
    g = next;
  }
  return g;
}
function remainder(data, degree) {
  const g = generator(degree), res = new Array(degree).fill(0);
  data.forEach((b) => {
    const f = b ^ res.shift(); res.push(0);
    for (let i = 0; i < degree; i++) res[i] ^= mul(g[i + 1], f);
  });
  return res;
}

function codewords(text) {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length > 17) throw new Error('payload too long for version 1-L');
  const bits = [];
  const push = (v, n) => { for (let i = n - 1; i >= 0; i--) bits.push((v >>> i) & 1); };
  push(4, 4); push(bytes.length, 8); bytes.forEach((b) => push(b, 8));
  push(0, Math.min(4, DATA_CODEWORDS * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  for (let pad = 0xec; data.length < DATA_CODEWORDS; pad ^= 0xec ^ 0x11) data.push(pad);
  return data.concat(remainder(data, EC_CODEWORDS));
}

const MASKS = [
  (x, y) => (x + y) % 2 === 0, (x, y) => y % 2 === 0, (x, y) => x % 3 === 0, (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0, (x, y) => x * y % 2 + x * y % 3 === 0,
  (x, y) => (x * y % 2 + x * y % 3) % 2 === 0, (x, y) => ((x + y) % 2 + x * y % 3) % 2 === 0
];

function build(cw, mask) {
  const m = [], fn = [];
  for (let y = 0; y < SIZE; y++) { m.push(new Array(SIZE).fill(false)); fn.push(new Array(SIZE).fill(false)); }
  const set = (x, y, v) => { m[y][x] = v; fn[y][x] = true; };
  const finder = (cx, cy) => {
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      const x = cx + dx, y = cy + dy;
      if (x < 0 || y < 0 || x >= SIZE || y >= SIZE) continue;
      const d = Math.max(Math.abs(dx), Math.abs(dy));
      set(x, y, d !== 2 && d !== 4);
    }
  };
  finder(3, 3); finder(SIZE - 4, 3); finder(3, SIZE - 4);
  for (let i = 8; i < SIZE - 8; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  const fmtData = (1 << 3) | mask; // error-correction level L
  let rem = fmtData;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  const fmt = ((fmtData << 10) | rem) ^ 0x5412;
  const bit = (i) => ((fmt >>> i) & 1) === 1;
  for (let i = 0; i <= 5; i++) set(8, i, bit(i));
  set(8, 7, bit(6)); set(8, 8, bit(7)); set(7, 8, bit(8));
  for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
  for (let i = 0; i < 8; i++) set(SIZE - 1 - i, 8, bit(i));
  for (let i = 8; i < 15; i++) set(8, SIZE - 15 + i, bit(i));
  set(8, SIZE - 8, true);
  let i = 0;
  for (let right = SIZE - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < SIZE; vert++) for (let j = 0; j < 2; j++) {
      const x = right - j, y = ((right + 1) & 2) === 0 ? SIZE - 1 - vert : vert;
      if (!fn[y][x] && i < cw.length * 8) { m[y][x] = ((cw[i >>> 3] >>> (7 - (i & 7))) & 1) === 1; i++; }
    }
  }
  for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) if (!fn[y][x] && MASKS[mask](x, y)) m[y][x] = !m[y][x];
  return { m, fn };
}

function penalty(m) {
  let p = 0;
  const lines = [];
  for (let a = 0; a < SIZE; a++) { lines.push(m[a].slice()); lines.push(m.map((r) => r[a])); }
  lines.forEach((l) => {
    let run = 1;
    for (let i = 1; i <= SIZE; i++) {
      if (i < SIZE && l[i] === l[i - 1]) run++; else { if (run >= 5) p += run - 2; run = 1; }
    }
    const s = l.map((v) => (v ? 1 : 0)).join('');
    p += 40 * ((s.match(/(?=10111010000|00001011101)/g) || []).length);
  });
  for (let y = 0; y < SIZE - 1; y++) for (let x = 0; x < SIZE - 1; x++) {
    if (m[y][x] === m[y][x + 1] && m[y][x] === m[y + 1][x] && m[y][x] === m[y + 1][x + 1]) p += 3;
  }
  const dark = m.reduce((n, r) => n + r.filter(Boolean).length, 0);
  return p + 10 * Math.floor(Math.abs(dark * 20 - SIZE * SIZE * 10) / (SIZE * SIZE));
}

// Independent read-back: unmask, collect codewords, require zero Reed-Solomon syndromes, decode text.
function verify(m, fn, mask, expected) {
  const bits = [];
  for (let right = SIZE - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < SIZE; vert++) for (let j = 0; j < 2; j++) {
      const x = right - j, y = ((right + 1) & 2) === 0 ? SIZE - 1 - vert : vert;
      if (!fn[y][x]) bits.push(m[y][x] !== MASKS[mask](x, y) ? 1 : 0);
    }
  }
  const cw = [];
  for (let i = 0; i + 8 <= bits.length && cw.length < 26; i += 8) cw.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  for (let k = 0; k < EC_CODEWORDS; k++) {
    let s = 0;
    cw.forEach((c) => { s = mul(s, EXP[k]) ^ c; });
    if (s !== 0) throw new Error('Reed-Solomon syndrome ' + k + ' is not zero');
  }
  const len = ((cw[0] & 15) << 4) | (cw[1] >>> 4);
  let text = '';
  for (let i = 0; i < len; i++) text += String.fromCharCode(((cw[1 + i] & 15) << 4) | (cw[2 + i] >>> 4));
  if ((cw[0] >>> 4) !== 4 || text !== expected) throw new Error('decoded text mismatch: ' + text);
}

const cw = codewords(PAYLOAD);
let best = null;
for (let mask = 0; mask < 8; mask++) {
  const built = build(cw, mask), score = penalty(built.m);
  if (!best || score < best.score) best = { score, mask, ...built };
}
verify(best.m, best.fn, best.mask, PAYLOAD);

const QUIET = 4, total = SIZE + QUIET * 2;
let d = '';
for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) if (best.m[y][x]) d += 'M' + (x + QUIET) + ' ' + (y + QUIET) + 'h1v1h-1z';
const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + total + ' ' + total + '" shape-rendering="crispEdges">' +
  '<title>Demo QR code</title><rect width="' + total + '" height="' + total + '" fill="#fff"/><path fill="#0b1621" d="' + d + '"/></svg>\n';
fs.writeFileSync(path.join(__dirname, '..', 'public', 'images', 'demo-qr.svg'), svg);
console.log('wrote demo-qr.svg, mask ' + best.mask + ', payload "' + PAYLOAD + '" verified');
