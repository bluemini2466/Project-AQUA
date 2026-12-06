import type { BootstrapPayload } from '../types/character';

/** 立绘中人物主体的包围盒（各边为占原图的裁切内缩比例）与裁切后的宽高比 */
export interface SubjectBounds {
  top: number;
  right: number;
  bottom: number;
  left: number;
  naturalW: number;
  naturalH: number;
  aspect: number;
}

const SAMPLE_MAX = 240;
const ALPHA_MIN = 24;
const NEAR_WHITE = 238;

/**
 * 常驻内存持有已解码的 HTMLImageElement 引用：
 * 防止 Chromium/Blink 在空闲 GC 时回收已解码位图缓存，确保角色进退场切换 0 主线程解码卡顿。
 */
const pinnedImages = new Map<string, HTMLImageElement>();
const preloadTasks = new Map<string, Promise<SubjectBounds | null>>();
const boundsStore = new Map<string, SubjectBounds | null>();
const listeners = new Set<() => void>();

function notifyListeners(): void {
  listeners.forEach((fn) => fn());
}

function measureDecodedImage(img: HTMLImageElement): SubjectBounds | null {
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
    naturalW,
    naturalH,
    aspect: (((right - left) / w) * naturalW) / (((bottom - top) / h) * naturalH),
  };
}

/**
 * 预加载单张立绘、执行异步 `await img.decode()` 纹理预热并缓存主体包围盒。
 */
export function warmPortraitTexture(url: string | null | undefined): Promise<SubjectBounds | null> {
  if (!url) return Promise.resolve(null);
  const existing = preloadTasks.get(url);
  if (existing) return existing;

  const task = (async () => {
    try {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.decoding = 'async';
      img.src = url;
      await img.decode();
      pinnedImages.set(url, img);

      const measured = measureDecodedImage(img);
      boundsStore.set(url, measured);
      notifyListeners();
      return measured;
    } catch {
      boundsStore.set(url, null);
      notifyListeners();
      return null;
    }
  })();

  preloadTasks.set(url, task);
  return task;
}

/** 常驻内存预热已就绪的视频元素缓存，确保首次切换播放零缓冲等待 */
const pinnedVideos = new Map<string, HTMLVideoElement>();

export function warmVideoAsset(url: string | null | undefined): void {
  if (!url || pinnedVideos.has(url)) return;
  try {
    const v = document.createElement('video');
    v.muted = true;
    v.playsInline = true;
    v.preload = 'auto';
    v.crossOrigin = 'anonymous';
    v.src = url;
    v.load();
    pinnedVideos.set(url, v);
  } catch {
    /* 忽略非浏览器环境异常 */
  }
}

/**
 * 遍历 Bootstrap 中所有角色的默认立绘、`portrait-enter`、`portrait-leave` 及可选进退场视频：
 * 优先预热当前激活角色的纹理与视频流，随后在后台逐一预热全部角色资产。
 */
export async function preloadAllCharacterPortraits(bootstrap: BootstrapPayload): Promise<void> {
  warmVideoAsset(bootstrap.enterVideoUrl);
  warmVideoAsset(bootstrap.leaveVideoUrl);

  const priorityUrls = [
    bootstrap.portraitUrl,
    bootstrap.portraitEnterUrl,
    bootstrap.portraitLeaveUrl,
  ].filter((u): u is string => Boolean(u));

  await Promise.all(priorityUrls.map((u) => warmPortraitTexture(u)));

  const backgroundUrls: string[] = [];
  const seen = new Set<string>(priorityUrls);
  for (const char of bootstrap.characters) {
    warmVideoAsset(char.enterVideoUrl);
    warmVideoAsset(char.leaveVideoUrl);
    for (const candidate of [char.portraitUrl, char.portraitEnterUrl, char.portraitLeaveUrl]) {
      if (candidate && !seen.has(candidate)) {
        seen.add(candidate);
        backgroundUrls.push(candidate);
      }
    }
  }

  // 逐张有序解码剩余角色立绘，避免并发挤占首屏渲染帧预算
  for (const url of backgroundUrls) {
    await warmPortraitTexture(url);
  }
}

export function getCachedSubjectBounds(url: string | null | undefined): SubjectBounds | null | undefined {
  if (!url) return null;
  return boundsStore.get(url);
}

export function hasCachedSubjectBounds(url: string | null | undefined): boolean {
  if (!url) return true;
  return boundsStore.has(url);
}

export function subscribePortraitBounds(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
