import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { assertNoSymlinkChain } from './atomicFile';
import { type ZonePaths, assertLocalWriteSafe } from './zones';

export const MAX_ZIP_BYTES = 150 * 1024 * 1024;
export const MAX_EXTRACTED_TOTAL_BYTES = 300 * 1024 * 1024;
export const MAX_SINGLE_IMAGE_BYTES = 32 * 1024 * 1024;
export const MAX_MANIFEST_BYTES = 256 * 1024;
export const MAX_ENTRY_COUNT = 200;
export const MAX_DIR_DEPTH = 5;
export const MAX_COMPRESSION_RATIO = 100;
export const ENTRY_RATIO_MIN_OUTPUT_BYTES = 1 * 1024 * 1024;
export const ARCHIVE_RATIO_MIN_OUTPUT_BYTES = 10 * 1024 * 1024;

export const ALLOWED_RASTER_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

const EOCD_SIG = 0x06054b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

const FLAG_ENCRYPTED = 0x0001;
const FLAG_DATA_DESCRIPTOR = 0x0008;
const FLAG_STRONG_ENCRYPTED = 0x0040;
const FLAG_UTF8 = 0x0800;

const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;

const UNIX_MODE_MASK = 0o170000;
const UNIX_MODE_SYMLINK = 0o120000;
const UNIX_FORBIDDEN_SPECIAL_MODES = new Set([
  UNIX_MODE_SYMLINK,
  0o010000, // FIFO
  0o020000, // Char device
  0o060000, // Block device
  0o140000, // Socket
]);
const DOS_ATTR_REPARSE_POINT = 0x0400;

const WIN_RESERVED_NAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9',
]);

const SYSTEM_METADATA_NAMES = new Set([
  '__macosx',
  '.ds_store',
  'thumbs.db',
  'desktop.ini',
]);

const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });

export type ZipSecurityErrorCode =
  | 'ZIP_NOT_FOUND'
  | 'ZIP_UNSAFE_FILE'
  | 'ZIP_TOO_LARGE'
  | 'ZIP_INVALID_STRUCTURE'
  | 'ZIP_ZIP64_FORBIDDEN'
  | 'ZIP_MULTIDISK_FORBIDDEN'
  | 'ZIP_ENCRYPTED_FORBIDDEN'
  | 'ZIP_DATA_DESCRIPTOR_FORBIDDEN'
  | 'ZIP_UNSUPPORTED_METHOD'
  | 'ZIP_SYMLINK_OR_SPECIAL_FORBIDDEN'
  | 'ZIP_INVALID_FILENAME'
  | 'ZIP_PATH_TRAVERSAL'
  | 'ZIP_ABSOLUTE_PATH'
  | 'ZIP_SYSTEM_METADATA_FORBIDDEN'
  | 'ZIP_HIDDEN_FILE_FORBIDDEN'
  | 'ZIP_DUPLICATE_ENTRY'
  | 'ZIP_PATH_CONFLICT'
  | 'ZIP_TOO_MANY_ENTRIES'
  | 'ZIP_DIR_TOO_DEEP'
  | 'ZIP_OVERLAPPING_ENTRIES'
  | 'ZIP_INVALID_ROOT_LAYOUT'
  | 'ZIP_MISSING_MANIFEST'
  | 'ZIP_DISALLOWED_FILE_TYPE'
  | 'ZIP_ENTRY_TOO_LARGE'
  | 'ZIP_EXTRACTED_TOO_LARGE'
  | 'ZIP_BOMB_DETECTED'
  | 'ZIP_CRC_MISMATCH'
  | 'ZIP_SIZE_MISMATCH';

export class ZipSecurityError extends Error {
  readonly code: ZipSecurityErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: ZipSecurityErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ZipSecurityError';
    this.code = code;
    this.details = details;
  }
}

export interface ZipQuotaLimits {
  maxZipBytes: number;
  maxExtractedTotalBytes: number;
  maxSingleImageBytes: number;
  maxManifestBytes: number;
  maxEntryCount: number;
  maxDirDepth: number;
  maxCompressionRatio: number;
  entryRatioMinOutputBytes: number;
  archiveRatioMinOutputBytes: number;
}

export const DEFAULT_ZIP_QUOTA_LIMITS: ZipQuotaLimits = {
  maxZipBytes: MAX_ZIP_BYTES,
  maxExtractedTotalBytes: MAX_EXTRACTED_TOTAL_BYTES,
  maxSingleImageBytes: MAX_SINGLE_IMAGE_BYTES,
  maxManifestBytes: MAX_MANIFEST_BYTES,
  maxEntryCount: MAX_ENTRY_COUNT,
  maxDirDepth: MAX_DIR_DEPTH,
  maxCompressionRatio: MAX_COMPRESSION_RATIO,
  entryRatioMinOutputBytes: ENTRY_RATIO_MIN_OUTPUT_BYTES,
  archiveRatioMinOutputBytes: ARCHIVE_RATIO_MIN_OUTPUT_BYTES,
};

export interface ValidatedZipEntry {
  rawName: string;
  normalizedRelPath: string;
  segments: string[];
  canonKey: string;
  isDirectory: boolean;
  isManifest: boolean;
  ext: string;
  method: number;
  flags: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  maxAllowedBytes: number;
  lfhOffset: number;
  dataStart: number;
  dataEnd: number;
}

export interface ZipInspectionResult {
  zipPath: string;
  zipSize: number;
  wrapperPrefix: string | null;
  entryCount: number;
  fileCount: number;
  declaredTotalCompressed: number;
  declaredTotalUncompressed: number;
  entries: ValidatedZipEntry[];
}

export interface ZipExtractionResult {
  extractedFiles: Array<{
    relPath: string;
    absPath: string;
    ext: string;
    isManifest: boolean;
    bytes: number;
    crc32: number;
  }>;
  totalCompressedRead: number;
  totalBytesOut: number;
}

function mergeLimits(overrides?: Partial<ZipQuotaLimits>): ZipQuotaLimits {
  if (!overrides) return DEFAULT_ZIP_QUOTA_LIMITS;
  return {
    ...DEFAULT_ZIP_QUOTA_LIMITS,
    ...overrides,
  };
}

function assertNormalZipFile(zipPath: string, maxZipBytes: number): number {
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(zipPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      throw new ZipSecurityError('ZIP_NOT_FOUND', `ZIP archive not found: ${zipPath}`);
    }
    throw new ZipSecurityError('ZIP_UNSAFE_FILE', `Failed to stat ZIP archive: ${String(err)}`);
  }

  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new ZipSecurityError(
      'ZIP_UNSAFE_FILE',
      'ZIP archive must be a regular non-symlink file',
    );
  }

  if (lst.size < 22) {
    throw new ZipSecurityError('ZIP_INVALID_STRUCTURE', 'File is smaller than minimum ZIP EOCD (22 B)');
  }
  if (lst.size > maxZipBytes) {
    throw new ZipSecurityError(
      'ZIP_TOO_LARGE',
      `ZIP archive exceeds limit (${lst.size} > ${maxZipBytes} bytes)`,
      { size: lst.size, limit: maxZipBytes },
    );
  }
  return lst.size;
}

function readExactSync(fd: number, len: number, position: number): Buffer {
  const buf = Buffer.allocUnsafe(len);
  let total = 0;
  while (total < len) {
    const n = fs.readSync(fd, buf, total, len - total, position + total);
    if (n <= 0) {
      throw new ZipSecurityError(
        'ZIP_INVALID_STRUCTURE',
        `Unexpected EOF reading ZIP at offset ${position + total}`,
      );
    }
    total += n;
  }
  return buf;
}

function findEocdOffset(fd: number, fileSize: number): {
  eocdOffset: number;
  eocdBuf: Buffer;
} {
  const maxTail = Math.min(fileSize, 22 + 0xffff);
  const tailStart = fileSize - maxTail;
  const tailBuf = readExactSync(fd, maxTail, tailStart);

  for (let i = maxTail - 22; i >= 0; i--) {
    if (tailBuf.readUInt32LE(i) !== EOCD_SIG) continue;
    const commentLen = tailBuf.readUInt16LE(i + 20);
    const eocdOffset = tailStart + i;
    if (eocdOffset + 22 + commentLen === fileSize) {
      return {
        eocdOffset,
        eocdBuf: tailBuf.subarray(i, i + 22),
      };
    }
  }

  throw new ZipSecurityError('ZIP_INVALID_STRUCTURE', 'Missing valid ZIP End of Central Directory');
}

function hasZip64ExtraField(extraBuf: Buffer): boolean {
  let off = 0;
  while (off + 4 <= extraBuf.length) {
    const headerId = extraBuf.readUInt16LE(off);
    const dataSize = extraBuf.readUInt16LE(off + 2);
    if (headerId === 0x0001) {
      return true;
    }
    if (off + 4 + dataSize > extraBuf.length) break;
    off += 4 + dataSize;
  }
  return false;
}

function decodeAndCheckRawFilename(nameBytes: Buffer, flags: number): {
  rawName: string;
  isDirectory: boolean;
  segments: string[];
} {
  if (nameBytes.length === 0) {
    throw new ZipSecurityError('ZIP_INVALID_FILENAME', 'ZIP entry has empty filename');
  }

  if ((flags & FLAG_UTF8) === 0) {
    for (let i = 0; i < nameBytes.length; i++) {
      if (nameBytes[i] >= 0x80) {
        throw new ZipSecurityError(
          'ZIP_INVALID_FILENAME',
          'Non-ASCII filename without UTF-8 flag (bit 11) is rejected',
        );
      }
    }
  }

  let rawName: string;
  try {
    rawName = utf8FatalDecoder.decode(nameBytes);
  } catch {
    throw new ZipSecurityError('ZIP_INVALID_FILENAME', 'ZIP entry filename is not valid UTF-8');
  }

  for (let i = 0; i < rawName.length; i++) {
    const code = rawName.charCodeAt(i);
    if (code === 0) {
      throw new ZipSecurityError('ZIP_PATH_TRAVERSAL', 'NUL byte forbidden in ZIP filename');
    }
    if (code < 0x20 || code === 0x7f) {
      throw new ZipSecurityError('ZIP_INVALID_FILENAME', 'Control characters forbidden in ZIP filename');
    }
  }

  if (rawName.includes('\\')) {
    throw new ZipSecurityError('ZIP_PATH_TRAVERSAL', `Backslash forbidden in ZIP entry: ${rawName}`);
  }
  if (rawName.startsWith('/')) {
    throw new ZipSecurityError('ZIP_ABSOLUTE_PATH', `Absolute leading slash forbidden: ${rawName}`);
  }
  if (/^[A-Za-z]:/.test(rawName)) {
    throw new ZipSecurityError('ZIP_ABSOLUTE_PATH', `Windows drive prefix forbidden: ${rawName}`);
  }
  if (rawName.startsWith('//')) {
    throw new ZipSecurityError('ZIP_ABSOLUTE_PATH', `UNC path prefix forbidden: ${rawName}`);
  }

  const isDirectory = rawName.endsWith('/');
  const trimmed = isDirectory ? rawName.slice(0, -1) : rawName;
  if (!trimmed) {
    throw new ZipSecurityError('ZIP_INVALID_FILENAME', `Empty directory entry rejected: ${rawName}`);
  }
  if (trimmed.endsWith('/')) {
    throw new ZipSecurityError('ZIP_INVALID_FILENAME', `Multiple trailing slashes rejected: ${rawName}`);
  }

  const rawSegments = trimmed.split('/');
  const segments: string[] = [];

  for (const rawSeg of rawSegments) {
    if (rawSeg.length === 0) {
      throw new ZipSecurityError('ZIP_INVALID_FILENAME', `Empty path segment rejected: ${rawName}`);
    }
    if (rawSeg === '.' || rawSeg === '..') {
      throw new ZipSecurityError('ZIP_PATH_TRAVERSAL', `Path traversal segment rejected: ${rawName}`);
    }
    if (/[<>:"|?*]/.test(rawSeg)) {
      throw new ZipSecurityError('ZIP_INVALID_FILENAME', `Illegal Windows character in segment: ${rawSeg}`);
    }
    if (rawSeg.endsWith(' ') || rawSeg.endsWith('.')) {
      throw new ZipSecurityError('ZIP_INVALID_FILENAME', `Trailing space or dot forbidden in segment: ${rawSeg}`);
    }

    const baseName = rawSeg.split('.')[0].toUpperCase();
    if (WIN_RESERVED_NAMES.has(baseName)) {
      throw new ZipSecurityError('ZIP_INVALID_FILENAME', `Windows reserved device name forbidden: ${rawSeg}`);
    }

    const nfcSeg = rawSeg.normalize('NFC');
    const lowerSeg = nfcSeg.toLowerCase();
    if (SYSTEM_METADATA_NAMES.has(lowerSeg)) {
      throw new ZipSecurityError(
        'ZIP_SYSTEM_METADATA_FORBIDDEN',
        `检测到系统冗余/隐藏文件 (${rawSeg})，请移除 __MACOSX、.DS_Store、Thumbs.db 等隐藏或系统文件后重新打包`,
      );
    }
    if (nfcSeg.startsWith('.')) {
      throw new ZipSecurityError(
        'ZIP_HIDDEN_FILE_FORBIDDEN',
        `检测到隐藏文件/目录 (${rawSeg})，请移除所有以点开头的隐藏条目后重新打包`,
      );
    }

    segments.push(nfcSeg);
  }

  return { rawName, isDirectory, segments };
}

function checkSpecialFileAttributes(versionMadeBy: number, externalAttr: number, rawName: string): void {
  const hostOs = (versionMadeBy >>> 8) & 0xff;
  const unixMode = (externalAttr >>> 16) & UNIX_MODE_MASK;
  if (UNIX_FORBIDDEN_SPECIAL_MODES.has(unixMode)) {
    throw new ZipSecurityError(
      'ZIP_SYMLINK_OR_SPECIAL_FORBIDDEN',
      `Forbidden Unix symlink/special file attribute (mode=0o${unixMode.toString(8)}) on ${rawName}`,
    );
  }

  // DOS/Windows FILE_ATTRIBUTE_REPARSE_POINT (0x0400) in lower 16 bits
  const dosAttrs = externalAttr & 0xffff;
  if ((dosAttrs & DOS_ATTR_REPARSE_POINT) !== 0) {
    throw new ZipSecurityError(
      'ZIP_SYMLINK_OR_SPECIAL_FORBIDDEN',
      `Forbidden Windows reparse-point/Junction attribute on ${rawName}`,
    );
  }

  // Host OS Unix/OSX explicit symlink guard even if lower bits set
  if ((hostOs === 3 || hostOs === 19) && ((externalAttr >>> 16) & UNIX_MODE_MASK) === UNIX_MODE_SYMLINK) {
    throw new ZipSecurityError(
      'ZIP_SYMLINK_OR_SPECIAL_FORBIDDEN',
      `Forbidden symlink entry: ${rawName}`,
    );
  }
}

export function inspectZipArchive(
  zipPath: string,
  quotaOverrides?: Partial<ZipQuotaLimits>,
): ZipInspectionResult {
  const limits = mergeLimits(quotaOverrides);
  const zipSize = assertNormalZipFile(zipPath, limits.maxZipBytes);

  const fd = fs.openSync(zipPath, 'r');
  try {
    const { eocdOffset, eocdBuf } = findEocdOffset(fd, zipSize);

    // Check for ZIP64 EOCD Locator immediately preceding EOCD
    if (eocdOffset >= 20) {
      const locatorCandidate = readExactSync(fd, 20, eocdOffset - 20);
      if (locatorCandidate.readUInt32LE(0) === ZIP64_LOCATOR_SIG) {
        throw new ZipSecurityError('ZIP_ZIP64_FORBIDDEN', 'ZIP64 archives are forbidden');
      }
      if (locatorCandidate.readUInt32LE(0) === ZIP64_EOCD_SIG) {
        throw new ZipSecurityError('ZIP_ZIP64_FORBIDDEN', 'ZIP64 EOCD is forbidden');
      }
    }

    const diskNumber = eocdBuf.readUInt16LE(4);
    const cdStartDisk = eocdBuf.readUInt16LE(6);
    const cdDiskEntries = eocdBuf.readUInt16LE(8);
    const totalEntries = eocdBuf.readUInt16LE(10);
    const cdSize = eocdBuf.readUInt32LE(12);
    const cdOffset = eocdBuf.readUInt32LE(16);

    if (
      diskNumber === 0xffff ||
      cdStartDisk === 0xffff ||
      cdDiskEntries === 0xffff ||
      totalEntries === 0xffff ||
      cdSize === 0xffffffff ||
      cdOffset === 0xffffffff
    ) {
      throw new ZipSecurityError('ZIP_ZIP64_FORBIDDEN', 'ZIP64 EOCD sentinel values are forbidden');
    }

    if (diskNumber !== 0 || cdStartDisk !== 0 || cdDiskEntries !== totalEntries) {
      throw new ZipSecurityError('ZIP_MULTIDISK_FORBIDDEN', 'Multi-disk/spanned ZIP archives are forbidden');
    }

    if (totalEntries === 0) {
      throw new ZipSecurityError('ZIP_INVALID_STRUCTURE', 'ZIP archive contains no entries');
    }
    if (totalEntries > limits.maxEntryCount) {
      throw new ZipSecurityError(
        'ZIP_TOO_MANY_ENTRIES',
        `ZIP entry count exceeds limit (${totalEntries} > ${limits.maxEntryCount})`,
        { count: totalEntries, limit: limits.maxEntryCount },
      );
    }

    if (cdOffset + cdSize !== eocdOffset || cdOffset >= eocdOffset) {
      throw new ZipSecurityError(
        'ZIP_INVALID_STRUCTURE',
        `Central Directory bounds mismatch (cdOffset=${cdOffset}, cdSize=${cdSize}, eocdOffset=${eocdOffset})`,
      );
    }

    const cdBuf = readExactSync(fd, cdSize, cdOffset);
    let cursor = 0;

    interface RawCdRecord {
      rawName: string;
      segments: string[];
      isDirectory: boolean;
      method: number;
      flags: number;
      crc32: number;
      compressedSize: number;
      uncompressedSize: number;
      lfhOffset: number;
      dataStart: number;
      dataEnd: number;
    }

    const rawRecords: RawCdRecord[] = [];

    for (let i = 0; i < totalEntries; i++) {
      if (cursor + 46 > cdBuf.length || cdBuf.readUInt32LE(cursor) !== CD_SIG) {
        throw new ZipSecurityError(
          'ZIP_INVALID_STRUCTURE',
          `Invalid Central Directory header at entry index ${i}`,
        );
      }

      const versionMadeBy = cdBuf.readUInt16LE(cursor + 4);
      const flags = cdBuf.readUInt16LE(cursor + 8);
      const method = cdBuf.readUInt16LE(cursor + 10);
      const crc32 = cdBuf.readUInt32LE(cursor + 16);
      const compressedSize = cdBuf.readUInt32LE(cursor + 20);
      const uncompressedSize = cdBuf.readUInt32LE(cursor + 24);
      const nameLen = cdBuf.readUInt16LE(cursor + 28);
      const extraLen = cdBuf.readUInt16LE(cursor + 30);
      const commentLen = cdBuf.readUInt16LE(cursor + 32);
      const diskStart = cdBuf.readUInt16LE(cursor + 34);
      const externalAttr = cdBuf.readUInt32LE(cursor + 38);
      const lfhOffset = cdBuf.readUInt32LE(cursor + 42);

      if (cursor + 46 + nameLen + extraLen + commentLen > cdBuf.length) {
        throw new ZipSecurityError('ZIP_INVALID_STRUCTURE', `Truncated Central Directory entry at index ${i}`);
      }

      const nameBytes = cdBuf.subarray(cursor + 46, cursor + 46 + nameLen);
      const extraBytes = cdBuf.subarray(cursor + 46 + nameLen, cursor + 46 + nameLen + extraLen);
      cursor += 46 + nameLen + extraLen + commentLen;

      if (diskStart !== 0) {
        throw new ZipSecurityError('ZIP_MULTIDISK_FORBIDDEN', 'Multi-disk entry header forbidden');
      }
      if (
        compressedSize === 0xffffffff ||
        uncompressedSize === 0xffffffff ||
        lfhOffset === 0xffffffff ||
        hasZip64ExtraField(extraBytes)
      ) {
        throw new ZipSecurityError('ZIP_ZIP64_FORBIDDEN', 'ZIP64 entry fields are forbidden');
      }
      if ((flags & (FLAG_ENCRYPTED | FLAG_STRONG_ENCRYPTED)) !== 0) {
        throw new ZipSecurityError('ZIP_ENCRYPTED_FORBIDDEN', 'Encrypted ZIP entries are forbidden');
      }
      if ((flags & FLAG_DATA_DESCRIPTOR) !== 0) {
        throw new ZipSecurityError(
          'ZIP_DATA_DESCRIPTOR_FORBIDDEN',
          'ZIP entries using Data Descriptor (bit 3) are forbidden in V1',
        );
      }
      if (method !== METHOD_STORE && method !== METHOD_DEFLATE) {
        throw new ZipSecurityError(
          'ZIP_UNSUPPORTED_METHOD',
          `Unsupported compression method ${method} (only STORE=0 and DEFLATE=8 allowed)`,
        );
      }

      const { rawName, isDirectory, segments } = decodeAndCheckRawFilename(nameBytes, flags);
      checkSpecialFileAttributes(versionMadeBy, externalAttr, rawName);

      if (isDirectory && (compressedSize !== 0 || uncompressedSize !== 0)) {
        throw new ZipSecurityError(
          'ZIP_INVALID_STRUCTURE',
          `Directory entry must have zero compressed/uncompressed size: ${rawName}`,
        );
      }
      if (method === METHOD_STORE && compressedSize !== uncompressedSize) {
        throw new ZipSecurityError(
          'ZIP_SIZE_MISMATCH',
          `STORE entry compressed/uncompressed size mismatch: ${rawName}`,
        );
      }
      if (compressedSize === 0 && uncompressedSize > 0) {
        throw new ZipSecurityError(
          'ZIP_BOMB_DETECTED',
          `Non-empty entry with zero compressed bytes rejected: ${rawName}`,
        );
      }

      // Cross-verify against Local File Header (LFH)
      if (lfhOffset + 30 > cdOffset) {
        throw new ZipSecurityError('ZIP_INVALID_STRUCTURE', `LFH offset out of bounds: ${rawName}`);
      }
      const lfhBuf = readExactSync(fd, 30, lfhOffset);
      if (lfhBuf.readUInt32LE(0) !== LFH_SIG) {
        throw new ZipSecurityError('ZIP_INVALID_STRUCTURE', `Invalid LFH signature for ${rawName}`);
      }

      const lfhFlags = lfhBuf.readUInt16LE(6);
      const lfhMethod = lfhBuf.readUInt16LE(8);
      const lfhCrc32 = lfhBuf.readUInt32LE(14);
      const lfhCompressedSize = lfhBuf.readUInt32LE(18);
      const lfhUncompressedSize = lfhBuf.readUInt32LE(22);
      const lfhNameLen = lfhBuf.readUInt16LE(26);
      const lfhExtraLen = lfhBuf.readUInt16LE(28);

      if ((lfhFlags & (FLAG_ENCRYPTED | FLAG_STRONG_ENCRYPTED)) !== 0) {
        throw new ZipSecurityError('ZIP_ENCRYPTED_FORBIDDEN', `Encrypted LFH entry forbidden: ${rawName}`);
      }
      if ((lfhFlags & FLAG_DATA_DESCRIPTOR) !== 0) {
        throw new ZipSecurityError('ZIP_DATA_DESCRIPTOR_FORBIDDEN', `Data Descriptor LFH forbidden: ${rawName}`);
      }
      if (
        lfhCompressedSize === 0xffffffff ||
        lfhUncompressedSize === 0xffffffff
      ) {
        throw new ZipSecurityError('ZIP_ZIP64_FORBIDDEN', `ZIP64 LFH fields forbidden: ${rawName}`);
      }
      if (lfhOffset + 30 + lfhNameLen + lfhExtraLen > cdOffset) {
        throw new ZipSecurityError('ZIP_INVALID_STRUCTURE', `LFH header exceeds CD offset: ${rawName}`);
      }

      const lfhNameAndExtra = readExactSync(fd, lfhNameLen + lfhExtraLen, lfhOffset + 30);
      const lfhNameBytes = lfhNameAndExtra.subarray(0, lfhNameLen);
      const lfhExtraBytes = lfhNameAndExtra.subarray(lfhNameLen);
      if (hasZip64ExtraField(lfhExtraBytes)) {
        throw new ZipSecurityError('ZIP_ZIP64_FORBIDDEN', `ZIP64 LFH extra field forbidden: ${rawName}`);
      }

      if (
        lfhFlags !== flags ||
        lfhMethod !== method ||
        lfhCrc32 !== crc32 ||
        lfhCompressedSize !== compressedSize ||
        lfhUncompressedSize !== uncompressedSize ||
        !lfhNameBytes.equals(nameBytes)
      ) {
        throw new ZipSecurityError(
          'ZIP_INVALID_STRUCTURE',
          `CD and LFH metadata mismatch for entry: ${rawName}`,
        );
      }

      const dataStart = lfhOffset + 30 + lfhNameLen + lfhExtraLen;
      const dataEnd = dataStart + compressedSize;
      if (dataEnd > cdOffset) {
        throw new ZipSecurityError(
          'ZIP_INVALID_STRUCTURE',
          `Entry compressed data overlaps Central Directory: ${rawName}`,
        );
      }

      rawRecords.push({
        rawName,
        segments,
        isDirectory,
        method,
        flags,
        crc32,
        compressedSize,
        uncompressedSize,
        lfhOffset,
        dataStart,
        dataEnd,
      });
    }

    if (cursor !== cdBuf.length) {
      throw new ZipSecurityError('ZIP_INVALID_STRUCTURE', 'Trailing bytes inside Central Directory');
    }

    // Check overlapping LFH + compressed payload regions
    const sortedByOffset = [...rawRecords].sort((a, b) => a.lfhOffset - b.lfhOffset);
    for (let i = 0; i + 1 < sortedByOffset.length; i++) {
      if (sortedByOffset[i].dataEnd > sortedByOffset[i + 1].lfhOffset) {
        throw new ZipSecurityError(
          'ZIP_OVERLAPPING_ENTRIES',
          `Overlapping LFH entries detected between ${sortedByOffset[i].rawName} and ${sortedByOffset[i + 1].rawName}`,
        );
      }
    }

    // Detect flat root vs single wrapper directory
    const hasFlatManifest = rawRecords.some(
      (r) => !r.isDirectory && r.segments.length === 1 && r.segments[0] === 'character.json',
    );
    let wrapperPrefix: string | null = null;

    if (!hasFlatManifest) {
      const topSegments = new Set<string>();
      for (const r of rawRecords) {
        topSegments.add(r.segments[0]);
      }
      if (topSegments.size !== 1) {
        throw new ZipSecurityError(
          'ZIP_INVALID_ROOT_LAYOUT',
          'ZIP must have character.json at root or share a single top-level directory',
        );
      }
      const candidateWrapper = [...topSegments][0];
      const hasFileAtWrapperName = rawRecords.some(
        (r) => !r.isDirectory && r.segments.length === 1 && r.segments[0] === candidateWrapper,
      );
      const hasWrappedManifest = rawRecords.some(
        (r) =>
          !r.isDirectory &&
          r.segments.length === 2 &&
          r.segments[0] === candidateWrapper &&
          r.segments[1] === 'character.json',
      );
      if (hasFileAtWrapperName || !hasWrappedManifest) {
        throw new ZipSecurityError(
          'ZIP_MISSING_MANIFEST',
          'Missing character.json at package root',
        );
      }
      wrapperPrefix = candidateWrapper;
    }

    // Strip optional wrapper prefix, normalize paths, check depth, duplicates, file/dir conflicts, types, and pre-check quotas
    const entries: ValidatedZipEntry[] = [];
    const fileKeys = new Set<string>();
    const explicitDirKeys = new Set<string>();
    const impliedDirKeys = new Set<string>();

    let declaredTotalCompressed = 0;
    let declaredTotalUncompressed = 0;
    let fileCount = 0;
    let manifestCount = 0;

    for (const r of rawRecords) {
      const relSegments = wrapperPrefix ? r.segments.slice(1) : [...r.segments];
      if (relSegments.length === 0) {
        // Explicit wrapper root directory entry; counted in entryCount, no output path needed
        continue;
      }

      if (relSegments.length > limits.maxDirDepth) {
        throw new ZipSecurityError(
          'ZIP_DIR_TOO_DEEP',
          `Directory nesting depth exceeds ${limits.maxDirDepth} levels: ${relSegments.join('/')}`,
        );
      }

      const relPath = relSegments.join('/');
      const lowerSegments = relSegments.map((s) => s.toLowerCase());
      const canonKey = lowerSegments.join('/');

      if (r.isDirectory) {
        if (explicitDirKeys.has(canonKey)) {
          throw new ZipSecurityError('ZIP_DUPLICATE_ENTRY', `Duplicate directory entry: ${relPath}`);
        }
        if (fileKeys.has(canonKey)) {
          throw new ZipSecurityError('ZIP_PATH_CONFLICT', `Directory conflicts with file path: ${relPath}`);
        }
        for (let i = 1; i < lowerSegments.length; i++) {
          const ancestorKey = lowerSegments.slice(0, i).join('/');
          if (fileKeys.has(ancestorKey)) {
            throw new ZipSecurityError('ZIP_PATH_CONFLICT', `Parent path is a file: ${relPath}`);
          }
          impliedDirKeys.add(ancestorKey);
        }
        explicitDirKeys.add(canonKey);
      } else {
        if (fileKeys.has(canonKey)) {
          throw new ZipSecurityError(
            'ZIP_DUPLICATE_ENTRY',
            `Duplicate or case/Unicode-colliding entry: ${relPath}`,
          );
        }
        if (explicitDirKeys.has(canonKey) || impliedDirKeys.has(canonKey)) {
          throw new ZipSecurityError('ZIP_PATH_CONFLICT', `File conflicts with directory path: ${relPath}`);
        }
        for (let i = 1; i < lowerSegments.length; i++) {
          const ancestorKey = lowerSegments.slice(0, i).join('/');
          if (fileKeys.has(ancestorKey)) {
            throw new ZipSecurityError('ZIP_PATH_CONFLICT', `Parent path is a file: ${relPath}`);
          }
          impliedDirKeys.add(ancestorKey);
        }
        fileKeys.add(canonKey);
      }

      if (r.isDirectory) {
        entries.push({
          rawName: r.rawName,
          normalizedRelPath: relPath,
          segments: relSegments,
          canonKey,
          isDirectory: true,
          isManifest: false,
          ext: '',
          method: r.method,
          flags: r.flags,
          crc32: r.crc32,
          compressedSize: 0,
          uncompressedSize: 0,
          maxAllowedBytes: 0,
          lfhOffset: r.lfhOffset,
          dataStart: r.dataStart,
          dataEnd: r.dataEnd,
        });
        continue;
      }

      fileCount += 1;
      const isManifest = relSegments.length === 1 && relSegments[0] === 'character.json';
      const ext = path.extname(relSegments[relSegments.length - 1]).toLowerCase();

      if (isManifest) {
        manifestCount += 1;
      } else {
        if (relSegments[relSegments.length - 1].toLowerCase() === 'character.json') {
          throw new ZipSecurityError(
            'ZIP_DISALLOWED_FILE_TYPE',
            `JSON file not allowed outside root character.json: ${relPath}`,
          );
        }
        if (!ALLOWED_RASTER_EXTS.has(ext)) {
          throw new ZipSecurityError(
            'ZIP_DISALLOWED_FILE_TYPE',
            `Unsupported or forbidden file type '${ext || '(none)'}' at ${relPath}; only PNG/JPG/JPEG/WebP/GIF images and root character.json are allowed`,
            { relPath, ext },
          );
        }
      }

      const maxAllowedBytes = isManifest ? limits.maxManifestBytes : limits.maxSingleImageBytes;
      if (r.uncompressedSize > maxAllowedBytes) {
        throw new ZipSecurityError(
          'ZIP_ENTRY_TOO_LARGE',
          `Entry '${relPath}' exceeds size limit (${r.uncompressedSize} > ${maxAllowedBytes} bytes)`,
          { relPath, size: r.uncompressedSize, limit: maxAllowedBytes },
        );
      }

      if (r.method === METHOD_DEFLATE && r.uncompressedSize > limits.entryRatioMinOutputBytes) {
        if (r.compressedSize === 0 || r.uncompressedSize / r.compressedSize > limits.maxCompressionRatio) {
          throw new ZipSecurityError(
            'ZIP_BOMB_DETECTED',
            `Entry '${relPath}' exceeds safe compression ratio limit (${limits.maxCompressionRatio}:1)`,
            { relPath },
          );
        }
      }

      declaredTotalCompressed += r.compressedSize;
      declaredTotalUncompressed += r.uncompressedSize;
      if (declaredTotalUncompressed > limits.maxExtractedTotalBytes) {
        throw new ZipSecurityError(
          'ZIP_EXTRACTED_TOO_LARGE',
          `Total declared uncompressed size exceeds limit (${declaredTotalUncompressed} > ${limits.maxExtractedTotalBytes} bytes)`,
        );
      }

      entries.push({
        rawName: r.rawName,
        normalizedRelPath: relPath,
        segments: relSegments,
        canonKey,
        isDirectory: false,
        isManifest,
        ext,
        method: r.method,
        flags: r.flags,
        crc32: r.crc32,
        compressedSize: r.compressedSize,
        uncompressedSize: r.uncompressedSize,
        maxAllowedBytes,
        lfhOffset: r.lfhOffset,
        dataStart: r.dataStart,
        dataEnd: r.dataEnd,
      });
    }

    if (manifestCount !== 1) {
      throw new ZipSecurityError(
        'ZIP_MISSING_MANIFEST',
        `Expected exactly 1 root character.json, found ${manifestCount}`,
      );
    }

    if (declaredTotalUncompressed > limits.archiveRatioMinOutputBytes) {
      if (
        declaredTotalCompressed <= 0 ||
        declaredTotalUncompressed / declaredTotalCompressed > limits.maxCompressionRatio
      ) {
        throw new ZipSecurityError(
          'ZIP_BOMB_DETECTED',
          `Archive declared compression ratio exceeds safe threshold (${limits.maxCompressionRatio}:1)`,
        );
      }
    }

    return {
      zipPath,
      zipSize,
      wrapperPrefix,
      entryCount: totalEntries,
      fileCount,
      declaredTotalCompressed,
      declaredTotalUncompressed,
      entries,
    };
  } finally {
    fs.closeSync(fd);
  }
}

function isInsideLexicalDir(rootDir: string, candPath: string): boolean {
  const normRoot =
    process.platform === 'win32' ? path.resolve(rootDir).toLowerCase() : path.resolve(rootDir);
  const normCand =
    process.platform === 'win32' ? path.resolve(candPath).toLowerCase() : path.resolve(candPath);
  const rel = path.relative(normRoot, normCand);
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

function ensureSafeStagingSubdirs(
  zones: ZonePaths,
  stagingPayloadDir: string,
  segments: string[],
): string {
  let cursor = stagingPayloadDir;
  for (const seg of segments) {
    cursor = path.join(cursor, seg);
    if (!isInsideLexicalDir(stagingPayloadDir, cursor)) {
      throw new ZipSecurityError('ZIP_PATH_TRAVERSAL', `Escaped staging root: ${cursor}`);
    }
    assertLocalWriteSafe(zones, cursor);
    assertNoSymlinkChain(zones.localRoot, cursor);
    if (!fs.existsSync(cursor)) {
      fs.mkdirSync(cursor, { mode: 0o700 });
    }
    assertNoSymlinkChain(zones.localRoot, cursor);
  }
  return cursor;
}

async function extractDeflateEntry(
  zipFd: number,
  entry: ValidatedZipEntry,
  outFd: number,
  limits: ZipQuotaLimits,
  totals: { totalCompressedRead: number; totalBytesOut: number },
): Promise<{ entryCompressedRead: number; entryBytesOut: number; crc32: number }> {
  const CHUNK_SIZE = 64 * 1024;
  const inflate = zlib.createInflateRaw();
  let entryCompressedRead = 0;
  let entryBytesOut = 0;
  let crc = 0;
  let abortedError: Error | null = null;

  const failStream = (err: Error) => {
    if (!abortedError) {
      abortedError = err;
    }
    inflate.destroy();
  };

  inflate.on('data', (outChunk: Buffer) => {
    if (abortedError) return;
    entryBytesOut += outChunk.length;
    totals.totalBytesOut += outChunk.length;

    // Independent hard size ceilings (must hold regardless of compression ratio)
    if (entryBytesOut > entry.maxAllowedBytes) {
      failStream(
        new ZipSecurityError(
          'ZIP_ENTRY_TOO_LARGE',
          `Entry '${entry.normalizedRelPath}' output exceeded limit (${entryBytesOut} > ${entry.maxAllowedBytes})`,
        ),
      );
      return;
    }
    if (entryBytesOut > entry.uncompressedSize) {
      failStream(
        new ZipSecurityError(
          'ZIP_SIZE_MISMATCH',
          `Entry '${entry.normalizedRelPath}' decompressed beyond declared uncompressed size (${entry.uncompressedSize})`,
        ),
      );
      return;
    }
    if (totals.totalBytesOut > limits.maxExtractedTotalBytes) {
      failStream(
        new ZipSecurityError(
          'ZIP_EXTRACTED_TOO_LARGE',
          `Total extracted bytes exceeded limit (${totals.totalBytesOut} > ${limits.maxExtractedTotalBytes})`,
        ),
      );
      return;
    }

    // Per-entry payload compression ratio guard with zero-denominator protection
    if (entryBytesOut > 0 && entryCompressedRead === 0) {
      failStream(
        new ZipSecurityError(
          'ZIP_BOMB_DETECTED',
          `Decompressed output produced before compressed input read: ${entry.normalizedRelPath}`,
        ),
      );
      return;
    }
    if (entryBytesOut > limits.entryRatioMinOutputBytes) {
      if (
        entryCompressedRead <= 0 ||
        entryBytesOut / entryCompressedRead > limits.maxCompressionRatio
      ) {
        failStream(
          new ZipSecurityError(
            'ZIP_BOMB_DETECTED',
            `Streaming compression ratio exceeded ${limits.maxCompressionRatio}:1 for ${entry.normalizedRelPath}`,
          ),
        );
        return;
      }
    }

    if (totals.totalBytesOut > limits.archiveRatioMinOutputBytes) {
      if (
        totals.totalCompressedRead <= 0 ||
        totals.totalBytesOut / totals.totalCompressedRead > limits.maxCompressionRatio
      ) {
        failStream(
          new ZipSecurityError(
            'ZIP_BOMB_DETECTED',
            `Archive streaming compression ratio exceeded ${limits.maxCompressionRatio}:1`,
          ),
        );
        return;
      }
    }

    try {
      crc = zlib.crc32(outChunk, crc);
      let written = 0;
      while (written < outChunk.length) {
        written += fs.writeSync(outFd, outChunk, written, outChunk.length - written);
      }
    } catch (err) {
      failStream(err instanceof Error ? err : new Error(String(err)));
    }
  });

  const donePromise = new Promise<void>((resolve, reject) => {
    inflate.on('error', (err) => {
      reject(
        abortedError ??
          new ZipSecurityError(
            'ZIP_INVALID_STRUCTURE',
            `Corrupt DEFLATE stream in '${entry.normalizedRelPath}': ${err.message}`,
          ),
      );
    });
    inflate.on('close', () => {
      if (abortedError) {
        reject(abortedError);
      } else {
        resolve();
      }
    });
    inflate.on('end', () => {
      if (abortedError) {
        reject(abortedError);
      } else {
        resolve();
      }
    });
  });

  try {
    let remaining = entry.compressedSize;
    let filePos = entry.dataStart;
    const readBuf = Buffer.allocUnsafe(Math.min(CHUNK_SIZE, Math.max(1, remaining)));

    while (remaining > 0 && !abortedError) {
      const toRead = Math.min(CHUNK_SIZE, remaining);
      const n = fs.readSync(zipFd, readBuf, 0, toRead, filePos);
      if (n <= 0) {
        throw new ZipSecurityError(
          'ZIP_INVALID_STRUCTURE',
          `Unexpected EOF while reading compressed entry ${entry.normalizedRelPath}`,
        );
      }
      entryCompressedRead += n;
      totals.totalCompressedRead += n;
      if (totals.totalCompressedRead > limits.maxZipBytes) {
        throw new ZipSecurityError(
          'ZIP_TOO_LARGE',
          `Total compressed input bytes exceeded ${limits.maxZipBytes}`,
        );
      }

      filePos += n;
      remaining -= n;

      const sliceCopy = Buffer.from(readBuf.subarray(0, n));
      if (!inflate.write(sliceCopy)) {
        await new Promise<void>((resolve) => {
          const onDrain = () => {
            cleanup();
            resolve();
          };
          const onStop = () => {
            cleanup();
            resolve();
          };
          const cleanup = () => {
            inflate.off('drain', onDrain);
            inflate.off('error', onStop);
            inflate.off('close', onStop);
          };
          inflate.once('drain', onDrain);
          inflate.once('error', onStop);
          inflate.once('close', onStop);
        });
      }
    }

    if (!abortedError) {
      inflate.end();
    }
    await donePromise;
  } catch (err) {
    inflate.destroy();
    await donePromise.catch(() => undefined);
    throw err;
  }

  return { entryCompressedRead, entryBytesOut, crc32: crc >>> 0 };
}

function extractStoreEntry(
  zipFd: number,
  entry: ValidatedZipEntry,
  outFd: number,
  limits: ZipQuotaLimits,
  totals: { totalCompressedRead: number; totalBytesOut: number },
): { entryCompressedRead: number; entryBytesOut: number; crc32: number } {
  const CHUNK_SIZE = 64 * 1024;
  let remaining = entry.compressedSize;
  let filePos = entry.dataStart;
  let entryCompressedRead = 0;
  let entryBytesOut = 0;
  let crc = 0;
  const buf = Buffer.allocUnsafe(Math.min(CHUNK_SIZE, Math.max(1, remaining)));

  while (remaining > 0) {
    const toRead = Math.min(CHUNK_SIZE, remaining);
    const n = fs.readSync(zipFd, buf, 0, toRead, filePos);
    if (n <= 0) {
      throw new ZipSecurityError(
        'ZIP_INVALID_STRUCTURE',
        `Unexpected EOF while reading STORE entry ${entry.normalizedRelPath}`,
      );
    }

    entryCompressedRead += n;
    entryBytesOut += n;
    totals.totalCompressedRead += n;
    totals.totalBytesOut += n;

    if (totals.totalCompressedRead > limits.maxZipBytes) {
      throw new ZipSecurityError('ZIP_TOO_LARGE', `ZIP read limit exceeded (${limits.maxZipBytes})`);
    }
    if (entryBytesOut > entry.maxAllowedBytes) {
      throw new ZipSecurityError('ZIP_ENTRY_TOO_LARGE', `Entry '${entry.normalizedRelPath}' exceeds limit`);
    }
    if (entryBytesOut > entry.uncompressedSize) {
      throw new ZipSecurityError('ZIP_SIZE_MISMATCH', `STORE size mismatch for ${entry.normalizedRelPath}`);
    }
    if (totals.totalBytesOut > limits.maxExtractedTotalBytes) {
      throw new ZipSecurityError(
        'ZIP_EXTRACTED_TOO_LARGE',
        `Total extracted bytes exceeded limit (${limits.maxExtractedTotalBytes})`,
      );
    }

    const slice = buf.subarray(0, n);
    crc = zlib.crc32(slice, crc);
    let written = 0;
    while (written < slice.length) {
      written += fs.writeSync(outFd, slice, written, slice.length - written);
    }

    filePos += n;
    remaining -= n;
  }

  return { entryCompressedRead, entryBytesOut, crc32: crc >>> 0 };
}

export async function extractZipToStaging(
  zipPath: string,
  inspection: ZipInspectionResult,
  zones: ZonePaths,
  stagingPayloadDir: string,
  quotaOverrides?: Partial<ZipQuotaLimits>,
): Promise<ZipExtractionResult> {
  const limits = mergeLimits(quotaOverrides);
  assertLocalWriteSafe(zones, stagingPayloadDir);
  assertNoSymlinkChain(zones.localRoot, stagingPayloadDir);

  if (!fs.existsSync(stagingPayloadDir)) {
    fs.mkdirSync(stagingPayloadDir, { recursive: true, mode: 0o700 });
  }
  assertNoSymlinkChain(zones.localRoot, stagingPayloadDir);

  const zipFd = fs.openSync(zipPath, 'r');
  const extractedFiles: ZipExtractionResult['extractedFiles'] = [];
  const totals = { totalCompressedRead: 0, totalBytesOut: 0 };

  try {
    for (const entry of inspection.entries) {
      if (entry.isDirectory) {
        ensureSafeStagingSubdirs(zones, stagingPayloadDir, entry.segments);
        continue;
      }

      const parentSegments = entry.segments.slice(0, -1);
      const fileName = entry.segments[entry.segments.length - 1];
      const parentDir = ensureSafeStagingSubdirs(zones, stagingPayloadDir, parentSegments);
      const targetFilePath = path.join(parentDir, fileName);

      if (!isInsideLexicalDir(stagingPayloadDir, targetFilePath)) {
        throw new ZipSecurityError('ZIP_PATH_TRAVERSAL', `Target escapes staging root: ${entry.normalizedRelPath}`);
      }
      assertLocalWriteSafe(zones, targetFilePath);
      assertNoSymlinkChain(zones.localRoot, targetFilePath);

      const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL;
      const outFd = fs.openSync(targetFilePath, flags, 0o600);
      try {
        const result =
          entry.method === METHOD_STORE
            ? extractStoreEntry(zipFd, entry, outFd, limits, totals)
            : await extractDeflateEntry(zipFd, entry, outFd, limits, totals);

        if (result.entryCompressedRead !== entry.compressedSize) {
          throw new ZipSecurityError(
            'ZIP_SIZE_MISMATCH',
            `Compressed payload byte mismatch for ${entry.normalizedRelPath}`,
          );
        }
        if (result.entryBytesOut !== entry.uncompressedSize) {
          throw new ZipSecurityError(
            'ZIP_SIZE_MISMATCH',
            `Uncompressed output byte mismatch for ${entry.normalizedRelPath} (${result.entryBytesOut} !== ${entry.uncompressedSize})`,
          );
        }
        if ((result.crc32 >>> 0) !== (entry.crc32 >>> 0)) {
          throw new ZipSecurityError(
            'ZIP_CRC_MISMATCH',
            `CRC32 verification failed for ${entry.normalizedRelPath}`,
          );
        }

        fs.fsyncSync(outFd);
        extractedFiles.push({
          relPath: entry.normalizedRelPath,
          absPath: targetFilePath,
          ext: entry.ext,
          isManifest: entry.isManifest,
          bytes: result.entryBytesOut,
          crc32: result.crc32 >>> 0,
        });
      } finally {
        fs.closeSync(outFd);
      }
    }

    return {
      extractedFiles,
      totalCompressedRead: totals.totalCompressedRead,
      totalBytesOut: totals.totalBytesOut,
    };
  } finally {
    fs.closeSync(zipFd);
  }
}
