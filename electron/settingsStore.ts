import * as path from 'node:path';
import {
  atomicWriteFileSafe,
  quarantineCorruptFileSafe,
  readLocalFileSafe,
} from './atomicFile';
import { parseQualifiedId } from './security';
import { type ZonePaths, getRuntimeZonePaths } from './zones';

export const SETTINGS_SCHEMA_VERSION = 1;
export const MAX_SETTINGS_BYTES = 256 * 1024;

export interface LocalSettings {
  schemaVersion: 1;
  updatedAt: string;
  activeCharacterQualifiedId?: string | null;
  activeCharacterId?: string | null;
  splash?: {
    allowSkip?: boolean;
    autoEnterMainAfterSplash?: boolean;
  };
  ui?: {
    reducedMotion?: boolean;
  };
}

export type LocalSettingsPatch = Partial<Omit<LocalSettings, 'schemaVersion' | 'updatedAt'>>;

export type SettingsLoadStatus =
  | 'NOT_FOUND'
  | 'OK'
  | 'RECOVERED_FROM_BACKUP'
  | 'RESET_AFTER_CORRUPTION';

export interface SettingsLoadResult {
  ok: true;
  status: SettingsLoadStatus;
  settings: LocalSettings | null;
  recoveredFromBackup: boolean;
  warning: string | null;
}

export interface SettingsUpdateResult {
  ok: boolean;
  settings: LocalSettings | null;
  warning: string | null;
  error?: string;
}

const ALLOWED_TOP_KEYS = new Set([
  'schemaVersion',
  'updatedAt',
  'activeCharacterQualifiedId',
  'activeCharacterId',
  'splash',
  'ui',
]);

const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SENSITIVE_KEY_PATTERN = /(api.?key|secret|token|password|passwd|auth.?header|private.?key)/i;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function scanObjectForForbiddenKeys(obj: Record<string, unknown>, depth = 0): string | null {
  if (depth > 4) {
    return 'Settings object nesting exceeds maximum depth';
  }
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) {
      return `Forbidden prototype pollution key: '${key}'`;
    }
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      return `Sensitive credential field '${key}' is forbidden in plaintext settings.json`;
    }
    const val = obj[key];
    if (isPlainObject(val)) {
      const nestedErr = scanObjectForForbiddenKeys(val, depth + 1);
      if (nestedErr) return nestedErr;
    }
  }
  return null;
}

export function validateLocalSettings(
  raw: unknown,
): { ok: true; settings: LocalSettings } | { ok: false; error: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'Settings root must be a JSON object' };
  }

  const forbiddenErr = scanObjectForForbiddenKeys(raw);
  if (forbiddenErr) {
    return { ok: false, error: forbiddenErr };
  }

  for (const key of Object.keys(raw)) {
    if (!ALLOWED_TOP_KEYS.has(key)) {
      return { ok: false, error: `Unknown settings field '${key}' rejected` };
    }
  }

  if (raw.schemaVersion !== SETTINGS_SCHEMA_VERSION) {
    return { ok: false, error: `Unsupported settings schemaVersion: ${String(raw.schemaVersion)}` };
  }

  if (typeof raw.updatedAt !== 'string' || Number.isNaN(Date.parse(raw.updatedAt))) {
    return { ok: false, error: 'Invalid or missing updatedAt timestamp' };
  }

  let activeCharacterQualifiedId: string | null | undefined = undefined;
  if (raw.activeCharacterQualifiedId !== undefined) {
    if (raw.activeCharacterQualifiedId === null) {
      activeCharacterQualifiedId = null;
    } else if (typeof raw.activeCharacterQualifiedId === 'string') {
      const parsed = parseQualifiedId(raw.activeCharacterQualifiedId);
      if (!parsed) {
        return { ok: false, error: 'Invalid activeCharacterQualifiedId format' };
      }
      activeCharacterQualifiedId = `${parsed.zone}:${parsed.charId}`;
    } else {
      return { ok: false, error: 'activeCharacterQualifiedId must be a string or null' };
    }
  }

  let activeCharacterId: string | null | undefined = undefined;
  if (raw.activeCharacterId !== undefined) {
    if (raw.activeCharacterId === null) {
      activeCharacterId = null;
    } else if (
      typeof raw.activeCharacterId === 'string' &&
      /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(raw.activeCharacterId)
    ) {
      activeCharacterId = raw.activeCharacterId;
    } else {
      return { ok: false, error: 'Invalid activeCharacterId format' };
    }
  }

  let splash: LocalSettings['splash'] = undefined;
  if (raw.splash !== undefined) {
    if (!isPlainObject(raw.splash)) {
      return { ok: false, error: 'splash must be an object' };
    }
    for (const k of Object.keys(raw.splash)) {
      if (k !== 'allowSkip' && k !== 'autoEnterMainAfterSplash') {
        return { ok: false, error: `Unknown splash field '${k}'` };
      }
      if (raw.splash[k] !== undefined && typeof raw.splash[k] !== 'boolean') {
        return { ok: false, error: `splash.${k} must be a boolean` };
      }
    }
    splash = {
      ...(typeof raw.splash.allowSkip === 'boolean' ? { allowSkip: raw.splash.allowSkip } : {}),
      ...(typeof raw.splash.autoEnterMainAfterSplash === 'boolean'
        ? { autoEnterMainAfterSplash: raw.splash.autoEnterMainAfterSplash }
        : {}),
    };
  }

  let ui: LocalSettings['ui'] = undefined;
  if (raw.ui !== undefined) {
    if (!isPlainObject(raw.ui)) {
      return { ok: false, error: 'ui must be an object' };
    }
    for (const k of Object.keys(raw.ui)) {
      if (k !== 'reducedMotion') {
        return { ok: false, error: `Unknown ui field '${k}'` };
      }
      if (raw.ui[k] !== undefined && typeof raw.ui[k] !== 'boolean') {
        return { ok: false, error: `ui.${k} must be a boolean` };
      }
    }
    ui = {
      ...(typeof raw.ui.reducedMotion === 'boolean' ? { reducedMotion: raw.ui.reducedMotion } : {}),
    };
  }

  return {
    ok: true,
    settings: {
      schemaVersion: SETTINGS_SCHEMA_VERSION,
      updatedAt: raw.updatedAt,
      ...(activeCharacterQualifiedId !== undefined ? { activeCharacterQualifiedId } : {}),
      ...(activeCharacterId !== undefined ? { activeCharacterId } : {}),
      ...(splash !== undefined ? { splash } : {}),
      ...(ui !== undefined ? { ui } : {}),
    },
  };
}

function parseAndValidateSettingsBuffer(
  buf: Buffer,
): { ok: true; settings: LocalSettings } | { ok: false; error: string } {
  if (buf.length === 0 || buf.length > MAX_SETTINGS_BYTES) {
    return {
      ok: false,
      error: `Settings file size out of bounds (${buf.length} bytes)`,
    };
  }
  let parsed: unknown;
  try {
    // Reject raw __proto__ keys in JSON text before parsing
    const text = buf.toString('utf-8');
    if (/"__proto__"\s*:/.test(text)) {
      return { ok: false, error: 'Forbidden __proto__ key in settings JSON' };
    }
    parsed = JSON.parse(text);
  } catch (err) {
    return {
      ok: false,
      error: `Malformed JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  return validateLocalSettings(parsed);
}

export class SettingsStore {
  private readonly getZones: () => ZonePaths;

  constructor(getZones: () => ZonePaths = getRuntimeZonePaths) {
    this.getZones = getZones;
  }

  private getSettingsPath(zones: ZonePaths): string {
    return path.join(zones.localConfigDir, 'settings.json');
  }

  private tryReadAndValidate(
    zones: ZonePaths,
    filePath: string,
  ): { exists: false } | { exists: true; valid: true; settings: LocalSettings } | { exists: true; valid: false; error: string } {
    let rawBuf: Buffer | null;
    try {
      rawBuf = readLocalFileSafe(zones, filePath);
    } catch (err) {
      return {
        exists: true,
        valid: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    if (rawBuf === null) {
      return { exists: false };
    }
    const checked = parseAndValidateSettingsBuffer(rawBuf);
    if (!checked.ok) {
      return { exists: true, valid: false, error: checked.error };
    }
    return { exists: true, valid: true, settings: checked.settings };
  }

  async load(): Promise<SettingsLoadResult> {
    const zones = this.getZones();
    const primaryPath = this.getSettingsPath(zones);
    const bakPath = `${primaryPath}.bak`;

    const primary = this.tryReadAndValidate(zones, primaryPath);
    if (primary.exists && primary.valid) {
      return {
        ok: true,
        status: 'OK',
        settings: primary.settings,
        recoveredFromBackup: false,
        warning: null,
      };
    }

    if (!primary.exists) {
      const bak = this.tryReadAndValidate(zones, bakPath);
      if (!bak.exists) {
        return {
          ok: true,
          status: 'NOT_FOUND',
          settings: null,
          recoveredFromBackup: false,
          warning: null,
        };
      }
      if (bak.valid) {
        try {
          await atomicWriteFileSafe(
            zones,
            primaryPath,
            JSON.stringify(bak.settings, null, 2),
          );
        } catch {
          // Even if write-back fails, still return validated backup safely
        }
        return {
          ok: true,
          status: 'RECOVERED_FROM_BACKUP',
          settings: bak.settings,
          recoveredFromBackup: true,
          warning: 'Primary settings missing; recovered from validated backup',
        };
      }
      quarantineCorruptFileSafe(zones, bakPath);
      return {
        ok: true,
        status: 'RESET_AFTER_CORRUPTION',
        settings: null,
        recoveredFromBackup: false,
        warning: 'Backup settings corrupted and quarantined; reset to default configuration',
      };
    }

    // Primary exists and is corrupt -> quarantine primary, validate `.bak` independently
    quarantineCorruptFileSafe(zones, primaryPath);
    const bak = this.tryReadAndValidate(zones, bakPath);
    if (bak.exists && bak.valid) {
      try {
        await atomicWriteFileSafe(
          zones,
          primaryPath,
          JSON.stringify(bak.settings, null, 2),
        );
      } catch {
        // Still use validated backup in memory
      }
      return {
        ok: true,
        status: 'RECOVERED_FROM_BACKUP',
        settings: bak.settings,
        recoveredFromBackup: true,
        warning: 'Primary settings corrupted and quarantined; restored from valid backup',
      };
    }

    if (bak.exists && !bak.valid) {
      quarantineCorruptFileSafe(zones, bakPath);
    }

    return {
      ok: true,
      status: 'RESET_AFTER_CORRUPTION',
      settings: null,
      recoveredFromBackup: false,
      warning: 'Primary and backup settings corrupted and quarantined; reset to default configuration',
    };
  }

  async update(rawPatch: unknown): Promise<SettingsUpdateResult> {
    if (!isPlainObject(rawPatch)) {
      return { ok: false, settings: null, warning: null, error: 'Settings patch must be an object' };
    }
    const forbiddenErr = scanObjectForForbiddenKeys(rawPatch);
    if (forbiddenErr) {
      return { ok: false, settings: null, warning: null, error: forbiddenErr };
    }

    const loaded = await this.load();
    const base: LocalSettings = loaded.settings ?? {
      schemaVersion: SETTINGS_SCHEMA_VERSION,
      updatedAt: new Date().toISOString(),
    };

    const candidate: Record<string, unknown> = {
      ...base,
      ...rawPatch,
      schemaVersion: SETTINGS_SCHEMA_VERSION,
      updatedAt: new Date().toISOString(),
      ...(isPlainObject(rawPatch.splash)
        ? { splash: { ...(base.splash ?? {}), ...rawPatch.splash } }
        : base.splash
          ? { splash: base.splash }
          : {}),
      ...(isPlainObject(rawPatch.ui)
        ? { ui: { ...(base.ui ?? {}), ...rawPatch.ui } }
        : base.ui
          ? { ui: base.ui }
          : {}),
    };

    const validated = validateLocalSettings(candidate);
    if (!validated.ok) {
      return {
        ok: false,
        settings: base,
        warning: loaded.warning,
        error: validated.error,
      };
    }

    const zones = this.getZones();
    const targetPath = this.getSettingsPath(zones);
    const serialized = JSON.stringify(validated.settings, null, 2);
    if (Buffer.byteLength(serialized, 'utf-8') > MAX_SETTINGS_BYTES) {
      return {
        ok: false,
        settings: base,
        warning: loaded.warning,
        error: 'Serialized settings exceed maximum allowed size',
      };
    }

    try {
      await atomicWriteFileSafe(zones, targetPath, serialized, {
        mode: 0o600,
        validateExistingBeforeBackup: (existingBuf) => parseAndValidateSettingsBuffer(existingBuf).ok,
      });
      return {
        ok: true,
        settings: validated.settings,
        warning: loaded.warning,
      };
    } catch (err) {
      return {
        ok: false,
        settings: base,
        warning: loaded.warning,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async setActiveCharacter(qualifiedId: string, shortId: string): Promise<SettingsUpdateResult> {
    return this.update({
      activeCharacterQualifiedId: qualifiedId,
      activeCharacterId: shortId,
    });
  }
}
