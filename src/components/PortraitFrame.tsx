import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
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

const LEAVE_MS = 1600;

/**
 * 真实立绘容器：底部柔和渐隐遮罩（mask-image）让任意 PNG/JPG/SVG 半身立绘自然融进白底；
 * 切换角色时多层交叉溶解；没有立绘或加载失败时显示水滴微光占位。
 */
export function PortraitFrame({ src, alt, layerKey, float = false, className = '', children }: PortraitFrameProps) {
  const nextId = useRef(1);
  const [layers, setLayers] = useState<Layer[]>(() => [
    { id: 0, key: layerKey, src, phase: 'shown', failed: false },
  ]);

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

  // 新层挂载后的下一帧再切到可见态，CSS 过渡才会生效
  const entering = layers.some((layer) => layer.phase === 'enter');
  useEffect(() => {
    if (!entering) return;
    const t = window.setTimeout(() => {
      setLayers((prev) => prev.map((layer) => (layer.phase === 'enter' ? { ...layer, phase: 'shown' } : layer)));
    }, 30);
    return () => window.clearTimeout(t);
  }, [entering]);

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

  return (
    <div className={`portrait ${className}`.trim()}>
      {children}
      <div className={`portrait__mask${float ? ' float' : ''}`}>
        {layers.map((layer) => (
          <div key={layer.id} className={`portrait__layer is-${layer.phase}`}>
            {layer.src && !layer.failed ? (
              <img
                src={layer.src}
                alt={layer.phase === 'leave' ? '' : alt}
                className="portrait-img"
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
