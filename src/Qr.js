/**
 * SeatQr: a QR Code encoder (ISO/IEC 18004) for staff check-in links. The link holds a secret key, so the code is
 * made here and never by an outside service. Byte mode, error correction level M, versions 1 to 15.
 */
var SeatQr = (function () {
  'use strict';

  // Level M, indexed by version - 1.
  var ECC_PER_BLOCK = [10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24];
  var BLOCKS = [1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10];
  var FORMAT_LEVEL_M = 0;

  // Codewords (data plus error correction) that fit a version, from the count of modules left for data.
  function totalCodewords(version) {
    var bits = (16 * version + 128) * version + 64;
    if (version >= 2) {
      var aligns = Math.floor(version / 7) + 2;
      bits -= (25 * aligns - 10) * aligns - 55;
      if (version >= 7) bits -= 36;
    }
    return Math.floor(bits / 8);
  }

  function dataCodewords(version) {
    return totalCodewords(version) - ECC_PER_BLOCK[version - 1] * BLOCKS[version - 1];
  }

  function utf8Bytes(text) {
    var encoded = encodeURIComponent(text);
    var out = [];
    for (var i = 0; i < encoded.length; i++) {
      if (encoded.charAt(i) === '%') {
        out.push(parseInt(encoded.slice(i + 1, i + 3), 16));
        i += 2;
      } else {
        out.push(encoded.charCodeAt(i));
      }
    }
    return out;
  }

  function pickVersion(length) {
    for (var v = 1; v <= BLOCKS.length; v++) {
      var countBits = v < 10 ? 8 : 16;
      if (4 + countBits + 8 * length <= 8 * dataCodewords(v)) return v;
    }
    throw new Error('Text is too long for a QR code.');
  }

  function dataBytes(bytes, version) {
    var capacity = 8 * dataCodewords(version);
    var bits = [];
    function put(value, count) {
      for (var i = count - 1; i >= 0; i--) bits.push((value >>> i) & 1);
    }
    put(4, 4); // byte mode
    put(bytes.length, version < 10 ? 8 : 16);
    bytes.forEach(function (b) { put(b, 8); });
    put(0, Math.min(4, capacity - bits.length));
    put(0, (8 - bits.length % 8) % 8);
    for (var pad = 0xec; bits.length < capacity; pad ^= 0xec ^ 0x11) put(pad, 8);
    var out = [];
    for (var i = 0; i < bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8).join(''), 2));
    return out;
  }

  // Multiplication in GF(256) with the QR polynomial 0x11D.
  function multiply(x, y) {
    var z = 0;
    for (var i = 7; i >= 0; i--) {
      z = (z << 1) ^ ((z >>> 7) * 0x11d);
      z ^= ((y >>> i) & 1) * x;
    }
    return z;
  }

  function generator(degree) {
    var result = [];
    for (var i = 0; i < degree - 1; i++) result.push(0);
    result.push(1);
    var root = 1;
    for (var j = 0; j < degree; j++) {
      for (var k = 0; k < degree; k++) {
        result[k] = multiply(result[k], root);
        if (k + 1 < degree) result[k] ^= result[k + 1];
      }
      root = multiply(root, 2);
    }
    return result;
  }

  function remainder(data, divisor) {
    var result = divisor.map(function () { return 0; });
    data.forEach(function (b) {
      var factor = b ^ result.shift();
      result.push(0);
      divisor.forEach(function (coefficient, i) { result[i] ^= multiply(coefficient, factor); });
    });
    return result;
  }

  // Splits the data into blocks, adds each block's error correction, and interleaves the blocks.
  function interleave(data, version) {
    var blockCount = BLOCKS[version - 1];
    var eccLength = ECC_PER_BLOCK[version - 1];
    var total = totalCodewords(version);
    var shortBlocks = blockCount - total % blockCount;
    var shortData = Math.floor(total / blockCount) - eccLength;
    var divisor = generator(eccLength);
    var blocks = [];
    var eccs = [];
    var at = 0;
    for (var i = 0; i < blockCount; i++) {
      var length = shortData + (i < shortBlocks ? 0 : 1);
      var block = data.slice(at, at + length);
      at += length;
      blocks.push(block);
      eccs.push(remainder(block, divisor));
    }
    var out = [];
    for (var c = 0; c <= shortData; c++) {
      blocks.forEach(function (b) {
        if (c < b.length) out.push(b[c]);
      });
    }
    for (var e = 0; e < eccLength; e++) {
      eccs.forEach(function (b) { out.push(b[e]); });
    }
    return out;
  }

  function alignmentPositions(version) {
    if (version === 1) return [];
    var count = Math.floor(version / 7) + 2;
    var step = Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2;
    var positions = [];
    for (var pos = version * 4 + 10; positions.length < count - 1; pos -= step) positions.unshift(pos);
    positions.unshift(6);
    return positions;
  }

  function grid(size) {
    var rows = [];
    for (var y = 0; y < size; y++) {
      var row = [];
      for (var x = 0; x < size; x++) row.push(false);
      rows.push(row);
    }
    return rows;
  }

  function bitAt(value, i) {
    return ((value >>> i) & 1) !== 0;
  }

  // Draws finder, timing, alignment, and version patterns, and reserves the format areas.
  function drawFixed(modules, reserved, version) {
    var size = modules.length;
    function set(x, y, dark) {
      modules[y][x] = dark;
      reserved[y][x] = true;
    }
    for (var i = 0; i < size; i++) {
      set(6, i, i % 2 === 0);
      set(i, 6, i % 2 === 0);
    }
    [[3, 3], [size - 4, 3], [3, size - 4]].forEach(function (center) {
      for (var dy = -4; dy <= 4; dy++) {
        for (var dx = -4; dx <= 4; dx++) {
          var x = center[0] + dx;
          var y = center[1] + dy;
          var ring = Math.max(Math.abs(dx), Math.abs(dy));
          if (x >= 0 && x < size && y >= 0 && y < size) set(x, y, ring !== 2 && ring !== 4);
        }
      }
    });
    var positions = alignmentPositions(version);
    var last = positions.length - 1;
    positions.forEach(function (px, i) {
      positions.forEach(function (py, j) {
        if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return;
        for (var dy = -2; dy <= 2; dy++) {
          for (var dx = -2; dx <= 2; dx++) set(px + dx, py + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      });
    });
    drawFormat(modules, reserved, 0);
    if (version >= 7) {
      var rem = version;
      for (var k = 0; k < 12; k++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
      var bits = (version << 12) | rem;
      for (var n = 0; n < 18; n++) {
        var a = size - 11 + n % 3;
        var b = Math.floor(n / 3);
        set(a, b, bitAt(bits, n));
        set(b, a, bitAt(bits, n));
      }
    }
  }

  // Both copies of the 15 format bits (level and mask, BCH protected).
  function drawFormat(modules, reserved, mask) {
    var size = modules.length;
    var data = (FORMAT_LEVEL_M << 3) | mask;
    var rem = data;
    for (var i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    var bits = ((data << 10) | rem) ^ 0x5412;
    function set(x, y, dark) {
      modules[y][x] = dark;
      reserved[y][x] = true;
    }
    for (var a = 0; a <= 5; a++) set(8, a, bitAt(bits, a));
    set(8, 7, bitAt(bits, 6));
    set(8, 8, bitAt(bits, 7));
    set(7, 8, bitAt(bits, 8));
    for (var b = 9; b < 15; b++) set(14 - b, 8, bitAt(bits, b));
    for (var c = 0; c < 8; c++) set(size - 1 - c, 8, bitAt(bits, c));
    for (var d = 8; d < 15; d++) set(8, size - 15 + d, bitAt(bits, d));
    set(8, size - 8, true);
  }

  // Places the codeword bits in the two-column zigzag, skipping reserved modules.
  function drawData(modules, reserved, codewords) {
    var size = modules.length;
    var i = 0;
    for (var right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (var step = 0; step < size; step++) {
        for (var j = 0; j < 2; j++) {
          var x = right - j;
          var upward = ((right + 1) & 2) === 0;
          var y = upward ? size - 1 - step : step;
          if (!reserved[y][x] && i < codewords.length * 8) {
            modules[y][x] = bitAt(codewords[i >>> 3], 7 - (i & 7));
            i++;
          }
        }
      }
    }
  }

  var MASKS = [
    function (x, y) { return (x + y) % 2 === 0; },
    function (x, y) { return y % 2 === 0; },
    function (x) { return x % 3 === 0; },
    function (x, y) { return (x + y) % 3 === 0; },
    function (x, y) { return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0; },
    function (x, y) { return x * y % 2 + x * y % 3 === 0; },
    function (x, y) { return (x * y % 2 + x * y % 3) % 2 === 0; },
    function (x, y) { return ((x + y) % 2 + x * y % 3) % 2 === 0; }
  ];

  function masked(modules, reserved, mask) {
    return modules.map(function (row, y) {
      return row.map(function (dark, x) {
        return !reserved[y][x] && MASKS[mask](x, y) ? !dark : dark;
      });
    });
  }

  // The standard's four penalty rules: runs, 2x2 blocks, finder look-alikes, and dark/light balance.
  function penalty(modules) {
    var size = modules.length;
    var lines = [];
    for (var i = 0; i < size; i++) {
      lines.push(modules[i].map(function (d) { return d ? '1' : '0'; }).join(''));
      lines.push(modules.map(function (row) { return row[i] ? '1' : '0'; }).join(''));
    }
    var score = 0;
    lines.forEach(function (line) {
      (line.match(/0{5,}|1{5,}/g) || []).forEach(function (run) { score += run.length - 2; });
      for (var at = 0; at + 11 <= line.length; at++) {
        var part = line.substr(at, 11);
        if (part === '10111010000' || part === '00001011101') score += 40;
      }
    });
    var dark = 0;
    for (var y = 0; y < size; y++) {
      for (var x = 0; x < size; x++) {
        if (modules[y][x]) dark++;
        if (x + 1 < size && y + 1 < size && modules[y][x] === modules[y][x + 1] &&
            modules[y][x] === modules[y + 1][x] && modules[y][x] === modules[y + 1][x + 1]) {
          score += 3;
        }
      }
    }
    var percent = dark * 100 / (size * size);
    return score + Math.floor(Math.abs(percent - 50) / 5) * 10;
  }

  // Returns the symbol as an array of equal-length strings, one per row, '1' for a dark module. No quiet zone.
  function encode(text) {
    var bytes = utf8Bytes(text);
    var version = pickVersion(bytes.length);
    var size = version * 4 + 17;
    var modules = grid(size);
    var reserved = grid(size);
    drawFixed(modules, reserved, version);
    drawData(modules, reserved, interleave(dataBytes(bytes, version), version));
    var best = null;
    var bestScore = Infinity;
    for (var mask = 0; mask < MASKS.length; mask++) {
      var candidate = masked(modules, reserved, mask);
      drawFormat(candidate, reserved, mask);
      var score = penalty(candidate);
      if (score < bestScore) {
        best = candidate;
        bestScore = score;
      }
    }
    return best.map(function (row) {
      return row.map(function (d) { return d ? '1' : '0'; }).join('');
    });
  }

  function errorCorrection(data, length) {
    return remainder(data, generator(length));
  }

  return { encode: encode, errorCorrection: errorCorrection, dataCodewords: dataCodewords };
})();

if (typeof module !== 'undefined') module.exports = SeatQr;
