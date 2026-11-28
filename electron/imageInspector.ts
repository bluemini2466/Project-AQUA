import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';

export const MAX_IMAGE_WIDTH = 4096;
export const MAX_IMAGE_HEIGHT = 4096;
export const MAX_IMAGE_PIXELS = 16_777_216;
export const MAX_ANIMATION_FRAMES = 120;
export const MAX_SINGLE_IMAGE_BYTES = 32 * 1024 * 1024;
export const MAX_STRUCTURAL_ITERATIONS = 4096;
export const MAX_GIF_SUBBLOCKS = 200_000;

export type ImageFormat = 'png' | 'jpeg' | 'webp' | 'gif';

export type ImageSecurityErrorCode =
  | 'IMAGE_NOT_FOUND'
  | 'IMAGE_UNSAFE_FILE'
  | 'IMAGE_TOO_LARGE'
  | 'IMAGE_DISALLOWED_FORMAT'
  | 'IMAGE_MAGIC_MISMATCH'
  | 'IMAGE_CORRUPT_STRUCTURE'
  | 'IMAGE_DIMENSIONS_EXCEEDED'
  | 'IMAGE_PIXELS_EXCEEDED'
  | 'IMAGE_TOO_MANY_FRAMES';

export class ImageSecurityError extends Error {
  readonly code: ImageSecurityErrorCode;

  constructor(code: ImageSecurityErrorCode, message: string) {
    super(message);
    this.name = 'ImageSecurityError';
    this.code = code;
  }
}

export interface InspectedRasterImage {
  format: ImageFormat;
  width: number;
  height: number;
  pixels: number;
  frames: number;
  animated: boolean;
  fileSize: number;
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_COLOR_DEPTHS: Record<number, Set<number>> = {
  0: new Set([1, 2, 4, 8, 16]),
  2: new Set([8, 16]),
  3: new Set([1, 2, 4, 8]),
  4: new Set([8, 16]),
  6: new Set([8, 16]),
};

const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3,
  0xc5, 0xc6, 0xc7,
  0xc9, 0xca, 0xcb,
  0xcd, 0xce, 0xcf,
]);

function expectedFormatFromExt(ext: string): ImageFormat {
  const lower = ext.toLowerCase();
  if (lower === '.png') return 'png';
  if (lower === '.jpg' || lower === '.jpeg') return 'jpeg';
  if (lower === '.webp') return 'webp';
  if (lower === '.gif') return 'gif';
  throw new ImageSecurityError('IMAGE_DISALLOWED_FORMAT', `Unsupported image extension: ${ext}`);
}

function assertDimensionsWithinLimit(width: number, height: number, label: string): number {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new ImageSecurityError(
      'IMAGE_CORRUPT_STRUCTURE',
      `${label}: invalid image dimensions (${width}x${height})`,
    );
  }
  if (width > MAX_IMAGE_WIDTH || height > MAX_IMAGE_HEIGHT) {
    throw new ImageSecurityError(
      'IMAGE_DIMENSIONS_EXCEEDED',
      `${label}: dimensions ${width}x${height} exceed ${MAX_IMAGE_WIDTH}x${MAX_IMAGE_HEIGHT}`,
    );
  }
  const pixels = width * height;
  if (pixels > MAX_IMAGE_PIXELS) {
    throw new ImageSecurityError(
      'IMAGE_PIXELS_EXCEEDED',
      `${label}: pixel count ${pixels} exceeds ${MAX_IMAGE_PIXELS}`,
    );
  }
  return pixels;
}

function readExactAt(fd: number, len: number, pos: number, fileSize: number, label: string): Buffer {
  if (pos < 0 || len < 0 || pos + len > fileSize) {
    throw new ImageSecurityError(
      'IMAGE_CORRUPT_STRUCTURE',
      `${label}: unexpected EOF or out-of-bounds read at ${pos}+${len} (size=${fileSize})`,
    );
  }
  if (len === 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(len);
  let got = 0;
  while (got < len) {
    const n = fs.readSync(fd, buf, got, len - got, pos + got);
    if (n <= 0) {
      throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: truncated read at ${pos + got}`);
    }
    got += n;
  }
  return buf;
}

function inspectPngStructure(fd: number, fileSize: number, label: string): InspectedRasterImage {
  if (fileSize < 8 + 12 + 13 + 12) {
    throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: file too small for PNG`);
  }
  const sig = readExactAt(fd, 8, 0, fileSize, label);
  if (!sig.equals(PNG_SIG)) {
    throw new ImageSecurityError('IMAGE_MAGIC_MISMATCH', `${label}: invalid PNG signature`);
  }

  let offset = 8;
  let chunkCount = 0;
  let width = 0;
  let height = 0;
  let sawIHDR = false;
  let sawIEND = false;
  let totalIdatBytes = 0;
  let frames = 1;
  let animated = false;

  const streamBuf = Buffer.allocUnsafe(64 * 1024);

  while (offset < fileSize) {
    chunkCount += 1;
    if (chunkCount > MAX_STRUCTURAL_ITERATIONS) {
      throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: PNG chunk count exceeds ${MAX_STRUCTURAL_ITERATIONS}`);
    }
    if (offset + 12 > fileSize) {
      throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: truncated PNG chunk header`);
    }

    const header = readExactAt(fd, 8, offset, fileSize, label);
    const length = header.readUInt32BE(0);
    const typeBuf = header.subarray(4, 8);
    const type = typeBuf.toString('latin1');

    if (length > 0x7fffffff || offset + 12 + length > fileSize) {
      throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: invalid PNG chunk '${type}' length ${length}`);
    }

    // Stream-verify chunk CRC32 (type + payload) without buffering whole large chunks
    let crc = zlib.crc32(typeBuf, 0);
    let rem = length;
    let payloadPos = offset + 8;
    while (rem > 0) {
      const toRead = Math.min(streamBuf.length, rem);
      const n = fs.readSync(fd, streamBuf, 0, toRead, payloadPos);
      if (n <= 0) {
        throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: truncated PNG chunk data`);
      }
      crc = zlib.crc32(streamBuf.subarray(0, n), crc);
      payloadPos += n;
      rem -= n;
    }

    const expectedCrc = readExactAt(fd, 4, offset + 8 + length, fileSize, label).readUInt32BE(0);
    if ((crc >>> 0) !== (expectedCrc >>> 0)) {
      throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: PNG CRC32 mismatch in '${type}'`);
    }

    if (chunkCount === 1 && type !== 'IHDR') {
      throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: first PNG chunk must be IHDR`);
    }

    if (type === 'IHDR') {
      if (sawIHDR || length !== 13) {
        throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: invalid PNG IHDR chunk`);
      }
      const ihdr = readExactAt(fd, 13, offset + 8, fileSize, label);
      width = ihdr.readUInt32BE(0);
      height = ihdr.readUInt32BE(4);
      const bitDepth = ihdr[8];
      const colorType = ihdr[9];
      const compression = ihdr[10];
      const filter = ihdr[11];
      const interlace = ihdr[12];

      assertDimensionsWithinLimit(width, height, label);
      const allowedDepths = PNG_COLOR_DEPTHS[colorType];
      if (!allowedDepths || !allowedDepths.has(bitDepth) || compression !== 0 || filter !== 0 || interlace > 1) {
        throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: invalid PNG IHDR color/filter fields`);
      }
      sawIHDR = true;
    } else if (type === 'acTL') {
      if (length !== 8 || totalIdatBytes > 0) {
        throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: invalid APNG acTL chunk`);
      }
      const actl = readExactAt(fd, 8, offset + 8, fileSize, label);
      const numFrames = actl.readUInt32BE(0);
      if (numFrames < 1 || numFrames > MAX_ANIMATION_FRAMES) {
        throw new ImageSecurityError(
          'IMAGE_TOO_MANY_FRAMES',
          `${label}: APNG frame count ${numFrames} out of bounds (1..${MAX_ANIMATION_FRAMES})`,
        );
      }
      frames = numFrames;
      animated = numFrames > 1;
    } else if (type === 'IDAT') {
      totalIdatBytes += length;
    } else if (type === 'IEND') {
      if (length !== 0) {
        throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: non-empty PNG IEND`);
      }
      sawIEND = true;
      offset += 12;
      break;
    }

    offset += 12 + length;
  }

  if (!sawIHDR || !sawIEND || totalIdatBytes <= 0 || offset !== fileSize) {
    throw new ImageSecurityError(
      'IMAGE_CORRUPT_STRUCTURE',
      `${label}: incomplete PNG or trailing bytes after IEND`,
    );
  }

  return {
    format: 'png',
    width,
    height,
    pixels: width * height,
    frames,
    animated,
    fileSize,
  };
}

function inspectJpegStructure(fd: number, fileSize: number, label: string): InspectedRasterImage {
  if (fileSize < 4) {
    throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: file too small for JPEG`);
  }
  const magic = readExactAt(fd, 3, 0, fileSize, label);
  if (magic[0] !== 0xff || magic[1] !== 0xd8 || magic[2] !== 0xff) {
    throw new ImageSecurityError('IMAGE_MAGIC_MISMATCH', `${label}: invalid JPEG SOI magic bytes`);
  }

  let offset = 2;
  let iterations = 0;
  let width = 0;
  let height = 0;
  let hasSOF = false;
  let hasSOS = false;
  let hasEOI = false;

  const scanBuf = Buffer.allocUnsafe(64 * 1024);

  while (offset < fileSize) {
    iterations += 1;
    if (iterations > MAX_STRUCTURAL_ITERATIONS) {
      throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: JPEG marker count exceeds ${MAX_STRUCTURAL_ITERATIONS}`);
    }

    // Consume fill 0xFF bytes cleanly
    let byte = readExactAt(fd, 1, offset, fileSize, label)[0];
    if (byte !== 0xff) {
      throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: expected JPEG marker prefix 0xFF at ${offset}`);
    }
    let ffSteps = 0;
    while (byte === 0xff) {
      offset += 1;
      ffSteps += 1;
      if (ffSteps > 16) {
        throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: excessive JPEG 0xFF fill padding`);
      }
      if (offset >= fileSize) {
        throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: truncated JPEG marker`);
      }
      byte = readExactAt(fd, 1, offset, fileSize, label)[0];
    }
    const marker = byte;
    offset += 1;

    if (marker === 0x00 || marker === 0xd8) {
      throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: invalid JPEG marker 0x${marker.toString(16)}`);
    }
    if (marker === 0xd9) {
      hasEOI = true;
      break;
    }
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      continue;
    }

    const lenBuf = readExactAt(fd, 2, offset, fileSize, label);
    const segLen = lenBuf.readUInt16BE(0);
    if (segLen < 2 || offset + segLen > fileSize) {
      throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: invalid JPEG marker 0x${marker.toString(16)} length ${segLen}`);
    }

    if (JPEG_SOF_MARKERS.has(marker)) {
      if (hasSOF || segLen < 8) {
        throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: duplicate or malformed JPEG SOF segment`);
      }
      const sof = readExactAt(fd, segLen - 2, offset + 2, fileSize, label);
      const precision = sof[0];
      height = sof.readUInt16BE(1);
      width = sof.readUInt16BE(3);
      const components = sof[5];
      if ((precision !== 8 && precision !== 12 && precision !== 16) || components < 1 || components > 4 || segLen !== 8 + components * 3) {
        throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: invalid JPEG SOF component metadata`);
      }
      assertDimensionsWithinLimit(width, height, label);
      hasSOF = true;
    } else if (marker === 0xda) {
      // SOS (Start of Scan): ensure SOF preceded SOS, then scan entropy data to next unescaped marker
      if (!hasSOF || segLen < 6) {
        throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: malformed or premature JPEG SOS`);
      }
      hasSOS = true;
      offset += segLen;

      let prevFF = false;
      let nextMarkerPos = -1;
      while (offset < fileSize) {
        const toRead = Math.min(scanBuf.length, fileSize - offset);
        const n = fs.readSync(fd, scanBuf, 0, toRead, offset);
        if (n <= 0) break;

        for (let i = 0; i < n; i++) {
          const b = scanBuf[i];
          if (prevFF) {
            if (b === 0x00 || (b >= 0xd0 && b <= 0xd7)) {
              prevFF = false;
            } else if (b === 0xff) {
              prevFF = true;
            } else {
              nextMarkerPos = offset + i - 1;
              break;
            }
          } else if (b === 0xff) {
            prevFF = true;
          }
        }

        if (nextMarkerPos >= 0) break;
        offset += n;
      }

      if (nextMarkerPos < 0) {
        throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: truncated JPEG entropy scan missing EOI`);
      }
      offset = nextMarkerPos;
      continue;
    }

    offset += segLen;
  }

  if (!hasSOF || !hasSOS || !hasEOI || offset !== fileSize) {
    throw new ImageSecurityError(
      'IMAGE_CORRUPT_STRUCTURE',
      `${label}: incomplete JPEG (hasSOF=${hasSOF}, hasSOS=${hasSOS}, hasEOI=${hasEOI}, pos=${offset}/${fileSize})`,
    );
  }

  return {
    format: 'jpeg',
    width,
    height,
    pixels: width * height,
    frames: 1,
    animated: false,
    fileSize,
  };
}

function validateAnmfSubchunks(
  fd: number,
  subStart: number,
  subLen: number,
  fileSize: number,
  label: string,
): boolean {
  let cursor = subStart;
  const end = subStart + subLen;
  let hasFrameBitstream = false;
  let subIter = 0;

  while (cursor < end) {
    subIter += 1;
    if (subIter > 64 || cursor + 8 > end) {
      throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: malformed WebP ANMF sub-chunk`);
    }
    const hdr = readExactAt(fd, 8, cursor, fileSize, label);
    const cc = hdr.subarray(0, 4).toString('latin1');
    const sz = hdr.readUInt32LE(4);
    const padded = sz + (sz & 1);
    if (cursor + 8 + padded > end) {
      throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: WebP ANMF sub-chunk overflows frame`);
    }
    if (cc === 'VP8 ' || cc === 'VP8L') {
      hasFrameBitstream = true;
    }
    cursor += 8 + padded;
  }
  return hasFrameBitstream;
}

function inspectWebpStructure(fd: number, fileSize: number, label: string): InspectedRasterImage {
  if (fileSize < 20) {
    throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: file too small for WebP`);
  }
  const riffHdr = readExactAt(fd, 12, 0, fileSize, label);
  if (
    riffHdr.subarray(0, 4).toString('latin1') !== 'RIFF' ||
    riffHdr.subarray(8, 12).toString('latin1') !== 'WEBP'
  ) {
    throw new ImageSecurityError('IMAGE_MAGIC_MISMATCH', `${label}: invalid WebP RIFF/WEBP magic`);
  }

  const riffSize = riffHdr.readUInt32LE(4);
  if (riffSize < 12 || riffSize + 8 !== fileSize) {
    throw new ImageSecurityError(
      'IMAGE_CORRUPT_STRUCTURE',
      `${label}: WebP RIFF size mismatch (${riffSize + 8} !== ${fileSize})`,
    );
  }

  let offset = 12;
  let chunkCount = 0;
  let width = 0;
  let height = 0;
  let hasVP8 = false;
  let hasVP8L = false;
  let hasVP8X = false;
  let isAnimated = false;
  let hasANIM = false;
  let anmfFrames = 0;

  while (offset < fileSize) {
    chunkCount += 1;
    if (chunkCount > MAX_STRUCTURAL_ITERATIONS) {
      throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: WebP chunk count exceeds limit`);
    }
    if (offset + 8 > fileSize) {
      throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: truncated WebP chunk header`);
    }

    const ch = readExactAt(fd, 8, offset, fileSize, label);
    const fourCC = ch.subarray(0, 4).toString('latin1');
    const chunkSize = ch.readUInt32LE(4);
    const padded = chunkSize + (chunkSize & 1);
    if (offset + 8 + padded > fileSize) {
      throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: WebP chunk '${fourCC}' overflows file`);
    }

    if (fourCC === 'VP8 ') {
      if (chunkSize < 10) {
        throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: truncated VP8 chunk`);
      }
      const vp8 = readExactAt(fd, 10, offset + 8, fileSize, label);
      if ((vp8[0] & 0x01) !== 0 || vp8[3] !== 0x9d || vp8[4] !== 0x01 || vp8[5] !== 0x2a) {
        throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: invalid VP8 keyframe start code`);
      }
      const w = vp8.readUInt16LE(6) & 0x3fff;
      const h = vp8.readUInt16LE(8) & 0x3fff;
      assertDimensionsWithinLimit(w, h, label);
      if (!hasVP8X) {
        width = w;
        height = h;
      }
      hasVP8 = true;
    } else if (fourCC === 'VP8L') {
      if (chunkSize < 5) {
        throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: truncated VP8L chunk`);
      }
      const vp8l = readExactAt(fd, 5, offset + 8, fileSize, label);
      if (vp8l[0] !== 0x2f) {
        throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: invalid VP8L signature`);
      }
      const bits = vp8l.readUInt32LE(1);
      const w = (bits & 0x3fff) + 1;
      const h = ((bits >>> 14) & 0x3fff) + 1;
      assertDimensionsWithinLimit(w, h, label);
      if (!hasVP8X) {
        width = w;
        height = h;
      }
      hasVP8L = true;
    } else if (fourCC === 'VP8X') {
      if (hasVP8X || chunkSize !== 10 || chunkCount !== 1) {
        throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: invalid WebP VP8X placement or size`);
      }
      const vp8x = readExactAt(fd, 10, offset + 8, fileSize, label);
      isAnimated = (vp8x[0] & 0x02) !== 0;
      width = (vp8x[4] | (vp8x[5] << 8) | (vp8x[6] << 16)) + 1;
      height = (vp8x[7] | (vp8x[8] << 8) | (vp8x[9] << 16)) + 1;
      assertDimensionsWithinLimit(width, height, label);
      hasVP8X = true;
    } else if (fourCC === 'ANIM') {
      if (!hasVP8X || !isAnimated || hasANIM || chunkSize !== 6) {
        throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: invalid WebP ANIM chunk`);
      }
      hasANIM = true;
    } else if (fourCC === 'ANMF') {
      if (!hasVP8X || !isAnimated || !hasANIM || chunkSize < 16) {
        throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: invalid WebP ANMF chunk`);
      }
      anmfFrames += 1;
      if (anmfFrames > MAX_ANIMATION_FRAMES) {
        throw new ImageSecurityError(
          'IMAGE_TOO_MANY_FRAMES',
          `${label}: WebP animation frames exceed ${MAX_ANIMATION_FRAMES}`,
        );
      }
      const anmfHdr = readExactAt(fd, 16, offset + 8, fileSize, label);
      const fw = (anmfHdr[6] | (anmfHdr[7] << 8) | (anmfHdr[8] << 16)) + 1;
      const fh = (anmfHdr[9] | (anmfHdr[10] << 8) | (anmfHdr[11] << 16)) + 1;
      assertDimensionsWithinLimit(fw, fh, label);
      if (!validateAnmfSubchunks(fd, offset + 8 + 16, chunkSize - 16, fileSize, label)) {
        throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: ANMF frame missing VP8/VP8L payload`);
      }
    }

    offset += 8 + padded;
  }

  if (offset !== fileSize) {
    throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: WebP size mismatch at EOF`);
  }
  if (isAnimated) {
    if (!hasANIM || anmfFrames < 1) {
      throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: animated WebP missing ANIM/ANMF frames`);
    }
  } else if (!hasVP8 && !hasVP8L) {
    throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: static WebP missing VP8/VP8L bitstream`);
  }

  assertDimensionsWithinLimit(width, height, label);
  const frames = isAnimated ? anmfFrames : 1;

  return {
    format: 'webp',
    width,
    height,
    pixels: width * height,
    frames,
    animated: isAnimated && frames > 1,
    fileSize,
  };
}

function skipGifSubBlocks(fd: number, startPos: number, fileSize: number, label: string): number {
  let pos = startPos;
  let subBlocks = 0;
  while (true) {
    subBlocks += 1;
    if (subBlocks > MAX_GIF_SUBBLOCKS) {
      throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: GIF sub-block iteration exceeded cap`);
    }
    const lenByte = readExactAt(fd, 1, pos, fileSize, label)[0];
    pos += 1;
    if (lenByte === 0) {
      return pos;
    }
    if (pos + lenByte > fileSize) {
      throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: GIF sub-block overflows file`);
    }
    pos += lenByte;
  }
}

function inspectGifStructure(fd: number, fileSize: number, label: string): InspectedRasterImage {
  if (fileSize < 14) {
    throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: file too small for GIF`);
  }
  const hdr = readExactAt(fd, 13, 0, fileSize, label);
  const sig = hdr.subarray(0, 6).toString('latin1');
  if (sig !== 'GIF87a' && sig !== 'GIF89a') {
    throw new ImageSecurityError('IMAGE_MAGIC_MISMATCH', `${label}: invalid GIF87a/GIF89a magic`);
  }

  const width = hdr.readUInt16LE(6);
  const height = hdr.readUInt16LE(8);
  assertDimensionsWithinLimit(width, height, label);

  let offset = 13;
  const gctFlag = (hdr[10] & 0x80) !== 0;
  if (gctFlag) {
    const gctSize = 3 * (1 << ((hdr[10] & 0x07) + 1));
    if (offset + gctSize > fileSize) {
      throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: truncated GIF global color table`);
    }
    offset += gctSize;
  }

  let blockCount = 0;
  let frames = 0;
  let hasTrailer = false;

  while (offset < fileSize) {
    blockCount += 1;
    if (blockCount > MAX_STRUCTURAL_ITERATIONS) {
      throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: GIF block count exceeds limit`);
    }

    const intro = readExactAt(fd, 1, offset, fileSize, label)[0];
    offset += 1;

    if (intro === 0x3b) {
      hasTrailer = true;
      break;
    }

    if (intro === 0x21) {
      // Extension block
      if (offset + 1 > fileSize) {
        throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: truncated GIF extension label`);
      }
      offset += 1;
      offset = skipGifSubBlocks(fd, offset, fileSize, label);
      continue;
    }

    if (intro === 0x2c) {
      frames += 1;
      if (frames > MAX_ANIMATION_FRAMES) {
        throw new ImageSecurityError(
          'IMAGE_TOO_MANY_FRAMES',
          `${label}: GIF frames exceed limit (${MAX_ANIMATION_FRAMES})`,
        );
      }
      const desc = readExactAt(fd, 9, offset, fileSize, label);
      const imgW = desc.readUInt16LE(4);
      const imgH = desc.readUInt16LE(6);
      assertDimensionsWithinLimit(imgW, imgH, label);
      offset += 9;

      if ((desc[8] & 0x80) !== 0) {
        const lctSize = 3 * (1 << ((desc[8] & 0x07) + 1));
        if (offset + lctSize > fileSize) {
          throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: truncated GIF local color table`);
        }
        offset += lctSize;
      }

      const lzwMin = readExactAt(fd, 1, offset, fileSize, label)[0];
      if (lzwMin < 2 || lzwMin > 12) {
        throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `${label}: invalid GIF LZW minimum code size ${lzwMin}`);
      }
      offset += 1;
      offset = skipGifSubBlocks(fd, offset, fileSize, label);
      continue;
    }

    throw new ImageSecurityError(
      'IMAGE_CORRUPT_STRUCTURE',
      `${label}: unexpected GIF block introducer 0x${intro.toString(16)} at ${offset - 1}`,
    );
  }

  if (!hasTrailer || frames < 1 || offset !== fileSize) {
    throw new ImageSecurityError(
      'IMAGE_CORRUPT_STRUCTURE',
      `${label}: incomplete GIF (trailer=${hasTrailer}, frames=${frames}, pos=${offset}/${fileSize})`,
    );
  }

  return {
    format: 'gif',
    width,
    height,
    pixels: width * height,
    frames,
    animated: frames > 1,
    fileSize,
  };
}

export function inspectRasterImageFile(
  filePath: string,
  expectedExt?: string,
): InspectedRasterImage {
  const ext = expectedExt ?? path.extname(filePath).toLowerCase();
  const expectedFormat = expectedFormatFromExt(ext);
  const label = path.basename(filePath);

  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      throw new ImageSecurityError('IMAGE_NOT_FOUND', `Image file not found: ${label}`);
    }
    throw new ImageSecurityError('IMAGE_UNSAFE_FILE', `Failed to stat image ${label}: ${String(err)}`);
  }

  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new ImageSecurityError('IMAGE_UNSAFE_FILE', `Image must be a regular non-symlink file: ${label}`);
  }
  if (lst.size <= 0) {
    throw new ImageSecurityError('IMAGE_CORRUPT_STRUCTURE', `Empty image file rejected: ${label}`);
  }
  if (lst.size > MAX_SINGLE_IMAGE_BYTES) {
    throw new ImageSecurityError(
      'IMAGE_TOO_LARGE',
      `Image '${label}' exceeds ${MAX_SINGLE_IMAGE_BYTES} bytes (${lst.size})`,
    );
  }

  const fd = fs.openSync(filePath, 'r');
  try {
    switch (expectedFormat) {
      case 'png':
        return inspectPngStructure(fd, lst.size, label);
      case 'jpeg':
        return inspectJpegStructure(fd, lst.size, label);
      case 'webp':
        return inspectWebpStructure(fd, lst.size, label);
      case 'gif':
        return inspectGifStructure(fd, lst.size, label);
    }
  } finally {
    fs.closeSync(fd);
  }
}
