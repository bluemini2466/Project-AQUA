import { app, type BrowserWindow, net, session } from 'electron';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { BootstrapHookContext } from './appMain';

export const MAX_EXTRA_PROBES = 50;
export const PER_PROBE_TIMEOUT_MS = 5000;
export const TOTAL_PROBE_TIMEOUT_MS = 30000;

export interface SecurityProbeItem {
  name: string;
  url: string;
  expectStatuses: number[];
}

export function isDevHooksAllowed(): boolean {
  return !app.isPackaged && process.env.AQUA_ENABLE_TEST_HOOKS === '1';
}

/**
 * Strictly validate AQUA_EXTRA_SECURITY_PROBES:
 * - JSON array
 * - <= 50 items
 * - url must use aqua-asset:// scheme only (forbids http/https/file/data)
 */
export function validateExtraSecurityProbes(
  raw: string | undefined,
): { ok: true; probes: SecurityProbeItem[] } | { ok: false; error: string } {
  if (!raw || raw.trim().length === 0) {
    return { ok: true, probes: [] };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      ok: false,
      error: `Invalid AQUA_EXTRA_SECURITY_PROBES JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!Array.isArray(parsed)) {
    return { ok: false, error: 'AQUA_EXTRA_SECURITY_PROBES must be a JSON array' };
  }
  if (parsed.length > MAX_EXTRA_PROBES) {
    return {
      ok: false,
      error: `AQUA_EXTRA_SECURITY_PROBES exceeds limit (${parsed.length} > ${MAX_EXTRA_PROBES})`,
    };
  }

  const probes: SecurityProbeItem[] = [];
  for (let i = 0; i < parsed.length; i++) {
    const entry = parsed[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, error: `Probe[${i}] must be an object` };
    }
    const obj = entry as Record<string, unknown>;
    if (typeof obj.name !== 'string' || obj.name.trim().length === 0) {
      return { ok: false, error: `Probe[${i}].name must be a non-empty string` };
    }
    if (
      typeof obj.url !== 'string' ||
      !/^aqua-asset:\/\/[^\s\r\n\0]+$/i.test(obj.url)
    ) {
      return {
        ok: false,
        error: `Probe[${i}].url must use aqua-asset:// scheme (external/file URLs forbidden)`,
      };
    }
    if (
      !Array.isArray(obj.expectStatuses) ||
      obj.expectStatuses.length === 0 ||
      obj.expectStatuses.some((s) => typeof s !== 'number' || !Number.isInteger(s))
    ) {
      return {
        ok: false,
        error: `Probe[${i}].expectStatuses must be a non-empty integer array`,
      };
    }
    probes.push({
      name: obj.name.trim(),
      url: obj.url,
      expectStatuses: obj.expectStatuses as number[],
    });
  }

  return { ok: true, probes };
}

export function setupSecurityProbeIfRequested(
  win: BrowserWindow,
  ctx: BootstrapHookContext,
) {
  if (!isDevHooksAllowed() || process.env.AQUA_SECURITY_PROBE !== '1') return;

  win.webContents.once('did-finish-load', async () => {
    const suiteTimer = setTimeout(() => {
      console.error(`[security-probe] Total probe suite timed out after ${TOTAL_PROBE_TIMEOUT_MS}ms`);
      app.exit(1);
    }, TOTAL_PROBE_TIMEOUT_MS);

    try {
      await new Promise((r) => setTimeout(r, 400));
      const probes: SecurityProbeItem[] = [
        { name: 'valid_public_svg', url: 'aqua-asset://character/aqua-demo/assets/portrait.svg', expectStatuses: [200] },
        { name: 'block_character_json', url: 'aqua-asset://character/aqua-demo/character.json', expectStatuses: [403] },
        { name: 'block_dotdot_slash', url: 'aqua-asset://character/aqua-demo/../outside.png', expectStatuses: [400, 403] },
        { name: 'block_encoded_dotdot', url: 'aqua-asset://character/aqua-demo/%2e%2e/%2e%2e/outside.png', expectStatuses: [400, 403] },
        { name: 'block_encoded_slash_traversal', url: 'aqua-asset://character/aqua-demo/..%2f..%2foutside.png', expectStatuses: [403] },
        { name: 'block_windows_backslash', url: 'aqua-asset://character/aqua-demo/..%5c..%5coutside.png', expectStatuses: [403] },
        { name: 'block_unregistered_char', url: 'aqua-asset://character/unregistered-id/assets/portrait.svg', expectStatuses: [404] },
        {
          name: 'block_local_private_in_public',
          url: `aqua-asset://local/${['private', 'characters', 'x', 'portrait.png'].join('/')}`,
          expectStatuses: ctx.isPublicOnlyMode() ? [403] : [403, 404],
        },
        { name: 'block_local_dir', url: 'aqua-asset://local/local/settings.json', expectStatuses: [403] },
      ];

      const extraChecked = validateExtraSecurityProbes(process.env.AQUA_EXTRA_SECURITY_PROBES);
      if (!extraChecked.ok) {
        console.error('[security-probe]', extraChecked.error);
        clearTimeout(suiteTimer);
        app.exit(1);
        return;
      }
      if (probes.length + extraChecked.probes.length > MAX_EXTRA_PROBES + 9) {
        console.error('[security-probe] Total probe count exceeds cap');
        clearTimeout(suiteTimer);
        app.exit(1);
        return;
      }
      probes.push(...extraChecked.probes);

      const mainResults: Array<{ name: string; mainStatus: number; mainBody: string }> = [];
      for (const item of probes) {
        try {
          const resp = await net.fetch(item.url, {
            signal: AbortSignal.timeout(PER_PROBE_TIMEOUT_MS),
          });
          const body = await resp.text();
          mainResults.push({ name: item.name, mainStatus: resp.status, mainBody: body.slice(0, 80) });
        } catch (err) {
          mainResults.push({ name: item.name, mainStatus: -1, mainBody: String(err).slice(0, 80) });
        }
      }

      const rendererResults = await win.webContents.executeJavaScript(`
        (async () => {
          const items = ${JSON.stringify(probes)};
          const out = [];
          for (const item of items) {
            try {
              const resp = await fetch(item.url, { signal: AbortSignal.timeout(${PER_PROBE_TIMEOUT_MS}) });
              const body = await resp.text();
              out.push({ name: item.name, url: item.url, rendererStatus: resp.status, expectStatuses: item.expectStatuses, rendererBody: body.slice(0, 80) });
            } catch (err) {
              out.push({ name: item.name, url: item.url, rendererStatus: -1, expectStatuses: item.expectStatuses, rendererBody: String(err).slice(0, 80) });
            }
          }
          return out;
        })()
      `);

      const results = probes.map((item, idx) => {
        const m = mainResults[idx];
        const r = rendererResults[idx];
        const pass = item.expectStatuses.includes(m.mainStatus) && item.expectStatuses.includes(r.rendererStatus);
        return {
          name: item.name,
          url: item.url,
          expectStatuses: item.expectStatuses,
          mainStatus: m.mainStatus,
          rendererStatus: r.rendererStatus,
          pass,
          mainBody: m.mainBody,
          rendererBody: r.rendererBody,
        };
      });

      const allPass = Array.isArray(results) && results.every((r: { pass: boolean }) => r.pass);
      console.log(JSON.stringify({ securityProbeAllPass: allPass, publicOnly: ctx.isPublicOnlyMode(), results }, null, 2));
      clearTimeout(suiteTimer);
      app.exit(allPass ? 0 : 1);
    } catch (err) {
      console.error('[security-probe] Failed:', err);
      clearTimeout(suiteTimer);
      app.exit(1);
    }
  });
}

export function setupCaptureHookIfRequested(
  win: BrowserWindow,
  ctx: BootstrapHookContext,
) {
  if (!isDevHooksAllowed()) return;
  const captureDir = process.env.AQUA_CAPTURE_DIR;
  if (!captureDir) return;

  fs.mkdirSync(captureDir, { recursive: true });
  const errors: string[] = [];

  win.webContents.on('console-message', (event) => {
    if (event.level === 'error') {
      errors.push(`console.error: ${event.message}`);
    }
  });

  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription) => {
    errors.push(`did-fail-load (${errorCode}): ${errorDescription}`);
  });

  win.webContents.on('render-process-gone', (_event, details) => {
    errors.push(`render-process-gone: ${details.reason}`);
  });

  const capturePrefix = process.env.AQUA_CAPTURE_PREFIX || 'phase3';

  win.webContents.once('did-finish-load', async () => {
    try {
      await new Promise((r) => setTimeout(r, 900));
      await win.webContents.executeJavaScript(
        `(() => {
          const root = document.querySelector('[data-aqua-view="splash"]');
          if (root?.getAttribute('data-aqua-ready') !== 'true') {
            document.querySelector('[data-testid="enter-launcher-btn"]')?.click();
          }
        })()`,
      );
      await new Promise((r) => setTimeout(r, 450));

      const splashImg = await win.webContents.capturePage();
      const splashPath = path.join(captureDir, `${capturePrefix}_electron_splash.png`);
      fs.writeFileSync(splashPath, splashImg.toPNG());

      const splashPortrait = await win.webContents.executeJavaScript(
        `(() => {
          const img = document.querySelector('.portrait-img');
          if (!img) return null;
          return {
            src: img.getAttribute('src'),
            complete: img.complete,
            naturalWidth: img.naturalWidth,
            naturalHeight: img.naturalHeight,
          };
        })()`,
      );

      const clicked = await win.webContents.executeJavaScript(
        `(() => {
          const btn = document.querySelector('[data-testid="enter-launcher-btn"]');
          if (!btn) return false;
          btn.click();
          return true;
        })()`,
      );

      await new Promise((r) => setTimeout(r, 650));
      const mainImg = await win.webContents.capturePage();
      const mainPath = path.join(captureDir, `${capturePrefix}_electron_main.png`);
      fs.writeFileSync(mainPath, mainImg.toPNG());

      const domSummary = await win.webContents.executeJavaScript(
        `({
          title: document.title,
          view: document.querySelector('[data-aqua-view]')?.getAttribute('data-aqua-view') ?? null,
          splashPortrait: null,
          bodyTextSample: document.body.innerText.slice(0, 240)
        })`,
      );
      domSummary.splashPortrait = splashPortrait;

      const bootstrapCheck = await ctx.buildBootstrapPayload();

      console.log(
        JSON.stringify({
          captureOk: true,
          publicOnly: ctx.isPublicOnlyMode(),
          activeCharacterId: bootstrapCheck.activeCharacter.id,
          hasPrivateConfig: bootstrapCheck.hasPrivateConfig,
          charactersCount: bootstrapCheck.characters.length,
          clickedEnter: clicked,
          splashPath,
          mainPath,
          domSummary,
          errors,
        }),
      );
      app.exit(errors.length > 0 ? 1 : 0);
    } catch (err) {
      console.error('[capture-hook] Failed:', err);
      app.exit(1);
    }
  });
}

export function setupPhase5RecorderIfRequested(win: BrowserWindow) {
  if (!isDevHooksAllowed()) return;
  const recordDir = process.env.AQUA_RECORD_PHASE5_DIR;
  if (!recordDir) return;

  fs.mkdirSync(recordDir, { recursive: true });
  const errors: string[] = [];

  win.webContents.on('console-message', (event) => {
    if (event.level === 'error') {
      errors.push(`console.error: ${event.message}`);
    }
  });
  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription) => {
    errors.push(`did-fail-load (${errorCode}): ${errorDescription}`);
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    errors.push(`render-process-gone: ${details.reason}`);
  });

  session.defaultSession.setDisplayMediaRequestHandler((_request, callback) => {
    callback({ video: win.webContents.mainFrame });
  });

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  win.webContents.once('did-finish-load', async () => {
    await sleep(120);
    const startMs = Date.now();
    const waitUntil = async (targetMs: number) => {
      const rem = targetMs - (Date.now() - startMs);
      if (rem > 0) await sleep(rem);
    };

    try {
      const recorderStarted = await win.webContents.executeJavaScript(`
        (async () => {
          try {
            const stream = await navigator.mediaDevices.getDisplayMedia({
              video: { frameRate: 30 },
              audio: false,
            });
            const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9')
              ? 'video/webm;codecs=vp9'
              : 'video/webm;codecs=vp8';
            const chunks = [];
            const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 6000000 });
            rec.ondataavailable = (e) => { if (e.data && e.data.size > 0) chunks.push(e.data); };
            window.__aquaRec = { rec, stream, chunks };
            rec.start(250);
            return { ok: true, mime };
          } catch (err) {
            return { ok: false, error: String(err) };
          }
        })()
      `);

      await waitUntil(1200);
      const s1Img = await win.webContents.capturePage();
      fs.writeFileSync(path.join(recordDir, 'phase5_stage1_awakening.png'), s1Img.toPNG());

      await waitUntil(3050);
      const s2Img = await win.webContents.capturePage();
      fs.writeFileSync(path.join(recordDir, 'phase5_stage2_eye_glow.png'), s2Img.toPNG());

      await waitUntil(5050);
      const s3Img = await win.webContents.capturePage();
      fs.writeFileSync(path.join(recordDir, 'phase5_stage3_entrance.png'), s3Img.toPNG());

      await waitUntil(8450);
      const s4Img = await win.webContents.capturePage();
      fs.writeFileSync(path.join(recordDir, 'phase5_stage4_welcome.png'), s4Img.toPNG());

      const splashMetrics = await win.webContents.executeJavaScript(`
        (() => {
          const root = document.querySelector('[data-aqua-view="splash"]');
          const img = document.querySelector('.portrait-img');
          return {
            stage: root?.getAttribute('data-aqua-stage') ?? null,
            ready: root?.getAttribute('data-aqua-ready') ?? null,
            portrait: img ? {
              naturalWidth: img.naturalWidth,
              naturalHeight: img.naturalHeight,
              clientWidth: Math.round(img.getBoundingClientRect().width),
              clientHeight: Math.round(img.getBoundingClientRect().height),
            } : null,
          };
        })()
      `);

      await waitUntil(9000);

      const videoBase64 = await win.webContents.executeJavaScript(`
        (async () => {
          const state = window.__aquaRec;
          if (!state) return null;
          await new Promise((resolve) => {
            state.rec.onstop = resolve;
            state.rec.stop();
          });
          state.stream.getTracks().forEach((t) => t.stop());
          const blob = new Blob(state.chunks, { type: state.rec.mimeType });
          const buf = await blob.arrayBuffer();
          const bytes = new Uint8Array(buf);
          let bin = '';
          const chunk = 0x8000;
          for (let i = 0; i < bytes.length; i += chunk) {
            bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
          }
          return btoa(bin);
        })()
      `);

      let videoBytes = 0;
      const rawWebmPath = path.join(recordDir, 'phase5_startup_raw.webm');
      if (typeof videoBase64 === 'string' && videoBase64.length > 0) {
        const buffer = Buffer.from(videoBase64, 'base64');
        fs.writeFileSync(rawWebmPath, buffer);
        videoBytes = buffer.length;
      }

      const enterClicked = await win.webContents.executeJavaScript(`
        (() => {
          const btn = document.querySelector('[data-testid="enter-launcher-btn"]');
          if (!btn) return false;
          btn.click();
          return true;
        })()
      `);
      await sleep(700);
      const mainImg = await win.webContents.capturePage();
      fs.writeFileSync(path.join(recordDir, 'phase5_electron_main.png'), mainImg.toPNG());
      const mainView = await win.webContents.executeJavaScript(
        `document.querySelector('[data-aqua-view]')?.getAttribute('data-aqua-view') ?? null`,
      );

      const replayClicked = await win.webContents.executeJavaScript(`
        (() => {
          const btn = document.querySelector('[data-testid="replay-splash-btn"]');
          if (!btn) return false;
          btn.click();
          return true;
        })()
      `);
      await sleep(450);
      const replayState = await win.webContents.executeJavaScript(
        `({
          view: document.querySelector('[data-aqua-view]')?.getAttribute('data-aqua-view') ?? null,
          stage: document.querySelector('[data-aqua-stage]')?.getAttribute('data-aqua-stage') ?? null,
        })`,
      );

      const skipClicked = await win.webContents.executeJavaScript(`
        (() => {
          const btn = document.querySelector('[data-testid="skip-splash-btn"]');
          if (!btn) return false;
          btn.click();
          return true;
        })()
      `);
      await sleep(450);
      const skipView = await win.webContents.executeJavaScript(
        `document.querySelector('[data-aqua-view]')?.getAttribute('data-aqua-view') ?? null`,
      );

      console.log(
        JSON.stringify({
          recorderStarted,
          videoBytes,
          rawWebmPath,
          splashMetrics,
          enterOk: enterClicked && mainView === 'main',
          replayOk: replayClicked && replayState.view === 'splash' && replayState.stage === '1',
          skipOk: skipClicked && skipView === 'main',
          errors,
        }),
      );
      app.exit(errors.length > 0 ? 1 : 0);
    } catch (err) {
      console.error('[phase5-recorder] Failed:', err);
      app.exit(1);
    }
  });
}

export function setupM33ProbeIfRequested(
  win: BrowserWindow,
  ctx: BootstrapHookContext,
) {
  if (!isDevHooksAllowed() || process.env.AQUA_M33_PROBE !== '1') return;

  const phase = process.env.AQUA_M33_PROBE_PHASE || 'write';

  win.webContents.once('did-finish-load', async () => {
    try {
      await new Promise((r) => setTimeout(r, 350));
      const secretKey = process.env.AQUA_M33_SECRET_KEY || 'test.provider.key';
      const secretVal = process.env.AQUA_M33_SECRET_VAL || 'aqua-dpapi-check-2026';
      const selectTarget = process.env.AQUA_M33_SELECT_CHAR || 'public:aqua-demo';

      if (phase === 'write') {
        const rendererOut = await win.webContents.executeJavaScript(`
          (async () => {
            const hasGetSecretApi = 'getSecret' in (window.aquaAPI || {});
            const initialBootstrap = await window.aquaAPI.getBootstrap();
            const initialSettings = await window.aquaAPI.getLocalSettings();
            const secretsStatus = await window.aquaAPI.getSecretsStatus();
            const setRes = await window.aquaAPI.setSecret(${JSON.stringify(secretKey)}, ${JSON.stringify(secretVal)});
            const hasRes = await window.aquaAPI.hasSecret(${JSON.stringify(secretKey)});
            const keysRes = await window.aquaAPI.listSecretKeys();
            const switched = await window.aquaAPI.selectCharacter(${JSON.stringify(selectTarget)});
            const updatedSettings = await window.aquaAPI.updateLocalSettings({ ui: { reducedMotion: true } });
            return {
              hasGetSecretApi,
              initialActiveQid: initialBootstrap.activeCharacterQualifiedId,
              initialSettingsStatus: initialSettings.status,
              secretsStatus,
              setRes,
              hasRes,
              keysRes,
              switchedActiveQid: switched.activeCharacterQualifiedId,
              updatedUiReducedMotion: updatedSettings.settings?.ui?.reducedMotion ?? null,
            };
          })()
        `);

        const internalRead = ctx.getSecretsStore().getSecretInternal(secretKey);
        console.log(
          JSON.stringify(
            {
              phase,
              rendererOut,
              internalDecryptMatch: internalRead.ok && internalRead.value === secretVal,
            },
            null,
            2,
          ),
        );
        app.exit(rendererOut.hasGetSecretApi ? 1 : 0);
        return;
      }

      if (phase === 'restart') {
        const rendererOut = await win.webContents.executeJavaScript(`
          (async () => {
            const boot = await window.aquaAPI.getBootstrap();
            const settings = await window.aquaAPI.getLocalSettings();
            const secretsStatus = await window.aquaAPI.getSecretsStatus();
            const hasRes = await window.aquaAPI.hasSecret(${JSON.stringify(secretKey)});
            const keysRes = await window.aquaAPI.listSecretKeys();
            const probeUrls = ${JSON.stringify(process.env.AQUA_M33_BLOCK_URLS ? JSON.parse(process.env.AQUA_M33_BLOCK_URLS) : [])};
            const protocolProbes = [];
            for (const url of probeUrls) {
              try {
                const r = await fetch(url);
                protocolProbes.push({ url, rendererStatus: r.status, body: (await r.text()).slice(0, 60) });
              } catch (e) {
                protocolProbes.push({ url, rendererStatus: -1, body: String(e).slice(0, 60) });
              }
            }
            return { boot, settings, secretsStatus, hasRes, keysRes, protocolProbes };
          })()
        `);

        const internalRead = ctx.getSecretsStore().getSecretInternal(secretKey);
        console.log(
          JSON.stringify(
            {
              phase,
              publicOnly: ctx.isPublicOnlyMode(),
              activeCharacterQualifiedId: rendererOut.boot.activeCharacterQualifiedId,
              settingsStatus: rendererOut.settings.status,
              reducedMotion: rendererOut.settings.settings?.ui?.reducedMotion ?? null,
              secretsStatus: rendererOut.secretsStatus,
              hasRes: rendererOut.hasRes,
              keysRes: rendererOut.keysRes,
              protocolProbes: rendererOut.protocolProbes,
              internalDecryptMatch: internalRead.ok && internalRead.value === secretVal,
              bootstrapContainsSecret: JSON.stringify(rendererOut.boot).includes(secretVal),
              rendererPayloadContainsSecret: JSON.stringify(rendererOut).includes(secretVal),
            },
            null,
            2,
          ),
        );
        app.exit(0);
        return;
      }

      app.exit(1);
    } catch (err) {
      console.error('[m33-probe] Failed:', err);
      app.exit(1);
    }
  });
}

export function attachDevHooksIfEnabled(
  win: BrowserWindow,
  ctx: BootstrapHookContext,
) {
  if (!isDevHooksAllowed()) return;
  setupSecurityProbeIfRequested(win, ctx);
  setupCaptureHookIfRequested(win, ctx);
  setupPhase5RecorderIfRequested(win);
  setupM33ProbeIfRequested(win, ctx);
}
