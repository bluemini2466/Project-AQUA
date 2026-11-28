import {
  type CharacterZone,
  type DiscoveredCharacter,
  type ProtocolCharacterEntry,
  type ScanDiagnostic,
  RESERVED_FALLBACK_ID,
  RESERVED_FALLBACK_QUALIFIED_ID,
  makeQualifiedId,
  parseQualifiedId,
  scanCharactersDirSafe,
} from './security';

export const ZONE_PRIORITY: Record<CharacterZone, number> = {
  local: 3,
  private: 2,
  public: 1,
};

export interface IdConflictDiagnostic {
  shortId: string;
  winnerQualifiedId: string;
  winnerZone: CharacterZone;
  shadowedQualifiedIds: string[];
}

export interface CharacterRegistry {
  byQualifiedId: Map<string, DiscoveredCharacter>;
  byShortId: Map<string, DiscoveredCharacter[]>;
  ordered: DiscoveredCharacter[];
  diagnostics: ScanDiagnostic[];
  conflicts: IdConflictDiagnostic[];
  protocolMapByQualifiedId: Map<string, ProtocolCharacterEntry>;
}

export interface BuildRegistryInput {
  publicCharactersRoot: string;
  privateCharactersRoots: string[];
  localCharactersRoot: string;
  publicOnly: boolean;
}

export type CharacterResolveResult =
  | {
      ok: true;
      character: DiscoveredCharacter;
      matchedBy: 'qualifiedId' | 'shortId' | 'reserved-baseline';
      ambiguous: boolean;
      shadowedQualifiedIds: string[];
    }
  | {
      ok: false;
      reason: 'invalid-id' | 'not-found' | 'forbidden-in-public-mode';
      inputId: string;
    };

function sortByPriorityDesc(items: DiscoveredCharacter[]): DiscoveredCharacter[] {
  return [...items].sort((a, b) => ZONE_PRIORITY[b.zone] - ZONE_PRIORITY[a.zone]);
}

function registerEntry(
  byQualifiedId: Map<string, DiscoveredCharacter>,
  byShortId: Map<string, DiscoveredCharacter[]>,
  item: DiscoveredCharacter,
) {
  if (byQualifiedId.has(item.qualifiedId)) {
    // Within the same zone (e.g. canonical PRIVATE root before legacy PRIVATE root), keep first found
    return;
  }
  byQualifiedId.set(item.qualifiedId, item);
  const existing = byShortId.get(item.manifest.id) ?? [];
  existing.push(item);
  byShortId.set(item.manifest.id, existing);
}

/**
 * Discover characters across PUBLIC, PRIVATE (when allowed), and LOCAL zones.
 * Uses `qualifiedId = "<zone>:<charId>"` as primary key to prevent cross-zone overwrites.
 */
export function buildCharacterRegistry(input: BuildRegistryInput): CharacterRegistry {
  const byQualifiedId = new Map<string, DiscoveredCharacter>();
  const byShortId = new Map<string, DiscoveredCharacter[]>();
  const diagnostics: ScanDiagnostic[] = [];

  const pubScan = scanCharactersDirSafe(input.publicCharactersRoot, 'public');
  diagnostics.push(...pubScan.diagnostics);
  for (const item of pubScan.characters) {
    registerEntry(byQualifiedId, byShortId, item);
  }

  if (!input.publicOnly) {
    for (const privRoot of input.privateCharactersRoots) {
      const privScan = scanCharactersDirSafe(privRoot, 'private');
      diagnostics.push(...privScan.diagnostics);
      for (const item of privScan.characters) {
        registerEntry(byQualifiedId, byShortId, item);
      }
    }
  }

  const localScan = scanCharactersDirSafe(input.localCharactersRoot, 'local');
  diagnostics.push(...localScan.diagnostics);
  for (const item of localScan.characters) {
    registerEntry(byQualifiedId, byShortId, item);
  }

  const conflicts: IdConflictDiagnostic[] = [];
  for (const [shortId, entries] of byShortId.entries()) {
    const sorted = sortByPriorityDesc(entries);
    byShortId.set(shortId, sorted);
    if (sorted.length > 1) {
      const winner =
        shortId.toLowerCase() === RESERVED_FALLBACK_ID
          ? sorted.find((e) => e.zone === 'public') ?? sorted[0]
          : sorted[0];
      const shadowed = sorted
        .filter((e) => e.qualifiedId !== winner.qualifiedId)
        .map((e) => e.qualifiedId);
      conflicts.push({
        shortId,
        winnerQualifiedId: winner.qualifiedId,
        winnerZone: winner.zone,
        shadowedQualifiedIds: shadowed,
      });
    }
  }

  const protocolMapByQualifiedId = new Map<string, ProtocolCharacterEntry>();
  for (const [qid, item] of byQualifiedId.entries()) {
    protocolMapByQualifiedId.set(qid, {
      dir: item.dir,
      zone: item.zone,
      edition: item.edition,
    });
  }

  return {
    byQualifiedId,
    byShortId,
    ordered: Array.from(byQualifiedId.values()),
    diagnostics,
    conflicts,
    protocolMapByQualifiedId,
  };
}

/**
 * Resolve either canonical `qualifiedId` (`<zone>:<charId>`) or legacy short ID (`<charId>`).
 * Short ID precedence: LOCAL > PRIVATE > PUBLIC, while keeping `public:aqua-demo` protected.
 */
export function resolveCharacterIdentifier(
  registry: CharacterRegistry,
  rawInputId: string | undefined | null,
  options: { publicOnly: boolean },
): CharacterResolveResult {
  if (!rawInputId || typeof rawInputId !== 'string' || rawInputId.trim().length === 0) {
    return { ok: false, reason: 'invalid-id', inputId: String(rawInputId ?? '') };
  }

  const trimmed = rawInputId.trim();
  const parsedQid = parseQualifiedId(trimmed);
  if (parsedQid) {
    if (options.publicOnly && parsedQid.zone === 'private') {
      return { ok: false, reason: 'forbidden-in-public-mode', inputId: trimmed };
    }
    const qid = makeQualifiedId(parsedQid.zone, parsedQid.charId);
    const exact = registry.byQualifiedId.get(qid);
    if (!exact) {
      return { ok: false, reason: 'not-found', inputId: trimmed };
    }
    return {
      ok: true,
      character: exact,
      matchedBy: 'qualifiedId',
      ambiguous: false,
      shadowedQualifiedIds: [],
    };
  }

  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(trimmed)) {
    return { ok: false, reason: 'invalid-id', inputId: trimmed };
  }

  if (trimmed.toLowerCase() === RESERVED_FALLBACK_ID) {
    const baseline = registry.byQualifiedId.get(RESERVED_FALLBACK_QUALIFIED_ID);
    if (baseline) {
      const others = (registry.byShortId.get(baseline.manifest.id) ?? [])
        .filter((e) => e.qualifiedId !== baseline.qualifiedId)
        .map((e) => e.qualifiedId);
      return {
        ok: true,
        character: baseline,
        matchedBy: 'reserved-baseline',
        ambiguous: others.length > 0,
        shadowedQualifiedIds: others,
      };
    }
  }

  const candidates = (registry.byShortId.get(trimmed) ?? []).filter(
    (entry) => !(options.publicOnly && entry.zone === 'private'),
  );
  if (candidates.length === 0) {
    const privateOnlyMatch = registry.byShortId.get(trimmed)?.some((e) => e.zone === 'private');
    return {
      ok: false,
      reason: options.publicOnly && privateOnlyMatch ? 'forbidden-in-public-mode' : 'not-found',
      inputId: trimmed,
    };
  }

  const sorted = sortByPriorityDesc(candidates);
  const winner = sorted[0];
  return {
    ok: true,
    character: winner,
    matchedBy: 'shortId',
    ambiguous: sorted.length > 1,
    shadowedQualifiedIds: sorted.slice(1).map((e) => e.qualifiedId),
  };
}

export function selectActiveCharacter(
  registry: CharacterRegistry,
  prefs: {
    requestedId?: string | null;
    selectedQualifiedId?: string | null;
    privateActiveId?: string | null;
    firstPrivateOverrideId?: string | null;
    publicActiveId?: string | null;
    publicOnly: boolean;
  },
): { character: DiscoveredCharacter; resolveNote: string | null } {
  const candidates = [
    prefs.requestedId,
    prefs.selectedQualifiedId,
    prefs.privateActiveId,
    prefs.firstPrivateOverrideId,
    prefs.publicActiveId,
    RESERVED_FALLBACK_QUALIFIED_ID,
  ];

  let fallbackReason: string | null = null;
  for (const candidate of candidates) {
    if (!candidate) continue;
    const res = resolveCharacterIdentifier(registry, candidate, { publicOnly: prefs.publicOnly });
    if (res.ok) {
      return {
        character: res.character,
        resolveNote: res.ambiguous
          ? `Short ID '${res.character.manifest.id}' resolved to '${res.character.qualifiedId}' (shadowed: ${res.shadowedQualifiedIds.join(', ')})`
          : fallbackReason,
      };
    }
    if (candidate === prefs.requestedId) {
      fallbackReason = `Requested character '${candidate}' unavailable (${res.reason}); fell back to default`;
    }
  }

  const firstPublic = registry.ordered.find((c) => c.zone === 'public');
  const firstAvailable =
    firstPublic ??
    registry.ordered.find((c) => !(prefs.publicOnly && c.zone === 'private'));
  if (!firstAvailable) {
    throw new Error('No valid character manifests found across PUBLIC/PRIVATE/LOCAL zones');
  }
  return { character: firstAvailable, resolveNote: fallbackReason };
}
