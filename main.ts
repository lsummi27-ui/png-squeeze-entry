// png-squeeze: losslessly recompress 1280x720 screenshots into the smallest PNG.
// One program answers all 8 instances of a set in a single run:
//   node /bot/main.ts            (reads /input/<id>/image.png, writes /output/<id>/image.png)
// Local practice run:
//   mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
//
// How it squeezes: for each screenshot it tries every lossless form the checker
// accepts (palette by count and by luminance, grey, grey+alpha, RGB, RGBA, and a
// tRNS transparent key when the image has a single fully-transparent value),
// and for each form every filter choice (each fixed filter, the minimum-sum and
// fewest-pairs heuristics, and per-row brute force scored by real deflate cost).
// Each trial is weighed by zlib, the best are re-encoded with a custom
// optimal-parsing DEFLATE (hash-chain matching, dynamic-programming parse,
// per-block dynamic Huffman), and the smallest stream wins. Everything is a
// pure function of the input pixels, so two runs write identical bytes.

import { deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const W = 1280;
const H = 720;
const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

/* ------------------------------------------------------------------ */
/* CRC-32 (PNG's ISO 3309)                                             */
/* ------------------------------------------------------------------ */
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(data) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length;) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) {
      a += data[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/* ------------------------------------------------------------------ */
/* PNG writing                                                         */
/* ------------------------------------------------------------------ */
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function chunkBytes(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function ihdrData(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colourType;
  d[10] = 0; // compression
  d[11] = 0; // filter
  d[12] = 0; // interlace
  return d;
}

function assemblePng(width, height, colourType, plte, trns, idat) {
  const parts = [SIGNATURE, chunkBytes('IHDR', ihdrData(width, height, colourType))];
  if (plte !== null) parts.push(chunkBytes('PLTE', plte));
  if (trns !== null) parts.push(chunkBytes('tRNS', trns));
  parts.push(chunkBytes('IDAT', idat));
  parts.push(chunkBytes('IEND', new Uint8Array(0)));
  let size = 0;
  for (const p of parts) size += p.length;
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* PNG reading (the input is a stored RGBA PNG, but decode generally)  */
/* ------------------------------------------------------------------ */
function paeth(left, up, upLeft) {
  const p = left + up - upLeft;
  const a = Math.abs(p - left);
  const b = Math.abs(p - up);
  const c = Math.abs(p - upLeft);
  if (a <= b && a <= c) return left;
  if (b <= c) return up;
  return upLeft;
}

function unfilterRow(filter, row, prev, bpp, out) {
  const n = row.length;
  if (filter === 0) {
    out.set(row);
    return;
  }
  for (let i = 0; i < n; i++) {
    const left = i >= bpp ? out[i - bpp] : 0;
    const up = prev !== null ? prev[i] : 0;
    const upLeft = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    let v = row[i];
    if (filter === 1) v = (v + left) & 0xff;
    else if (filter === 2) v = (v + up) & 0xff;
    else if (filter === 3) v = (v + ((left + up) >> 1)) & 0xff;
    else if (filter === 4) v = (v + paeth(left, up, upLeft)) & 0xff;
    out[i] = v;
  }
}

function decodePng(bytes) {
  if (bytes.length < 8) throw new Error('file too short');
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIGNATURE[i]) throw new Error('bad PNG signature');
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let plte = null;
  let trns = null;
  const idatParts = [];
  let seenIend = false;
  while (at + 8 <= bytes.length) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      if (data[8] !== 8) throw new Error('bit depth is not 8');
      colourType = data[9];
      if (data[12] !== 0) throw new Error('interlaced PNG');
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      seenIend = true;
      break;
    } else {
      throw new Error('unexpected chunk ' + type);
    }
    at += 12 + len;
  }
  if (!seenIend) throw new Error('no IEND');
  let total = 0;
  for (const p of idatParts) total += p.length;
  const idat = new Uint8Array(total);
  let off = 0;
  for (const p of idatParts) {
    idat.set(p, off);
    off += p.length;
  }
  const raw = new Uint8Array(inflateSync(idat));
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType];
  if (channels === undefined) throw new Error('unsupported colour type ' + colourType);
  const stride = width * channels;
  if (raw.length !== height * (stride + 1)) throw new Error('inflated size mismatch');
  const samples = new Uint8Array(height * stride);
  let prev = null;
  for (let y = 0; y < height; y++) {
    const rowAt = y * (stride + 1);
    const filter = raw[rowAt];
    const out = samples.subarray(y * stride, (y + 1) * stride);
    unfilterRow(filter, raw.subarray(rowAt + 1, rowAt + 1 + stride), prev, channels, out);
    prev = out;
  }
  // Expand every colour type to RGBA.
  const rgba = new Uint8Array(width * height * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    for (let i = 0, s = 0, d = 0; i < width * height; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = 255;
    }
  } else if (colourType === 0) {
    let key = -1;
    if (trns !== null && trns.length >= 2) key = (trns[0] << 8) | trns[1];
    for (let i = 0, d = 0; i < width * height; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = key >= 0 && g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < width * height; i++, s += 2, d += 4) {
      const g = samples[s];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = samples[s + 1];
    }
  } else if (colourType === 3) {
    if (plte === null) throw new Error('palette PNG without PLTE');
    const count = plte.length / 3;
    for (let i = 0, d = 0; i < width * height; i++, d += 4) {
      const idx = samples[i];
      if (idx >= count) throw new Error('palette index out of range');
      rgba[d] = plte[idx * 3];
      rgba[d + 1] = plte[idx * 3 + 1];
      rgba[d + 2] = plte[idx * 3 + 2];
      rgba[d + 3] = trns !== null && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { width, height, rgba };
}

/* ------------------------------------------------------------------ */
/* Image analysis                                                      */
/* ------------------------------------------------------------------ */
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else {
        counts.set(c, k + 1);
      }
    }
  }
  let colours = null;
  if (!many) {
    colours = [];
    for (const [word, count] of counts) {
      const b = new Uint8Array(Uint32Array.of(word).buffer);
      colours.push({ r: b[0], g: b[1], b: b[2], a: b[3], word, count });
    }
  }
  return { opaque, grey, colours };
}

/**
 * The one fully-transparent value the image may key by tRNS instead of an
 * alpha channel: every pixel is opaque or that exact value at alpha 0, and no
 * opaque pixel has the same value. Returns the value (grey sample, or
 * 0xRRGGBB) or null.
 */
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Palette forms                                                       */
/* ------------------------------------------------------------------ */
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

/* ------------------------------------------------------------------ */
/* Filters                                                             */
/* ------------------------------------------------------------------ */
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  for (let x = 0; x < n; x++) {
    const left = x >= bpp ? cur[x - bpp] : 0;
    const up = prev !== null ? prev[x] : 0;
    const upLeft = prev !== null && x >= bpp ? prev[x - bpp] : 0;
    let v = cur[x];
    if (type === 1) v -= left;
    else if (type === 2) v -= up;
    else if (type === 3) v -= (left + up) >> 1;
    else v -= paeth(left, up, upLeft);
    out[x] = v & 0xff;
  }
}

/** Signed sum of a filtered row (the PNG spec's minimum-sum heuristic). */
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : v - 256;
  }
  return Math.abs(s);
}

/** Fewest-distinct-byte-pairs cost of a filtered row. */
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

/**
 * Filtered data of `samples` (height rows of width*bpp) by `choice`: a fixed
 * filter 0..4 for every row, or 'minsum' / 'pairs' / 'brute' per-row choice.
 * Brute force scores each row's five filters by actually deflating the row
 * with the 32 KiB written before it as dictionary, and keeps the smallest.
 */
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        const opts = { level: BRUTE_LEVEL, memLevel: 9 };
        if (before.length > 0) opts.dictionary = before;
        cost = deflateSync(trial[t], opts).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

/* ------------------------------------------------------------------ */
/* Custom optimal-parsing DEFLATE (zopfli-style, written from scratch) */
/* ------------------------------------------------------------------ */
// DEFLATE length and distance code tables (RFC 1951).
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

const LEN_SYM = new Uint8Array(259);
const LEN_HI = new Uint16Array(29);
for (let s = 0; s < 29; s++) {
  const lo = LEN_BASE[s];
  const hi = s === 28 ? 258 : LEN_BASE[s + 1] - 1;
  LEN_HI[s] = hi;
  for (let l = lo; l <= hi; l++) LEN_SYM[l] = s;
}
const DIST_SYM = new Uint8Array(32769);
for (let s = 0; s < 30; s++) {
  const lo = DIST_BASE[s];
  const hi = s === 29 ? 32768 : DIST_BASE[s + 1] - 1;
  for (let d = lo; d <= hi; d++) DIST_SYM[d] = s;
}

/** The code-length code's symbol order (RFC 1951). */
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/**
 * True Huffman code lengths from symbol frequencies (binary heap, ties
 * broken by symbol so the result is deterministic). Returns null when the
 * deepest code would exceed maxLen.
 */
function huffmanLengths(freqs, maxLen) {
  const n = freqs.length;
  const leaves = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) leaves.push(i);
  const len = new Uint8Array(n);
  if (leaves.length === 0) return len;
  if (leaves.length === 1) {
    len[leaves[0]] = 1;
    return len;
  }
  // Heap of tree nodes, smallest frequency first (ties: smallest symbol).
  const heap = [];
  const cmp = (a, b) => (a.f - b.f) || (a.s - b.s);
  const push = (node) => {
    heap.push(node);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (cmp(heap[p], heap[i]) <= 0) break;
      const t = heap[p];
      heap[p] = heap[i];
      heap[i] = t;
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && cmp(heap[l], heap[m]) < 0) m = l;
        if (r < heap.length && cmp(heap[r], heap[m]) < 0) m = r;
        if (m === i) break;
        const t = heap[m];
        heap[m] = heap[i];
        heap[i] = t;
        i = m;
      }
    }
    return top;
  };
  for (const s of leaves) push({ f: freqs[s], s, left: null, right: null });
  let root = null;
  while (heap.length > 1) {
    const a = pop();
    const b = pop();
    root = { f: a.f + b.f, s: Math.min(a.s, b.s), left: a, right: b };
    push(root);
  }
  root = heap[0];
  // Depths by walking the tree.
  const stack = [[root, 0]];
  let maxDepth = 0;
  while (stack.length > 0) {
    const [node, d] = stack.pop();
    if (node.left === null) {
      len[node.s] = d;
      if (d > maxDepth) maxDepth = d;
    } else {
      stack.push([node.left, d + 1]);
      stack.push([node.right, d + 1]);
    }
  }
  if (maxDepth > maxLen) return null;
  return len;
}

/**
 * Code lengths for an alphabet from symbol frequencies: exact Huffman
 * lengths when they fit the limit, otherwise Shannon lengths with a
 * Kraft-preserving fix (lengthen rare symbols if clamping pushed the Kraft
 * sum over 1) and greedy shortening while the Kraft sum allows it. Every
 * used symbol gets a length of 1..maxLen, so the lengths always form a
 * valid prefix code.
 */
function codeLengths(freqs, maxLen) {
  const n = freqs.length;
  let total = 0;
  let used = 0;
  for (let i = 0; i < n; i++) {
    total += freqs[i];
    if (freqs[i] > 0) used++;
  }
  const len = new Uint8Array(n);
  if (used === 0) return len;
  if (used === 1) {
    for (let i = 0; i < n; i++) if (freqs[i] > 0) len[i] = 1;
    return len;
  }
  const exact = huffmanLengths(freqs, maxLen);
  if (exact !== null) return exact;
  let kraft = 0;
  for (let i = 0; i < n; i++) {
    if (freqs[i] === 0) continue;
    let l = Math.ceil(-Math.log2(freqs[i] / total));
    if (l < 1) l = 1;
    if (l > maxLen) l = maxLen;
    len[i] = l;
    kraft += 2 ** -l;
  }
  // Clamping at maxLen can push the Kraft sum over 1: lengthen the rarest
  // symbols (whose lengths are still below maxLen) until it fits again.
  let guard = 0;
  while (kraft > 1 && ++guard < 10000) {
    let worst = -1;
    let worstFreq = Infinity;
    for (let i = 0; i < n; i++) {
      if (freqs[i] === 0 || len[i] >= maxLen) continue;
      if (freqs[i] < worstFreq) {
        worstFreq = freqs[i];
        worst = i;
      }
    }
    if (worst < 0) break;
    kraft -= 2 ** -(len[worst] + 1);
    len[worst]++;
  }
  // Greedy shortening: each step shortens the code with the most bits saved
  // per unit of Kraft sum spent, while the sum stays at most 1.
  guard = 0;
  for (;;) {
    if (++guard > 600) break;
    let bestSym = -1;
    let bestVal = 0;
    for (let i = 0; i < n; i++) {
      if (freqs[i] === 0 || len[i] <= 1) continue;
      if (kraft + 2 ** -len[i] > 1) continue;
      const val = freqs[i] * (2 ** len[i]);
      if (val > bestVal) {
        bestVal = val;
        bestSym = i;
      }
    }
    if (bestSym < 0) break;
    kraft += 2 ** -len[bestSym];
    len[bestSym]--;
  }
  return len;
}

/** Canonical Huffman codes from lengths; `rev` holds each code bit-reversed for writing. */
function canonicalCodes(len) {
  const n = len.length;
  const blCount = new Int32Array(16);
  for (let i = 0; i < n; i++) if (len[i] > 0) blCount[len[i]]++;
  const codes = new Int32Array(n);
  const rev = new Int32Array(n);
  const nextCode = new Int32Array(16);
  let code = 0;
  for (let bits = 1; bits <= 15; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  for (let i = 0; i < n; i++) {
    const l = len[i];
    if (l === 0) continue;
    const c = nextCode[l]++;
    codes[i] = c;
    let r = 0;
    for (let k = 0; k < l; k++) r = (r << 1) | ((c >> k) & 1);
    rev[i] = r;
  }
  return { codes, rev };
}

/** Bit writer: bits go LSB-first into bytes; Huffman codes are written MSB-first via their reversed value. */
class BitWriter {
  constructor() {
    this.bytes = [];
    this.acc = 0;
    this.nbits = 0;
  }
  writeBits(value, count) {
    this.acc |= (value & ((1 << count) - 1)) << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  writeCode(revCode, len) {
    this.writeBits(revCode, len);
  }
  finish() {
    if (this.nbits > 0) {
      this.bytes.push(this.acc & 0xff);
      this.acc = 0;
      this.nbits = 0;
    }
    return Uint8Array.from(this.bytes);
  }
}

const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;

function hash3(d, p) {
  return ((d[p] << 10) ^ (d[p + 1] << 5) ^ d[p + 2]) & HASH_MASK;
}

/**
 * Longest match at every position (hash chains, most recent first, within
 * the 32 KiB window). Returns { mLen, mDist } (0 when there is no match of
 * at least 3). The chain search stops early on a match of `goodLen` or more.
 */
function findMatches(data, maxChain, goodLen) {
  const n = data.length;
  const mLen = new Uint16Array(n);
  const mDist = new Uint16Array(n);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  for (let p = 0; p + 2 < n; p++) {
    const h = hash3(data, p);
    let best = 0;
    let bestDist = 0;
    let cand = head[h];
    let chain = 0;
    const maxL = Math.min(258, n - p);
    while (cand >= 0 && chain < maxChain) {
      const dist = p - cand;
      if (dist > 32768) break;
      let l = 0;
      if (data[cand] === data[p]) {
        l = 1;
        while (l + 4 <= maxL) {
          const a = data[cand + l] | (data[cand + l + 1] << 8) | (data[cand + l + 2] << 16) | (data[cand + l + 3] << 24);
          const b = data[p + l] | (data[p + l + 1] << 8) | (data[p + l + 2] << 16) | (data[p + l + 3] << 24);
          if (a !== b) break;
          l += 4;
        }
        while (l < maxL && data[cand + l] === data[p + l]) l++;
      }
      if (l > best || (l === best && dist < bestDist)) {
        best = l;
        bestDist = dist;
        if (l >= goodLen) break;
      }
      cand = prev[cand];
      chain++;
    }
    if (best >= 3) {
      mLen[p] = best;
      mDist[p] = bestDist;
    }
    prev[p] = head[h];
    head[h] = p;
  }
  return { mLen, mDist };
}

/** Bit costs of each symbol from code lengths (unused symbols cost `fallback`). */
function bitsFromLengths(len, size, fallback) {
  const bits = new Float64Array(size);
  for (let i = 0; i < size; i++) bits[i] = len[i] > 0 ? len[i] : fallback;
  return bits;
}

/**
 * Greedy parse of one block, only to seed symbol frequencies: walk the block
 * with lazy matching (a match at the next position that is longer wins).
 */
function greedyParse(data, start, end, mLen, mDist, litFreq, distFreq) {
  let i = start;
  while (i < end) {
    const m = mLen[i];
    let useMatch = false;
    if (m >= 3) {
      const m2 = i + 1 < end ? mLen[i + 1] : 0;
      if (m2 <= m) useMatch = true;
    }
    if (useMatch) {
      litFreq[257 + LEN_SYM[m]]++;
      distFreq[DIST_SYM[mDist[i]]]++;
      i += m;
    } else {
      litFreq[data[i]]++;
      i++;
    }
  }
  litFreq[256]++;
}

/**
 * Optimal parse of one block by dynamic programming: the cheapest path in
 * bits from the block start to its end, where a literal costs its code
 * length and a match costs its length code plus extra bits plus its
 * distance code plus extra bits. Match lengths are tried per length-symbol
 * range (the longest length of each range dominates the rest of the range).
 * Returns tokens as parallel arrays: a = literal byte or match length,
 * b = 0 or match distance.
 */
function dpParse(data, start, end, mLen, mDist, litLen, distLen) {
  const n = end - start;
  const litBits = bitsFromLengths(litLen, 286, 15);
  const distBits = bitsFromLengths(distLen, 30, 15);
  const cost = new Float64Array(n + 1).fill(Infinity);
  const choiceLen = new Uint16Array(n + 1);
  const choiceDist = new Uint16Array(n + 1);
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    const base = cost[i];
    if (base === Infinity) continue;
    const pos = start + i;
    const lc = base + litBits[data[pos]];
    if (lc < cost[i + 1]) {
      cost[i + 1] = lc;
      choiceLen[i + 1] = 0;
    }
    const m = mLen[pos];
    if (m >= 3) {
      const d = mDist[pos];
      const dsym = DIST_SYM[d];
      const dc = distBits[dsym] + DIST_EXTRA[dsym];
      let L = 3;
      while (L <= m) {
        const s = LEN_SYM[L];
        const hi = Math.min(m, LEN_HI[s]);
        const c = base + litBits[257 + s] + LEN_EXTRA[s] + dc;
        if (c < cost[i + hi]) {
          cost[i + hi] = c;
          choiceLen[i + hi] = hi;
          choiceDist[i + hi] = d;
        }
        L = hi + 1;
      }
    }
  }
  const a = new Int32Array(n + 1);
  const b = new Int32Array(n + 1);
  let count = 0;
  let j = n;
  while (j > 0) {
    const L = choiceLen[j];
    if (L === 0) {
      a[count] = data[start + j - 1];
      b[count] = 0;
      count++;
      j -= 1;
    } else {
      a[count] = L;
      b[count] = choiceDist[j];
      count++;
      j -= L;
    }
  }
  a.subarray(0, count).reverse();
  b.subarray(0, count).reverse();
  return { a: a.subarray(0, count), b: b.subarray(0, count), count };
}

/** Symbol frequencies of a token sequence. */
function freqsFromTokens(tokens, litFreq, distFreq) {
  litFreq.fill(0);
  distFreq.fill(0);
  for (let t = 0; t < tokens.count; t++) {
    if (tokens.b[t] === 0) litFreq[tokens.a[t]]++;
    else {
      litFreq[257 + LEN_SYM[tokens.a[t]]]++;
      distFreq[DIST_SYM[tokens.b[t]]]++;
    }
  }
  litFreq[256]++;
}

/** Write one dynamic-Huffman DEFLATE block. */
function emitBlock(writer, tokens, litLen, distLen, isLast) {
  let numLit = 257;
  for (let i = 285; i >= 257; i--) {
    if (litLen[i] > 0) {
      numLit = i + 1;
      break;
    }
  }
  let numDist = 1;
  for (let i = 29; i >= 0; i--) {
    if (distLen[i] > 0) {
      numDist = i + 1;
      break;
    }
  }
  // Run-length encode the lit+dist code lengths (codes 16/17/18).
  const seqLen = numLit + numDist;
  const seq = new Uint8Array(seqLen);
  seq.set(litLen.subarray(0, numLit), 0);
  seq.set(distLen.subarray(0, numDist), numLit);
  const clFreq = new Int32Array(19);
  const items = [];
  let i = 0;
  while (i < seqLen) {
    const v = seq[i];
    if (v === 0) {
      let run = 0;
      while (i + run < seqLen && seq[i + run] === 0) run++;
      let r = run;
      while (r >= 11) {
        const take = Math.min(r, 138);
        items.push(18, take - 11);
        clFreq[18]++;
        r -= take;
      }
      if (r >= 3) {
        items.push(17, r - 3);
        clFreq[17]++;
        r = 0;
      }
      while (r > 0) {
        items.push(0, 0);
        clFreq[0]++;
        r--;
      }
      i += run;
    } else {
      items.push(v, 0);
      clFreq[v]++;
      let run = 1;
      while (i + run < seqLen && seq[i + run] === v) run++;
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(r, 6);
        items.push(16, take - 3);
        clFreq[16]++;
        r -= take;
      }
      while (r > 0) {
        items.push(v, 0);
        clFreq[v]++;
        r--;
      }
      i += run;
    }
  }
  const clLen = codeLengths(clFreq, 7);
  const cl = canonicalCodes(clLen);
  const lit = canonicalCodes(litLen);
  const dist = canonicalCodes(distLen);
  let numCl = 4;
  for (let k = 18; k >= 4; k--) {
    if (clLen[CL_ORDER[k]] > 0) {
      numCl = k + 1;
      break;
    }
  }
  writer.writeBits(isLast ? 1 : 0, 1);
  writer.writeBits(2, 2); // dynamic Huffman block
  writer.writeBits(numLit - 257, 5);
  writer.writeBits(numDist - 1, 5);
  writer.writeBits(numCl - 4, 4);
  for (let k = 0; k < numCl; k++) writer.writeBits(clLen[CL_ORDER[k]], 3);
  for (let t = 0; t < items.length; t += 2) {
    const sym = items[t];
    writer.writeCode(cl.rev[sym], clLen[sym]);
    if (sym === 16) writer.writeBits(items[t + 1], 2);
    else if (sym === 17) writer.writeBits(items[t + 1], 3);
    else if (sym === 18) writer.writeBits(items[t + 1], 7);
  }
  for (let t = 0; t < tokens.count; t++) {
    if (tokens.b[t] === 0) {
      writer.writeCode(lit.rev[tokens.a[t]], litLen[tokens.a[t]]);
    } else {
      const lenVal = tokens.a[t];
      const s = LEN_SYM[lenVal];
      writer.writeCode(lit.rev[257 + s], litLen[257 + s]);
      writer.writeBits(lenVal - LEN_BASE[s], LEN_EXTRA[s]);
      const dsym = DIST_SYM[tokens.b[t]];
      writer.writeCode(dist.rev[dsym], distLen[dsym]);
      writer.writeBits(tokens.b[t] - DIST_BASE[dsym], DIST_EXTRA[dsym]);
    }
  }
  writer.writeCode(lit.rev[256], litLen[256]);
}

/** One block: greedy frequencies, two optimal parses, emit with final lengths. */
function deflateBlock(data, start, end, mLen, mDist, writer, isLast) {
  const litFreq = new Int32Array(286);
  const distFreq = new Int32Array(30);
  greedyParse(data, start, end, mLen, mDist, litFreq, distFreq);
  let litLen = codeLengths(litFreq, 15);
  let distLen = codeLengths(distFreq, 15);
  let tokens = dpParse(data, start, end, mLen, mDist, litLen, distLen);
  freqsFromTokens(tokens, litFreq, distFreq);
  litLen = codeLengths(litFreq, 15);
  distLen = codeLengths(distFreq, 15);
  tokens = dpParse(data, start, end, mLen, mDist, litLen, distLen);
  freqsFromTokens(tokens, litFreq, distFreq);
  if (distFreq.every((f) => f === 0)) distFreq[0] = 1;
  litLen = codeLengths(litFreq, 15);
  distLen = codeLengths(distFreq, 15);
  emitBlock(writer, tokens, litLen, distLen, isLast);
}

/**
 * A zlib stream of `data` from the custom optimal-parsing deflate, in
 * blocks of at most BLOCK bytes so each region gets its own Huffman tables.
 * Match search depth is bounded by the data size and by an early exit on a
 * good match (a work budget, never the clock, so the output is identical
 * on every run).
 */
const OPT_BLOCK = 262144;

function optimalDeflate(data) {
  const n = data.length;
  if (n === 0) return null;
  const maxChain = 128;
  const { mLen, mDist } = findMatches(data, maxChain, 32);
  const writer = new BitWriter();
  const nBlocks = Math.ceil(n / OPT_BLOCK);
  for (let b = 0; b < nBlocks; b++) {
    const start = b * OPT_BLOCK;
    const end = Math.min(n, (b + 1) * OPT_BLOCK);
    deflateBlock(data, start, end, mLen, mDist, writer, b === nBlocks - 1);
  }
  const body = writer.finish();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(body, 2);
  new DataView(out.buffer).setUint32(2 + body.length, adler32(data));
  return out;
}

/* ------------------------------------------------------------------ */
/* Screening: forms and filter choices, weighed by zlib                */
/* ------------------------------------------------------------------ */
const SCREEN_OPTS = { level: 6, memLevel: 8 };
const FINAL_OPTS = { level: 9, memLevel: 9 };

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    const byCount = paletteForm(rgba, colours, 'count');
    forms.push({ ...byCount, filters: [0] });
    const byLum = paletteForm(rgba, colours, 'luminance');
    forms.push({ ...byLum, filters: [0, 'minsum', 'brute'] });
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({
    colourType: ct,
    bpp,
    samples: samplesOf(rgba, ct),
    plte: null,
    trns,
    filters: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'],
  });
  return forms;
}

function chunkOverhead(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

/**
 * Pick the smallest (form, filter choice) by zlib level 6, then encode the
 * winner (and, for smaller data, the runner-up when it is close) with every
 * deflate available — zlib level 6, zlib level 9 and the custom optimal
 * parser — and keep the smallest stream together with the form it belongs
 * to. The custom parser is guarded: any failure in it falls back to zlib.
 */
function squeeze(rgba, width, height) {
  const trials = [];
  for (const form of formsOf(rgba)) {
    const overhead = chunkOverhead(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN_OPTS);
      trials.push({ form, choice, data, bytes: zlib.length + overhead });
    }
  }
  trials.sort((x, y) => x.bytes - y.bytes);
  const best = trials[0];
  const candidates = [best];
  if (trials.length > 1 && trials[1].bytes <= best.bytes * 1.01 && trials[1].data.length <= 1200000) {
    candidates.push(trials[1]);
  }
  let winner = null;
  for (const trial of candidates) {
    let stream = deflateSync(trial.data, FINAL_OPTS);
    const z6 = deflateSync(trial.data, SCREEN_OPTS);
    if (z6.length < stream.length) stream = z6;
    let custom = null;
    try {
      custom = optimalDeflate(trial.data);
    } catch {
      custom = null;
    }
    if (custom !== null && custom.length < stream.length) stream = custom;
    const total = stream.length + chunkOverhead(trial.form);
    if (winner === null || total < winner.total) {
      winner = { form: trial.form, stream, total };
    }
  }
  return assemblePng(width, height, winner.form.colourType, winner.form.plte, winner.form.trns, winner.stream);
}

/* ------------------------------------------------------------------ */
/* Main                                                                */
/* ------------------------------------------------------------------ */
function main() {
  for (const id of readdirSync(INPUT).sort()) {
    const image = decodePng(new Uint8Array(readFileSync(join(INPUT, id, 'image.png'))));
    if (image.width !== W || image.height !== H) throw new Error(`${id}: not ${W}x${H}`);
    mkdirSync(join(OUTPUT, id), { recursive: true });
    writeFileSync(join(OUTPUT, id, 'image.png'), squeeze(image.rgba, image.width, image.height));
  }
}

// Run the main loop only when executed directly (node /bot/main.ts); when
// imported, the functions above are available for testing instead.
if (process.argv[1] !== undefined && process.argv[1].endsWith('main.ts')) {
  main();
}

export { decodePng, squeeze, optimalDeflate, codeLengths, filtered, formsOf };
