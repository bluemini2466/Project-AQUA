import { useCallback, useEffect, useRef, useState, type CSSProperties, type PointerEvent } from 'react';
import type { BootstrapPayload, CharacterSummary, CharacterZone } from '../types/character';
import { PortraitFrame } from './PortraitFrame';
import { Atmosphere, Film, Glint, Horizon, Ripples } from './StageEffects';

interface MainLauncherProps {
  bootstrap: BootstrapPayload;
  /** 片头开始淡出后为 true：工作台逐层对焦浮现 */
  revealed: boolean;
  onReplaySplash: () => void;
  onSelectCharacter: (characterId: string) => void;
  /** 导入角色包成功后，主进程返回的新 bootstrap */
  onBootstrapChange: (next: BootstrapPayload) => void;
}

interface ToastAction {
  label: string;
  muted?: boolean;
  onClick: () => void;
}

interface ToastState {
  message: string;
  actions?: ToastAction[];
}

interface Tap {
  id: number;
  x: number;
  y: number;
}

const SLOT_KEY = '__aqua-slot__';

const ZONE_LABEL: Record<CharacterZone, string> = {
  public: '公开',
  private: '私有',
  local: '本地',
};

/** 与主进程短 ID 解析一致：LOCAL > PRIVATE > PUBLIC */
const ZONE_RANK: Record<CharacterZone, number> = {
  local: 0,
  private: 1,
  public: 2,
};

const summaryKey = (c: CharacterSummary) => c.qualifiedId ?? c.id;

/**
 * 同一个角色 ID 在多个分区各有一份时（例如同一角色包分别导入了 PRIVATE 与 LOCAL），
 * 列表只展示一项：优先当前激活的那份，其次按分区优先级。只影响展示，不改动任何分区数据。
 */
function dedupeCharacters(list: CharacterSummary[], activeKey: string): CharacterSummary[] {
  const byId = new Map<string, CharacterSummary>();
  for (const char of list) {
    const prev = byId.get(char.id);
    if (!prev) {
      byId.set(char.id, char);
      continue;
    }
    if (summaryKey(prev) === activeKey) continue;
    if (summaryKey(char) === activeKey || ZONE_RANK[char.zone] < ZONE_RANK[prev.zone]) {
      byId.set(char.id, char);
    }
  }
  return Array.from(byId.values());
}

function greetingByTime(): string {
  const h = new Date().getHours();
  if (h < 5) return '夜深了';
  if (h < 11) return '早上好';
  if (h < 14) return '中午好';
  if (h < 18) return '下午好';
  return '晚上好';
}

const pad = (n: number) => String(n).padStart(2, '0');

const reveal = (delay: number): CSSProperties => ({ '--d': `${delay}ms` }) as CSSProperties;

export function MainLauncher({
  bootstrap,
  revealed,
  onReplaySplash,
  onSelectCharacter,
  onBootstrapChange,
}: MainLauncherProps) {
  const { activeCharacter, activeCharacterQualifiedId, portraitUrl, welcomeMessage, characters } = bootstrap;

  const [slotSelected, setSlotSelected] = useState(false);
  const [importing, setImporting] = useState(false);
  const [toast, setToast] = useState<ToastState | null>(null);
  const [taps, setTaps] = useState<Tap[]>([]);

  const toastTimer = useRef<number | undefined>(undefined);
  const lastToast = useRef<ToastState>({ message: ' ' });
  const tapId = useRef(0);
  if (toast) lastToast.current = toast;

  const activeKey = activeCharacterQualifiedId ?? activeCharacter.id;
  const selectedKey = slotSelected ? SLOT_KEY : activeKey;
  const roster = dedupeCharacters(characters, activeKey);
  const rosterKeys = [...roster.map(summaryKey), SLOT_KEY];
  const selectedIndex = Math.max(0, rosterKeys.indexOf(selectedKey));

  /* ---------- 提示条 ---------- */
  const hideToast = useCallback(() => {
    window.clearTimeout(toastTimer.current);
    setToast(null);
  }, []);

  const showToast = useCallback((message: string, actions?: ToastAction[]) => {
    window.clearTimeout(toastTimer.current);
    setToast({ message, actions });
    toastTimer.current = window.setTimeout(() => setToast(null), actions ? 12000 : 2800);
  }, []);

  useEffect(() => () => window.clearTimeout(toastTimer.current), []);

  /* ---------- 选择角色 ---------- */
  const selectKey = useCallback(
    (key: string) => {
      if (key === SLOT_KEY) {
        setSlotSelected(true);
        return;
      }
      setSlotSelected(false);
      if (key !== activeKey) onSelectCharacter(key);
    },
    [activeKey, onSelectCharacter],
  );

  // ↑ / ↓ 在角色列表中切换
  useEffect(() => {
    if (!revealed) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      selectKey(rosterKeys[(selectedIndex + step + rosterKeys.length) % rosterKeys.length]);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [revealed, rosterKeys, selectedIndex, selectKey]);

  /* ---------- 导入角色包（主进程弹出文件选择框，沿用现有 IPC） ---------- */
  const runImport = useCallback(
    async (confirmOverwriteToken?: string) => {
      const api = window.aquaAPI;
      if (!api) {
        showToast('导入角色包仅在桌面应用中可用');
        return;
      }
      if (importing) return;
      setImporting(true);
      try {
        const res = await api.importCharacterZip(confirmOverwriteToken ? { confirmOverwriteToken } : undefined);
        if (res.ok) {
          if (res.bootstrap) onBootstrapChange(res.bootstrap);
          const name = res.character?.displayName ?? res.charId ?? '新角色';
          showToast(`已导入「${name}」，可以在左下角的列表里切换`);
          return;
        }
        if (res.code === 'CANCELLED') return;
        if (res.code === 'CONFLICT_LOCAL_EXISTS' && res.confirmOverwriteToken) {
          const token = res.confirmOverwriteToken;
          const name = res.existingCharacter?.displayName ?? res.charId ?? '同名角色';
          showToast(`本地已经有「${name}」了，要覆盖吗？`, [
            { label: '覆盖导入', onClick: () => void runImport(token) },
            { label: '取消', muted: true, onClick: hideToast },
          ]);
          return;
        }
        showToast(`没能导入：${res.message}`);
      } catch {
        showToast('导入失败，请稍后再试');
      } finally {
        setImporting(false);
      }
    },
    [hideToast, importing, onBootstrapChange, showToast],
  );

  /* ---------- 点击空白处：荡开一圈水波 ---------- */
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!revealed) return;
    if ((event.target as HTMLElement).closest('button, a, input, nav, .toast')) return;
    const id = ++tapId.current;
    setTaps((list) => [...list.slice(-4), { id, x: event.clientX, y: event.clientY }]);
    window.setTimeout(() => setTaps((list) => list.filter((t) => t.id !== id)), 1800);
  };

  const stageKey = slotSelected ? SLOT_KEY : activeKey;
  const stageName = slotSelected ? '新角色' : activeCharacter.name;
  const stageStatus = slotSelected ? '这里还空着。导入一个角色包，给它一张面孔。' : welcomeMessage;

  return (
    <div
      className={`launcher${revealed ? ' is-revealed' : ''}`}
      data-aqua-view="main"
      onPointerDown={onPointerDown}
    >
      {/* —— 氛围 —— */}
      <div className="launcher__atmo">
        <Atmosphere />
      </div>
      <Glint />
      <Film />

      {/* —— 顶栏 —— */}
      <header className="launcher__header reveal" style={reveal(0)}>
        <div className="brand">
          <span className="brand__mark">AQUA</span>
          <span className="brand__greet">{greetingByTime()}</span>
        </div>
        <div className="launcher__actions">
          <button type="button" className="text-action" disabled={importing} onClick={() => void runImport()}>
            {importing ? '正在导入…' : '导入角色包'}
          </button>
          <button type="button" className="text-action" data-testid="replay-splash-btn" onClick={onReplaySplash}>
            重播片头
          </button>
        </div>
      </header>

      {/* —— 舞台 —— */}
      <main className="launcher__stage">
        <div className="launcher__center reveal" style={reveal(80)}>
          <div className="parallax-figure">
            <PortraitFrame
              src={slotSelected ? null : portraitUrl}
              alt={slotSelected ? '' : activeCharacter.displayName}
              layerKey={stageKey}
              float
            >
              <Horizon />
              <Ripples />
              {revealed && <Ripples loop={false} burstKey={stageKey} />}
            </PortraitFrame>
          </div>

          <div className="launcher__caption parallax-caption">
            <div key={stageKey} className="launcher__caption-inner">
              <h1 className={`stage-title${slotSelected ? ' is-muted' : ''}`} aria-label={stageName}>
                {[...stageName].map((ch, i) => (
                  <span key={i} aria-hidden="true" className="letter" style={{ animationDelay: `${60 + i * 55}ms` }}>
                    {ch}
                  </span>
                ))}
              </h1>
              <span className="hairline" aria-hidden="true" />
              <p className="stage-status soft-in" style={{ animationDelay: '280ms' }}>
                {stageStatus}
              </p>
              <div className="launcher__cta soft-in" style={{ animationDelay: '400ms' }}>
                {slotSelected ? (
                  <button type="button" className="btn-ghost" disabled={importing} onClick={() => void runImport()}>
                    导入角色包
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn-primary"
                    onClick={() => showToast(`对话功能即将开放，${activeCharacter.name} 会在这里等你`)}
                  >
                    开始对话
                    <span className="btn-primary__arrow" aria-hidden="true">
                      →
                    </span>
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      </main>

      {/* —— 角色列表（片尾字幕式） —— */}
      <nav className="roster reveal" style={reveal(220)} aria-label="角色">
        <div className="roster__head">
          <span>角色</span>
          <span>
            {pad(selectedIndex + 1)} / {pad(rosterKeys.length)}
          </span>
        </div>
        <ul className="roster__list">
          {roster.map((char) => {
            const key = summaryKey(char);
            const zone = ZONE_LABEL[char.zone ?? char.edition ?? 'public'];
            return (
              <li key={key}>
                <RosterItem
                  label={char.displayName}
                  note={`${zone} · ${char.roleTitle}`}
                  active={key === selectedKey}
                  onSelect={() => selectKey(key)}
                />
              </li>
            );
          })}
          <li>
            <RosterItem
              label="扩展新角色位"
              note="导入 .zip 角色包后出现在这里"
              active={slotSelected}
              onSelect={() => selectKey(SLOT_KEY)}
            />
          </li>
        </ul>
      </nav>

      {/* —— 右下署名 —— */}
      <div className="credits reveal" style={reveal(300)}>
        <div>Give every AI a face.</div>
        <div>Give every encounter a little warmth.</div>
      </div>

      {/* —— 点击水波 —— */}
      {taps.map((t) => (
        <span key={t.id} className="tap" style={{ left: t.x, top: t.y }} aria-hidden="true">
          <span className="tap__ring tap__ring--lg" />
          <span className="tap__ring tap__ring--sm" />
        </span>
      ))}

      {/* —— 提示条 —— */}
      <div className="toast-dock" role="status" aria-live="polite">
        <div className={`toast${toast ? ' is-visible' : ''}`}>
          <span>{lastToast.current.message}</span>
          {lastToast.current.actions?.map((action) => (
            <button
              key={action.label}
              type="button"
              className={`toast__action${action.muted ? ' is-muted' : ''}`}
              tabIndex={toast ? 0 : -1}
              onClick={() => {
                hideToast();
                action.onClick();
              }}
            >
              {action.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

function RosterItem({
  label,
  note,
  active,
  onSelect,
}: {
  label: string;
  note: string;
  active: boolean;
  onSelect: () => void;
}) {
  return (
    <button type="button" className={`roster__item${active ? ' is-active' : ''}`} aria-pressed={active} onClick={onSelect}>
      <span className="roster__line" aria-hidden="true" />
      <span className="roster__text">
        <span className="roster__label">{label}</span>
        <span className="roster__note">
          <span>
            <span>{note}</span>
          </span>
        </span>
      </span>
    </button>
  );
}
