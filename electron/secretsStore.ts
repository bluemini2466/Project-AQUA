import { safeStorage } from 'electron';
import * as path from 'node:path';
import {
  atomicWriteFileSafe,
  quarantineCorruptFileSafe,
  readLocalFileSafe,
} from './atomicFile';
import { type ZonePaths, getRuntimeZonePaths } from './zones';

export const VAULT_SCHEMA_VERSION = 1;
export const VAULT_ENCODING = 'safeStorage-base64-v1';
export const MAX_SECRET_KEY_COUNT = 100;
export const MAX_SECRET_VALUE_BYTES = 16 * 1024;
export const MAX_VAULT_FILE_BYTES = 2 * 1024 * 1024;

export type SecretStatusCode =
  | 'OK'
  | 'NOT_FOUND'
  | 'ENCRYPTION_UNAVAILABLE'
  | 'ENCRYPT_FAILED'
  | 'DECRYPT_FAILED'
  | 'INVALID_KEY'
  | 'INVALID_VALUE';

export type SecretsStorageMode = 'PERSISTENT_ENCRYPTED' | 'MEMORY_ONLY';

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export interface SecretVaultEntry {
  ciphertext: string;
  updatedAt: string;
}

export interface SecretsVaultFile {
  schemaVersion: 1;
  encoding: 'safeStorage-base64-v1';
  updatedAt: string;
  entries: Record<string, SecretVaultEntry>;
}

export interface SecretsStatusResult {
  persistentAvailable: boolean;
  mode: SecretsStorageMode;
  statusCode: SecretStatusCode;
  keyCount: number;
  warning: string | null;
}

export interface SecretsHasResult {
  ok: true;
  exists: boolean;
  source: 'vault' | 'memory' | 'none';
  statusCode: 'OK' | 'NOT_FOUND';
}

export interface SecretsSetResult {
  ok: boolean;
  persisted: boolean;
  statusCode: SecretStatusCode;
  warning: string | null;
  error?: string;
}

export interface SecretsDeleteResult {
  ok: boolean;
  statusCode: SecretStatusCode;
  error?: string;
}

export interface SecretsListKeysResult {
  ok: true;
  keys: string[];
  statusCode: SecretStatusCode;
}

export type SecretInternalGetResult =
  | { ok: true; value: string; statusCode: 'OK' }
  | { ok: false; statusCode: 'NOT_FOUND' | 'DECRYPT_FAILED' | 'INVALID_KEY'; error?: string };

const SECRET_KEY_REGEX = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const UNAVAILABLE_WARNING =
  '系统安全密钥环不可用，凭据仅在当前进程内存暂存，严禁明文落盘，应用重启后将丢失';

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function isValidSecretKey(key: unknown): key is string {
  return (
    typeof key === 'string' &&
    SECRET_KEY_REGEX.test(key) &&
    !FORBIDDEN_KEYS.has(key)
  );
}

function parseVaultBuffer(
  buf: Buffer,
): { ok: true; vault: SecretsVaultFile } | { ok: false; error: string } {
  if (buf.length === 0 || buf.length > MAX_VAULT_FILE_BYTES) {
    return { ok: false, error: 'Vault file size out of bounds' };
  }
  let parsed: unknown;
  try {
    const rawText = buf.toString('utf-8');
    if (/"__proto__"\s*:/.test(rawText)) {
      return { ok: false, error: 'Forbidden prototype key in vault' };
    }
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, error: 'Vault JSON parse error' };
  }

  if (!isPlainObject(parsed)) {
    return { ok: false, error: 'Vault root must be an object' };
  }
  if (parsed.schemaVersion !== VAULT_SCHEMA_VERSION || parsed.encoding !== VAULT_ENCODING) {
    return { ok: false, error: 'Unsupported vault schema or encoding' };
  }
  if (!isPlainObject(parsed.entries)) {
    return { ok: false, error: 'Vault entries must be an object' };
  }

  const normalizedEntries: Record<string, SecretVaultEntry> = Object.create(null);
  const keys = Object.keys(parsed.entries);
  if (keys.length > MAX_SECRET_KEY_COUNT) {
    return { ok: false, error: 'Vault entries exceed maximum count' };
  }
  for (const k of keys) {
    if (!isValidSecretKey(k)) {
      return { ok: false, error: 'Vault contains invalid secret key' };
    }
    const item = parsed.entries[k];
    if (
      !isPlainObject(item) ||
      typeof item.ciphertext !== 'string' ||
      item.ciphertext.length === 0 ||
      !/^[A-Za-z0-9+/=]+$/.test(item.ciphertext) ||
      typeof item.updatedAt !== 'string'
    ) {
      return { ok: false, error: 'Vault contains malformed encrypted entry' };
    }
    normalizedEntries[k] = {
      ciphertext: item.ciphertext,
      updatedAt: item.updatedAt,
    };
  }

  return {
    ok: true,
    vault: {
      schemaVersion: VAULT_SCHEMA_VERSION,
      encoding: VAULT_ENCODING,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      entries: normalizedEntries,
    },
  };
}

export class SecretsStore {
  private readonly getZones: () => ZonePaths;
  private readonly storage: SafeStorageLike;
  private readonly ephemeralMemory = new Map<string, string>();
  private initialized = false;
  private encryptionAvailable = false;
  private lastWarning: string | null = null;

  constructor(
    getZones: () => ZonePaths = getRuntimeZonePaths,
    storage: SafeStorageLike = safeStorage,
  ) {
    this.getZones = getZones;
    this.storage = storage;
  }

  private getVaultPath(zones: ZonePaths): string {
    return path.join(zones.localSecretsDir, 'vault.enc');
  }

  private refreshAvailability(): boolean {
    try {
      this.encryptionAvailable = Boolean(this.storage.isEncryptionAvailable());
    } catch {
      this.encryptionAvailable = false;
    }
    if (!this.encryptionAvailable) {
      this.lastWarning = UNAVAILABLE_WARNING;
    } else if (this.lastWarning === UNAVAILABLE_WARNING) {
      this.lastWarning = null;
    }
    this.initialized = true;
    return this.encryptionAvailable;
  }

  init(): SecretsStatusResult {
    this.refreshAvailability();
    return this.getStatus();
  }

  private loadVaultSafe(zones: ZonePaths): {
    status: 'OK' | 'NOT_FOUND' | 'DECRYPT_FAILED';
    vault: SecretsVaultFile | null;
    recoveredFromBackup: boolean;
  } {
    const vaultPath = this.getVaultPath(zones);
    const bakPath = `${vaultPath}.bak`;

    const tryParse = (p: string): { exists: false } | { exists: true; ok: true; vault: SecretsVaultFile } | { exists: true; ok: false } => {
      try {
        const buf = readLocalFileSafe(zones, p);
        if (buf === null) return { exists: false };
        const parsed = parseVaultBuffer(buf);
        if (!parsed.ok) return { exists: true, ok: false };
        return { exists: true, ok: true, vault: parsed.vault };
      } catch {
        return { exists: true, ok: false };
      }
    };

    const primary = tryParse(vaultPath);
    if (primary.exists && primary.ok) {
      return { status: 'OK', vault: primary.vault, recoveredFromBackup: false };
    }
    if (!primary.exists) {
      const bak = tryParse(bakPath);
      if (!bak.exists) {
        return { status: 'NOT_FOUND', vault: null, recoveredFromBackup: false };
      }
      if (bak.ok) {
        return { status: 'OK', vault: bak.vault, recoveredFromBackup: true };
      }
      quarantineCorruptFileSafe(zones, bakPath);
      return { status: 'DECRYPT_FAILED', vault: null, recoveredFromBackup: false };
    }

    // Corrupt vault primary -> quarantine and try `.bak`
    quarantineCorruptFileSafe(zones, vaultPath);
    const bak = tryParse(bakPath);
    if (bak.exists && bak.ok) {
      return { status: 'OK', vault: bak.vault, recoveredFromBackup: true };
    }
    if (bak.exists && !bak.ok) {
      quarantineCorruptFileSafe(zones, bakPath);
    }
    return { status: 'DECRYPT_FAILED', vault: null, recoveredFromBackup: false };
  }

  getStatus(): SecretsStatusResult {
    const avail = this.refreshAvailability();
    if (!avail) {
      return {
        persistentAvailable: false,
        mode: 'MEMORY_ONLY',
        statusCode: 'ENCRYPTION_UNAVAILABLE',
        keyCount: this.ephemeralMemory.size,
        warning: UNAVAILABLE_WARNING,
      };
    }

    const zones = this.getZones();
    const loaded = this.loadVaultSafe(zones);
    const vaultKeys = loaded.vault ? Object.keys(loaded.vault.entries) : [];
    const unionCount = new Set([...vaultKeys, ...this.ephemeralMemory.keys()]).size;

    return {
      persistentAvailable: true,
      mode: 'PERSISTENT_ENCRYPTED',
      statusCode: loaded.status === 'DECRYPT_FAILED' ? 'DECRYPT_FAILED' : unionCount > 0 ? 'OK' : 'NOT_FOUND',
      keyCount: unionCount,
      warning:
        loaded.status === 'DECRYPT_FAILED'
          ? '凭据保险箱文件已损坏并隔离，请重新录入凭据'
          : loaded.recoveredFromBackup
            ? '主凭据保险箱异常并已隔离，已从有效备份恢复'
            : null,
    };
  }

  hasSecret(key: string): SecretsHasResult {
    if (!isValidSecretKey(key)) {
      return { ok: true, exists: false, source: 'none', statusCode: 'NOT_FOUND' };
    }
    if (this.ephemeralMemory.has(key)) {
      return { ok: true, exists: true, source: 'memory', statusCode: 'OK' };
    }
    if (!this.refreshAvailability()) {
      return { ok: true, exists: false, source: 'none', statusCode: 'NOT_FOUND' };
    }
    const zones = this.getZones();
    const loaded = this.loadVaultSafe(zones);
    if (loaded.vault && Object.prototype.hasOwnProperty.call(loaded.vault.entries, key)) {
      return { ok: true, exists: true, source: 'vault', statusCode: 'OK' };
    }
    return { ok: true, exists: false, source: 'none', statusCode: 'NOT_FOUND' };
  }

  listSecretKeys(): SecretsListKeysResult {
    const avail = this.refreshAvailability();
    const keys = new Set<string>(this.ephemeralMemory.keys());
    if (avail) {
      const loaded = this.loadVaultSafe(this.getZones());
      if (loaded.vault) {
        for (const k of Object.keys(loaded.vault.entries)) {
          keys.add(k);
        }
      }
    }
    const list = Array.from(keys).sort();
    return {
      ok: true,
      keys: list,
      statusCode: avail ? (list.length > 0 ? 'OK' : 'NOT_FOUND') : 'ENCRYPTION_UNAVAILABLE',
    };
  }

  async setSecret(key: string, plaintextValue: string): Promise<SecretsSetResult> {
    if (!isValidSecretKey(key)) {
      return {
        ok: false,
        persisted: false,
        statusCode: 'INVALID_KEY',
        warning: null,
        error: 'Invalid secret key identifier',
      };
    }
    if (
      typeof plaintextValue !== 'string' ||
      plaintextValue.length === 0 ||
      Buffer.byteLength(plaintextValue, 'utf-8') > MAX_SECRET_VALUE_BYTES
    ) {
      return {
        ok: false,
        persisted: false,
        statusCode: 'INVALID_VALUE',
        warning: null,
        error: 'Secret value must be a non-empty string within 16 KB',
      };
    }

    const avail = this.refreshAvailability();
    if (!avail) {
      if (!this.ephemeralMemory.has(key) && this.ephemeralMemory.size >= MAX_SECRET_KEY_COUNT) {
        return {
          ok: false,
          persisted: false,
          statusCode: 'ENCRYPTION_UNAVAILABLE',
          warning: UNAVAILABLE_WARNING,
          error: 'Maximum ephemeral secret entries reached',
        };
      }
      this.ephemeralMemory.set(key, plaintextValue);
      return {
        ok: true,
        persisted: false,
        statusCode: 'ENCRYPTION_UNAVAILABLE',
        warning: UNAVAILABLE_WARNING,
      };
    }

    let ciphertextBase64: string;
    try {
      const encryptedBuf = this.storage.encryptString(plaintextValue);
      if (!Buffer.isBuffer(encryptedBuf) || encryptedBuf.length === 0) {
        return {
          ok: false,
          persisted: false,
          statusCode: 'ENCRYPT_FAILED',
          warning: null,
          error: 'safeStorage returned an empty encrypted buffer',
        };
      }
      ciphertextBase64 = encryptedBuf.toString('base64');
    } catch {
      return {
        ok: false,
        persisted: false,
        statusCode: 'ENCRYPT_FAILED',
        warning: null,
        error: 'safeStorage encryption failed; existing vault preserved',
      };
    }

    const zones = this.getZones();
    const vaultPath = this.getVaultPath(zones);
    const loaded = this.loadVaultSafe(zones);

    const existingEntries = loaded.vault?.entries ?? Object.create(null);
    const nextEntries: Record<string, SecretVaultEntry> = Object.assign(
      Object.create(null),
      existingEntries,
    );
    if (!Object.prototype.hasOwnProperty.call(nextEntries, key) && Object.keys(nextEntries).length >= MAX_SECRET_KEY_COUNT) {
      return {
        ok: false,
        persisted: false,
        statusCode: 'ENCRYPT_FAILED',
        warning: null,
        error: 'Maximum vault entry count exceeded',
      };
    }

    const now = new Date().toISOString();
    nextEntries[key] = { ciphertext: ciphertextBase64, updatedAt: now };

    const nextVault: SecretsVaultFile = {
      schemaVersion: VAULT_SCHEMA_VERSION,
      encoding: VAULT_ENCODING,
      updatedAt: now,
      entries: nextEntries,
    };

    try {
      await atomicWriteFileSafe(zones, vaultPath, JSON.stringify(nextVault, null, 2), {
        mode: 0o600,
        validateExistingBeforeBackup: (existingBuf) => parseVaultBuffer(existingBuf).ok,
      });
      this.ephemeralMemory.delete(key);
      return {
        ok: true,
        persisted: true,
        statusCode: 'OK',
        warning: null,
      };
    } catch {
      return {
        ok: false,
        persisted: false,
        statusCode: 'ENCRYPT_FAILED',
        warning: null,
        error: 'Atomic write to encrypted vault failed; existing vault preserved',
      };
    }
  }

  /**
   * Main-process-only decryption helper. MUST NEVER be exposed over IPC to renderer.
   */
  getSecretInternal(key: string): SecretInternalGetResult {
    if (!isValidSecretKey(key)) {
      return { ok: false, statusCode: 'INVALID_KEY', error: 'Invalid secret key' };
    }
    if (this.ephemeralMemory.has(key)) {
      const val = this.ephemeralMemory.get(key)!;
      return { ok: true, value: val, statusCode: 'OK' };
    }
    if (!this.refreshAvailability()) {
      return { ok: false, statusCode: 'NOT_FOUND' };
    }

    const zones = this.getZones();
    const loaded = this.loadVaultSafe(zones);
    if (loaded.status === 'DECRYPT_FAILED') {
      return {
        ok: false,
        statusCode: 'DECRYPT_FAILED',
        error: 'Encrypted vault unreadable and quarantined',
      };
    }
    if (!loaded.vault || !Object.prototype.hasOwnProperty.call(loaded.vault.entries, key)) {
      return { ok: false, statusCode: 'NOT_FOUND' };
    }

    const entry = loaded.vault.entries[key];
    try {
      const cipherBuf = Buffer.from(entry.ciphertext, 'base64');
      const plain = this.storage.decryptString(cipherBuf);
      return { ok: true, value: plain, statusCode: 'OK' };
    } catch {
      return {
        ok: false,
        statusCode: 'DECRYPT_FAILED',
        error: 'Failed to decrypt vault entry with current system keychain',
      };
    }
  }

  async deleteSecret(key: string): Promise<SecretsDeleteResult> {
    if (!isValidSecretKey(key)) {
      return { ok: false, statusCode: 'INVALID_KEY', error: 'Invalid secret key' };
    }
    const hadMem = this.ephemeralMemory.delete(key);
    if (!this.refreshAvailability()) {
      return {
        ok: true,
        statusCode: hadMem ? 'OK' : 'NOT_FOUND',
      };
    }

    const zones = this.getZones();
    const vaultPath = this.getVaultPath(zones);
    const loaded = this.loadVaultSafe(zones);
    if (!loaded.vault || !Object.prototype.hasOwnProperty.call(loaded.vault.entries, key)) {
      return {
        ok: true,
        statusCode: hadMem ? 'OK' : 'NOT_FOUND',
      };
    }

    const nextEntries: Record<string, SecretVaultEntry> = Object.assign(
      Object.create(null),
      loaded.vault.entries,
    );
    delete nextEntries[key];
    const nextVault: SecretsVaultFile = {
      schemaVersion: VAULT_SCHEMA_VERSION,
      encoding: VAULT_ENCODING,
      updatedAt: new Date().toISOString(),
      entries: nextEntries,
    };

    try {
      await atomicWriteFileSafe(zones, vaultPath, JSON.stringify(nextVault, null, 2), {
        mode: 0o600,
        validateExistingBeforeBackup: (existingBuf) => parseVaultBuffer(existingBuf).ok,
      });
      return { ok: true, statusCode: 'OK' };
    } catch {
      return {
        ok: false,
        statusCode: 'ENCRYPT_FAILED',
        error: 'Failed to update encrypted vault during deletion',
      };
    }
  }

  dispose(): void {
    this.ephemeralMemory.clear();
  }

  isInitialized(): boolean {
    return this.initialized;
  }
}
