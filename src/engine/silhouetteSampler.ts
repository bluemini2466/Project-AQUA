export interface SilhouettePoint {
  x: number;
  y: number;
  isEdge: boolean;
}

function buildFallbackSilhouette(targetCount: number): SilhouettePoint[] {
  const points: SilhouettePoint[] = [];
  for (let i = 0; i < targetCount; i++) {
    const t = i / targetCount;
    const angle = t * Math.PI * 2;
    const isUpper = i % 3 === 0;
    const rx = isUpper ? 0.16 : 0.28;
    const ry = isUpper ? 0.14 : 0.34;
    const cy = isUpper ? 0.22 : 0.62;
    points.push({
      x: 0.5 + Math.cos(angle) * rx,
      y: cy + Math.sin(angle) * ry,
      isEdge: true,
    });
  }
  return points;
}

function pickEvenly<T>(items: T[], count: number): T[] {
  if (items.length <= count) return items;
  const result: T[] = [];
  const step = items.length / count;
  for (let i = 0; i < count; i++) {
    result.push(items[Math.floor(i * step)]);
  }
  return result;
}

/**
 * Samples normalized (0..1) 2D contour & soft interior points from the transparent
 * portrait image so Stage 1 particles converge toward the real character outline.
 */
export async function samplePortraitSilhouette(
  portraitUrl: string | null,
  targetCount = 240,
): Promise<SilhouettePoint[]> {
  if (!portraitUrl) {
    return buildFallbackSilhouette(targetCount);
  }

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.crossOrigin = 'anonymous';
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Failed to load portrait for silhouette sampling'));
      el.src = portraitUrl;
    });

    const sw = 140;
    const sh = Math.max(160, Math.round((sw * img.naturalHeight) / Math.max(1, img.naturalWidth)));
    const canvas = document.createElement('canvas');
    canvas.width = sw;
    canvas.height = sh;

    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      return buildFallbackSilhouette(targetCount);
    }

    ctx.clearRect(0, 0, sw, sh);
    ctx.drawImage(img, 0, 0, sw, sh);
    const { data } = ctx.getImageData(0, 0, sw, sh);

    const edgePts: SilhouettePoint[] = [];
    const innerPts: SilhouettePoint[] = [];

    const alphaAt = (x: number, y: number): number => {
      if (x < 0 || x >= sw || y < 0 || y >= sh) return 0;
      return data[(y * sw + x) * 4 + 3];
    };

    for (let y = 1; y < sh - 1; y++) {
      for (let x = 1; x < sw - 1; x++) {
        const a = alphaAt(x, y);
        if (a < 150) continue;

        const isBoundary =
          alphaAt(x - 1, y) < 85 ||
          alphaAt(x + 1, y) < 85 ||
          alphaAt(x, y - 1) < 85 ||
          alphaAt(x, y + 1) < 85 ||
          alphaAt(x - 2, y) < 60 ||
          alphaAt(x + 2, y) < 60;

        const pt: SilhouettePoint = {
          x: x / (sw - 1),
          y: y / (sh - 1),
          isEdge: isBoundary,
        };

        if (isBoundary) {
          edgePts.push(pt);
        } else if ((x + y * 3) % 5 === 0) {
          innerPts.push(pt);
        }
      }
    }

    if (edgePts.length === 0) {
      return buildFallbackSilhouette(targetCount);
    }

    const edgeQuota = Math.round(targetCount * 0.74);
    const innerQuota = Math.max(0, targetCount - edgeQuota);
    const selectedEdges = pickEvenly(edgePts, edgeQuota);
    const selectedInner = pickEvenly(innerPts, innerQuota);

    return [...selectedEdges, ...selectedInner];
  } catch {
    return buildFallbackSilhouette(targetCount);
  }
}
