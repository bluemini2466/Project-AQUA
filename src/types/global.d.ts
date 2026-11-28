import type { BootstrapPayload } from './character';

export interface AquaRuntimeInfo {
  electron: string;
  chrome: string;
  node: string;
  platform: string;
}

export interface LocalSettingsData {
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

export interface LocalSettingsLoadResponse {
  ok: boolean;
  status: 'NOT_FOUND' | 'OK' | 'RECOVERED_FROM_BACKUP' | 'RESET_AFTER_CORRUPTION';
  settings: LocalSettingsData | null;
  recoveredFromBackup: boolean;
  warning: string | null;
}

export interface LocalSettingsUpdateResponse {
  ok: boolean;
  settings: LocalSettingsData | null;
  warning: string | null;
  error?: string;
  bootstrap: BootstrapPayload;
}

export type SecretStatusCode =
  | 'OK'
  | 'NOT_FOUND'
  | 'ENCRYPTION_UNAVAILABLE'
  | 'ENCRYPT_FAILED'
  | 'DECRYPT_FAILED'
  | 'INVALID_KEY'
  | 'INVALID_VALUE';

export interface SecretsStatusResponse {
  persistentAvailable: boolean;
  mode: 'PERSISTENT_ENCRYPTED' | 'MEMORY_ONLY';
  statusCode: SecretStatusCode;
  keyCount: number;
  warning: string | null;
}

export interface SecretsHasResponse {
  ok: boolean;
  exists: boolean;
  source: 'vault' | 'memory' | 'none';
  statusCode: 'OK' | 'NOT_FOUND';
}

export interface SecretsSetResponse {
  ok: boolean;
  persisted: boolean;
  statusCode: SecretStatusCode;
  warning: string | null;
  error?: string;
}

export interface SecretsDeleteResponse {
  ok: boolean;
  statusCode: SecretStatusCode;
  error?: string;
}

export interface SecretsListKeysResponse {
  ok: boolean;
  keys: string[];
  statusCode: SecretStatusCode;
}

export interface ImportCharacterOptions {
  confirmOverwriteToken?: string;
}

export interface ImportCharacterResponse {
  ok: boolean;
  code: string;
  message: string;
  charId?: string;
  qualifiedId?: string;
  shadowedZones?: Array<'public' | 'private' | 'local'>;
  confirmOverwriteToken?: string;
  character?: {
    id: string;
    qualifiedId: string;
    name: string;
    displayName: string;
    portraitRelPath: string;
  };
  existingCharacter?: {
    id: string;
    qualifiedId: string;
    name?: string;
    displayName?: string;
  };
  inspectedImages?: Array<{
    relPath: string;
    format: 'png' | 'jpeg' | 'webp' | 'gif';
    width: number;
    height: number;
    frames: number;
  }>;
  rollbackApplied?: boolean;
  bootstrap?: BootstrapPayload;
}

export interface AquaAPI {
  getBootstrap: () => Promise<BootstrapPayload>;
  selectCharacter: (characterId: string) => Promise<BootstrapPayload>;
  getLocalSettings: () => Promise<LocalSettingsLoadResponse>;
  updateLocalSettings: (patch: Record<string, unknown>) => Promise<LocalSettingsUpdateResponse>;
  getSecretsStatus: () => Promise<SecretsStatusResponse>;
  hasSecret: (key: string) => Promise<SecretsHasResponse>;
  listSecretKeys: () => Promise<SecretsListKeysResponse>;
  setSecret: (key: string, value: string) => Promise<SecretsSetResponse>;
  deleteSecret: (key: string) => Promise<SecretsDeleteResponse>;
  importCharacterZip: (options?: ImportCharacterOptions) => Promise<ImportCharacterResponse>;
  getRuntimeInfo: () => AquaRuntimeInfo;
}

declare global {
  interface Window {
    aquaAPI?: AquaAPI;
  }
}

export {};
