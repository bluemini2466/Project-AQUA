import type * as PixiNamespace from 'pixi.js';
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import { WaterDropPlaceholder } from './StageEffects';

export interface Live2DMotionTrigger {
  seq: number;
  group: string;
  index?: number;
  priority?: number;
}

export interface Live2DStageHandle {
  /** 触发模型表情（支持名称或索引；留空则随机切换） */
  expression: (nameOrIndex?: string | number) => Promise<boolean>;
  /** 淡出当前表情，回到模型自然待机状态 */
  resetExpression: () => void;
  /** 触发模型动作组（如 'Idle' / 'TapBody'） */
  motion: (group: string, index?: number, priority?: number) => Promise<boolean>;
  /** 手动设置视线焦点（画布局部 CSS 坐标） */
  focus: (x: number, y: number, instant?: boolean) => void;
}

export interface Live2DStageProps {
  /** 主进程下发的 .model3.json 安全协议地址 */
  modelUrl: string;
  /** 主进程下发的私有 Cubism Core 运行时脚本地址 */
  cubismCoreUrl?: string | null;
  /** 可选静态兜底立绘（模型加载中或核心库不可用时优雅回退） */
  fallbackPortraitUrl?: string | null;
  alt?: string;
  /** 声明式表情控制接口（预留绑定进退场或情绪气泡联动） */
  expressionName?: string | number | null;
  /** 声明式动作触发接口（seq 递增时触发指定动作组） */
  motionTrigger?: Live2DMotionTrigger | null;
  onModelReady?: () => void;
  onModelError?: (err: Error) => void;
}

type PixiModule = typeof import('pixi.js');
type Cubism4Module = typeof import('pixi-live2d-display/cubism4');
type Live2DModelInstance = InstanceType<Cubism4Module['Live2DModel']>;

interface LoadedLive2DEngine {
  PIXI: PixiModule;
  Live2DModel: Cubism4Module['Live2DModel'];
}

let cubismBootstrapPromise: Promise<LoadedLive2DEngine> | null = null;

function ensureGlobalPixi(pixiMod: PixiModule): void {
  const win = window as unknown as Record<string, unknown>;
  win.PIXI = pixiMod;
}

/**
 * 兼容桥接：Live2D Cubism SDK Core 5.3+ / 6.x 引入 Offscreens 后，
 * 将 `renderOrders` 从 `model.drawables.renderOrders` 上移到了 `model.renderOrders`。
 * 为 `model.drawables.renderOrders` 建立实时动态代理视图，使 pixi-live2d-display@0.4.0 在 Cubism 4/5/6 核心下均可正常绘制。
 */
function installCubismCoreCompatBridge(): void {
  const core = (window as unknown as {
    Live2DCubismCore?: {
      Model?: {
        fromMoc?: ((moc: unknown) => unknown) & { __aquaCompatPatched?: boolean };
      };
    };
  }).Live2DCubismCore;

  const modelClass = core?.Model;
  if (!modelClass?.fromMoc || modelClass.fromMoc.__aquaCompatPatched) {
    return;
  }

  const origFromMoc = modelClass.fromMoc.bind(modelClass);
  const wrappedFromMoc = ((moc: unknown) => {
    const instance = origFromMoc(moc) as {
      drawables?: { count: number; renderOrders?: Int32Array };
      renderOrders?: Int32Array;
      getRenderOrders?: () => Int32Array;
    } | null;

    if (instance?.drawables && !instance.drawables.renderOrders) {
      const drawableCount = instance.drawables.count;
      const denseOrders = new Int32Array(drawableCount);
      const rankIndices = Array.from({ length: drawableCount }, (_, idx) => idx);

      Object.defineProperty(instance.drawables, 'renderOrders', {
        configurable: true,
        enumerable: true,
        get() {
          const src = instance.renderOrders ?? instance.getRenderOrders?.();
          if (!src) return denseOrders;
          if (src.length === drawableCount) {
            return src;
          }
          // 若存在 Offscreens 导致总长度 > drawableCount，将前 drawableCount 项重映射为紧凑 [0 .. count-1] 渲染序
          rankIndices.sort((a, b) => src[a] - src[b]);
          for (let rank = 0; rank < drawableCount; rank += 1) {
            denseOrders[rankIndices[rank]] = rank;
          }
          return denseOrders;
        },
      });
    }

    return instance;
  }) as typeof modelClass.fromMoc;

  wrappedFromMoc.__aquaCompatPatched = true;
  modelClass.fromMoc = wrappedFromMoc;
}

function injectCubismCoreScript(coreUrl: string): Promise<void> {
  const win = window as unknown as Record<string, unknown>;
  if (win.Live2DCubismCore) {
    installCubismCoreCompatBridge();
    return Promise.resolve();
  }

  return new Promise<void>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>('script[data-aqua-cubism-core="1"]');
    if (existing) {
      if (win.Live2DCubismCore) {
        installCubismCoreCompatBridge();
        resolve();
        return;
      }
      existing.addEventListener(
        'load',
        () => {
          installCubismCoreCompatBridge();
          resolve();
        },
        { once: true },
      );
      existing.addEventListener('error', () => reject(new Error('Failed to load Live2D Cubism Core script')), {
        once: true,
      });
      return;
    }

    const script = document.createElement('script');
    script.src = coreUrl;
    script.async = true;
    script.crossOrigin = 'anonymous';
    script.dataset.aquaCubismCore = '1';
    script.onload = () => {
      if (win.Live2DCubismCore) {
        installCubismCoreCompatBridge();
        resolve();
      } else {
        reject(new Error('Live2DCubismCore global missing after script evaluation'));
      }
    };
    script.onerror = () => {
      script.remove();
      reject(new Error(`Unable to load Live2D Cubism Core from ${coreUrl}`));
    };
    document.head.appendChild(script);
  });
}

function loadCubism4Plugin(coreUrl: string): Promise<LoadedLive2DEngine> {
  if (cubismBootstrapPromise) {
    return cubismBootstrapPromise;
  }

  cubismBootstrapPromise = (async () => {
    const [pixiMod] = await Promise.all([
      import('pixi.js'),
      injectCubismCoreScript(coreUrl),
    ]);
    ensureGlobalPixi(pixiMod);
    const mod = await import('pixi-live2d-display/cubism4');
    mod.Live2DModel.registerTicker(pixiMod.Ticker);
    return { PIXI: pixiMod, Live2DModel: mod.Live2DModel };
  })().catch((err: unknown) => {
    cubismBootstrapPromise = null;
    throw err;
  });

  return cubismBootstrapPromise;
}

/**
 * 自适应缩放与居中：
 * 基于 `Math.min(w / originalWidth, h / originalHeight)` 等比适配并适度放大主体以匹配静态半身/全身舞台视觉重心。
 */
function fitModelToViewport(model: Live2DModelInstance, stageW: number, stageH: number): void {
  if (stageW <= 0 || stageH <= 0) return;

  const internal = model.internalModel as {
    originalWidth?: number;
    originalHeight?: number;
    width?: number;
    height?: number;
  } | undefined;

  const origW = internal?.originalWidth || internal?.width || 2048;
  const origH = internal?.originalHeight || internal?.height || 2048;

  const fitScale = Math.min(stageW / origW, stageH / origH);
  const stageFillBoost = 1.28;
  const scale = fitScale * stageFillBoost;

  model.anchor.set(0.5, 0.5);
  model.scale.set(scale);
  model.position.set(stageW * 0.5, stageH * 0.56);
}

/**
 * 透明背景 Live2D WebGL 舞台组件：
 * - 基于 pixi.js@6.5.10 + pixi-live2d-display/cubism4 渲染（兼容 Cubism 4/5/6 核心）；
 * - 支持自动呼吸、自动眨眼、全窗口鼠标眼神/头部跟随（model.focus）及点击部位互动；
 * - 卸载或切换时同步销毁模型、释放全局 CubismShader_WebGL 单例并归还 WebGL 上下文。
 */
export const Live2DStage = forwardRef<Live2DStageHandle, Live2DStageProps>(function Live2DStage(
  {
    modelUrl,
    cubismCoreUrl,
    fallbackPortraitUrl = null,
    alt = '',
    expressionName = null,
    motionTrigger = null,
    onModelReady,
    onModelError,
  },
  ref,
) {
  const hostRef = useRef<HTMLDivElement>(null);
  const modelRef = useRef<Live2DModelInstance | null>(null);
  const callbacksRef = useRef({ onModelReady, onModelError });
  callbacksRef.current = { onModelReady, onModelError };

  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);

  useImperativeHandle(
    ref,
    () => ({
      expression: async (nameOrIndex?: string | number) => {
        if (!modelRef.current) return false;
        return modelRef.current.expression(nameOrIndex);
      },
      resetExpression: () => {
        const manager = (
          modelRef.current?.internalModel as unknown as {
            motionManager?: { expressionManager?: { resetExpression?: () => void } };
          } | undefined
        )?.motionManager?.expressionManager;
        manager?.resetExpression?.();
      },
      motion: async (group: string, index?: number, priority?: number) => {
        if (!modelRef.current) return false;
        return modelRef.current.motion(group, index, priority);
      },
      focus: (x: number, y: number, instant?: boolean) => {
        modelRef.current?.focus(x, y, instant);
      },
    }),
    [],
  );

  useEffect(() => {
    const hostEl = hostRef.current;
    if (!hostEl) return undefined;

    if (!cubismCoreUrl) {
      setFailed(true);
      callbacksRef.current.onModelError?.(new Error('Live2D Cubism Core runtime unavailable'));
      return undefined;
    }

    let disposed = false;
    let app: PixiNamespace.Application | null = null;
    let model: Live2DModelInstance | null = null;
    let tickerTickFn: (() => void) | null = null;
    let resizeObserver: ResizeObserver | null = null;

    setReady(false);
    setFailed(false);

    const cleanupPixiAndWebGL = () => {
      modelRef.current = null;
      if (app && tickerTickFn) {
        app.ticker.remove(tickerTickFn);
        tickerTickFn = null;
      }

      if (model) {
        try {
          // 销毁前重置 CubismShader_WebGL 静态着色器单例，防止下次新建 WebGL 上下文复用旧上下文的 ShaderProgram
          const internalRenderer = (
            model.internalModel as unknown as {
              renderer?: { constructor?: { doStaticRelease?: () => void } };
            }
          )?.renderer;
          internalRenderer?.constructor?.doStaticRelease?.();

          app?.stage.removeChild(model);
          model.destroy({ children: true, texture: true, baseTexture: true });
        } catch {
          /* 忽略销毁阶段异常 */
        }
        model = null;
      }

      if (app) {
        try {
          app.ticker.stop();
          const gl = (app.renderer as unknown as { gl?: WebGLRenderingContext | null })?.gl;
          app.destroy(true, { children: true, texture: true, baseTexture: true });
          gl?.getExtension('WEBGL_lose_context')?.loseContext();
        } catch {
          /* 忽略上下文释放异常 */
        }
        app = null;
      }

      hostEl.replaceChildren();
    };

    const onPointerMove = (event: PointerEvent) => {
      if (!model || !app) return;
      const view = app.view as HTMLCanvasElement | undefined;
      if (!view) return;
      const rect = view.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      model.focus(event.clientX - rect.left, event.clientY - rect.top);
    };

    const onPointerLeave = () => {
      if (!model || !app) return;
      model.focus(app.screen.width * 0.5, app.screen.height * 0.42);
    };

    const onPointerDown = (event: PointerEvent) => {
      if (!model || !app) return;
      if ((event.target as HTMLElement | null)?.closest('button, a, input, nav, .toast')) return;
      const view = app.view as HTMLCanvasElement | undefined;
      if (!view) return;
      const rect = view.getBoundingClientRect();
      const localX = event.clientX - rect.left;
      const localY = event.clientY - rect.top;
      if (localX < 0 || localX > rect.width || localY < 0 || localY > rect.height) return;

      try {
        const hits = model.hitTest(localX, localY);
        if (hits.length > 0) {
          if (hits.includes('Head')) {
            void model.expression();
          } else {
            void model.motion('TapBody');
          }
        }
      } catch {
        /* 忽略未定义命中区模型的点击检测 */
      }
    };

    void (async () => {
      try {
        const { PIXI, Live2DModel } = await loadCubism4Plugin(cubismCoreUrl);
        if (disposed) return;

        const rect = hostEl.getBoundingClientRect();
        const initW = Math.max(240, Math.round(hostEl.clientWidth || rect.width || 560));
        const initH = Math.max(240, Math.round(hostEl.clientHeight || rect.height || 460));
        const dpr = Math.min(window.devicePixelRatio || 1, 2);

        app = new PIXI.Application({
          width: initW,
          height: initH,
          backgroundAlpha: 0,
          antialias: true,
          autoDensity: true,
          resolution: dpr,
          powerPreference: 'high-performance',
        });

        const canvas = app.view as HTMLCanvasElement;
        canvas.className = 'live2d-stage__canvas';
        hostEl.replaceChildren(canvas);

        // 加载模型时关闭内置 autoUpdate，直接绑定在当前 app.ticker 上按帧精确驱动 model.update(deltaMS)
        const loadedModel = await Live2DModel.from(modelUrl, {
          autoUpdate: false,
          autoInteract: false,
          crossOrigin: 'anonymous',
        });

        if (disposed || !app) {
          const internalRenderer = (
            loadedModel.internalModel as unknown as {
              renderer?: { constructor?: { doStaticRelease?: () => void } };
            }
          )?.renderer;
          internalRenderer?.constructor?.doStaticRelease?.();
          loadedModel.destroy({ children: true, texture: true, baseTexture: true });
          cleanupPixiAndWebGL();
          return;
        }

        model = loadedModel;
        modelRef.current = loadedModel;
        app.stage.addChild(loadedModel);

        fitModelToViewport(loadedModel, app.screen.width, app.screen.height);
        loadedModel.focus(app.screen.width * 0.5, app.screen.height * 0.42, true);

        // 首帧立即执行一次 update，确保顶点缓冲区就绪后再进入渲染循环
        loadedModel.update(16.67);
        tickerTickFn = () => {
          if (model && app) {
            model.update(app.ticker.deltaMS || 16.67);
          }
        };
        app.ticker.add(tickerTickFn);

        // 启动默认待机动作（自动叠加呼吸与自动眨眼）
        void loadedModel.motion('Idle', 0).catch(() => {});

        resizeObserver = new ResizeObserver((entries) => {
          const entry = entries[0];
          if (!entry || !app || !model) return;
          const nextW = Math.max(1, Math.round(entry.contentRect.width));
          const nextH = Math.max(1, Math.round(entry.contentRect.height));
          if (nextW === app.screen.width && nextH === app.screen.height) return;
          app.renderer.resize(nextW, nextH);
          fitModelToViewport(model, nextW, nextH);
        });
        resizeObserver.observe(hostEl);

        window.addEventListener('pointermove', onPointerMove, { passive: true });
        window.addEventListener('pointerdown', onPointerDown, { passive: true });
        document.addEventListener('mouseleave', onPointerLeave);

        setReady(true);
        callbacksRef.current.onModelReady?.();
      } catch (err: unknown) {
        if (disposed) return;
        const normalizedErr = err instanceof Error ? err : new Error(String(err));
        console.error('[aqua:live2d] Failed to initialize Live2D stage:', normalizedErr);
        cleanupPixiAndWebGL();
        setFailed(true);
        callbacksRef.current.onModelError?.(normalizedErr);
      }
    })();

    return () => {
      disposed = true;
      resizeObserver?.disconnect();
      resizeObserver = null;
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('mouseleave', onPointerLeave);
      cleanupPixiAndWebGL();
    };
  }, [modelUrl, cubismCoreUrl]);

  useEffect(() => {
    if (!ready || expressionName === null || expressionName === undefined || !modelRef.current) return;
    void modelRef.current.expression(expressionName).catch(() => {});
  }, [expressionName, ready]);

  useEffect(() => {
    if (!ready || !motionTrigger || !modelRef.current) return;
    void modelRef.current
      .motion(motionTrigger.group, motionTrigger.index, motionTrigger.priority)
      .catch(() => {});
  }, [motionTrigger, ready]);

  return (
    <div className={`live2d-stage${ready ? ' is-ready' : ''}`} aria-label={alt || undefined}>
      <div ref={hostRef} className="live2d-stage__host" />
      {(!ready || failed) &&
        (fallbackPortraitUrl ? (
          <img
            src={fallbackPortraitUrl}
            alt={alt}
            className="live2d-stage__fallback"
            crossOrigin="anonymous"
            draggable={false}
          />
        ) : (
          <WaterDropPlaceholder />
        ))}
    </div>
  );
});
