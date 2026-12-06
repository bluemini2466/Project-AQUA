import * as fs from 'node:fs';
import * as path from 'node:path';

export type CharacterZone = 'public' | 'private' | 'local';
export type CharacterRenderMode = 'static' | 'video' | 'live2d';

export const RESERVED_FALLBACK_ID = 'aqua-demo';
export const RESERVED_FALLBACK_QUALIFIED_ID = 'public:aqua-demo';

export interface CharacterTheme {
  bgDeep: string;
  bgMid: string;
  bgRadial: string;
  accentPrimary: string;
  accentGlow: string;
  particlePrimary: string;
  textPrimary: string;
  textSecondary: string;
}

export type CharacterExpressionStep = string | { name: string; holdMs?: number };

export interface CharacterReactions {
  onLeave?: string | string[];
  from?: Record<string, string>;
  /** Live2D 切入 / 切出表情序列（名称对应 model3.json 的 Expressions[].Name） */
  expressions?: {
    enter?: CharacterExpressionStep[];
    leave?: CharacterExpressionStep[];
  };
}

export interface CharacterStageTheme {
  glowPrimary?: string;
  glowSecondary?: string;
  pattern?: string;
  auroraCorners?: boolean;
  revealOrigin?: string;
  starfield?: string;
  entrySweep?: string;
  /** 切换到该角色时的像素过场特效预设（pixel-wipe / bubbles / code-rain / starlight / petals / moonlight-ripple / terracotta-petals / x-crimson-slash / caught-bubbles / none） */
  switchFx?: string;
  /** 舞台背景预设（如 moonlit-lake / warm-reading / twilight-gothic / sea-salt-kitchen / none） */
  backdrop?: string;
  accentColor?: string;
  contactShadow?: boolean;
}

export interface CharacterPixelHybrid {
  enabled: boolean;
  gridSize?: number;
  pixelSnap?: boolean;
  sparkleOverlay?: boolean;
  ambientFx?: 'star-twinkle' | 'moon-dew' | 'autumn-petals' | 'gothic-diamonds' | 'whale-bubbles';
  blinkLayer?: string | null;
  motionStyle?: 'lively' | 'restrained' | 'literary' | 'tsundere' | 'foodie';
}

export interface CharacterManifest {
  schemaVersion?: string;
  id: string;
  name: string;
  displayName: string;
  badge: string;
  statusText: string;
  roleTitle: string;
  welcomeMessage?: string;
  description?: string;
  edition?: CharacterZone;
  tags?: string[];
  renderMode?: CharacterRenderMode;
  live2dModel?: string | null;
  theme: CharacterTheme;
  stageTheme?: CharacterStageTheme;
  pixelHybrid?: CharacterPixelHybrid;
  assets: {
    portrait?: string | null;
    portraitEnter?: string | null;
    portraitLeave?: string | null;
    enterVideo?: string | null;
    leaveVideo?: string | null;
    live2dModel?: string | null;
    fallbackPortrait?: string;
    thumbnail?: string | null;
    introVideo?: string | null;
    audio?: {
      startupSfx?: string | null;
      voiceGreeting?: string | null;
    };
  };
  enterVideo?: string | null;
  leaveVideo?: string | null;
  reactions?: CharacterReactions;
  references?: {
    turnaround: string;
    formalPortrait: string;
    expressionRef: string;
  };
  anchors?: {
    leftEye: { x: number; y: number };
    rightEye: { x: number; y: number };
    wingHalo: { x: number; y: number };
  };
  animation: {
    mode?: 'gsap-4stage' | 'video-intro' | 'hybrid';
    totalDurationSec: number;
    stages: Array<{
      id: string;
      label: string;
      startSec: number;
      endSec: number;
    }>;
  };
  extensions?: Record<string, unknown>;
}

export interface DiscoveredCharacter {
  qualifiedId: string;
  zone: CharacterZone;
  manifest: CharacterManifest;
  dir: string;
  edition: CharacterZone;
}

export interface ScanDiagnostic {
  zone: CharacterZone;
  rootDir: string;
  entryPath: string;
  reason: string;
}

export interface ProtocolCharacterEntry {
  dir: string;
  zone: CharacterZone;
  edition: CharacterZone;
}

export interface ProtocolSecurityContext {
  projectRoot: string;
  assetsRoot: string;
  privateRoot?: string;
  localRoot?: string;
  publicOnly: boolean;
  characterRegistryByQualifiedId?: Map<string, ProtocolCharacterEntry>;
  resolveShortCharacter?: (charId: string) => ProtocolCharacterEntry | null;
  characterRegistry?: Map<string, { dir: string; edition: CharacterZone }>;
}

export type SafePathResult =
  | { ok: true; filePath: string }
  | { ok: false; status: number; reason: string };

export const LIVE2D_JSON_SUFFIXES = [
  '.model3.json',
  '.physics3.json',
  '.pose3.json',
  '.cdi3.json',
  '.exp3.json',
  '.motion3.json',
  '.userdata3.json',
] as const;

export const ALLOWED_ASSET_EXTENSIONS = new Set<string>([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.svg',
  '.mp4',
  '.webm',
  '.mp3',
  '.wav',
  '.ogg',
  '.moc3',
  ...LIVE2D_JSON_SUFFIXES,
]);

const ALLOWED_VENDOR_RUNTIME_EXTENSIONS = new Set<string>(['.js', '.wasm']);

function getEffectiveAssetExtension(filePath: string): string {
  const lower = path.basename(filePath).toLowerCase();
  for (const suffix of LIVE2D_JSON_SUFFIXES) {
    if (lower.endsWith(suffix)) {
      return suffix;
    }
  }
  return path.extname(lower);
}

/**
 * M3 V1 LOCAL policy: only allow verified raster image formats (forbids SVG, audio, video).
 */
export const ALLOWED_LOCAL_RASTER_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
]);

const PROTECTED_LOCAL_INTERNAL_DIRS = ['config', 'secrets', 'staging', 'logs', 'cache'];
const PRIVATE_NON_RUNTIME_SUBDIRS = new Set(['originals', 'qa']);

const REQUIRED_THEME_KEYS: Array<keyof CharacterTheme> = [
  'bgDeep',
  'bgMid',
  'bgRadial',
  'accentPrimary',
  'accentGlow',
  'particlePrimary',
  'textPrimary',
  'textSecondary',
];

export function isCharacterZone(value: string): value is CharacterZone {
  return value === 'public' || value === 'private' || value === 'local';
}

export function makeQualifiedId(zone: CharacterZone, charId: string): string {
  return `${zone}:${charId}`;
}

export function parseQualifiedId(
  input: string,
): { zone: CharacterZone; charId: string } | null {
  if (!input || typeof input !== 'string') return null;
  const match = /^(public|private|local):([a-z0-9][a-z0-9_-]{0,63})$/i.exec(input.trim());
  if (!match) return null;
  const zone = match[1].toLowerCase();
  if (!isCharacterZone(zone)) return null;
  return { zone, charId: match[2] };
}

export function getAllowedExtensionsForZone(zone: CharacterZone): Set<string> {
  return zone === 'local' ? ALLOWED_LOCAL_RASTER_EXTENSIONS : ALLOWED_ASSET_EXTENSIONS;
}

function normalizeForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isInsideRoot(rootDir: string, candidatePath: string): boolean {
  const normRoot = normalizeForCompare(rootDir);
  const normCand = normalizeForCompare(candidatePath);
  const rel = path.relative(normRoot, normCand);
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

export function isSameOrInsideRoot(rootDir: string, candidatePath: string): boolean {
  const normRoot = normalizeForCompare(rootDir);
  const normCand = normalizeForCompare(candidatePath);
  if (normRoot === normCand) return true;
  return isInsideRoot(normRoot, normCand);
}

export function hasDotfileSegment(relPath: string): boolean {
  const segments = relPath.replace(/\\/g, '/').split('/').filter(Boolean);
  return segments.some((seg) => seg.startsWith('.'));
}

export function hasRawTraversal(rawSegment: string): boolean {
  if (!rawSegment) return false;
  if (rawSegment.includes('\0')) return true;
  const decodedOnce = (() => {
    try {
      return decodeURIComponent(rawSegment);
    } catch {
      return rawSegment;
    }
  })();
  const candidates = [rawSegment, decodedOnce];
  for (const s of candidates) {
    if (/%2e/i.test(s) || /%5c/i.test(s)) return true;
    const parts = s.replace(/\\/g, '/').split('/');
    if (parts.some((p) => p === '..' || p === '.')) {
      return true;
    }
  }
  return false;
}

function classifyFsError(err: unknown): { status: number; reason: string } {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    return { status: 404, reason: 'Asset not found' };
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return { status: 403, reason: 'Permission denied' };
  }
  return { status: 500, reason: 'Path resolution failed' };
}

export function resolveSafeRealFile(
  allowedRoot: string,
  relPath: string,
  allowedExtensions: Set<string> = ALLOWED_ASSET_EXTENSIONS,
): SafePathResult {
  if (!relPath || typeof relPath !== 'string') {
    return { ok: false, status: 400, reason: 'Invalid empty path' };
  }
  if (hasRawTraversal(relPath)) {
    return { ok: false, status: 403, reason: 'Forbidden path traversal' };
  }
  const normalizedRel = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalizedRel || path.isAbsolute(normalizedRel) || /^[A-Za-z]:/.test(normalizedRel)) {
    return { ok: false, status: 403, reason: 'Forbidden absolute path' };
  }
  if (hasDotfileSegment(normalizedRel)) {
    return { ok: false, status: 403, reason: 'Forbidden hidden file access' };
  }

  const lexicalCandidate = path.resolve(allowedRoot, normalizedRel);
  if (!isInsideRoot(allowedRoot, lexicalCandidate)) {
    return { ok: false, status: 403, reason: 'Forbidden lexical path traversal' };
  }

  let realRoot: string;
  try {
    realRoot = fs.realpathSync(allowedRoot);
  } catch (err) {
    return { ok: false, ...classifyFsError(err) };
  }

  let realTarget: string;
  try {
    realTarget = fs.realpathSync(lexicalCandidate);
  } catch (err) {
    return { ok: false, ...classifyFsError(err) };
  }

  if (!isInsideRoot(realRoot, realTarget)) {
    return { ok: false, status: 403, reason: 'Forbidden symlink or junction escape' };
  }

  try {
    const st = fs.statSync(realTarget);
    if (!st.isFile()) {
      return { ok: false, status: 404, reason: 'Asset is not a regular file' };
    }
  } catch (err) {
    return { ok: false, ...classifyFsError(err) };
  }

  const realExt = getEffectiveAssetExtension(realTarget);
  const lexicalExt = getEffectiveAssetExtension(lexicalCandidate);
  if (!allowedExtensions.has(realExt) || !allowedExtensions.has(lexicalExt)) {
    return { ok: false, status: 403, reason: 'Forbidden non-asset file type' };
  }

  return { ok: true, filePath: realTarget };
}

function isProtectedPathInPublicMode(projectRoot: string, realFilePath: string): boolean {
  const protectedRoots = [
    path.resolve(projectRoot, 'private'),
    path.resolve(projectRoot, 'assets', 'private'),
    path.resolve(projectRoot, 'local'),
  ];
  for (const r of protectedRoots) {
    let realProtected = r;
    try {
      realProtected = fs.realpathSync(r);
    } catch {
      // Directory may not exist; still compare against lexical protected path
    }
    if (isSameOrInsideRoot(realProtected, realFilePath) || isSameOrInsideRoot(r, realFilePath)) {
      return true;
    }
  }
  return false;
}

export function isProtectedLocalInternalPath(
  localRoot: string | undefined,
  realFilePath: string,
): boolean {
  if (!localRoot) return false;
  for (const sub of PROTECTED_LOCAL_INTERNAL_DIRS) {
    const dirPath = path.resolve(localRoot, sub);
    let realProtected = dirPath;
    try {
      realProtected = fs.realpathSync(dirPath);
    } catch {
      // Compare lexically even if dir does not exist yet
    }
    if (isSameOrInsideRoot(realProtected, realFilePath) || isSameOrInsideRoot(dirPath, realFilePath)) {
      return true;
    }
  }
  return false;
}

function lookupLegacyMapEntry(
  ctx: ProtocolSecurityContext,
  charId: string,
): ProtocolCharacterEntry | null {
  if (ctx.resolveShortCharacter) {
    return ctx.resolveShortCharacter(charId);
  }
  const legacy = ctx.characterRegistry?.get(charId);
  if (!legacy) return null;
  return { dir: legacy.dir, zone: legacy.edition, edition: legacy.edition };
}

export function resolveAquaAssetRequest(
  requestUrl: string,
  ctx: ProtocolSecurityContext,
): SafePathResult {
  if (!requestUrl || typeof requestUrl !== 'string') {
    return { ok: false, status: 400, reason: 'Invalid URL' };
  }

  // Inspect raw URL authority/path BEFORE WHATWG URL normalizes `..` segments
  const schemeMatch = /^aqua-asset:\/\/([^/?#]+)(\/[^?#]*)?/i.exec(requestUrl);
  if (!schemeMatch) {
    return { ok: false, status: 400, reason: 'Invalid aqua-asset URL' };
  }
  const rawHost = schemeMatch[1].toLowerCase();
  const rawPath = schemeMatch[2] ?? '';
  if (hasRawTraversal(rawPath)) {
    return { ok: false, status: 403, reason: 'Forbidden path traversal' };
  }

  let parsed: URL;
  try {
    parsed = new URL(requestUrl);
  } catch {
    return { ok: false, status: 400, reason: 'Malformed URL' };
  }

  if (parsed.protocol !== 'aqua-asset:') {
    return { ok: false, status: 400, reason: 'Invalid protocol' };
  }

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch {
    return { ok: false, status: 400, reason: 'Malformed URI encoding' };
  }

  if (rawHost === 'local') {
    const relPath = decodedPath.replace(/^\/+/, '');
    if (!relPath) {
      return { ok: false, status: 400, reason: 'Invalid local asset path' };
    }
    const firstSeg = relPath.replace(/\\/g, '/').split('/')[0]?.toLowerCase() ?? '';
    if (firstSeg === 'local' || PROTECTED_LOCAL_INTERNAL_DIRS.includes(firstSeg)) {
      return { ok: false, status: 403, reason: 'Forbidden LOCAL directory access' };
    }
    if (ctx.publicOnly && firstSeg !== 'public') {
      return { ok: false, status: 403, reason: 'Private/non-public local assets forbidden in PUBLIC mode' };
    }

    const resolved = resolveSafeRealFile(ctx.assetsRoot, relPath);
    if (!resolved.ok) return resolved;

    if (isProtectedLocalInternalPath(ctx.localRoot, resolved.filePath)) {
      return { ok: false, status: 403, reason: 'Forbidden LOCAL internal directory access' };
    }
    if (ctx.publicOnly && isProtectedPathInPublicMode(ctx.projectRoot, resolved.filePath)) {
      return { ok: false, status: 403, reason: 'Protected asset forbidden in PUBLIC mode' };
    }
    return resolved;
  }

  if (rawHost === 'character') {
    const parts = decodedPath.replace(/^\/+/, '').split('/');
    let explicitZone: CharacterZone | null = null;
    let charId = '';
    let relPath = '';

    if (parts.length >= 3 && isCharacterZone(parts[0].toLowerCase())) {
      explicitZone = parts[0].toLowerCase() as CharacterZone;
      charId = parts[1] ?? '';
      relPath = parts.slice(2).join('/');
    } else {
      charId = parts[0] ?? '';
      relPath = parts.slice(1).join('/');
    }

    if (!charId || !relPath) {
      return { ok: false, status: 400, reason: 'Invalid character asset path' };
    }
    if (hasRawTraversal(charId)) {
      return { ok: false, status: 403, reason: 'Forbidden character ID traversal' };
    }

    if (explicitZone && ctx.publicOnly && explicitZone === 'private') {
      return { ok: false, status: 403, reason: 'Private character forbidden in PUBLIC mode' };
    }

    let entry: ProtocolCharacterEntry | null = null;
    if (explicitZone) {
      const qid = makeQualifiedId(explicitZone, charId);
      entry = ctx.characterRegistryByQualifiedId?.get(qid) ?? null;
      if (!entry && ctx.characterRegistry) {
        const legacy = ctx.characterRegistry.get(charId);
        if (legacy && legacy.edition === explicitZone) {
          entry = { dir: legacy.dir, zone: legacy.edition, edition: legacy.edition };
        }
      }
    } else {
      entry = lookupLegacyMapEntry(ctx, charId);
    }

    if (!entry) {
      return { ok: false, status: 404, reason: 'Character not found' };
    }
    if (ctx.publicOnly && entry.zone === 'private') {
      return { ok: false, status: 403, reason: 'Private character forbidden in PUBLIC mode' };
    }

    const firstRelSeg = relPath.replace(/\\/g, '/').replace(/^\/+/, '').split('/')[0]?.toLowerCase() ?? '';
    if (entry.zone === 'private' && PRIVATE_NON_RUNTIME_SUBDIRS.has(firstRelSeg)) {
      return { ok: false, status: 403, reason: 'Forbidden non-runtime private asset directory' };
    }

    const resolved = resolveSafeRealFile(
      entry.dir,
      relPath,
      getAllowedExtensionsForZone(entry.zone),
    );
    if (!resolved.ok) return resolved;

    if (isProtectedLocalInternalPath(ctx.localRoot, resolved.filePath)) {
      return { ok: false, status: 403, reason: 'Forbidden LOCAL internal directory access' };
    }
    if (ctx.publicOnly && isProtectedPathInPublicMode(ctx.projectRoot, resolved.filePath)) {
      return { ok: false, status: 403, reason: 'Protected asset forbidden in PUBLIC mode' };
    }
    return resolved;
  }

  if (rawHost === 'vendor') {
    if (ctx.publicOnly) {
      return { ok: false, status: 403, reason: 'Vendor runtime forbidden in PUBLIC mode' };
    }
    const relVendorPath = decodedPath.replace(/^\/+/, '').replace(/\\/g, '/');
    if (relVendorPath !== 'live2d/live2dcubismcore.min.js' && relVendorPath !== 'live2d/live2dcubismcore.wasm') {
      return { ok: false, status: 403, reason: 'Forbidden vendor asset path' };
    }
    const vendorRoot = path.join(ctx.privateRoot ?? path.join(ctx.projectRoot, 'private'), 'vendor');
    return resolveSafeRealFile(vendorRoot, relVendorPath, ALLOWED_VENDOR_RUNTIME_EXTENSIONS);
  }

  return { ok: false, status: 403, reason: 'Forbidden host' };
}

function isSafeRelativeManifestPath(p: unknown): p is string {
  if (typeof p !== 'string' || p.trim().length === 0) return false;
  if (p.includes('://') || p.includes('\0')) return false;
  if (path.isAbsolute(p) || /^[A-Za-z]:/.test(p)) return false;
  if (hasRawTraversal(p)) return false;
  return !hasDotfileSegment(p);
}

export function validateCharacterManifest(
  raw: unknown,
  sourceLabel = 'character.json',
): { ok: true; manifest: CharacterManifest } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: [`${sourceLabel}: manifest root must be a JSON object`] };
  }

  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(obj.id)) {
    errors.push(`${sourceLabel}: invalid or missing 'id'`);
  }
  for (const key of ['name', 'displayName', 'badge', 'statusText', 'roleTitle'] as const) {
    if (typeof obj[key] !== 'string' || obj[key].trim().length === 0) {
      errors.push(`${sourceLabel}: missing or empty required string '${key}'`);
    }
  }

  if (!obj.theme || typeof obj.theme !== 'object' || Array.isArray(obj.theme)) {
    errors.push(`${sourceLabel}: missing required object 'theme'`);
  } else {
    const theme = obj.theme as Record<string, unknown>;
    for (const tk of REQUIRED_THEME_KEYS) {
      if (typeof theme[tk] !== 'string' || theme[tk].trim().length === 0) {
        errors.push(`${sourceLabel}: missing or invalid 'theme.${tk}'`);
      }
    }
  }

  const rawRenderMode = obj.renderMode;
  if (
    rawRenderMode !== undefined &&
    rawRenderMode !== null &&
    rawRenderMode !== 'static' &&
    rawRenderMode !== 'video' &&
    rawRenderMode !== 'live2d'
  ) {
    errors.push(`${sourceLabel}: 'renderMode' must be 'static', 'video', or 'live2d'`);
  }

  const rawTopLive2d = obj.live2dModel;
  if (rawTopLive2d !== undefined && rawTopLive2d !== null && !isSafeRelativeManifestPath(rawTopLive2d)) {
    errors.push(`${sourceLabel}: unsafe relative path in 'live2dModel'`);
  }

  if (!obj.assets || typeof obj.assets !== 'object' || Array.isArray(obj.assets)) {
    errors.push(`${sourceLabel}: missing required object 'assets'`);
  } else {
    const assets = obj.assets as Record<string, unknown>;
    const hasLive2dModel =
      rawRenderMode === 'live2d' &&
      (isSafeRelativeManifestPath(rawTopLive2d) || isSafeRelativeManifestPath(assets.live2dModel));

    if (!hasLive2dModel && !isSafeRelativeManifestPath(assets.portrait)) {
      errors.push(`${sourceLabel}: missing or unsafe 'assets.portrait'`);
    } else if (
      assets.portrait !== undefined &&
      assets.portrait !== null &&
      !isSafeRelativeManifestPath(assets.portrait)
    ) {
      errors.push(`${sourceLabel}: unsafe relative path in 'assets.portrait'`);
    }

    for (const optKey of [
      'portraitEnter',
      'portraitLeave',
      'enterVideo',
      'leaveVideo',
      'live2dModel',
      'fallbackPortrait',
      'thumbnail',
      'introVideo',
    ] as const) {
      if (assets[optKey] !== undefined && assets[optKey] !== null && !isSafeRelativeManifestPath(assets[optKey])) {
        errors.push(`${sourceLabel}: unsafe relative path in 'assets.${optKey}'`);
      }
    }
  }

  for (const topVideoKey of ['enterVideo', 'leaveVideo'] as const) {
    if (obj[topVideoKey] !== undefined && obj[topVideoKey] !== null && !isSafeRelativeManifestPath(obj[topVideoKey])) {
      errors.push(`${sourceLabel}: unsafe relative path in '${topVideoKey}'`);
    }
  }

  if (obj.welcomeMessage !== undefined && typeof obj.welcomeMessage !== 'string') {
    errors.push(`${sourceLabel}: 'welcomeMessage' must be a string when provided`);
  }

  if (obj.stageTheme !== undefined && obj.stageTheme !== null) {
    if (typeof obj.stageTheme !== 'object' || Array.isArray(obj.stageTheme)) {
      errors.push(`${sourceLabel}: 'stageTheme' must be an object when provided`);
    } else {
      const st = obj.stageTheme as Record<string, unknown>;
      for (const stKey of ['glowPrimary', 'glowSecondary', 'pattern', 'revealOrigin', 'starfield', 'entrySweep', 'switchFx', 'backdrop', 'accentColor'] as const) {
        if (st[stKey] !== undefined && st[stKey] !== null && typeof st[stKey] !== 'string') {
          errors.push(`${sourceLabel}: 'stageTheme.${stKey}' must be a string when provided`);
        }
      }
      for (const boolKey of ['auroraCorners', 'contactShadow'] as const) {
        if (st[boolKey] !== undefined && st[boolKey] !== null && typeof st[boolKey] !== 'boolean') {
          errors.push(`${sourceLabel}: 'stageTheme.${boolKey}' must be a boolean when provided`);
        }
      }
    }
  }

  if (obj.pixelHybrid !== undefined && obj.pixelHybrid !== null) {
    if (typeof obj.pixelHybrid !== 'object' || Array.isArray(obj.pixelHybrid)) {
      errors.push(`${sourceLabel}: 'pixelHybrid' must be an object when provided`);
    } else {
      const ph = obj.pixelHybrid as Record<string, unknown>;
      if (typeof ph.enabled !== 'boolean') {
        errors.push(`${sourceLabel}: 'pixelHybrid.enabled' must be a boolean`);
      }
      if (
        ph.gridSize !== undefined &&
        (typeof ph.gridSize !== 'number' || !Number.isFinite(ph.gridSize) || ph.gridSize <= 0)
      ) {
        errors.push(`${sourceLabel}: 'pixelHybrid.gridSize' must be a positive number`);
      }
      if (ph.pixelSnap !== undefined && typeof ph.pixelSnap !== 'boolean') {
        errors.push(`${sourceLabel}: 'pixelHybrid.pixelSnap' must be a boolean`);
      }
      if (ph.sparkleOverlay !== undefined && typeof ph.sparkleOverlay !== 'boolean') {
        errors.push(`${sourceLabel}: 'pixelHybrid.sparkleOverlay' must be a boolean`);
      }
      if (ph.blinkLayer !== undefined && ph.blinkLayer !== null) {
        if (typeof ph.blinkLayer !== 'string') {
          errors.push(`${sourceLabel}: 'pixelHybrid.blinkLayer' must be a string or null`);
        } else if (ph.blinkLayer.trim().length > 0 && !isSafeRelativeManifestPath(ph.blinkLayer)) {
          errors.push(`${sourceLabel}: unsafe relative path in 'pixelHybrid.blinkLayer'`);
        }
      }
      if (
        ph.motionStyle !== undefined &&
        ph.motionStyle !== null &&
        ph.motionStyle !== 'lively' &&
        ph.motionStyle !== 'restrained' &&
        ph.motionStyle !== 'literary' &&
        ph.motionStyle !== 'tsundere' &&
        ph.motionStyle !== 'foodie'
      ) {
        errors.push(`${sourceLabel}: 'pixelHybrid.motionStyle' must be 'lively', 'restrained', 'literary', 'tsundere', or 'foodie'`);
      }
      if (
        ph.ambientFx !== undefined &&
        ph.ambientFx !== null &&
        ph.ambientFx !== 'star-twinkle' &&
        ph.ambientFx !== 'moon-dew' &&
        ph.ambientFx !== 'autumn-petals' &&
        ph.ambientFx !== 'gothic-diamonds' &&
        ph.ambientFx !== 'whale-bubbles'
      ) {
        errors.push(`${sourceLabel}: 'pixelHybrid.ambientFx' must be 'star-twinkle', 'moon-dew', 'autumn-petals', 'gothic-diamonds', or 'whale-bubbles'`);
      }
    }
  }

  if (obj.reactions !== undefined && obj.reactions !== null) {
    if (typeof obj.reactions !== 'object' || Array.isArray(obj.reactions)) {
      errors.push(`${sourceLabel}: 'reactions' must be an object when provided`);
    } else {
      const reac = obj.reactions as Record<string, unknown>;
      if (reac.onLeave !== undefined && reac.onLeave !== null) {
        const validLeave =
          typeof reac.onLeave === 'string' ||
          (Array.isArray(reac.onLeave) && reac.onLeave.every((item) => typeof item === 'string'));
        if (!validLeave) {
          errors.push(`${sourceLabel}: 'reactions.onLeave' must be a string or string array`);
        }
      }
      if (reac.from !== undefined && reac.from !== null) {
        if (typeof reac.from !== 'object' || Array.isArray(reac.from)) {
          errors.push(`${sourceLabel}: 'reactions.from' must be a string map`);
        } else {
          for (const [fk, fv] of Object.entries(reac.from as Record<string, unknown>)) {
            if (typeof fv !== 'string') {
              errors.push(`${sourceLabel}: 'reactions.from.${fk}' must be a string`);
            }
          }
        }
      }
      if (reac.expressions !== undefined && reac.expressions !== null) {
        if (typeof reac.expressions !== 'object' || Array.isArray(reac.expressions)) {
          errors.push(`${sourceLabel}: 'reactions.expressions' must be an object`);
        } else {
          for (const [phase, steps] of Object.entries(reac.expressions as Record<string, unknown>)) {
            if (phase !== 'enter' && phase !== 'leave') {
              errors.push(`${sourceLabel}: 'reactions.expressions.${phase}' is not supported (use 'enter' or 'leave')`);
              continue;
            }
            const validSteps =
              Array.isArray(steps) &&
              steps.every(
                (step) =>
                  (typeof step === 'string' && step.trim().length > 0) ||
                  (!!step &&
                    typeof step === 'object' &&
                    !Array.isArray(step) &&
                    typeof (step as Record<string, unknown>).name === 'string' &&
                    ((step as Record<string, unknown>).holdMs === undefined ||
                      (typeof (step as Record<string, unknown>).holdMs === 'number' &&
                        ((step as Record<string, unknown>).holdMs as number) >= 0))),
              );
            if (!validSteps) {
              errors.push(
                `${sourceLabel}: 'reactions.expressions.${phase}' must be an array of names or { name, holdMs } objects`,
              );
            }
          }
        }
      }
    }
  }

  if (!obj.animation || typeof obj.animation !== 'object' || Array.isArray(obj.animation)) {
    errors.push(`${sourceLabel}: missing required object 'animation'`);
  } else {
    const anim = obj.animation as Record<string, unknown>;
    if (typeof anim.totalDurationSec !== 'number' || !Number.isFinite(anim.totalDurationSec) || anim.totalDurationSec <= 0) {
      errors.push(`${sourceLabel}: 'animation.totalDurationSec' must be a positive number`);
    }
    if (!Array.isArray(anim.stages) || anim.stages.length === 0) {
      errors.push(`${sourceLabel}: 'animation.stages' must be a non-empty array`);
    } else {
      anim.stages.forEach((st, idx) => {
        if (!st || typeof st !== 'object' || Array.isArray(st)) {
          errors.push(`${sourceLabel}: 'animation.stages[${idx}]' must be an object`);
          return;
        }
        const stageObj = st as Record<string, unknown>;
        if (typeof stageObj.id !== 'string' || !stageObj.id.trim()) {
          errors.push(`${sourceLabel}: 'animation.stages[${idx}].id' is required`);
        }
        if (typeof stageObj.label !== 'string' || !stageObj.label.trim()) {
          errors.push(`${sourceLabel}: 'animation.stages[${idx}].label' is required`);
        }
        if (
          typeof stageObj.startSec !== 'number' ||
          typeof stageObj.endSec !== 'number' ||
          stageObj.startSec < 0 ||
          stageObj.endSec <= stageObj.startSec
        ) {
          errors.push(`${sourceLabel}: 'animation.stages[${idx}]' has invalid startSec/endSec`);
        }
      });
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, manifest: raw as CharacterManifest };
}

export function scanCharactersDirSafe(
  rootDir: string,
  zone: CharacterZone,
): { characters: DiscoveredCharacter[]; diagnostics: ScanDiagnostic[] } {
  const characters: DiscoveredCharacter[] = [];
  const diagnostics: ScanDiagnostic[] = [];

  if (!fs.existsSync(rootDir)) {
    return { characters, diagnostics };
  }

  let entries: fs.Dirent[];
  try {
    const st = fs.statSync(rootDir);
    if (!st.isDirectory()) {
      diagnostics.push({
        zone,
        rootDir,
        entryPath: rootDir,
        reason: `Characters root is not a directory`,
      });
      return { characters, diagnostics };
    }
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch (err) {
    diagnostics.push({
      zone,
      rootDir,
      entryPath: rootDir,
      reason: `Failed to scan directory: ${err instanceof Error ? err.message : String(err)}`,
    });
    return { characters, diagnostics };
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const charDir = path.join(rootDir, entry.name);
    const manifestPath = path.join(charDir, 'character.json');

    let rawJson: unknown;
    try {
      if (!fs.existsSync(manifestPath)) {
        diagnostics.push({
          zone,
          rootDir,
          entryPath: charDir,
          reason: `Missing character.json in ${entry.name}`,
        });
        continue;
      }
      // Windows PowerShell 5 的 UTF-8 输出会带 BOM（U+FEFF），JSON.parse 不接受，需先去掉
      rawJson = JSON.parse(fs.readFileSync(manifestPath, 'utf-8').replace(/^\uFEFF/, ''));
    } catch (err) {
      diagnostics.push({
        zone,
        rootDir,
        entryPath: manifestPath,
        reason: `Failed to read/parse manifest: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    const validated = validateCharacterManifest(rawJson, manifestPath);
    if (!validated.ok) {
      diagnostics.push({
        zone,
        rootDir,
        entryPath: manifestPath,
        reason: validated.errors.join('; '),
      });
      continue;
    }

    if (zone === 'local' && validated.manifest.id.toLowerCase() === RESERVED_FALLBACK_ID) {
      diagnostics.push({
        zone,
        rootDir,
        entryPath: manifestPath,
        reason: `Reserved baseline id '${RESERVED_FALLBACK_ID}' rejected in LOCAL zone`,
      });
      continue;
    }

    const enforcedEdition: CharacterZone =
      zone === 'local' ? 'local' : (validated.manifest.edition ?? zone);

    characters.push({
      qualifiedId: makeQualifiedId(zone, validated.manifest.id),
      zone,
      manifest: {
        ...validated.manifest,
        edition: enforcedEdition,
      },
      dir: charDir,
      edition: zone,
    });
  }

  return { characters, diagnostics };
}
