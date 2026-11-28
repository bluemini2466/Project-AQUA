import { app, BrowserWindow, dialog, ipcMain, net, protocol } from 'electron';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  type ImportCharacterResult,
  importCharacterFromZip,
  recoverInterruptedImports,
} from './characterImporter';
import {
  type CharacterRegistry,
  buildCharacterRegistry,
  resolveCharacterIdentifier,
  selectActiveCharacter,
} from './characterRegistry';
import { SecretsStore } from './secretsStore';
import { SettingsStore } from './settingsStore';
import {
  type CharacterManifest,
  type DiscoveredCharacter,
  getAllowedExtensionsForZone,
  resolveAquaAssetRequest,
  resolveSafeRealFile,
} from './security';
import { getRuntimeZonePaths, isInsideAsarPath, resolveIsPublicOnly } from './zones';

interface LauncherPublicConfig {
  appName: string;
  version: string;
  activeCharacterId: string;
  defaultWelcomeMessage: string;
  splash: {
    allowSkip: boolean;
    autoEnterMainAfterSplash: boolean;
  };
}

interface LauncherPrivateConfig {
  activeCharacterId?: string;
  welcomeMessage?: string;
  characterOverrides?: Record<string, { portraitPath?: string }>;
}

export interface BootstrapHookContext {
  isPublicOnlyMode: () => boolean;
  buildBootstrapPayload: (requestedCharacterId?: string) => ReturnType<typeof buildBootstrapPayload>;
  getSettingsStore: () => SettingsStore;
  getSecretsStore: () => SecretsStore;
}

export interface StartAquaAppOptions {
  onMainWindowCreated?: (win: BrowserWindow, ctx: BootstrapHookContext) => void;
}

let selectedCharacterQualifiedId: string | null = null;
let cachedRegistry: CharacterRegistry | null = null;
const settingsStore = new SettingsStore(getRuntimeZonePaths);
const secretsStore = new SecretsStore(getRuntimeZonePaths);

interface PendingOverwriteEntry {
  zipPath: string;
  charId: string;
  size: number;
  mtimeMs: number;
  expiresAt: number;
}
const PENDING_OVERWRITE_TTL_MS = 5 * 60 * 1000;
const MAX_PENDING_OVERWRITE_TOKENS = 8;
const pendingOverwriteTokens = new Map<string, PendingOverwriteEntry>();

function prunePendingOverwriteTokens(now = Date.now()): void {
  for (const [token, entry] of pendingOverwriteTokens.entries()) {
    if (entry.expiresAt <= now) {
      pendingOverwriteTokens.delete(token);
    }
  }
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'aqua-asset',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
]);

export function isPublicOnlyMode(): boolean {
  return resolveIsPublicOnly(app.isPackaged, process.env);
}

const ASSET_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
};

function readJsonFile<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) {
      return null;
    }
    const raw = fs.readFileSync(filePath, 'utf-8');
    return JSON.parse(raw) as T;
  } catch (err) {
    console.error(`[main] Failed to read JSON at ${filePath}:`, err);
    return null;
  }
}

function refreshCharacterRegistry(): CharacterRegistry {
  const zones = getRuntimeZonePaths();
  const registry = buildCharacterRegistry({
    publicCharactersRoot: zones.publicCharactersRoot,
    privateCharactersRoots: zones.privateCharactersRoots,
    localCharactersRoot: zones.localCharactersRoot,
    publicOnly: isPublicOnlyMode(),
  });

  for (const diag of registry.diagnostics) {
    console.error(`[characters:${diag.zone}] ${diag.entryPath}: ${diag.reason}`);
  }
  for (const conflict of registry.conflicts) {
    console.warn(
      `[characters:conflict] shortId='${conflict.shortId}' -> winner='${conflict.winnerQualifiedId}' shadowed=[${conflict.shadowedQualifiedIds.join(', ')}]`,
    );
  }

  cachedRegistry = registry;
  return registry;
}

function resolveCharacterOrLocalAsset(
  charEntry: DiscoveredCharacter,
  legacyAssetsRoot: string,
  relativeAssetPath?: string | null,
): { url: string; filePath: string } | null {
  if (!relativeAssetPath) return null;
  const cleaned = relativeAssetPath.replace(/\\/g, '/').replace(/^\/+/, '');

  const charResolved = resolveSafeRealFile(
    charEntry.dir,
    cleaned,
    getAllowedExtensionsForZone(charEntry.zone),
  );
  if (charResolved.ok) {
    return {
      url: `aqua-asset://character/${charEntry.zone}/${encodeURIComponent(charEntry.manifest.id)}/${cleaned}`,
      filePath: charResolved.filePath,
    };
  }

  if (isPublicOnlyMode() && !cleaned.toLowerCase().startsWith('public/')) {
    return null;
  }

  const legacyResolved = resolveSafeRealFile(legacyAssetsRoot, cleaned);
  if (legacyResolved.ok) {
    return {
      url: `aqua-asset://local/${cleaned}`,
      filePath: legacyResolved.filePath,
    };
  }

  return null;
}

export async function buildBootstrapPayload(requestedCharacterId?: string) {
  const zones = getRuntimeZonePaths();
  const publicOnly = isPublicOnlyMode();
  const publicConfig = readJsonFile<LauncherPublicConfig>(zones.publicConfigPath) ?? {
    appName: 'Project AQUA',
    version: '0.2.0',
    activeCharacterId: 'aqua-demo',
    defaultWelcomeMessage: 'System initialized. Ready.',
    splash: {
      allowSkip: true,
      autoEnterMainAfterSplash: false,
    },
  };

  const privateConfig = publicOnly
    ? null
    : readJsonFile<LauncherPrivateConfig>(zones.legacyPrivateConfigPath);
  const hasPrivateConfig = Boolean(privateConfig);

  const loadedSettings = await settingsStore.load();
  if (loadedSettings.warning) {
    console.warn(`[settings] ${loadedSettings.warning}`);
  }
  const persisted = loadedSettings.settings;

  const registry = refreshCharacterRegistry();
  const characters = registry.ordered;

  const firstPrivateOverrideId = privateConfig?.characterOverrides
    ? Object.keys(privateConfig.characterOverrides).find((id) =>
        resolveCharacterIdentifier(registry, id, { publicOnly }).ok,
      )
    : undefined;

  const rememberedQualifiedId =
    selectedCharacterQualifiedId ??
    persisted?.activeCharacterQualifiedId ??
    persisted?.activeCharacterId ??
    null;

  // Note: If PUBLIC_ONLY=1 forces fallback away from persisted `private:*`,
  // `buildBootstrapPayload` never overwrites `settings.json` on disk.
  const selection = selectActiveCharacter(registry, {
    requestedId: requestedCharacterId,
    selectedQualifiedId: rememberedQualifiedId,
    privateActiveId: privateConfig?.activeCharacterId,
    firstPrivateOverrideId,
    publicActiveId: publicConfig.activeCharacterId,
    publicOnly,
  });

  if (selection.resolveNote) {
    console.warn(`[characters:resolve] ${selection.resolveNote}`);
  }

  const activeEntry = selection.character;
  const activeCharacter: CharacterManifest = activeEntry.manifest;
  selectedCharacterQualifiedId = activeEntry.qualifiedId;

  const override =
    privateConfig?.characterOverrides?.[activeEntry.qualifiedId] ??
    privateConfig?.characterOverrides?.[activeCharacter.id];

  const candidatePortrait =
    (activeEntry.zone !== 'local'
      ? resolveCharacterOrLocalAsset(activeEntry, zones.legacyAssetsRoot, override?.portraitPath)
      : null) ??
    resolveCharacterOrLocalAsset(activeEntry, zones.legacyAssetsRoot, activeCharacter.assets.portrait) ??
    resolveCharacterOrLocalAsset(activeEntry, zones.legacyAssetsRoot, activeCharacter.assets.fallbackPortrait);

  const candidateIntroVideo = resolveCharacterOrLocalAsset(
    activeEntry,
    zones.legacyAssetsRoot,
    activeCharacter.assets.introVideo,
  );

  const welcomeMessage =
    privateConfig?.welcomeMessage && privateConfig.welcomeMessage.trim().length > 0
      ? privateConfig.welcomeMessage
      : publicConfig.defaultWelcomeMessage;

  const allowSkip =
    persisted?.splash?.allowSkip ?? publicConfig.splash?.allowSkip ?? true;
  const autoEnterMainAfterSplash =
    persisted?.splash?.autoEnterMainAfterSplash ??
    publicConfig.splash?.autoEnterMainAfterSplash ??
    false;

  return {
    appName: publicConfig.appName,
    version: publicConfig.version,
    allowSkip,
    autoEnterMainAfterSplash,
    hasPrivateConfig,
    welcomeMessage,
    activeCharacterQualifiedId: activeEntry.qualifiedId,
    activeCharacterZone: activeEntry.zone,
    activeCharacter,
    portraitUrl: candidatePortrait ? candidatePortrait.url : null,
    introVideoUrl: candidateIntroVideo ? candidateIntroVideo.url : null,
    portraitAvailable: Boolean(candidatePortrait),
    characters: characters.map(({ qualifiedId, zone, manifest: c }) => ({
      id: c.id,
      qualifiedId,
      zone,
      name: c.name,
      displayName: c.displayName,
      badge: c.badge,
      statusText: c.statusText,
      roleTitle: c.roleTitle,
      edition: c.edition,
    })),
  };
}

function registerAssetProtocol() {
  protocol.handle('aqua-asset', async (request) => {
    try {
      const zones = getRuntimeZonePaths();
      const publicOnly = isPublicOnlyMode();
      const registry = cachedRegistry ?? refreshCharacterRegistry();

      const resolved = resolveAquaAssetRequest(request.url, {
        projectRoot: zones.appRoot,
        assetsRoot: zones.legacyAssetsRoot,
        localRoot: zones.localRoot,
        publicOnly,
        characterRegistryByQualifiedId: registry.protocolMapByQualifiedId,
        resolveShortCharacter: (shortId: string) => {
          const res = resolveCharacterIdentifier(registry, shortId, { publicOnly });
          if (!res.ok) return null;
          return {
            dir: res.character.dir,
            zone: res.character.zone,
            edition: res.character.edition,
          };
        },
      });

      if (!resolved.ok) {
        return new Response(resolved.reason, { status: resolved.status });
      }

      const ext = path.extname(resolved.filePath).toLowerCase();
      if (isInsideAsarPath(resolved.filePath)) {
        const data = await fs.promises.readFile(resolved.filePath);
        const headers = new Headers();
        headers.set('Access-Control-Allow-Origin', '*');
        headers.set('X-Content-Type-Options', 'nosniff');
        headers.set('Content-Type', ASSET_MIME_BY_EXT[ext] ?? 'application/octet-stream');
        if (ext === '.svg') {
          headers.set(
            'Content-Security-Policy',
            "default-src 'none'; style-src 'unsafe-inline'; sandbox",
          );
        }
        return new Response(data, { status: 200, headers });
      }

      const resp = await net.fetch(pathToFileURL(resolved.filePath).toString());
      const headers = new Headers(resp.headers);
      headers.set('Access-Control-Allow-Origin', '*');
      headers.set('X-Content-Type-Options', 'nosniff');
      if (ext === '.svg') {
        headers.set('Content-Type', 'image/svg+xml');
        headers.set(
          'Content-Security-Policy',
          "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        );
      }
      return new Response(resp.body, {
        status: resp.status,
        statusText: resp.statusText,
        headers,
      });
    } catch (err) {
      console.error('[aqua-asset] Protocol error:', err);
      return new Response('Internal error', { status: 500 });
    }
  });
}

function registerIpcHandlers() {
  ipcMain.handle('aqua:get-bootstrap', async () => {
    return buildBootstrapPayload();
  });

  ipcMain.handle('aqua:set-active-character', async (_event, characterId: string) => {
    const publicOnly = isPublicOnlyMode();
    const registry = refreshCharacterRegistry();
    const explicitResolved = resolveCharacterIdentifier(registry, characterId, { publicOnly });
    const payload = await buildBootstrapPayload(characterId);
    if (explicitResolved.ok) {
      await settingsStore.setActiveCharacter(
        explicitResolved.character.qualifiedId,
        explicitResolved.character.manifest.id,
      );
    }
    return payload;
  });

  ipcMain.handle('aqua:get-local-settings', async () => {
    return settingsStore.load();
  });

  ipcMain.handle('aqua:update-local-settings', async (_event, patch: unknown) => {
    const updated = await settingsStore.update(patch);
    const bootstrap = await buildBootstrapPayload();
    return {
      ok: updated.ok,
      settings: updated.settings,
      warning: updated.warning,
      ...(updated.error ? { error: updated.error } : {}),
      bootstrap,
    };
  });

  // Minimal Secrets IPC: NEVER exposes plaintext read (`getSecret`) or file paths
  ipcMain.handle('aqua:secrets-status', () => {
    return secretsStore.getStatus();
  });

  ipcMain.handle('aqua:secrets-has', (_event, key: string) => {
    return secretsStore.hasSecret(key);
  });

  ipcMain.handle('aqua:secrets-list-keys', () => {
    return secretsStore.listSecretKeys();
  });

  ipcMain.handle('aqua:secrets-set', async (_event, key: string, value: string) => {
    return secretsStore.setSecret(key, value);
  });

  ipcMain.handle('aqua:secrets-delete', async (_event, key: string) => {
    return secretsStore.deleteSecret(key);
  });

  ipcMain.handle(
    'aqua:import-character-zip',
    async (event, rawOptions?: unknown) => {
      const zones = getRuntimeZonePaths();
      const publicOnly = isPublicOnlyMode();
      const opts =
        rawOptions && typeof rawOptions === 'object' && !Array.isArray(rawOptions)
          ? (rawOptions as Record<string, unknown>)
          : {};
      const confirmToken =
        typeof opts.confirmOverwriteToken === 'string' && opts.confirmOverwriteToken.trim().length > 0
          ? opts.confirmOverwriteToken.trim()
          : null;

      prunePendingOverwriteTokens();

      let result: ImportCharacterResult;
      if (confirmToken) {
        const entry = pendingOverwriteTokens.get(confirmToken);
        pendingOverwriteTokens.delete(confirmToken);
        if (!entry || entry.expiresAt <= Date.now()) {
          return {
            ok: false,
            code: 'INVALID_OVERWRITE_TOKEN',
            message: 'Overwrite confirmation token expired or invalid; please select the ZIP again',
          };
        }

        let currentStat: fs.Stats;
        try {
          currentStat = fs.lstatSync(entry.zipPath);
        } catch {
          return {
            ok: false,
            code: 'ZIP_NOT_FOUND',
            message: 'Previously selected ZIP file is no longer accessible',
          };
        }
        if (
          currentStat.isSymbolicLink() ||
          !currentStat.isFile() ||
          currentStat.size !== entry.size ||
          Math.abs(currentStat.mtimeMs - entry.mtimeMs) >= 1
        ) {
          return {
            ok: false,
            code: 'ZIP_UNSAFE_FILE',
            message: 'Selected ZIP file changed or became unsafe before overwrite confirmation',
          };
        }

        result = await importCharacterFromZip(zones, entry.zipPath, {
          publicOnly,
          conflictPolicy: 'overwrite',
        });
      } else {
        const parentWin =
          BrowserWindow.fromWebContents(event.sender) ??
          BrowserWindow.getFocusedWindow() ??
          undefined;
        const dialogOpts: Electron.OpenDialogOptions = {
          title: '导入本地角色包 (.zip)',
          properties: ['openFile'],
          filters: [{ name: 'AQUA Character ZIP', extensions: ['zip'] }],
        };
        const picked = parentWin
          ? await dialog.showOpenDialog(parentWin, dialogOpts)
          : await dialog.showOpenDialog(dialogOpts);

        if (picked.canceled || picked.filePaths.length === 0) {
          return {
            ok: false,
            code: 'CANCELLED',
            message: 'Import cancelled',
          };
        }

        const selectedZipPath = picked.filePaths[0];
        result = await importCharacterFromZip(zones, selectedZipPath, {
          publicOnly,
          conflictPolicy: 'abort',
        });

        if (result.code === 'CONFLICT_LOCAL_EXISTS' && result.charId) {
          try {
            const st = fs.lstatSync(selectedZipPath);
            if (!st.isSymbolicLink() && st.isFile()) {
              while (pendingOverwriteTokens.size >= MAX_PENDING_OVERWRITE_TOKENS) {
                const oldestKey = pendingOverwriteTokens.keys().next().value;
                if (!oldestKey) break;
                pendingOverwriteTokens.delete(oldestKey);
              }
              const token = crypto.randomBytes(16).toString('hex');
              pendingOverwriteTokens.set(token, {
                zipPath: selectedZipPath,
                charId: result.charId,
                size: st.size,
                mtimeMs: st.mtimeMs,
                expiresAt: Date.now() + PENDING_OVERWRITE_TTL_MS,
              });
              return {
                ...result,
                confirmOverwriteToken: token,
              };
            }
          } catch {
            // Fall through without issuing overwrite token if stat fails
          }
        }
      }

      if (!result.ok) {
        return result;
      }

      // Technical Supplement #6: NEVER auto-switch active character or overwrite settings.json on import
      refreshCharacterRegistry();
      const bootstrap = await buildBootstrapPayload();
      return {
        ...result,
        bootstrap,
      };
    },
  );
}

function createMainWindow(): BrowserWindow {
  const zones = getRuntimeZonePaths();
  const win = new BrowserWindow({
    width: 1280,
    height: 720,
    minWidth: 960,
    minHeight: 540,
    backgroundColor: '#050a18',
    title: 'Project AQUA',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.once('ready-to-show', () => {
    win.show();
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl && !zones.isPackaged) {
    void win.loadURL(devUrl);
  } else {
    void win.loadFile(path.join(zones.appRoot, 'dist', 'index.html'));
  }

  return win;
}

export function startAquaApp(options: StartAquaAppOptions = {}) {
  app.whenReady().then(() => {
    const zones = getRuntimeZonePaths();
    if (zones.localOverrideRejectedReason) {
      console.warn(`[zones] ${zones.localOverrideRejectedReason}`);
    }

    const recovery = recoverInterruptedImports(zones);
    if (recovery.warnings.length > 0) {
      console.warn(`[importer:recovery] action=${recovery.action}: ${recovery.warnings.join('; ')}`);
    } else if (recovery.hadJournal || recovery.cleanedStagingDirs.length > 0) {
      console.info(
        `[importer:recovery] action=${recovery.action} cleaned=${recovery.cleanedStagingDirs.length}`,
      );
    }

    secretsStore.init();
    registerAssetProtocol();
    registerIpcHandlers();
    const win = createMainWindow();

    if (options.onMainWindowCreated) {
      options.onMainWindowCreated(win, {
        isPublicOnlyMode,
        buildBootstrapPayload,
        getSettingsStore: () => settingsStore,
        getSecretsStore: () => secretsStore,
      });
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createMainWindow();
      }
    });
  });

  app.on('before-quit', () => {
    secretsStore.dispose();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}
