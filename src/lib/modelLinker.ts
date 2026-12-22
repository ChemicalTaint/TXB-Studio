import { ModelArchive, PairedLinkInfo } from '../types/models';
import { SourceArchive, TextureEntry } from '../types/txb';
import { getRawStem, normalizeAssetStem } from './modelParser';

/**
 * Compute automatic links between loaded MDB/MTB/OBJ models and TXB texture archives
 * (plus MDB <-> MTB companion pairs) using exact, suffix-normalized, and prefix stem matching.
 */
export function computeModelLinks(
  models: ModelArchive[],
  archives: SourceArchive[]
): Record<string, PairedLinkInfo> {
  const result: Record<string, PairedLinkInfo> = {};

  for (const model of models) {
    const exactMatches: string[] = [];
    const normMatches: string[] = [];
    const prefixMatches: string[] = [];

    for (const arch of archives) {
      const aStem = getRawStem(arch.name);
      const aNorm = normalizeAssetStem(arch.name);

      if (aStem && aStem === model.stem) {
        exactMatches.push(arch.id);
      } else if (aNorm && aNorm === model.normalizedStem) {
        normMatches.push(arch.id);
      } else if (
        model.normalizedStem.length >= 3 &&
        aNorm.length >= 3 &&
        (aNorm.startsWith(`${model.normalizedStem}_`) ||
          model.normalizedStem.startsWith(`${aNorm}_`))
      ) {
        prefixMatches.push(arch.id);
      }
    }

    let matchedArchiveIds: string[] = [];
    let matchKind: PairedLinkInfo['matchKind'] = 'none';
    if (exactMatches.length > 0) {
      matchedArchiveIds = exactMatches;
      matchKind = 'exact';
    } else if (normMatches.length > 0) {
      matchedArchiveIds = normMatches;
      matchKind = 'normalized';
    } else if (prefixMatches.length > 0) {
      matchedArchiveIds = prefixMatches;
      matchKind = 'prefix';
    }

    // Companion MDB <-> MTB pairing
    let companion: ModelArchive | undefined;
    if (model.kind === 'mdb' || model.kind === 'mtb') {
      const wantedKind = model.kind === 'mdb' ? 'mtb' : 'mdb';
      companion =
        models.find((m) => m.id !== model.id && m.kind === wantedKind && m.stem === model.stem) ??
        models.find(
          (m) =>
            m.id !== model.id &&
            m.kind === wantedKind &&
            m.normalizedStem === model.normalizedStem
        );
    }

    result[model.id] = {
      modelId: model.id,
      matchedArchiveIds,
      matchKind,
      companionModelId: companion?.id ?? null,
      companionName: companion?.name ?? null,
    };
  }

  return result;
}

/**
 * Build initial slot-to-texture mapping for a model using textures from its auto-matched TXB banks.
 * Preserves any existing manual slot override provided by the user.
 */
export function autoAssignMaterialSlots(
  model: ModelArchive,
  link: PairedLinkInfo | undefined,
  textures: TextureEntry[],
  existing: Record<number, string | null> = {},
  singleArchiveFallback = false
): Record<number, string | null> {
  const next: Record<number, string | null> = { ...existing };
  const matchedSet = new Set(link?.matchedArchiveIds ?? []);
  const linkedTextures = textures.filter((t) => matchedSet.has(t.archiveId));

  const uniqueSlots = new Set<number>(model.subMeshes.map((s) => s.materialSlot));
  const sortedSlots = Array.from(uniqueSlots).sort((a, b) => a - b);

  if (linkedTextures.length === 0) {
    if (!singleArchiveFallback || textures.length === 0) return next;
    const firstTex = textures[0];
    for (const slot of sortedSlots) {
      if (slot in next) continue;
      next[slot] = firstTex.id;
    }
    return next;
  }

  // Smilebit GMDB/MDLB archives commonly share one main material atlas across all nodes;
  // avoid cycling limbs onto tiny 32x32 mask/specular entries.
  const isSmilebitMesh =
    model.diagnostics.magicAscii === 'GMDB' || model.diagnostics.magicAscii === 'MDLB';
  const primaryTex = isSmilebitMesh
    ? [...linkedTextures].sort(
        (a, b) => b.params.width * b.params.height - a.params.width * a.params.height
      )[0]
    : undefined;

  for (const slot of sortedSlots) {
    if (slot in next) continue;
    next[slot] = isSmilebitMesh
      ? primaryTex?.id ?? null
      : linkedTextures[slot % linkedTextures.length]?.id ?? null;
  }

  return next;
}
