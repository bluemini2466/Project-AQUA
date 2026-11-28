import { app } from 'electron';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Compile-time / packaged edition lock (M4 L1 Guard).
 * In PUBLIC release builds, packaged runtime (`app.isPackaged === true`)
 * unconditionally enforces PUBLIC_ONLY mode regardless of environment variables.
 */
export const BUILD_EDITION: 'public' = 'public';

export function resolveIsPublicOnly(
  isPackaged: boolean,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (isPackaged && BUILD_EDITION === 'public') {
    return true;
  }
  return env.AQUA_PUBLIC_ONLY === '1';
}

export interface ZonePaths {
  isPackaged: boolean;
  appRoot: string;
  publicCharactersRoot: string;
  publicConfigPath: string;
  legacyAssetsRoot: string;
  privateRoot: string;
  privateConfigPath: string;
  privateCharactersRoots: string[];
  legacyPrivateConfigPath: string;
  localRoot: string;
  localConfigDir: string;
  localSecretsDir: string;
  localImportsDir: string;
  localCharactersRoot: string;
  localStagingDir: string;
  localCacheDir: string;
  localLogsDir: string;
  localOverrideApplied: boolean;
  localOverrideRejectedReason: string | null;
}

export interface ResolveZonePathsInput {
  isPackaged: boolean;
  appPath: string;
  resourcesPath: string;
  userDataPath: string;
  unpackedAppRoot?: string;
  devFallbackAppRoot?: string;
  env?: NodeJS.ProcessEnv;
}

function normalizeForCompare(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isInsideAsarPath(targetPath: string): boolean {
  if (!targetPath || typeof targetPath !== 'string') return false;
  const segments = targetPath.replace(/\\/g, '/').split('/').filter(Boolean);
  return segments.some((seg) => seg.toLowerCase().endsWith('.asar'));
}

function isSameOrInside(rootDir: string, candidatePath: string): boolean {
  const normRoot = normalizeForCompare(rootDir);
  const normCand = normalizeForCompare(candidatePath);
  if (normRoot === normCand) return true;
  const rel = path.relative(normRoot, normCand);
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

function validateDevLocalOverride(
  rawOverride: string,
  appRoot: string,
): { ok: true; resolved: string } | { ok: false; reason: string } {
  const trimmed = rawOverride.trim();
  if (!trimmed) {
    return { ok: false, reason: 'Empty AQUA_LOCAL_DATA_DIR override' };
  }
  if (trimmed.includes('\0')) {
    return { ok: false, reason: 'NUL byte rejected in AQUA_LOCAL_DATA_DIR' };
  }

  const candidate = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(appRoot, trimmed);

  if (isInsideAsarPath(candidate)) {
    return { ok: false, reason: 'LOCAL directory cannot reside inside an .asar archive' };
  }

  if (path.parse(candidate).root === candidate) {
    return { ok: false, reason: 'LOCAL directory cannot be a filesystem root' };
  }

  if (isSameOrInside(appRoot, candidate)) {
    const devLocalRoot = path.join(appRoot, 'local');
    if (!isSameOrInside(devLocalRoot, candidate)) {
      return {
        ok: false,
        reason: 'In-workspace AQUA_LOCAL_DATA_DIR must stay inside <workspace>/local',
      };
    }
  }

  return { ok: true, resolved: candidate };
}

/**
 * Resolve PUBLIC / PRIVATE / LOCAL zone directories.
 * LOCAL defaults to `app.getPath('userData')/aqua-data` in both dev and prod.
 * External overrides are ignored in packaged production builds.
 */
export function resolveZonePaths(input: ResolveZonePathsInput): ZonePaths {
  const env = input.env ?? process.env;
  const appRoot = input.isPackaged
    ? path.resolve(input.appPath)
    : path.resolve(input.devFallbackAppRoot ?? path.resolve(__dirname, '..'));

  // When static PUBLIC assets are unpacked via `asarUnpack` (`resources/app.asar.unpacked`),
  // prefer their physical NTFS path so `fs.realpathSync` and Chromium `net.fetch` work natively.
  const unpackedRoot = input.isPackaged
    ? path.resolve(
        input.unpackedAppRoot ?? path.join(path.resolve(input.resourcesPath), 'app.asar.unpacked'),
      )
    : null;
  const unpackedCharactersRoot = unpackedRoot ? path.join(unpackedRoot, 'characters') : null;
  const unpackedPublicConfigPath = unpackedRoot
    ? path.join(unpackedRoot, 'config', 'launcher.public.json')
    : null;

  const publicCharactersRoot =
    unpackedCharactersRoot && fs.existsSync(unpackedCharactersRoot)
      ? unpackedCharactersRoot
      : path.join(appRoot, 'characters');
  const publicConfigPath =
    unpackedPublicConfigPath && fs.existsSync(unpackedPublicConfigPath)
      ? unpackedPublicConfigPath
      : path.join(appRoot, 'config', 'launcher.public.json');
  const legacyAssetsRoot = path.join(appRoot, 'assets');

  const privateRoot = input.isPackaged
    ? path.join(path.resolve(input.resourcesPath), 'private')
    : path.join(appRoot, 'private');

  const privateConfigPath = path.join(privateRoot, 'config', 'private.manifest.json');
  const privateCharactersRoots = [
    path.join(privateRoot, 'characters'),
    path.join(legacyAssetsRoot, 'private', 'characters'),
  ];
  const legacyPrivateConfigPath = path.join(appRoot, 'config', 'private.local.json');

  const defaultLocalRoot = path.join(path.resolve(input.userDataPath), 'aqua-data');
  let localRoot = defaultLocalRoot;
  let localOverrideApplied = false;
  let localOverrideRejectedReason: string | null = null;

  const rawOverride = env.AQUA_LOCAL_DATA_DIR;
  if (rawOverride !== undefined && rawOverride.trim().length > 0) {
    if (input.isPackaged) {
      localOverrideRejectedReason = 'AQUA_LOCAL_DATA_DIR ignored in packaged production mode';
    } else {
      const checked = validateDevLocalOverride(rawOverride, appRoot);
      if (checked.ok) {
        localRoot = checked.resolved;
        localOverrideApplied = true;
      } else {
        localOverrideRejectedReason = checked.reason;
      }
    }
  }

  if (isInsideAsarPath(localRoot)) {
    throw new Error(`Resolved LOCAL root cannot be inside app.asar: ${localRoot}`);
  }

  return {
    isPackaged: input.isPackaged,
    appRoot,
    publicCharactersRoot,
    publicConfigPath,
    legacyAssetsRoot,
    privateRoot,
    privateConfigPath,
    privateCharactersRoots,
    legacyPrivateConfigPath,
    localRoot,
    localConfigDir: path.join(localRoot, 'config'),
    localSecretsDir: path.join(localRoot, 'secrets'),
    localImportsDir: path.join(localRoot, 'imports'),
    localCharactersRoot: path.join(localRoot, 'imports', 'characters'),
    localStagingDir: path.join(localRoot, 'staging'),
    localCacheDir: path.join(localRoot, 'cache'),
    localLogsDir: path.join(localRoot, 'logs'),
    localOverrideApplied,
    localOverrideRejectedReason,
  };
}

export function getRuntimeZonePaths(): ZonePaths {
  return resolveZonePaths({
    isPackaged: app.isPackaged,
    appPath: app.getAppPath(),
    resourcesPath: process.resourcesPath,
    userDataPath: app.getPath('userData'),
    devFallbackAppRoot: path.resolve(__dirname, '..'),
    env: process.env,
  });
}

/**
 * Guard helper ensuring LOCAL writes never target app.asar or escape `zones.localRoot`.
 */
export function assertLocalWriteSafe(zones: ZonePaths, targetPath: string): string {
  if (!targetPath || typeof targetPath !== 'string' || targetPath.includes('\0')) {
    throw new Error('Invalid LOCAL target path');
  }
  if (isInsideAsarPath(targetPath)) {
    throw new Error(`Refusing LOCAL write inside .asar archive: ${targetPath}`);
  }
  const resolved = path.resolve(targetPath);
  if (isInsideAsarPath(resolved)) {
    throw new Error(`Refusing LOCAL write inside resolved .asar archive: ${resolved}`);
  }
  if (!isSameOrInside(zones.localRoot, resolved)) {
    throw new Error(`Refusing write outside LOCAL root (${zones.localRoot}): ${resolved}`);
  }
  return resolved;
}
