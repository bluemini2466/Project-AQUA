#!/usr/bin/env node
/**
 * Deterministic generator for `build/icon.ico` (PUBLIC edition).
 * Follows the Windows Vista+ ICO standard:
 *   - 16, 32, 48, 64, 128 px: 32-bit BGRA DIB (BITMAPINFOHEADER + XOR BGRA + 1-bit AND mask)
 *   - 256 px: 32-bit RGBA PNG
 * Uses zero private assets and zero third-party dependencies.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const outPath = path.resolve(__dirname, '..', 'build', 'icon.ico');

const SIZES = [16, 32, 48, 64, 128, 256];

function clampByte(v) {
  return Math.max(0, Math.min(255, Math.round(v)));
}

function renderPixelRGBA(x, y, size) {
  const nx = ((x + 0.5) / size) * 2 - 1;
  const ny = ((y + 0.5) / size) * 2 - 1;
  const ax = Math.abs(nx);
  const ay = Math.abs(ny);

  // Rounded-squircle outer mask
  const cornerRadius = 0.42;
  const qx = Math.max(ax - (0.94 - cornerRadius), 0);
  const qy = Math.max(ay - (0.94 - cornerRadius), 0);
  const distOuter = Math.hypot(qx, qy) - cornerRadius;
  const aa = 2.0 / size;

  if (distOuter > aa) {
    return [0, 0, 0, 0];
  }
  const outerAlpha = distOuter > -aa ? clampByte(((aa - distOuter) / (2 * aa)) * 255) : 255;

  // Deep ocean radial background (#050a18 -> #0c1f3f)
  const rad = Math.hypot(nx, ny);
  const bgT = Math.max(0, 1 - rad * 0.85);
  let r = 5 + bgT * 12;
  let g = 10 + bgT * 32;
  let b = 24 + bgT * 58;

  // Subtle cyan halo ring
  const ringDist = Math.abs(rad - 0.66);
  if (ringDist < 0.06) {
    const k = (1 - ringDist / 0.06) * 0.55;
    r = r * (1 - k) + 56 * k;
    g = g * (1 - k) + 189 * k;
    b = b * (1 - k) + 248 * k;
  }

  // Stylized AQUA diamond-drop crest in center (#38bdf8 -> #bae6fd)
  const diamond = ax * 1.25 + (ny > 0 ? ny * 0.95 : -ny * 0.78);
  if (diamond < 0.48) {
    const edge = Math.min(1, (0.48 - diamond) / Math.max(aa * 1.5, 0.02));
    const highlight = Math.max(0, 1 - Math.hypot(nx + 0.1, ny + 0.14) * 1.6);
    const cr = 56 + highlight * 130;
    const cg = 189 + highlight * 45;
    const cb = 248 + highlight * 7;
    r = r * (1 - edge) + cr * edge;
    g = g * (1 - edge) + cg * edge;
    b = b * (1 - edge) + cb * edge;
  }

  return [clampByte(r), clampByte(g), clampByte(b), outerAlpha];
}

function buildRgbaBitmap(size) {
  const rgba = Buffer.alloc(size * size * 4);
  let offset = 0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const [r, g, b, a] = renderPixelRGBA(x, y, size);
      rgba[offset++] = r;
      rgba[offset++] = g;
      rgba[offset++] = b;
      rgba[offset++] = a;
    }
  }
  return rgba;
}

function encodeDibFrame(size, rgba) {
  const xorSize = size * size * 4;
  const andRowBytes = Math.ceil(size / 32) * 4;
  const andSize = andRowBytes * size;
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0); // biSize
  header.writeInt32LE(size, 4); // biWidth
  header.writeInt32LE(size * 2, 8); // biHeight (XOR + AND)
  header.writeUInt16LE(1, 12); // biPlanes
  header.writeUInt16LE(32, 14); // biBitCount
  header.writeUInt32LE(0, 16); // biCompression = BI_RGB
  header.writeUInt32LE(xorSize + andSize, 20); // biSizeImage

  const xorBuf = Buffer.alloc(xorSize);
  const andBuf = Buffer.alloc(andSize, 0);

  // Bottom-up scanlines for Windows DIB
  for (let y = 0; y < size; y++) {
    const srcY = size - 1 - y;
    for (let x = 0; x < size; x++) {
      const srcIdx = (srcY * size + x) * 4;
      const dstIdx = (y * size + x) * 4;
      const r = rgba[srcIdx];
      const g = rgba[srcIdx + 1];
      const b = rgba[srcIdx + 2];
      const a = rgba[srcIdx + 3];
      xorBuf[dstIdx] = b;
      xorBuf[dstIdx + 1] = g;
      xorBuf[dstIdx + 2] = r;
      xorBuf[dstIdx + 3] = a;
      if (a === 0) {
        const byteIdx = y * andRowBytes + (x >> 3);
        andBuf[byteIdx] |= 0x80 >> (x & 7);
      }
    }
  }

  return Buffer.concat([header, xorBuf, andBuf]);
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(typeStr, dataBuf) {
  const typeBuf = Buffer.from(typeStr, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(dataBuf.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, dataBuf])), 0);
  return Buffer.concat([lenBuf, typeBuf, dataBuf, crcBuf]);
}

function encodePngFrame(size, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rowStride = size * 4 + 1;
  const rawScanlines = Buffer.alloc(rowStride * size);
  for (let y = 0; y < size; y++) {
    const rowStart = y * rowStride;
    rawScanlines[rowStart] = 0; // Filter type None
    rgba.copy(rawScanlines, rowStart + 1, y * size * 4, (y + 1) * size * 4);
  }
  const compressed = zlib.deflateSync(rawScanlines, { level: 9 });

  return Buffer.concat([
    sig,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function buildIcoBuffer() {
  const frames = SIZES.map((size) => {
    const rgba = buildRgbaBitmap(size);
    const data = size >= 256 ? encodePngFrame(size, rgba) : encodeDibFrame(size, rgba);
    return { size, data };
  });

  const iconDir = Buffer.alloc(6);
  iconDir.writeUInt16LE(0, 0); // reserved
  iconDir.writeUInt16LE(1, 2); // type = 1 (ICO)
  iconDir.writeUInt16LE(frames.length, 4);

  const entries = Buffer.alloc(frames.length * 16);
  let dataOffset = 6 + frames.length * 16;

  frames.forEach((frame, idx) => {
    const base = idx * 16;
    entries[base] = frame.size >= 256 ? 0 : frame.size;
    entries[base + 1] = frame.size >= 256 ? 0 : frame.size;
    entries[base + 2] = 0;
    entries[base + 3] = 0;
    entries.writeUInt16LE(1, base + 4); // planes
    entries.writeUInt16LE(32, base + 6); // bpp
    entries.writeUInt32LE(frame.data.length, base + 8);
    entries.writeUInt32LE(dataOffset, base + 12);
    dataOffset += frame.data.length;
  });

  return Buffer.concat([iconDir, entries, ...frames.map((f) => f.data)]);
}

fs.mkdirSync(path.dirname(outPath), { recursive: true });
const ico = buildIcoBuffer();
fs.writeFileSync(outPath, ico);
console.log(`[generate-icon] Wrote ${outPath} (${ico.length} bytes, sizes=${SIZES.join(',')})`);
