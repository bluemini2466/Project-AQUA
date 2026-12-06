import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  assertNoSymlinkChain,
  atomicWriteFileSafe,
  isPathSymlinkOrJunction,
  quarantineCorruptFileSafe,
  readLocalFileSafe,
} from './atomicFile';
import { buildCharacterRegistry } from './characterRegistry';
import {
  type ImageSecurityErrorCode,
  type InspectedRasterImage,
  ImageSecurityError,
  inspectRasterImageFile,
} from './imageInspector';
import {
  ALLOWED_LOCAL_RASTER_EXTENSIONS,
  type CharacterManifest,
  type CharacterZone,
  RESERVED_FALLBACK_ID,
  makeQualifiedId,
  validateCharacterManifest,
} from './security';
import { type ZonePaths, assertLocalWriteSafe } from './zones';
import {
  type ZipQuotaLimits,
  type ZipSecurityErrorCode,
  MAX_MANIFEST_BYTES,
  ZipSecurityError,
  extractZipToStaging,
  inspectZipArchive,
} from './zipReader';

const VALID_LOCAL_CHAR_ID_RE = /^[a-z0-9][a-z0-9_-]{1,47}$/;
const JOURNAL_FILENAME = 'commit-journal.json';
const LOCK_FILENAME = '.import-lock.json';
const RETRY_DELAYS_MS = [20, 50, 100];
const TRANSIENT_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

let importQueue: Promise<void> = Promise.resolve();

export type CommitJournalPhase =
  | 'PREPARING'
  | 'MOVING_OLD'
  | 'MOVING_NEW'
  | 'CLEANING_BACKUP';

export interface CommitJournal {
  schemaVersion: 1;
  charId: string;
  targetDir: string;
  stagingSessionDir: string;
  stagingPayloadDir: string;
  backupDir: string | null;
  isOverwrite: boolean;
  phase: CommitJournalPhase;
  createdAt: string;
  updatedAt: string;
}

export interface CharacterImportSummary {
  id: string;
  qualifiedId: string;
  name: string;
  displayName: string;
  portraitRelPath: string;
}

export type ImportErrorCode =
  | ZipSecurityErrorCode
  | ImageSecurityErrorCode
  | 'CANCELLED'
  | 'INVALID_CHARACTER_ID'
  | 'RESERVED_CHAR_ID'
  | 'MANIFEST_INVALID'
  | 'MANIFEST_PROTOTYPE_POLLUTION'
  | 'MANIFEST_EDITION_FORBIDDEN'
  | 'MEDIA_ASSET_FORBIDDEN'
  | 'MANIFEST_ASSET_INVALID'
  | 'CONFLICT_LOCAL_EXISTS'
  | 'COMMIT_FAILED'
  | 'UNSAFE_LOCAL_TARGET'
  | 'IO_ERROR';

export interface ImportCharacterTestHooks {
  afterMoveOldBeforeJournalUpdate?: (ctx: {
    charId: string;
    targetDir: string;
    backupDir: string;
    stagingPayloadDir: string;
  }) => void;
  beforeRenameNew?: (ctx: {
    charId: string;
    targetDir: string;
    backupDir: string | null;
    stagingPayloadDir: string;
  }) => void;
}

export interface ImportCharacterOptions {
  publicOnly?: boolean;
  conflictPolicy?: 'abort' | 'overwrite';
  quotaOverrides?: Partial<ZipQuotaLimits>;
  testHooks?: ImportCharacterTestHooks;
}

export interface ImportCharacterResult {
  ok: boolean;
  code: ImportErrorCode | 'OK';
  message: string;
  charId?: string;
  qualifiedId?: string;
  shadowedZones?: CharacterZone[];
  character?: CharacterImportSummary;
  existingCharacter?: {
    id: string;
    qualifiedId: string;
    name?: string;
    displayName?: string;
  };
  inspectedImages?: Array<{
    relPath: string;
    format: InspectedRasterImage['format'];
    width: number;
    height: number;
    frames: number;
  }>;
  rollbackApplied?: boolean;
}

export interface RecoveryReport {
  hadJournal: boolean;
  journalQuarantined: boolean;
  action:
    | 'NONE'
    | 'CLEANED_PREPARING'
    | 'ROLLED_BACK_OLD'
    | 'FINALIZED_NEW'
    | 'QUARANTINED_AMBIGUOUS'
    | 'UNSAFE_JOURNAL_SKIPPED';
  cleanedStagingDirs: string[];
  warnings: string[];
}

function enqueueImportTask<T>(task: () => Promise<T>): Promise<T> {
  const next = importQueue.catch(() => undefined).then(task);
  importQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

function normalizeForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isStrictlyInside(rootDir: string, candPath: string): boolean {
  const nr = normalizeForCompare(rootDir);
  const nc = normalizeForCompare(candPath);
  const rel = path.relative(nr, nc);
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

function sleepSync(ms: number): void {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // short bounded busy-wait for Windows transient NTFS file lock retry
  }
}

function renameDirWithRetry(srcPath: string, destPath: string): void {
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
        TRANSIENT_FS_CODES.has(code) &&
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

function removeDirSafeWithRetry(zones: ZonePaths, dirPath: string): void {
  assertLocalWriteSafe(zones, dirPath);
  if (!fs.existsSync(dirPath)) return;
  if (isPathSymlinkOrJunction(dirPath)) {
    throw new Error(`Refusing to remove Symlink/Junction directory: ${dirPath}`);
  }
  assertNoSymlinkChain(zones.localRoot, dirPath);

  let attempt = 0;
  while (true) {
    try {
      fs.rmSync(dirPath, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (
        process.platform === 'win32' &&
        code &&
        TRANSIENT_FS_CODES.has(code) &&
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

function removeRegularFileSafe(zones: ZonePaths, filePath: string): void {
  assertLocalWriteSafe(zones, filePath);
  if (!fs.existsSync(filePath)) return;
  const lst = fs.lstatSync(filePath);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`Refusing to delete non-regular file or Symlink/Junction: ${filePath}`);
  }
  fs.unlinkSync(filePath);
}

function hasForbiddenPrototypeKeys(value: unknown, depth = 0): boolean {
  if (depth > 32 || value === null || typeof value !== 'object') {
    return false;
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasForbiddenPrototypeKeys(item, depth + 1));
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      return true;
    }
    const child = (value as Record<string, unknown>)[key];
    if (hasForbiddenPrototypeKeys(child, depth + 1)) {
      return true;
    }
  }
  return false;
}

class ImporterValidationError extends Error {
  readonly code: ImportErrorCode;

  constructor(code: ImportErrorCode, message: string) {
    super(message);
    this.name = 'ImporterValidationError';
    this.code = code;
  }
}

function validateStagedCharacterPackage(
  zones: ZonePaths,
  stagingPayloadDir: string,
  extractedFiles: Array<{ relPath: string; absPath: string; ext: string; isManifest: boolean }>,
): {
  manifest: CharacterManifest;
  inspectedImages: Array<{
    relPath: string;
    format: InspectedRasterImage['format'];
    width: number;
    height: number;
    frames: number;
  }>;
} {
  const manifestEntry = extractedFiles.find((f) => f.isManifest);
  if (!manifestEntry) {
    throw new ImporterValidationError('MANIFEST_INVALID', 'Missing character.json in staging payload');
  }

  assertLocalWriteSafe(zones, manifestEntry.absPath);
  assertNoSymlinkChain(zones.localRoot, manifestEntry.absPath);
  const manifestLst = fs.lstatSync(manifestEntry.absPath);
  if (manifestLst.isSymbolicLink() || !manifestLst.isFile()) {
    throw new ImporterValidationError('UNSAFE_LOCAL_TARGET', 'character.json must be a regular non-symlink file');
  }
  if (manifestLst.size > MAX_MANIFEST_BYTES) {
    throw new ImporterValidationError('ZIP_ENTRY_TOO_LARGE', 'character.json exceeds 256 KB');
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(fs.readFileSync(manifestEntry.absPath, 'utf-8'));
  } catch (err) {
    throw new ImporterValidationError(
      'MANIFEST_INVALID',
      `Invalid character.json JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (hasForbiddenPrototypeKeys(parsedJson)) {
    throw new ImporterValidationError(
      'MANIFEST_PROTOTYPE_POLLUTION',
      'Forbidden prototype pollution key in character.json',
    );
  }

  const schemaCheck = validateCharacterManifest(parsedJson, 'character.json');
  if (!schemaCheck.ok) {
    throw new ImporterValidationError('MANIFEST_INVALID', schemaCheck.errors.join('; '));
  }

  const manifest = schemaCheck.manifest;
  if (manifest.id.toLowerCase() === RESERVED_FALLBACK_ID) {
    throw new ImporterValidationError(
      'RESERVED_CHAR_ID',
      `Reserved baseline character id '${RESERVED_FALLBACK_ID}' cannot be overwritten by LOCAL import`,
    );
  }
  if (!VALID_LOCAL_CHAR_ID_RE.test(manifest.id)) {
    throw new ImporterValidationError(
      'INVALID_CHARACTER_ID',
      `Character id '${manifest.id}' must match ${VALID_LOCAL_CHAR_ID_RE.source}`,
    );
  }
  if (manifest.edition !== undefined && manifest.edition !== 'local') {
    throw new ImporterValidationError(
      'MANIFEST_EDITION_FORBIDDEN',
      `LOCAL character package cannot declare edition '${manifest.edition}'`,
    );
  }

  if (manifest.assets.introVideo !== undefined && manifest.assets.introVideo !== null) {
    throw new ImporterValidationError(
      'MEDIA_ASSET_FORBIDDEN',
      'LOCAL import forbids introVideo in V1',
    );
  }
  if (
    manifest.assets.audio &&
    (manifest.assets.audio.startupSfx || manifest.assets.audio.voiceGreeting)
  ) {
    throw new ImporterValidationError(
      'MEDIA_ASSET_FORBIDDEN',
      'LOCAL import forbids audio assets in V1',
    );
  }

  // Inspect every extracted raster asset in staging without full RGBA decode
  const rasterFilesByLowerRel = new Map<string, string>();
  const inspectedImages: Array<{
    relPath: string;
    format: InspectedRasterImage['format'];
    width: number;
    height: number;
    frames: number;
  }> = [];

  for (const file of extractedFiles) {
    if (file.isManifest) continue;
    assertLocalWriteSafe(zones, file.absPath);
    assertNoSymlinkChain(zones.localRoot, file.absPath);
    const info = inspectRasterImageFile(file.absPath, file.ext);
    inspectedImages.push({
      relPath: file.relPath,
      format: info.format,
      width: info.width,
      height: info.height,
      frames: info.frames,
    });
    rasterFilesByLowerRel.set(file.relPath.normalize('NFC').toLowerCase(), file.absPath);
  }

  const checkAssetRef = (refValue: unknown, fieldName: string, required: boolean) => {
    if (refValue === undefined || refValue === null) {
      if (required) {
        throw new ImporterValidationError('MANIFEST_ASSET_INVALID', `Missing required asset '${fieldName}'`);
      }
      return;
    }
    if (typeof refValue !== 'string' || refValue.trim().length === 0) {
      throw new ImporterValidationError('MANIFEST_ASSET_INVALID', `Invalid asset field '${fieldName}'`);
    }
    const cleaned = refValue.replace(/\\/g, '/').replace(/^\/+/, '').normalize('NFC');
    const ext = path.extname(cleaned).toLowerCase();
    if (!ALLOWED_LOCAL_RASTER_EXTENSIONS.has(ext)) {
      throw new ImporterValidationError(
        'MEDIA_ASSET_FORBIDDEN',
        `Asset '${fieldName}' (${cleaned}) must reference an allowed raster image (PNG/JPG/JPEG/WebP/GIF)`,
      );
    }
    const foundAbs = rasterFilesByLowerRel.get(cleaned.toLowerCase());
    if (!foundAbs || !isStrictlyInside(stagingPayloadDir, foundAbs)) {
      throw new ImporterValidationError(
        'MANIFEST_ASSET_INVALID',
        `Manifest asset '${fieldName}' (${cleaned}) does not match any verified image in the ZIP`,
      );
    }
  };

  checkAssetRef(manifest.assets.portrait, 'assets.portrait', true);
  checkAssetRef(manifest.assets.portraitEnter, 'assets.portraitEnter', false);
  checkAssetRef(manifest.assets.portraitLeave, 'assets.portraitLeave', false);
  checkAssetRef(manifest.assets.fallbackPortrait, 'assets.fallbackPortrait', false);
  checkAssetRef(manifest.assets.thumbnail, 'assets.thumbnail', false);
  if (manifest.references) {
    checkAssetRef(manifest.references.turnaround, 'references.turnaround', false);
    checkAssetRef(manifest.references.formalPortrait, 'references.formalPortrait', false);
    checkAssetRef(manifest.references.expressionRef, 'references.expressionRef', false);
  }

  return { manifest, inspectedImages };
}

/**
 * Verify whether a directory on disk contains a structurally intact LOCAL character copy.
 * Used during journal commit/recovery so we NEVER delete the sole valid copy of a character.
 */
export function isValidLocalCharacterDir(
  zones: ZonePaths,
  dirPath: string,
  expectedCharId: string,
): boolean {
  try {
    assertLocalWriteSafe(zones, dirPath);
    if (!fs.existsSync(dirPath)) return false;
    assertNoSymlinkChain(zones.localRoot, dirPath);
    const dirLst = fs.lstatSync(dirPath);
    if (dirLst.isSymbolicLink() || !dirLst.isDirectory()) return false;

    const manifestPath = path.join(dirPath, 'character.json');
    if (!fs.existsSync(manifestPath)) return false;
    assertNoSymlinkChain(zones.localRoot, manifestPath);
    const mLst = fs.lstatSync(manifestPath);
    if (mLst.isSymbolicLink() || !mLst.isFile() || mLst.size > MAX_MANIFEST_BYTES) {
      return false;
    }

    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as unknown;
    if (hasForbiddenPrototypeKeys(parsed)) return false;
    const checked = validateCharacterManifest(parsed, manifestPath);
    if (!checked.ok) return false;
    if (checked.manifest.id !== expectedCharId) return false;
    if (expectedCharId.toLowerCase() === RESERVED_FALLBACK_ID) return false;

    if (!checked.manifest.assets.portrait) return false;
    const portraitRel = checked.manifest.assets.portrait.replace(/\\/g, '/').replace(/^\/+/, '');
    const portraitExt = path.extname(portraitRel).toLowerCase();
    if (!ALLOWED_LOCAL_RASTER_EXTENSIONS.has(portraitExt)) return false;

    const portraitPath = path.resolve(dirPath, portraitRel);
    if (!isStrictlyInside(dirPath, portraitPath)) return false;
    assertNoSymlinkChain(zones.localRoot, portraitPath);
    const pLst = fs.lstatSync(portraitPath);
    if (pLst.isSymbolicLink() || !pLst.isFile() || pLst.size <= 0) return false;

    return true;
  } catch {
    return false;
  }
}

function tryReadExistingCharacterSummary(
  zones: ZonePaths,
  charDir: string,
  charId: string,
): { id: string; qualifiedId: string; name?: string; displayName?: string } {
  const fallback = { id: charId, qualifiedId: makeQualifiedId('local', charId) };
  try {
    assertNoSymlinkChain(zones.localRoot, charDir);
    const manifestPath = path.join(charDir, 'character.json');
    if (!fs.existsSync(manifestPath) || isPathSymlinkOrJunction(manifestPath)) {
      return fallback;
    }
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as Record<string, unknown>;
    return {
      ...fallback,
      name: typeof parsed.name === 'string' ? parsed.name : undefined,
      displayName: typeof parsed.displayName === 'string' ? parsed.displayName : undefined,
    };
  } catch {
    return fallback;
  }
}

function getShadowedZones(
  zones: ZonePaths,
  charId: string,
  publicOnly: boolean,
): CharacterZone[] {
  const registry = buildCharacterRegistry({
    publicCharactersRoot: zones.publicCharactersRoot,
    privateCharactersRoots: zones.privateCharactersRoots,
    localCharactersRoot: zones.localCharactersRoot,
    publicOnly,
  });

  const shadowed: CharacterZone[] = [];
  if (registry.byQualifiedId.has(makeQualifiedId('public', charId))) {
    shadowed.push('public');
  }
  if (!publicOnly && registry.byQualifiedId.has(makeQualifiedId('private', charId))) {
    shadowed.push('private');
  }
  return shadowed;
}

function writeJournalSyncAware(zones: ZonePaths, journalPath: string, journal: CommitJournal): Promise<void> {
  return atomicWriteFileSafe(zones, journalPath, JSON.stringify(journal, null, 2), { mode: 0o600 });
}

function cleanupJournalAndBackupFiles(zones: ZonePaths, journalPath: string): void {
  removeRegularFileSafe(zones, journalPath);
  const bakPath = `${journalPath}.bak`;
  if (fs.existsSync(bakPath)) {
    removeRegularFileSafe(zones, bakPath);
  }
}

function validateAndParseJournal(
  zones: ZonePaths,
  journalPath: string,
): { ok: true; journal: CommitJournal } | { ok: false; reason: string } {
  assertLocalWriteSafe(zones, journalPath);
  assertNoSymlinkChain(zones.localRoot, journalPath);
  const lst = fs.lstatSync(journalPath);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    return { ok: false, reason: 'Journal is a Symlink/Junction or non-regular file' };
  }

  let parsed: unknown;
  try {
    const buf = readLocalFileSafe(zones, journalPath);
    if (!buf) return { ok: false, reason: 'Journal missing during read' };
    parsed = JSON.parse(buf.toString('utf-8'));
  } catch (err) {
    return { ok: false, reason: `Journal JSON parse failed: ${err instanceof Error ? err.message : String(err)}` };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || hasForbiddenPrototypeKeys(parsed)) {
    return { ok: false, reason: 'Invalid journal root structure' };
  }

  const obj = parsed as Record<string, unknown>;
  if (obj.schemaVersion !== 1) {
    return { ok: false, reason: `Unsupported journal schemaVersion: ${String(obj.schemaVersion)}` };
  }
  if (typeof obj.charId !== 'string' || !VALID_LOCAL_CHAR_ID_RE.test(obj.charId) || obj.charId.toLowerCase() === RESERVED_FALLBACK_ID) {
    return { ok: false, reason: `Invalid journal charId: ${String(obj.charId)}` };
  }
  if (
    obj.phase !== 'PREPARING' &&
    obj.phase !== 'MOVING_OLD' &&
    obj.phase !== 'MOVING_NEW' &&
    obj.phase !== 'CLEANING_BACKUP'
  ) {
    return { ok: false, reason: `Invalid journal phase: ${String(obj.phase)}` };
  }
  if (typeof obj.isOverwrite !== 'boolean') {
    return { ok: false, reason: 'Invalid journal isOverwrite flag' };
  }
  if (
    typeof obj.targetDir !== 'string' ||
    typeof obj.stagingSessionDir !== 'string' ||
    typeof obj.stagingPayloadDir !== 'string' ||
    (obj.backupDir !== null && typeof obj.backupDir !== 'string')
  ) {
    return { ok: false, reason: 'Invalid journal path fields' };
  }

  const expectedTarget = path.resolve(zones.localCharactersRoot, obj.charId);
  if (normalizeForCompare(obj.targetDir) !== normalizeForCompare(expectedTarget)) {
    return { ok: false, reason: `Journal targetDir outside expected char root: ${obj.targetDir}` };
  }
  if (!isStrictlyInside(zones.localStagingDir, obj.stagingSessionDir)) {
    return { ok: false, reason: `Journal stagingSessionDir escapes staging root: ${obj.stagingSessionDir}` };
  }
  if (normalizeForCompare(obj.stagingPayloadDir) !== normalizeForCompare(path.join(obj.stagingSessionDir, 'payload'))) {
    return { ok: false, reason: `Journal stagingPayloadDir mismatch: ${obj.stagingPayloadDir}` };
  }
  if (obj.backupDir !== null && !isStrictlyInside(zones.localStagingDir, obj.backupDir)) {
    return { ok: false, reason: `Journal backupDir escapes staging root: ${obj.backupDir}` };
  }

  try {
    assertLocalWriteSafe(zones, obj.targetDir);
    assertNoSymlinkChain(zones.localRoot, obj.targetDir);
    assertLocalWriteSafe(zones, obj.stagingSessionDir);
    assertNoSymlinkChain(zones.localRoot, obj.stagingSessionDir);
    assertNoSymlinkChain(zones.localRoot, obj.stagingPayloadDir);
    if (obj.backupDir) {
      assertLocalWriteSafe(zones, obj.backupDir);
      assertNoSymlinkChain(zones.localRoot, obj.backupDir);
    }
  } catch (err) {
    return { ok: false, reason: `Journal path symlink/boundary failure: ${err instanceof Error ? err.message : String(err)}` };
  }

  return {
    ok: true,
    journal: {
      schemaVersion: 1,
      charId: obj.charId,
      targetDir: path.resolve(obj.targetDir),
      stagingSessionDir: path.resolve(obj.stagingSessionDir),
      stagingPayloadDir: path.resolve(obj.stagingPayloadDir),
      backupDir: obj.backupDir ? path.resolve(obj.backupDir) : null,
      isOverwrite: obj.isOverwrite,
      phase: obj.phase,
      createdAt: typeof obj.createdAt === 'string' ? obj.createdAt : new Date().toISOString(),
      updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : new Date().toISOString(),
    },
  };
}

function cleanOrphanStagingEntries(
  zones: ZonePaths,
  preservedPaths: string[],
  warnings: string[],
): string[] {
  const cleaned: string[] = [];
  if (!fs.existsSync(zones.localStagingDir)) {
    return cleaned;
  }
  if (isPathSymlinkOrJunction(zones.localStagingDir)) {
    warnings.push('Refused staging cleanup because staging root is a Symlink/Junction');
    return cleaned;
  }

  const preservedSet = new Set(preservedPaths.map((p) => normalizeForCompare(p)));
  for (const entry of fs.readdirSync(zones.localStagingDir, { withFileTypes: true })) {
    if (!entry.name.startsWith('import-') && !entry.name.startsWith('backup-')) {
      continue;
    }
    const full = path.join(zones.localStagingDir, entry.name);
    if (preservedSet.has(normalizeForCompare(full))) {
      continue;
    }
    try {
      if (isPathSymlinkOrJunction(full)) {
        warnings.push(`Skipped Symlink/Junction in staging: ${entry.name}`);
        continue;
      }
      if (entry.name.startsWith('import-') && entry.isDirectory()) {
        removeDirSafeWithRetry(zones, full);
        cleaned.push(entry.name);
      }
    } catch (err) {
      warnings.push(`Failed cleaning orphan staging ${entry.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return cleaned;
}

/**
 * Startup crash-recovery state machine for interrupted LOCAL character imports.
 * Covers all journal phases while enforcing path/symlink validation on the journal itself
 * and never deleting the sole valid character copy when state is ambiguous.
 */
export function recoverInterruptedImports(zones: ZonePaths): RecoveryReport {
  const warnings: string[] = [];
  const report: RecoveryReport = {
    hadJournal: false,
    journalQuarantined: false,
    action: 'NONE',
    cleanedStagingDirs: [],
    warnings,
  };

  try {
    assertLocalWriteSafe(zones, zones.localStagingDir);
    assertLocalWriteSafe(zones, zones.localCharactersRoot);
    assertNoSymlinkChain(zones.localRoot, zones.localStagingDir);
    assertNoSymlinkChain(zones.localRoot, zones.localCharactersRoot);
  } catch (err) {
    warnings.push(`Recovery skipped due to unsafe LOCAL root chain: ${err instanceof Error ? err.message : String(err)}`);
    report.action = 'UNSAFE_JOURNAL_SKIPPED';
    return report;
  }

  const journalPath = path.join(zones.localStagingDir, JOURNAL_FILENAME);
  const preservedPaths: string[] = [];

  if (fs.existsSync(journalPath)) {
    report.hadJournal = true;
    const checked = validateAndParseJournal(zones, journalPath);
    if (!checked.ok) {
      warnings.push(`Unsafe or corrupt commit-journal quarantined: ${checked.reason}`);
      const qName = quarantineCorruptFileSafe(zones, journalPath);
      if (!qName) {
        report.action = 'UNSAFE_JOURNAL_SKIPPED';
      } else {
        report.journalQuarantined = true;
        report.action = 'QUARANTINED_AMBIGUOUS';
      }
      // Ambiguous state: preserve any existing import-*/backup-* directories just in case
      if (fs.existsSync(zones.localStagingDir)) {
        for (const e of fs.readdirSync(zones.localStagingDir)) {
          if (e.startsWith('import-') || e.startsWith('backup-')) {
            preservedPaths.push(path.join(zones.localStagingDir, e));
          }
        }
      }
      report.cleanedStagingDirs = cleanOrphanStagingEntries(zones, preservedPaths, warnings);
      return report;
    }

    const j = checked.journal;
    const targetExists = fs.existsSync(j.targetDir);
    const targetValid = isValidLocalCharacterDir(zones, j.targetDir, j.charId);
    const backupExists = j.backupDir !== null && fs.existsSync(j.backupDir);
    const backupValid = j.backupDir !== null && isValidLocalCharacterDir(zones, j.backupDir, j.charId);
    const stagingExists = fs.existsSync(j.stagingSessionDir);
    const stagingPayloadExists = fs.existsSync(j.stagingPayloadDir);

    try {
      if (j.phase === 'PREPARING') {
        if (!targetExists && backupExists && backupValid && j.backupDir) {
          // Old dir was moved before journal transitioned from PREPARING -> MOVING_OLD
          renameDirWithRetry(j.backupDir, j.targetDir);
          if (!isValidLocalCharacterDir(zones, j.targetDir, j.charId)) {
            throw new Error('Restored backup did not pass integrity check');
          }
          if (stagingExists) removeDirSafeWithRetry(zones, j.stagingSessionDir);
          cleanupJournalAndBackupFiles(zones, journalPath);
          report.action = 'ROLLED_BACK_OLD';
        } else if (targetExists && targetValid && !backupExists) {
          if (stagingExists) removeDirSafeWithRetry(zones, j.stagingSessionDir);
          cleanupJournalAndBackupFiles(zones, journalPath);
          report.action = 'CLEANED_PREPARING';
        } else if (!j.isOverwrite && !targetExists && !backupExists) {
          if (stagingExists) removeDirSafeWithRetry(zones, j.stagingSessionDir);
          cleanupJournalAndBackupFiles(zones, journalPath);
          report.action = 'CLEANED_PREPARING';
        } else {
          // Ambiguous state: preserve backup/staging, quarantine journal
          if (j.backupDir) preservedPaths.push(j.backupDir);
          preservedPaths.push(j.stagingSessionDir);
          quarantineCorruptFileSafe(zones, journalPath);
          report.journalQuarantined = true;
          report.action = 'QUARANTINED_AMBIGUOUS';
          warnings.push('Ambiguous PREPARING recovery state; preserved valid directories and quarantined journal');
        }
      } else if (j.phase === 'MOVING_OLD') {
        if (!targetExists && backupExists && backupValid && j.backupDir) {
          renameDirWithRetry(j.backupDir, j.targetDir);
          if (!isValidLocalCharacterDir(zones, j.targetDir, j.charId)) {
            throw new Error('Restored backup did not pass integrity check');
          }
          if (stagingExists) removeDirSafeWithRetry(zones, j.stagingSessionDir);
          cleanupJournalAndBackupFiles(zones, journalPath);
          report.action = 'ROLLED_BACK_OLD';
        } else if (targetExists && targetValid && !backupExists) {
          if (stagingExists) removeDirSafeWithRetry(zones, j.stagingSessionDir);
          cleanupJournalAndBackupFiles(zones, journalPath);
          report.action = 'CLEANED_PREPARING';
        } else {
          if (j.backupDir) preservedPaths.push(j.backupDir);
          preservedPaths.push(j.stagingSessionDir);
          quarantineCorruptFileSafe(zones, journalPath);
          report.journalQuarantined = true;
          report.action = 'QUARANTINED_AMBIGUOUS';
          warnings.push('Ambiguous MOVING_OLD recovery state; quarantined journal without deleting copies');
        }
      } else if (j.phase === 'MOVING_NEW') {
        if (targetExists && targetValid && !stagingPayloadExists) {
          // New character committed cleanly, cleanup leftover backup/staging/journal
          if (backupExists && j.backupDir) {
            removeDirSafeWithRetry(zones, j.backupDir);
          }
          if (stagingExists) {
            removeDirSafeWithRetry(zones, j.stagingSessionDir);
          }
          cleanupJournalAndBackupFiles(zones, journalPath);
          report.action = 'FINALIZED_NEW';
        } else if (!targetExists && backupExists && backupValid && j.backupDir) {
          // Moving new failed or crashed before rename; restore old character
          renameDirWithRetry(j.backupDir, j.targetDir);
          if (!isValidLocalCharacterDir(zones, j.targetDir, j.charId)) {
            throw new Error('Rollback target failed integrity check');
          }
          if (stagingExists) removeDirSafeWithRetry(zones, j.stagingSessionDir);
          cleanupJournalAndBackupFiles(zones, journalPath);
          report.action = 'ROLLED_BACK_OLD';
        } else if (!j.isOverwrite && !targetExists && !backupExists) {
          if (stagingExists) removeDirSafeWithRetry(zones, j.stagingSessionDir);
          cleanupJournalAndBackupFiles(zones, journalPath);
          report.action = 'CLEANED_PREPARING';
        } else {
          if (j.backupDir) preservedPaths.push(j.backupDir);
          preservedPaths.push(j.stagingSessionDir);
          quarantineCorruptFileSafe(zones, journalPath);
          report.journalQuarantined = true;
          report.action = 'QUARANTINED_AMBIGUOUS';
          warnings.push('Ambiguous MOVING_NEW recovery state; quarantined journal without deleting copies');
        }
      } else if (j.phase === 'CLEANING_BACKUP') {
        if (targetExists && targetValid) {
          if (backupExists && j.backupDir) {
            removeDirSafeWithRetry(zones, j.backupDir);
          }
          if (stagingExists) {
            removeDirSafeWithRetry(zones, j.stagingSessionDir);
          }
          cleanupJournalAndBackupFiles(zones, journalPath);
          report.action = 'FINALIZED_NEW';
        } else if (!targetExists && backupExists && backupValid && j.backupDir) {
          renameDirWithRetry(j.backupDir, j.targetDir);
          if (stagingExists) removeDirSafeWithRetry(zones, j.stagingSessionDir);
          cleanupJournalAndBackupFiles(zones, journalPath);
          report.action = 'ROLLED_BACK_OLD';
        } else {
          if (j.backupDir) preservedPaths.push(j.backupDir);
          preservedPaths.push(j.stagingSessionDir);
          quarantineCorruptFileSafe(zones, journalPath);
          report.journalQuarantined = true;
          report.action = 'QUARANTINED_AMBIGUOUS';
          warnings.push('CLEANING_BACKUP target invalid and cannot auto-delete; quarantined journal');
        }
      }
    } catch (err) {
      if (j.backupDir) preservedPaths.push(j.backupDir);
      preservedPaths.push(j.stagingSessionDir);
      quarantineCorruptFileSafe(zones, journalPath);
      report.journalQuarantined = true;
      report.action = 'QUARANTINED_AMBIGUOUS';
      warnings.push(`Crash recovery exception: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  report.cleanedStagingDirs = cleanOrphanStagingEntries(zones, preservedPaths, warnings);
  return report;
}

export async function importCharacterFromZip(
  zones: ZonePaths,
  zipPath: string,
  options: ImportCharacterOptions = {},
): Promise<ImportCharacterResult> {
  return enqueueImportTask(async () => {
    const publicOnly = Boolean(options.publicOnly);
    const conflictPolicy = options.conflictPolicy ?? 'abort';

    assertLocalWriteSafe(zones, zones.localStagingDir);
    assertLocalWriteSafe(zones, zones.localCharactersRoot);
    assertNoSymlinkChain(zones.localRoot, zones.localStagingDir);
    assertNoSymlinkChain(zones.localRoot, zones.localCharactersRoot);

    fs.mkdirSync(zones.localStagingDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(zones.localCharactersRoot, { recursive: true, mode: 0o700 });
    assertNoSymlinkChain(zones.localRoot, zones.localStagingDir);
    assertNoSymlinkChain(zones.localRoot, zones.localCharactersRoot);

    let stagingSessionDir: string | null = null;
    let shouldCleanSessionOnExit = true;

    try {
      const inspection = inspectZipArchive(zipPath, options.quotaOverrides);

      const sessionName = `import-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
      stagingSessionDir = path.join(zones.localStagingDir, sessionName);
      const stagingPayloadDir = path.join(stagingSessionDir, 'payload');
      const lockPath = path.join(stagingSessionDir, LOCK_FILENAME);

      assertLocalWriteSafe(zones, stagingSessionDir);
      assertNoSymlinkChain(zones.localRoot, stagingSessionDir);
      fs.mkdirSync(stagingPayloadDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        lockPath,
        JSON.stringify(
          {
            schemaVersion: 1,
            pid: process.pid,
            startedAt: new Date().toISOString(),
            phase: 'EXTRACTING',
          },
          null,
          2,
        ),
        { mode: 0o600 },
      );

      const extracted = await extractZipToStaging(
        zipPath,
        inspection,
        zones,
        stagingPayloadDir,
        options.quotaOverrides,
      );

      fs.writeFileSync(
        lockPath,
        JSON.stringify(
          {
            schemaVersion: 1,
            pid: process.pid,
            startedAt: new Date().toISOString(),
            phase: 'VALIDATING',
          },
          null,
          2,
        ),
        { mode: 0o600 },
      );

      const { manifest, inspectedImages } = validateStagedCharacterPackage(
        zones,
        stagingPayloadDir,
        extracted.extractedFiles,
      );

      const charId = manifest.id;
      const qualifiedId = makeQualifiedId('local', charId);
      const targetDir = path.join(zones.localCharactersRoot, charId);
      assertLocalWriteSafe(zones, targetDir);
      assertNoSymlinkChain(zones.localRoot, targetDir);

      const shadowedZones = getShadowedZones(zones, charId, publicOnly);
      const targetExists = fs.existsSync(targetDir);

      if (targetExists && isPathSymlinkOrJunction(targetDir)) {
        throw new ImporterValidationError(
          'UNSAFE_LOCAL_TARGET',
          `Existing target character directory is a Symlink/Junction: ${targetDir}`,
        );
      }

      if (targetExists && conflictPolicy !== 'overwrite') {
        return {
          ok: false,
          code: 'CONFLICT_LOCAL_EXISTS',
          message: `LOCAL character '${charId}' already exists; explicit overwrite confirmation required`,
          charId,
          qualifiedId,
          shadowedZones,
          existingCharacter: tryReadExistingCharacterSummary(zones, targetDir, charId),
          character: {
            id: charId,
            qualifiedId,
            name: manifest.name,
            displayName: manifest.displayName,
            portraitRelPath: manifest.assets.portrait ?? '',
          },
        };
      }

      const backupDir = targetExists
        ? path.join(zones.localStagingDir, `backup-${charId}-${crypto.randomBytes(6).toString('hex')}`)
        : null;
      if (backupDir) {
        assertLocalWriteSafe(zones, backupDir);
        assertNoSymlinkChain(zones.localRoot, backupDir);
      }

      const journalPath = path.join(zones.localStagingDir, JOURNAL_FILENAME);
      const journal: CommitJournal = {
        schemaVersion: 1,
        charId,
        targetDir,
        stagingSessionDir,
        stagingPayloadDir,
        backupDir,
        isOverwrite: targetExists,
        phase: 'PREPARING',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      await writeJournalSyncAware(zones, journalPath, journal);

      let oldMoved = false;
      let newMoved = false;
      let rollbackApplied = false;

      try {
        if (targetExists && backupDir) {
          journal.phase = 'MOVING_OLD';
          journal.updatedAt = new Date().toISOString();
          await writeJournalSyncAware(zones, journalPath, journal);

          assertNoSymlinkChain(zones.localRoot, targetDir);
          renameDirWithRetry(targetDir, backupDir);
          oldMoved = true;

          options.testHooks?.afterMoveOldBeforeJournalUpdate?.({
            charId,
            targetDir,
            backupDir,
            stagingPayloadDir,
          });
        }

        journal.phase = 'MOVING_NEW';
        journal.updatedAt = new Date().toISOString();
        await writeJournalSyncAware(zones, journalPath, journal);

        options.testHooks?.beforeRenameNew?.({
          charId,
          targetDir,
          backupDir,
          stagingPayloadDir,
        });

        assertNoSymlinkChain(zones.localRoot, stagingPayloadDir);
        assertNoSymlinkChain(zones.localRoot, targetDir);
        renameDirWithRetry(stagingPayloadDir, targetDir);
        newMoved = true;

        if (!isValidLocalCharacterDir(zones, targetDir, charId)) {
          throw new Error('Committed target directory failed post-move integrity verification');
        }

        journal.phase = 'CLEANING_BACKUP';
        journal.updatedAt = new Date().toISOString();
        await writeJournalSyncAware(zones, journalPath, journal);

        if (backupDir && fs.existsSync(backupDir)) {
          try {
            removeDirSafeWithRetry(zones, backupDir);
          } catch (cleanErr) {
            // Backup leftover will be cleaned on next startup recovery without losing committed character
            console.warn('[importer] Deferred backupDir cleanup:', cleanErr);
          }
        }

        try {
          cleanupJournalAndBackupFiles(zones, journalPath);
        } catch (journalCleanErr) {
          console.warn('[importer] Deferred commit-journal cleanup:', journalCleanErr);
        }
      } catch (commitErr) {
        if (oldMoved && !newMoved && backupDir && fs.existsSync(backupDir)) {
          try {
            if (fs.existsSync(targetDir)) {
              removeDirSafeWithRetry(zones, targetDir);
            }
            renameDirWithRetry(backupDir, targetDir);
            if (isValidLocalCharacterDir(zones, targetDir, charId)) {
              rollbackApplied = true;
              cleanupJournalAndBackupFiles(zones, journalPath);
            }
          } catch (rbErr) {
            shouldCleanSessionOnExit = false;
            return {
              ok: false,
              code: 'COMMIT_FAILED',
              message: `Commit failed and rollback failed (${rbErr instanceof Error ? rbErr.message : String(rbErr)}); journal preserved for startup recovery`,
              rollbackApplied: false,
            };
          }
        } else if (newMoved && isValidLocalCharacterDir(zones, targetDir, charId)) {
          // New directory already committed & verified; leave cleanup to startup recovery
          shouldCleanSessionOnExit = false;
          return {
            ok: true,
            code: 'OK',
            message: `Imported LOCAL character '${qualifiedId}' (deferred journal cleanup)`,
            charId,
            qualifiedId,
            shadowedZones,
            character: {
              id: charId,
              qualifiedId,
              name: manifest.name,
              displayName: manifest.displayName,
              portraitRelPath: manifest.assets.portrait ?? '',
            },
            inspectedImages,
          };
        } else if (!oldMoved && !newMoved) {
          try {
            cleanupJournalAndBackupFiles(zones, journalPath);
          } catch {
            // keep for startup cleanup
          }
        }

        return {
          ok: false,
          code: 'COMMIT_FAILED',
          message: `Failed to commit character '${charId}': ${commitErr instanceof Error ? commitErr.message : String(commitErr)}`,
          rollbackApplied,
        };
      }

      return {
        ok: true,
        code: 'OK',
        message: `Imported LOCAL character '${qualifiedId}'`,
        charId,
        qualifiedId,
        shadowedZones,
        character: {
          id: charId,
          qualifiedId,
          name: manifest.name,
          displayName: manifest.displayName,
          portraitRelPath: manifest.assets.portrait ?? '',
        },
        inspectedImages,
      };
    } catch (err) {
      if (err instanceof ZipSecurityError || err instanceof ImageSecurityError || err instanceof ImporterValidationError) {
        return {
          ok: false,
          code: err.code,
          message: err.message,
        };
      }
      const errno = (err as NodeJS.ErrnoException | undefined)?.code;
      return {
        ok: false,
        code: errno === 'ENOSPC' || errno === 'EACCES' || errno === 'EPERM' || errno === 'EBUSY' ? 'IO_ERROR' : 'IO_ERROR',
        message: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (shouldCleanSessionOnExit && stagingSessionDir && fs.existsSync(stagingSessionDir)) {
        try {
          removeDirSafeWithRetry(zones, stagingSessionDir);
        } catch {
          // startup recoverInterruptedImports cleans any locked leftovers
        }
      }
    }
  });
}
