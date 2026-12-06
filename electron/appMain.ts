import { app, BrowserWindow, dialog, ipcMain, net, protocol } from 'electron';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Readable } from 'node:stream';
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
  type CharacterPixelHybrid,
  type CharacterStageTheme,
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
      stream: true,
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
  '.json': 'application/json; charset=utf-8',
  '.moc3': 'application/octet-stream',
  '.js': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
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

function appendAssetVersion(url: string, filePath: string): string {
  try {
    const stat = fs.statSync(filePath);
    return `${url}?v=${Math.floor(stat.mtimeMs)}`;
  } catch {
    return url;
  }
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
      url: appendAssetVersion(
        `aqua-asset://character/${charEntry.zone}/${encodeURIComponent(charEntry.manifest.id)}/${cleaned}`,
        charResolved.filePath,
      ),
      filePath: charResolved.filePath,
    };
  }

  if (isPublicOnlyMode() && !cleaned.toLowerCase().startsWith('public/')) {
    return null;
  }

  const legacyResolved = resolveSafeRealFile(legacyAssetsRoot, cleaned);
  if (legacyResolved.ok) {
    return {
      url: appendAssetVersion(`aqua-asset://local/${cleaned}`, legacyResolved.filePath),
      filePath: legacyResolved.filePath,
    };
  }

  return null;
}

function cloneStageTheme(raw?: CharacterStageTheme): CharacterStageTheme | undefined {
  if (!raw) return undefined;
  const out: CharacterStageTheme = { ...raw };
  if (raw.glowPrimary !== undefined) out.glowPrimary = raw.glowPrimary;
  if (raw.glowSecondary !== undefined) out.glowSecondary = raw.glowSecondary;
  if (raw.pattern !== undefined) out.pattern = raw.pattern;
  if (raw.auroraCorners !== undefined) out.auroraCorners = raw.auroraCorners;
  if (raw.revealOrigin !== undefined) out.revealOrigin = raw.revealOrigin;
  if (raw.starfield !== undefined) out.starfield = raw.starfield;
  if (raw.entrySweep !== undefined) out.entrySweep = raw.entrySweep;
  if (raw.switchFx !== undefined) out.switchFx = raw.switchFx;
  if (raw.backdrop !== undefined) out.backdrop = raw.backdrop;
  if (raw.accentColor !== undefined) out.accentColor = raw.accentColor;
  if (raw.contactShadow !== undefined) out.contactShadow = raw.contactShadow;
  return out;
}

function clonePixelHybrid(raw?: CharacterPixelHybrid): CharacterPixelHybrid | undefined {
  if (!raw) return undefined;
  const out: CharacterPixelHybrid = { ...raw };
  if (raw.enabled !== undefined) out.enabled = raw.enabled;
  if (raw.gridSize !== undefined) out.gridSize = raw.gridSize;
  if (raw.pixelSnap !== undefined) out.pixelSnap = raw.pixelSnap;
  if (raw.sparkleOverlay !== undefined) out.sparkleOverlay = raw.sparkleOverlay;
  if (raw.blinkLayer !== undefined) out.blinkLayer = raw.blinkLayer;
  if (raw.motionStyle !== undefined) out.motionStyle = raw.motionStyle;
  if (raw.ambientFx !== undefined) out.ambientFx = raw.ambientFx;
  return out;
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

  const candidatePortraitEnter = resolveCharacterOrLocalAsset(
    activeEntry,
    zones.legacyAssetsRoot,
    activeCharacter.assets.portraitEnter,
  );

  const candidatePortraitLeave = resolveCharacterOrLocalAsset(
    activeEntry,
    zones.legacyAssetsRoot,
    activeCharacter.assets.portraitLeave,
  );

  const resolveCharacterVideo = (
    entry: DiscoveredCharacter,
    kind: 'enterVideo' | 'leaveVideo',
  ): { url: string; filePath: string } | null => {
    const rawRel = entry.manifest.assets[kind] ?? entry.manifest[kind];
    const direct = resolveCharacterOrLocalAsset(entry, zones.legacyAssetsRoot, rawRel);
    if (direct) return direct;

    // 当 local:<id> 覆盖同名 private:<id> 时（LOCAL 分区策略仅允许光栅图），在非 PUBLIC_ONLY 模式下安全复用受信任 PRIVATE 同名角色的过渡视频
    if (!publicOnly && entry.zone === 'local') {
      const privatePeer = characters.find(
        (cand) => cand.zone === 'private' && cand.manifest.id === entry.manifest.id,
      );
      if (privatePeer) {
        const peerRel = rawRel ?? privatePeer.manifest.assets[kind] ?? privatePeer.manifest[kind];
        return resolveCharacterOrLocalAsset(privatePeer, zones.legacyAssetsRoot, peerRel);
      }
    }
    return null;
  };

  const resolveCharacterLive2dModel = (
    entry: DiscoveredCharacter,
  ): { url: string; filePath: string } | null => {
    const rawRel = entry.manifest.live2dModel ?? entry.manifest.assets.live2dModel;
    if (!rawRel) return null;
    const cleaned = rawRel.replace(/\\/g, '/').replace(/^\/+/, '');
    const checked = resolveSafeRealFile(
      entry.dir,
      cleaned,
      getAllowedExtensionsForZone(entry.zone),
    );
    if (checked.ok) {
      // 保持 .model3.json 干净后缀（不附加查询参数），确保 pixi-live2d-display 相对资源路径解析与格式嗅探稳定
      return {
        url: `aqua-asset://character/${entry.zone}/${encodeURIComponent(entry.manifest.id)}/${cleaned}`,
        filePath: checked.filePath,
      };
    }
    return null;
  };

  const cubismCoreDiskPath = path.join(
    zones.privateRoot,
    'vendor',
    'live2d',
    'live2dcubismcore.min.js',
  );
  const cubismCoreUrl =
    !publicOnly && fs.existsSync(cubismCoreDiskPath)
      ? 'aqua-asset://vendor/live2d/live2dcubismcore.min.js'
      : null;

  const resolvePixelHybridBlinkLayer = (
    entry: DiscoveredCharacter,
  ): { url: string; filePath: string } | null => {
    const ph = entry.manifest.pixelHybrid;
    if (!ph?.enabled || !ph.blinkLayer || ph.blinkLayer.trim().length === 0) return null;
    return resolveCharacterOrLocalAsset(entry, zones.legacyAssetsRoot, ph.blinkLayer.trim());
  };

  const candidateEnterVideo = resolveCharacterVideo(activeEntry, 'enterVideo');
  const candidateLeaveVideo = resolveCharacterVideo(activeEntry, 'leaveVideo');
  const candidateLive2dModel = resolveCharacterLive2dModel(activeEntry);
  const candidateBlinkLayer = resolvePixelHybridBlinkLayer(activeEntry);

  const candidateIntroVideo = resolveCharacterOrLocalAsset(
    activeEntry,
    zones.legacyAssetsRoot,
    activeCharacter.assets.introVideo,
  );

  const manifestWelcome =
    typeof activeCharacter.welcomeMessage === 'string' && activeCharacter.welcomeMessage.trim().length > 0
      ? activeCharacter.welcomeMessage.trim()
      : null;

  const isLegacyPrivateTarget =
    privateConfig?.activeCharacterId === activeCharacter.id ||
    privateConfig?.activeCharacterId === activeEntry.qualifiedId ||
    Boolean(override);

  const welcomeMessage =
    manifestWelcome ??
    (isLegacyPrivateTarget && privateConfig?.welcomeMessage && privateConfig.welcomeMessage.trim().length > 0
      ? privateConfig.welcomeMessage
      : publicConfig.defaultWelcomeMessage);

  const allowSkip =
    persisted?.splash?.allowSkip ?? publicConfig.splash?.allowSkip ?? true;
  const autoEnterMainAfterSplash =
    persisted?.splash?.autoEnterMainAfterSplash ??
    publicConfig.splash?.autoEnterMainAfterSplash ??
    false;

  const resolveEntrySummaryAssets = (entry: DiscoveredCharacter) => {
    const c = entry.manifest;
    const entryOverride =
      privateConfig?.characterOverrides?.[entry.qualifiedId] ??
      privateConfig?.characterOverrides?.[c.id];

    const pMain =
      (entry.zone !== 'local'
        ? resolveCharacterOrLocalAsset(entry, zones.legacyAssetsRoot, entryOverride?.portraitPath)
        : null) ??
      resolveCharacterOrLocalAsset(entry, zones.legacyAssetsRoot, c.assets.portrait) ??
      resolveCharacterOrLocalAsset(entry, zones.legacyAssetsRoot, c.assets.fallbackPortrait);

    const pEnter = resolveCharacterOrLocalAsset(entry, zones.legacyAssetsRoot, c.assets.portraitEnter);
    const pLeave = resolveCharacterOrLocalAsset(entry, zones.legacyAssetsRoot, c.assets.portraitLeave);
    const vEnter = resolveCharacterVideo(entry, 'enterVideo');
    const vLeave = resolveCharacterVideo(entry, 'leaveVideo');
    const l2dModel = resolveCharacterLive2dModel(entry);
    const blinkAsset = resolvePixelHybridBlinkLayer(entry);
    // 独立头像：仅当 assets.thumbnail 指向与主立绘不同的文件时才单独下发，否则前端用立绘按脸部锚点裁切
    const thumbPath = c.assets.thumbnail;
    const pThumb =
      thumbPath && thumbPath !== c.assets.portrait
        ? resolveCharacterOrLocalAsset(entry, zones.legacyAssetsRoot, thumbPath)
        : null;
    const resolvedRenderMode =
      c.renderMode ??
      (l2dModel ? 'live2d' : vEnter || vLeave ? 'video' : 'static');

    const entryManifestWelcome =
      typeof c.welcomeMessage === 'string' && c.welcomeMessage.trim().length > 0 ? c.welcomeMessage.trim() : null;
    const entryLegacyTarget =
      privateConfig?.activeCharacterId === c.id ||
      privateConfig?.activeCharacterId === entry.qualifiedId ||
      Boolean(entryOverride);
    const entryWelcome =
      entryManifestWelcome ??
      (entryLegacyTarget && privateConfig?.welcomeMessage && privateConfig.welcomeMessage.trim().length > 0
        ? privateConfig.welcomeMessage
        : publicConfig.defaultWelcomeMessage);

    return {
      renderMode: resolvedRenderMode,
      portraitUrl: pMain ? pMain.url : null,
      portraitEnterUrl: pEnter ? pEnter.url : null,
      portraitLeaveUrl: pLeave ? pLeave.url : null,
      enterVideoUrl: vEnter ? vEnter.url : null,
      leaveVideoUrl: vLeave ? vLeave.url : null,
      live2dModelUrl: l2dModel ? l2dModel.url : null,
      pixelHybridBlinkUrl: blinkAsset ? blinkAsset.url : null,
      thumbnailUrl: pThumb ? pThumb.url : null,
      welcomeMessage: entryWelcome,
    };
  };

  const activeRenderMode =
    activeCharacter.renderMode ??
    (candidateLive2dModel ? 'live2d' : candidateEnterVideo || candidateLeaveVideo ? 'video' : 'static');

  const activeStageTheme = cloneStageTheme(activeCharacter.stageTheme);
  const activePixelHybrid = clonePixelHybrid(activeCharacter.pixelHybrid);

  return {
    appName: publicConfig.appName,
    version: publicConfig.version,
    allowSkip,
    autoEnterMainAfterSplash,
    hasPrivateConfig,
    welcomeMessage,
    activeCharacterQualifiedId: activeEntry.qualifiedId,
    activeCharacterZone: activeEntry.zone,
    activeCharacter: {
      ...activeCharacter,
      ...(activeStageTheme ? { stageTheme: activeStageTheme } : {}),
      ...(activePixelHybrid ? { pixelHybrid: activePixelHybrid } : {}),
    },
    renderMode: activeRenderMode,
    portraitUrl: candidatePortrait ? candidatePortrait.url : null,
    portraitEnterUrl: candidatePortraitEnter ? candidatePortraitEnter.url : null,
    portraitLeaveUrl: candidatePortraitLeave ? candidatePortraitLeave.url : null,
    enterVideoUrl: candidateEnterVideo ? candidateEnterVideo.url : null,
    leaveVideoUrl: candidateLeaveVideo ? candidateLeaveVideo.url : null,
    live2dModelUrl: candidateLive2dModel ? candidateLive2dModel.url : null,
    cubismCoreUrl,
    introVideoUrl: candidateIntroVideo ? candidateIntroVideo.url : null,
    pixelHybrid: activePixelHybrid,
    pixelHybridBlinkUrl: candidateBlinkLayer ? candidateBlinkLayer.url : null,
    portraitAvailable: Boolean(candidatePortrait || candidateLive2dModel),
    characters: characters.map((entry) => {
      const { qualifiedId, zone, manifest: c } = entry;
      const summaryAssets = resolveEntrySummaryAssets(entry);
      return {
        id: c.id,
        qualifiedId,
        zone,
        name: c.name,
        displayName: c.displayName,
        badge: c.badge,
        statusText: c.statusText,
        roleTitle: c.roleTitle,
        edition: c.edition,
        welcomeMessage: summaryAssets.welcomeMessage,
        renderMode: summaryAssets.renderMode,
        portraitUrl: summaryAssets.portraitUrl,
        portraitEnterUrl: summaryAssets.portraitEnterUrl,
        portraitLeaveUrl: summaryAssets.portraitLeaveUrl,
        enterVideoUrl: summaryAssets.enterVideoUrl,
        leaveVideoUrl: summaryAssets.leaveVideoUrl,
        live2dModelUrl: summaryAssets.live2dModelUrl,
        theme: c.theme,
        stageTheme: cloneStageTheme(c.stageTheme),
        pixelHybrid: clonePixelHybrid(c.pixelHybrid),
        pixelHybridBlinkUrl: summaryAssets.pixelHybridBlinkUrl,
        thumbnailUrl: summaryAssets.thumbnailUrl,
        avatarFocus: avatarFocusFromAnchors(c.anchors),
        reactions: c.reactions,
      };
    }),
  };
}

/** 两眼锚点的中点略向下偏一点，作为列表头像的裁切中心（脸部） */
function avatarFocusFromAnchors(
  anchors: { leftEye?: { x: number; y: number }; rightEye?: { x: number; y: number } } | undefined,
): { x: number; y: number } | undefined {
  const l = anchors?.leftEye;
  const r = anchors?.rightEye;
  if (!l || !r) return undefined;
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  const x = (l.x + r.x) / 2;
  const y = (l.y + r.y) / 2 + 0.03;
  return Number.isFinite(x) && Number.isFinite(y) ? { x: clamp(x), y: clamp(y) } : undefined;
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
        privateRoot: zones.privateRoot,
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

      if (ext === '.mp4' || ext === '.webm' || request.headers.has('range')) {
        const stat = await fs.promises.stat(resolved.filePath);
        const total = stat.size;
        const mime = ASSET_MIME_BY_EXT[ext] ?? 'application/octet-stream';
        const rangeHeader = request.headers.get('range');
        const mediaHeaders = new Headers({
          'Access-Control-Allow-Origin': '*',
          'X-Content-Type-Options': 'nosniff',
          'Accept-Ranges': 'bytes',
          'Content-Type': mime,
        });

        if (rangeHeader) {
          const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
          if (match) {
            const start = match[1] ? Number.parseInt(match[1], 10) : 0;
            const end = match[2] ? Math.min(total - 1, Number.parseInt(match[2], 10)) : total - 1;
            if (
              Number.isFinite(start) &&
              Number.isFinite(end) &&
              start >= 0 &&
              start <= end &&
              start < total
            ) {
              mediaHeaders.set('Content-Range', `bytes ${start}-${end}/${total}`);
              mediaHeaders.set('Content-Length', String(end - start + 1));
              const sliceStream = fs.createReadStream(resolved.filePath, { start, end });
              return new Response(Readable.toWeb(sliceStream) as unknown as BodyInit, {
                status: 206,
                statusText: 'Partial Content',
                headers: mediaHeaders,
              });
            }
          }
          mediaHeaders.set('Content-Range', `bytes */${total}`);
          return new Response(null, { status: 416, headers: mediaHeaders });
        }

        mediaHeaders.set('Content-Length', String(total));
        const fullStream = fs.createReadStream(resolved.filePath);
        return new Response(Readable.toWeb(fullStream) as unknown as BodyInit, {
          status: 200,
          headers: mediaHeaders,
        });
      }

      const resp = await net.fetch(pathToFileURL(resolved.filePath).toString());
      const headers = new Headers(resp.headers);
      headers.set('Access-Control-Allow-Origin', '*');
      headers.set('X-Content-Type-Options', 'nosniff');
      headers.set('Cache-Control', 'no-store');
      if (ASSET_MIME_BY_EXT[ext]) {
        headers.set('Content-Type', ASSET_MIME_BY_EXT[ext]);
      }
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
    backgroundColor: '#f7f1e5',
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#f7f1e5',
      symbolColor: '#5c4938',
      height: 32,
    },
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
