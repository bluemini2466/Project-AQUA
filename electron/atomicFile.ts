import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { type ZonePaths, assertLocalWriteSafe } from './zones';

const writeQueues = new Map<string, Promise<void>>();
const TRANSIENT_WIN_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RETRY_DELAYS_MS = [20, 50, 100];

export interface AtomicWriteTestHooks {
  beforeBackup?: (targetPath: string, tmpPath: string) => void;
  beforeRename?: (targetPath: string, tmpPath: string) => void;
}

export interface AtomicWriteOptions {
  mode?: number;
  validateExistingBeforeBackup?: (existingBytes: Buffer) => boolean;
  hooks?: AtomicWriteTestHooks;
}

function normalizeCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSameOrInside(rootDir: string, cand: string): boolean {
  const nr = normalizeCompare(rootDir);
  const nc = normalizeCompare(cand);
  if (nr === nc) return true;
  const rel = path.relative(nr, nc);
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

export function isPathSymlinkOrJunction(targetPath: string): boolean {
  try {
    const st = fs.lstatSync(targetPath);
    return st.isSymbolicLink();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') return false;
    throw err;
  }
}

/**
 * Verify every existing segment from `rootDir` down to `targetPath` is not a Symlink/Junction
 * and that the canonical realpath of the deepest existing ancestor stays within `realpathSync(rootDir)`.
 */
export function assertNoSymlinkChain(rootDir: string, targetPath: string): void {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  if (!isSameOrInside(resolvedRoot, resolvedTarget)) {
    throw new Error(`Path escapes allowed LOCAL root: ${resolvedTarget}`);
  }

  if (fs.existsSync(resolvedRoot) && isPathSymlinkOrJunction(resolvedRoot)) {
    throw new Error(`Refusing Symlink/Junction at LOCAL root: ${resolvedRoot}`);
  }

  const rel = path.relative(resolvedRoot, resolvedTarget);
  const segments = rel ? rel.split(path.sep).filter(Boolean) : [];
  let cursor = resolvedRoot;
  let deepestExisting = fs.existsSync(resolvedRoot) ? resolvedRoot : null;

  for (const seg of segments) {
    cursor = path.join(cursor, seg);
    try {
      const lst = fs.lstatSync(cursor);
      if (lst.isSymbolicLink()) {
        throw new Error(`Refusing Symlink/Junction segment in LOCAL write path: ${cursor}`);
      }
      deepestExisting = cursor;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') {
        break;
      }
      throw err;
    }
  }

  if (deepestExisting && fs.existsSync(resolvedRoot)) {
    const realRoot = fs.realpathSync(resolvedRoot);
    const realDeepest = fs.realpathSync(deepestExisting);
    if (!isSameOrInside(realRoot, realDeepest)) {
      throw new Error(`TOCTOU realpath escape detected: ${realDeepest}`);
    }
  }
}

function enqueuePerTarget<T>(targetPath: string, task: () => Promise<T>): Promise<T> {
  const key = normalizeCompare(targetPath);
  const prev = writeQueues.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(task);
  const tail = next.then(
    () => undefined,
    () => undefined,
  );
  writeQueues.set(key, tail);
  tail.finally(() => {
    if (writeQueues.get(key) === tail) {
      writeQueues.delete(key);
    }
  });
  return next;
}

function sleepSync(ms: number): void {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // short bounded busy-wait for Windows transient NTFS lock retry (20-100ms)
  }
}

function renameWithTransientRetry(srcPath: string, destPath: string): void {
  let attempt = 0;
  while (true) {
    try {
      fs.renameSync(srcPath, destPath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (
        process.platform === 'win32' &&
        code &&
        TRANSIENT_WIN_RENAME_CODES.has(code) &&
        attempt < RETRY_DELAYS_MS.length
      ) {
        sleepSync(RETRY_DELAYS_MS[attempt]);
        attempt += 1;
        continue;
      }
      throw err;
    }
  }
}

function writeExclusiveSyncedTemp(tmpPath: string, buf: Buffer, mode: number): void {
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL;
  const fd = fs.openSync(tmpPath, flags, mode);
  try {
    let offset = 0;
    while (offset < buf.length) {
      offset += fs.writeSync(fd, buf, offset, buf.length - offset);
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Safely read a regular, non-symlink file inside `zones.localRoot`.
 */
export function readLocalFileSafe(zones: ZonePaths, targetPath: string): Buffer | null {
  assertLocalWriteSafe(zones, targetPath);
  if (!fs.existsSync(targetPath)) {
    return null;
  }
  assertNoSymlinkChain(zones.localRoot, targetPath);
  const lst = fs.lstatSync(targetPath);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`Unsafe non-regular file or Symlink/Junction at ${path.basename(targetPath)}`);
  }
  return fs.readFileSync(targetPath);
}

/**
 * Quarantine a corrupt regular file to `<name>.corrupt.<timestamp>`.
 * Never follows Symlink/Junction.
 */
export function quarantineCorruptFileSafe(zones: ZonePaths, targetPath: string): string | null {
  try {
    assertLocalWriteSafe(zones, targetPath);
    if (!fs.existsSync(targetPath)) return null;
    assertNoSymlinkChain(zones.localRoot, targetPath);
    const lst = fs.lstatSync(targetPath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      return null;
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const rand = crypto.randomBytes(3).toString('hex');
    const quarantinePath = `${targetPath}.corrupt.${stamp}.${rand}`;
    assertLocalWriteSafe(zones, quarantinePath);
    renameWithTransientRetry(targetPath, quarantinePath);
    return path.basename(quarantinePath);
  } catch {
    return null;
  }
}

/**
 * TOCTOU-hardened atomic file writer inside `zones.localRoot`:
 * 1. Validate path + reject Symlink/Junction chains.
 * 2. Ensure parent dir + re-check chain.
 * 3. Write exclusive temp file with O_EXCL + 0o600 + fsyncSync.
 * 4. Independently validate existing target before updating `.bak` (never clobber valid `.bak` with corrupt primary).
 * 5. Pre-rename TOCTOU re-check -> renameSync (with Windows transient retry) -> post-rename check.
 * 6. Cleanup temp files on any error while keeping original & `.bak` intact.
 */
export async function atomicWriteFileSafe(
  zones: ZonePaths,
  targetPath: string,
  data: string | Buffer,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const mode = options.mode ?? 0o600;
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf-8') : data;

  return enqueuePerTarget(targetPath, async () => {
    const safeTarget = assertLocalWriteSafe(zones, targetPath);
    const bakPath = `${safeTarget}.bak`;
    assertLocalWriteSafe(zones, bakPath);

    assertNoSymlinkChain(zones.localRoot, safeTarget);
    if (isPathSymlinkOrJunction(bakPath)) {
      throw new Error(`Refusing Symlink/Junction at backup path: ${bakPath}`);
    }

    const parentDir = path.dirname(safeTarget);
    fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
    assertNoSymlinkChain(zones.localRoot, safeTarget);

    const randHex = crypto.randomBytes(6).toString('hex');
    const tmpPath = `${safeTarget}.tmp.${process.pid}.${randHex}`;
    const bakTmpPath = `${bakPath}.tmp.${process.pid}.${randHex}`;
    assertLocalWriteSafe(zones, tmpPath);
    assertLocalWriteSafe(zones, bakTmpPath);

    try {
      // Write and flush primary temp file before touching existing target or `.bak`
      writeExclusiveSyncedTemp(tmpPath, buf, mode);

      options.hooks?.beforeBackup?.(safeTarget, tmpPath);

      // Update `.bak` ONLY if existing primary exists, is a regular non-symlink file, AND passes validation
      if (fs.existsSync(safeTarget)) {
        assertNoSymlinkChain(zones.localRoot, safeTarget);
        const existingLst = fs.lstatSync(safeTarget);
        if (existingLst.isSymbolicLink() || !existingLst.isFile()) {
          throw new Error('Existing target is a Symlink/Junction or non-regular file');
        }
        const existingBuf = fs.readFileSync(safeTarget);
        const existingValid = options.validateExistingBeforeBackup
          ? options.validateExistingBeforeBackup(existingBuf)
          : true;

        if (existingValid) {
          assertNoSymlinkChain(zones.localRoot, bakPath);
          writeExclusiveSyncedTemp(bakTmpPath, existingBuf, mode);
          assertNoSymlinkChain(zones.localRoot, bakPath);
          renameWithTransientRetry(bakTmpPath, bakPath);
        }
      }

      options.hooks?.beforeRename?.(safeTarget, tmpPath);

      // Pre-rename TOCTOU re-check
      const tmpLst = fs.lstatSync(tmpPath);
      if (tmpLst.isSymbolicLink() || !tmpLst.isFile()) {
        throw new Error('Temp file was replaced with Symlink/non-file before rename');
      }
      assertNoSymlinkChain(zones.localRoot, safeTarget);

      renameWithTransientRetry(tmpPath, safeTarget);

      // Post-rename verification
      assertNoSymlinkChain(zones.localRoot, safeTarget);
    } catch (err) {
      for (const leftover of [tmpPath, bakTmpPath]) {
        try {
          if (fs.existsSync(leftover) && !isPathSymlinkOrJunction(leftover)) {
            fs.unlinkSync(leftover);
          }
        } catch {
          // best-effort temp cleanup
        }
      }
      throw err;
    }
  });
}
