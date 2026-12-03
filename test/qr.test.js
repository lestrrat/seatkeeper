'use strict';

// Reference values are the published ones from the QR Code standard. The read-back below was written alongside the
// encoder, so only a real scanner shows that a phone accepts the symbols.

const test = require('node:test');
const assert = require('node:assert/strict');
const SeatQr = require('../src/Qr.js');

// The 15 format bits for level M, masks 0 to 7.
const FORMAT_M = ['101010000010010', '101000100100101', '101111001111100', '101101101001011', '100010111111001',
  '100000011001110', '100111110010111', '100101010100000'];
const DATA_M = [16, 28, 44, 64, 86, 108, 124, 154, 182, 216, 254, 290, 334, 365, 415];
const ECC_M = [10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24];
const BLOCKS_M = [1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10];
const ALIGN = [[], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50],
  [6, 30, 54], [6, 32, 58], [6, 34, 62], [6, 26, 46, 66], [6, 26, 48, 70]];
const MASKS = [(x, y) => (x + y) % 2, (x, y) => y % 2, (x) => x % 3, (x, y) => (x + y) % 3,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2, (x, y) => (x * y % 2) + (x * y % 3),
  (x, y) => ((x * y % 2) + (x * y % 3)) % 2, (x, y) => (((x + y) % 2) + (x * y % 3)) % 2];

// 15 format bits, most significant first, from the copy beside the top-left finder.
function formatBits(rows) {
  const at = [[0, 8], [1, 8], [2, 8], [3, 8], [4, 8], [5, 8], [7, 8], [8, 8], [8, 7], [8, 5], [8, 4], [8, 3],
    [8, 2], [8, 1], [8, 0]];
  return at.map(([x, y]) => rows[y][x]).join('');
}

function isFunctionModule(x, y, version) {
  const size = 17 + 4 * version;
  if (x === 6 || y === 6) return true;
  if ((x < 9 && y < 9) || (x >= size - 8 && y < 9) || (x < 9 && y >= size - 8)) return true;
  if (version >= 7 && ((x >= size - 11 && y < 6) || (y >= size - 11 && x < 6))) return true;
  const p = ALIGN[version - 1];
  const corner = (i, j) => (i === 0 && j === 0) || (i === 0 && j === p.length - 1) || (j === 0 && i === p.length - 1);
  return p.some((px, i) => p.some((py, j) => !corner(i, j) && Math.abs(x - px) <= 2 && Math.abs(y - py) <= 2));
}

function readCodewords(rows) {
  const size = rows.length;
  const version = (size - 17) / 4;
  const mask = FORMAT_M.indexOf(formatBits(rows));
  assert.ok(mask >= 0, 'format bits are a valid level M value');
  const bits = [];
  let upward = true;
  for (let right = size - 1; right > 0; right -= 2) {
    if (right === 6) right = 5;
    for (let i = 0; i < size; i++) {
      const y = upward ? size - 1 - i : i;
      for (const x of [right, right - 1]) {
        if (!isFunctionModule(x, y, version)) bits.push(Number(rows[y][x]) ^ (MASKS[mask](x, y) === 0 ? 1 : 0));
      }
    }
    upward = !upward;
  }
  const words = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) words.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  return { version, words };
}

function decode(rows) {
  const { version, words } = readCodewords(rows);
  const count = BLOCKS_M[version - 1];
  const ecc = ECC_M[version - 1];
  const dataTotal = DATA_M[version - 1];
  assert.equal(words.length, dataTotal + ecc * count);
  const short = Math.floor(dataTotal / count);
  const lengths = Array.from({ length: count }, (_, i) => short + (i < count - (dataTotal % count) ? 0 : 1));
  const blocks = lengths.map(() => []);
  let at = 0;
  for (let c = 0; c <= short; c++) {
    blocks.forEach((b, i) => { if (c < lengths[i]) b.push(words[at++]); });
  }
  const checks = lengths.map(() => []);
  for (let c = 0; c < ecc; c++) checks.forEach((b) => b.push(words[at++]));
  blocks.forEach((b, i) => assert.deepEqual(checks[i], SeatQr.errorCorrection(b, ecc), 'block ' + i));
  const bits = blocks.flat().map((w) => w.toString(2).padStart(8, '0')).join('');
  assert.equal(bits.slice(0, 4), '0100', 'byte mode');
  const width = version < 10 ? 8 : 16;
  const length = parseInt(bits.slice(4, 4 + width), 2);
  const bytes = Array.from({ length }, (_, i) => parseInt(bits.slice(4 + width + 8 * i, 12 + width + 8 * i), 2));
  return Buffer.from(bytes).toString('utf8');
}

test('error correction matches the published HELLO WORLD 1-M example', () => {
  const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17];
  assert.deepEqual(SeatQr.errorCorrection(data, 10), [196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
});

test('data capacity of versions 1 to 15 matches the level M table', () => {
  assert.deepEqual(DATA_M.map((_, i) => SeatQr.dataCodewords(i + 1)), DATA_M);
});

test('symbols have finder patterns, the dark module, and version information', () => {
  const rows = SeatQr.encode('x'.repeat(110));
  assert.equal(rows.length, 45, 'version 7');
  const finder = ['1111111', '1000001', '1011101', '1011101', '1011101', '1000001', '1111111'];
  assert.deepEqual(rows.slice(0, 7).map((r) => r.slice(0, 7)), finder);
  assert.deepEqual(rows.slice(0, 7).map((r) => r.slice(-7)), finder);
  assert.deepEqual(rows.slice(-7).map((r) => r.slice(0, 7)), finder);
  assert.equal(rows[rows.length - 8][8], '1');
  const version = Array.from({ length: 18 }, (_, i) => rows[Math.floor(i / 3)][rows.length - 11 + (i % 3)]);
  assert.equal(version.reverse().join(''), '000111110010010100');
});

test('text of every length and a staff link read back unchanged', () => {
  const link = 'https://script.google.com/macros/s/' + 'x'.repeat(72) + '/exec?k=' + 'a1'.repeat(32);
  const texts = [link, 'ひら'.repeat(10)];
  for (let n = 1; n <= 412; n += 3) texts.push('abcdefghij'.repeat(42).slice(0, n));
  for (const text of texts) assert.equal(decode(SeatQr.encode(text)), text, 'length ' + text.length);
});

test('text past version 15 is refused', () => {
  assert.throws(() => SeatQr.encode('x'.repeat(500)), /too long/);
});
