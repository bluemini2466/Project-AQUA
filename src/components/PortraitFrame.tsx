import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { WaterDropPlaceholder } from './StageEffects';

interface PortraitFrameProps {
  /** 主进程下发的 aqua-asset:// 立绘地址（开发与生产模式一致）；null 表示没有立绘 */
  src: string | null;
  alt: string;
  /** 角色标识：变化时旧立绘失焦淡出、新立绘对焦浮现 */
  layerKey: string;
  float?: boolean;
  className?: string;
  /** 渲染在立绘之后的水面元素（涟漪、水平线） */
  children?: ReactNode;
}

type LayerPhase = 'enter' | 'shown' | 'leave';

interface Layer {
  id: number;
  key: string;
  src: string | null;
  phase: LayerPhase;
  failed: boolean;
}

/** 立绘中人物主体的包围盒（各边为占原图的比例）与裁切后的宽高比 */
interface SubjectBounds {
  top: number;
  right: number;
  bottom: number;
  left: number;
  aspect: number;
}

const LEAVE_MS = 1600;
const DEFAULT_ASPECT = 3 / 4;
const MIN_ASPECT = 0.5;
const MAX_ASPECT = 1.3;

/* --------------------------------------------------------------------------
   主体包围盒测量：把立绘缩小绘制到离屏画布，扫描非透明、非近白像素，
   得到人物实际占据的区域。原图不做任何修改，只在显示时用 object-view-box 无损裁掉四周留白。
   aqua-asset:// 协议已启用 CORS（Access-Control-Allow-Origin: *），画布不会被污染。
   -------------------------------------------------------------------------- */

const SAMPLE_MAX = 320;
const ALPHA_MIN = 24;
const NEAR_WHITE = 238;

async function measureSubject(src: string): Promise<SubjectBounds | null> {
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.decoding = 'async';
  img.src = src;
  await img.decode();

  const naturalW = img.naturalWidth;
  const naturalH = img.naturalHeight;
  if (!naturalW || !naturalH) return null;

  const scale = Math.min(1, SAMPLE_MAX / Math.max(naturalW, naturalH));
  const w = Math.max(1, Math.round(naturalW * scale));
  const h = Math.max(1, Math.round(naturalH * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(img, 0, 0, w, h);
  const { data } = ctx.getImageData(0, 0, w, h);

  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = (y * w + x) * 4;
      if (data[i + 3] < ALPHA_MIN) continue;
      if (data[i] > NEAR_WHITE && data[i + 1] > NEAR_WHITE && data[i + 2] > NEAR_WHITE) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < 0) return null;

  // 头顶多留一点呼吸感，两侧少量余量；底部贴齐（底边由渐隐遮罩融进水面）
  const contentW = maxX - minX + 1;
  const contentH = maxY - minY + 1;
  const left = Math.max(0, minX - contentW * 0.03);
  const right = Math.min(w, maxX + 1 + contentW * 0.03);
  const top = Math.max(0, minY - contentH * 0.05);
  const bottom = Math.min(h, maxY + 1);

  return {
    top: top / h,
    right: 1 - right / w,
    bottom: 1 - bottom / h,
    left: left / w,
    aspect: ((right - left) / w) * naturalW / (((bottom - top) / h) * naturalH),
  };
}

const boundsCache = new Map<string, Promise<SubjectBounds | null>>();

function getSubjectBounds(src: string): Promise<SubjectBounds | null> {
  let pending = boundsCache.get(src);
  if (!pending) {
    pending = measureSubject(src).catch(() => null);
    boundsCache.set(src, pending);
  }
  return pending;
}

const pct = (n: number) => `${(n * 100).toFixed(2)}%`;

function cropStyle(bounds: SubjectBounds | null | undefined): CSSProperties | undefined {
  if (!bounds) return undefined;
  return {
    objectViewBox: `inset(${pct(bounds.top)} ${pct(bounds.right)} ${pct(bounds.bottom)} ${pct(bounds.left)})`,
  } as CSSProperties;
}

/**
 * 真实立绘容器：
 * - 自动裁掉原图四周留白，容器按人物主体的宽高比自适应，让人物成为画面主舞台；
 * - 底部柔和渐隐遮罩（mask-image）让任意 PNG/JPG/SVG 立绘自然融进水面；
 * - 切换角色时多层交叉溶解；没有立绘或加载失败时显示水滴微光占位。
 */
export function PortraitFrame({ src, alt, layerKey, float = false, className = '', children }: PortraitFrameProps) {
  const nextId = useRef(1);
  const [layers, setLayers] = useState<Layer[]>(() => [{ id: 0, key: layerKey, src, phase: 'enter', failed: false }]);
  const [bounds, setBounds] = useState<Record<string, SubjectBounds | null>>({});

  useEffect(() => {
    setLayers((prev) => {
      const top = prev[prev.length - 1];
      if (top && top.key === layerKey && top.src === src) return prev;
      const id = nextId.current++;
      return [
        ...prev.map((layer) => ({ ...layer, phase: 'leave' as const })),
        { id, key: layerKey, src, phase: 'enter' as const, failed: false },
      ];
    });
  }, [layerKey, src]);

  // 测量各层立绘的主体包围盒（结果按地址缓存）
  useEffect(() => {
    let alive = true;
    const pending = new Set(layers.map((l) => l.src).filter((s): s is string => !!s && !(s in bounds)));
    pending.forEach((s) => {
      void getSubjectBounds(s).then((b) => {
        if (alive) setBounds((prev) => (s in prev ? prev : { ...prev, [s]: b }));
      });
    });
    return () => {
      alive = false;
    };
  }, [layers, bounds]);

  // 新层等裁切数据就绪后再切到可见态，避免先小后大的跳动；最多等 900ms
  const entering = layers.some((layer) => layer.phase === 'enter');
  const ready = layers
    .filter((layer) => layer.phase === 'enter')
    .every((layer) => !layer.src || layer.failed || layer.src in bounds);
  useEffect(() => {
    if (!entering) return;
    const t = window.setTimeout(
      () => setLayers((prev) => prev.map((layer) => (layer.phase === 'enter' ? { ...layer, phase: 'shown' } : layer))),
      ready ? 30 : 900,
    );
    return () => window.clearTimeout(t);
  }, [entering, ready]);

  // 淡出完成后移除旧层；每有新层开始淡出就重新计时
  const leavingIds = layers
    .filter((layer) => layer.phase === 'leave')
    .map((layer) => layer.id)
    .join(',');
  useEffect(() => {
    if (!leavingIds) return;
    const t = window.setTimeout(() => {
      setLayers((prev) => prev.filter((layer) => layer.phase !== 'leave'));
    }, LEAVE_MS);
    return () => window.clearTimeout(t);
  }, [leavingIds]);

  const markFailed = useCallback((id: number) => {
    setLayers((prev) => prev.map((layer) => (layer.id === id ? { ...layer, failed: true } : layer)));
  }, []);

  const current = layers[layers.length - 1];
  const currentBounds = current?.src && !current.failed ? bounds[current.src] : null;
  const aspect = currentBounds ? Math.min(MAX_ASPECT, Math.max(MIN_ASPECT, currentBounds.aspect)) : DEFAULT_ASPECT;

  return (
    <div className={`portrait ${className}`.trim()} style={{ aspectRatio: aspect.toFixed(4) }}>
      {children}
      <div className={`portrait__mask${float ? ' float' : ''}`}>
        {layers.map((layer) => (
          <div key={layer.id} className={`portrait__layer is-${layer.phase}`}>
            {layer.src && !layer.failed ? (
              <img
                src={layer.src}
                alt={layer.phase === 'leave' ? '' : alt}
                className="portrait-img"
                crossOrigin="anonymous"
                style={cropStyle(bounds[layer.src])}
                draggable={false}
                decoding="async"
                onError={() => markFailed(layer.id)}
              />
            ) : (
              <WaterDropPlaceholder />
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
