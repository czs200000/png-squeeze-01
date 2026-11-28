// png-squeeze-01: squeeze a 1280x720 RGBA screenshot into the smallest lossless PNG.
//
// Written from scratch. Strategy:
//   1. Decode the input PNG to raw RGBA (any of colour types 0/2/3/4/6, 8-bit).
//   2. Analyse: distinct colours + counts, all-opaque?, all-grey?, and the single
//      fully-transparent colour value (if every non-opaque pixel shares it).
//   3. Forms, each screened by real zlib output:
//        - palette (<=256 colours), ordered by count and by luminance, transparent
//          entries first so tRNS stays short;
//        - grey (type 0) / grey+alpha (type 4) when every pixel is grey;
//        - RGB (type 2) with a tRNS key when a single transparent value exists,
//          RGBA (type 6) otherwise. (Palette images that are not grey skip the
//          channel forms: a palette is a third of the bytes or less.)
//   4. Filter choices per form: fixed 0/1/2/4, per-row minimum-sum, per-row
//      fewest-distinct-byte-pairs, and per-row brute force (each filter trial
//      compressed at zlib level 4 with the previous 32 KiB as dictionary).
//      Screened at zlib level 6; the winner is re-deflated at level 9.
//   5. Write /output/<id>/image.png for every /input/<id>/image.png.
//
// Deterministic: no clock, no randomness, no environment reads beyond the two
// input/output directory variables. Node 22 stdlib only.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import zlib from 'node:zlib';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------- CRC32
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function pngFile(width, height, colourType, extraChunks, idat) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colourType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr)];
  for (const [type, data] of extraChunks) parts.push(chunk(type, data));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------- PNG decode
const BPP = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// Decode a non-interlaced 8-bit PNG of colour type 0/2/3/4/6 to RGBA.
function decodePng(buf) {
  if (buf.length < 8 || buf[0] !== 0x89 || buf[1] !== 0x50) throw new Error('not a PNG');
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colourType = 0;
  let interlace = 0;
  const idatParts = [];
  let palette = null;
  let trns = null;
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colourType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'PLTE') {
      palette = Buffer.from(data);
    } else if (type === 'tRNS') {
      trns = Buffer.from(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0 || !(colourType in BPP)) {
    throw new Error(`unsupported PNG: bitDepth ${bitDepth} colourType ${colourType} interlace ${interlace}`);
  }
  const raw = zlib.inflateSync(Buffer.concat(idatParts));
  const bpp = BPP[colourType];
  const stride = width * bpp;
  const rgba = new Uint8Array(width * height * 4);
  let prev = new Uint8Array(stride);
  let src = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[src++];
    const recon = new Uint8Array(stride);
    for (let i = 0; i < stride; i++) {
      const v = raw[src + i];
      const a = i >= bpp ? recon[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let r;
      if (filter === 0) r = v;
      else if (filter === 1) r = v + a;
      else if (filter === 2) r = v + b;
      else if (filter === 3) r = v + ((a + b) >> 1);
      else if (filter === 4) r = v + paeth(a, b, c);
      else throw new Error(`bad filter ${filter}`);
      recon[i] = r & 0xff;
    }
    src += stride;
    const dst = y * width * 4;
    if (colourType === 6) {
      rgba.set(recon, dst);
    } else if (colourType === 2) {
      for (let x = 0; x < width; x++) {
        rgba[dst + x * 4] = recon[x * 3];
        rgba[dst + x * 4 + 1] = recon[x * 3 + 1];
        rgba[dst + x * 4 + 2] = recon[x * 3 + 2];
        rgba[dst + x * 4 + 3] = 255;
      }
    } else if (colourType === 0) {
      for (let x = 0; x < width; x++) {
        const g = recon[x];
        rgba[dst + x * 4] = g;
        rgba[dst + x * 4 + 1] = g;
        rgba[dst + x * 4 + 2] = g;
        rgba[dst + x * 4 + 3] = 255;
      }
    } else if (colourType === 4) {
      for (let x = 0; x < width; x++) {
        const g = recon[x * 2];
        rgba[dst + x * 4] = g;
        rgba[dst + x * 4 + 1] = g;
        rgba[dst + x * 4 + 2] = g;
        rgba[dst + x * 4 + 3] = recon[x * 2 + 1];
      }
    } else if (colourType === 3) {
      if (!palette) throw new Error('palette image without PLTE');
      for (let x = 0; x < width; x++) {
        const idx = recon[x];
        rgba[dst + x * 4] = palette[idx * 3];
        rgba[dst + x * 4 + 1] = palette[idx * 3 + 1];
        rgba[dst + x * 4 + 2] = palette[idx * 3 + 2];
        rgba[dst + x * 4 + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
    prev = recon;
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- analysis
function analyse(rgba) {
  const n = rgba.length / 4;
  const counts = new Map();
  let many = false;
  let allOpaque = true;
  let allGrey = true;
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const a = rgba[i * 4 + 3];
    if (a !== 255) allOpaque = false;
    if (r !== g || g !== b) allGrey = false;
    if (!many) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      const k = counts.get(key);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else {
        counts.set(key, k + 1);
      }
    }
  }
  // The single fully-transparent colour value, when every non-opaque pixel is
  // exactly it at alpha 0 and no opaque pixel uses that value; else null.
  let key = null;
  if (!allOpaque) {
    let tv = -1;
    let ok = true;
    for (let i = 0; i < n && ok; i++) {
      const a = rgba[i * 4 + 3];
      if (a === 255) continue;
      if (a !== 0) { ok = false; break; }
      const v = allGrey ? rgba[i * 4] : (rgba[i * 4] << 16) | (rgba[i * 4 + 1] << 8) | rgba[i * 4 + 2];
      if (tv === -1) tv = v;
      else if (tv !== v) ok = false;
    }
    if (ok && tv !== -1) {
      for (let i = 0; i < n; i++) {
        if (rgba[i * 4 + 3] !== 255) continue;
        const v = allGrey ? rgba[i * 4] : (rgba[i * 4] << 16) | (rgba[i * 4 + 1] << 8) | rgba[i * 4 + 2];
        if (v === tv) { ok = false; break; }
      }
    }
    if (ok && tv !== -1) key = tv;
  }
  const colours = many ? null : [...counts.entries()].map(([word, count]) => ({
    r: (word >>> 24) & 0xff,
    g: (word >>> 16) & 0xff,
    b: (word >>> 8) & 0xff,
    a: word & 0xff,
    word,
    count,
  }));
  return { allOpaque, allGrey, colours, transparentKey: key };
}

// ---------------------------------------------------------------- filtering
// Filter one row; out has length stride. Returns sum of |signed byte|.
function filterRow(row, prev, bpp, type, out) {
  const n = row.length;
  let sum = 0;
  if (type === 0) {
    out.set(row);
    for (let i = 0; i < n; i++) { const s = row[i] >= 128 ? row[i] - 256 : row[i]; sum += s < 0 ? -s : s; }
  } else if (type === 1) {
    for (let i = 0; i < n; i++) {
      const v = (row[i] - (i >= bpp ? row[i - bpp] : 0)) & 0xff;
      out[i] = v;
      const s = v >= 128 ? v - 256 : v;
      sum += s < 0 ? -s : s;
    }
  } else if (type === 2) {
    for (let i = 0; i < n; i++) {
      const v = (row[i] - prev[i]) & 0xff;
      out[i] = v;
      const s = v >= 128 ? v - 256 : v;
      sum += s < 0 ? -s : s;
    }
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? row[i - bpp] : 0;
      const v = (row[i] - ((left + prev[i]) >> 1)) & 0xff;
      out[i] = v;
      const s = v >= 128 ? v - 256 : v;
      sum += s < 0 ? -s : s;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? row[i - bpp] : 0;
      const up = prev[i];
      const upLeft = i >= bpp ? prev[i - bpp] : 0;
      const v = (row[i] - paeth(left, up, upLeft)) & 0xff;
      out[i] = v;
      const s = v >= 128 ? v - 256 : v;
      sum += s < 0 ? -s : s;
    }
  }
  return sum;
}

// Distinct adjacent byte pairs in a filtered row (lower is better).
const PAIR_SEEN = new Uint32Array(65536);
let pairStamp = 0;
function pairsOf(row) {
  const stamp = ++pairStamp;
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (PAIR_SEEN[pair] !== stamp) {
      PAIR_SEEN[pair] = stamp;
      n++;
    }
  }
  return n;
}

const BRUTE_CONTEXT = 32768;

// Build the filtered stream for one form under one filter choice.
// `samples` is the image's channel bytes (height rows of width*bpp).
// choice: a fixed filter number, or 'minsum' | 'pairs' | 'brute'.
function buildFiltered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const out = new Uint8Array(height * (stride + 1));
  const trials = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trials.push(row);
  }
  const prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      out[at] = choice;
      filterRow(cur, prev, bpp, choice, out.subarray(at + 1, at + 1 + stride));
    } else {
      let type = 0;
      let best = Infinity;
      for (let t = 0; t < 5; t++) {
        const rowOut = trials[t].subarray(1);
        filterRow(cur, prev, bpp, t, rowOut);
        let cost;
        if (choice === 'minsum') {
          cost = 0;
          for (let i = 0; i < rowOut.length; i++) { const s = rowOut[i] >= 128 ? rowOut[i] - 256 : rowOut[i]; cost += s < 0 ? -s : s; }
        } else if (choice === 'pairs') {
          cost = pairsOf(rowOut);
        } else {
          // brute: compress this trial row at level 4, dictionary = previous 32 KiB
          const before = out.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
          cost = zlib.deflateSync(trials[t], before.length === 0
            ? { level: 4, memLevel: 9 }
            : { level: 4, memLevel: 9, dictionary: before }).length;
        }
        if (cost < best) {
          best = cost;
          type = t;
        }
      }
      out.set(trials[type], at);
    }
    prev.set(cur);
  }
  return out;
}

// ---------------------------------------------------------------- forms
function samplesOf(rgba, ct) {
  const n = rgba.length / 4;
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

// Palette entries ordered with transparent ones first, then by `order`
// ('count' or 'luminance'). Returns { plte, trns, indices }.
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
  const n = rgba.length / 4;
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const key = (rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3];
    indices[i] = index.get(key);
  }
  return { plte, trns, indices };
}

function formsOf(image, info) {
  const { width, height, rgba } = image;
  const forms = [];
  if (info.colours !== null) {
    for (const [order, filters] of [['count', [0]], ['luminance', [0, 'minsum', 'brute']]]) {
      const p = paletteForm(rgba, info.colours, order);
      forms.push({
        colourType: 3, bpp: 1, samples: p.indices,
        extra: [['PLTE', Buffer.from(p.plte)]].concat(p.trns ? [['tRNS', Buffer.from(p.trns)]] : []),
        filters,
      });
    }
    if (!info.allGrey) return forms;
  }
  const key = info.transparentKey;
  let ct;
  let trns = null;
  if (info.allGrey) {
    ct = info.allOpaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = info.allOpaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({
    colourType: ct, bpp, samples: samplesOf(rgba, ct),
    extra: trns ? [['tRNS', Buffer.from(trns)]] : [],
    filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'],
  });
  return forms;
}

// ---------------------------------------------------------------- encode
const SCREEN = { level: 6, memLevel: 8 };

function encodeBest(image) {
  const { width, height } = image;
  const info = analyse(image.rgba);
  let best = null; // { bytes, data, form }
  let second = null;
  for (const form of formsOf(image, info)) {
    const chunkBytes = form.extra.reduce((s, [, d]) => s + 12 + d.length, 0);
    for (const choice of form.filters) {
      const data = buildFiltered(form.samples, width, height, form.bpp, choice);
      const idat = zlib.deflateSync(data, SCREEN);
      const bytes = idat.length + chunkBytes;
      if (best === null || bytes < best.bytes) {
        second = best;
        best = { bytes, data, form };
      } else if (second === null || bytes < second.bytes) {
        second = { bytes, data, form };
      }
    }
  }
  // Final write: the two best screened candidates, each deflated at level 9
  // under a few settings; keep whichever file is smallest. (Level 6 screening
  // and level 9 do not always rank candidates the same way.)
  const zlibConsts = zlib.constants;
  const finalOpts = [
    { level: 9, memLevel: 9 },
    { level: 9, memLevel: 9, strategy: zlibConsts.Z_FILTERED },
    { level: 9, memLevel: 8 },
  ];
  let out = null;
  for (const cand of [best, second]) {
    if (cand === null) continue;
    for (const opts of finalOpts) {
      const idat = zlib.deflateSync(cand.data, opts);
      const file = pngFile(width, height, cand.form.colourType, cand.form.extra, idat);
      if (out === null || file.length < out.length) out = file;
    }
  }
  return out;
}

// ---------------------------------------------------------------- main
function main() {
  const ids = readdirSync(INPUT_DIR).sort();
  for (const id of ids) {
    const image = decodePng(readFileSync(join(INPUT_DIR, id, 'image.png')));
    const out = encodeBest(image);
    mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
    writeFileSync(join(OUTPUT_DIR, id, 'image.png'), out);
  }
}

main();
