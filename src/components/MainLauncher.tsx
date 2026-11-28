import type { BootstrapPayload } from '../types/character';

interface MainLauncherProps {
  bootstrap: BootstrapPayload;
  onReplaySplash: () => void;
  onSelectCharacter: (characterId: string) => void;
}

export function MainLauncher({
  bootstrap,
  onReplaySplash,
  onSelectCharacter,
}: MainLauncherProps) {
  const { activeCharacter, portraitUrl, welcomeMessage, characters, hasPrivateConfig } = bootstrap;

  return (
    <div className="main-launcher" data-aqua-view="main">
      <div className="backdrop-ambient" aria-hidden="true" />

      <header className="launcher-header">
        <div className="launcher-brand">
          <span className="brand-dot" />
          <span className="launcher-title">{bootstrap.appName}</span>
          <span className="launcher-version">v{bootstrap.version}</span>
        </div>

        <div className="launcher-header-right">
          <div className="ready-pill">
            <span className="ready-dot" />
            <span>
              {activeCharacter.badge} · {activeCharacter.statusText}
            </span>
          </div>
          <button
            type="button"
            className="secondary-btn"
            data-testid="replay-splash-btn"
            onClick={onReplaySplash}
          >
            重播启动界面
          </button>
        </div>
      </header>

      <main className="launcher-workspace">
        <section className="launcher-showcase-card">
          <div className="showcase-portrait-area">
            {portraitUrl ? (
              <img
                src={portraitUrl}
                alt={activeCharacter.displayName}
                className="portrait-img"
              />
            ) : (
              <div className="portrait-placeholder compact">
                <div className="placeholder-crest">
                  <span className="placeholder-badge">{activeCharacter.badge}</span>
                </div>
                <p className="placeholder-title">{activeCharacter.displayName}</p>
                <p className="placeholder-desc">立绘资源位（第四阶段接入）</p>
              </div>
            )}
          </div>

          <div className="showcase-caption">
            <div className="status-row">
              <span className="ai-badge">{activeCharacter.badge}</span>
              <span className="character-role-inline">{activeCharacter.roleTitle}</span>
            </div>
            <h2>{activeCharacter.displayName}</h2>
            <p className="showcase-greeting">「{welcomeMessage}」</p>
          </div>
        </section>

        <section className="launcher-controls">
          <div className="panel-card">
            <div className="panel-header">
              <h3>桌面工作台</h3>
              <span className="panel-tag">Phase 5 · Startup Ready</span>
            </div>
            <div className="module-grid">
              <div className="module-item active-module">
                <span className="module-label">8 秒四阶段启动动画</span>
                <span className="module-desc">初醒粒子汇聚、淡紫唤醒光效、立绘光环与欢迎序列已就绪</span>
              </div>
              <div className="module-item active-module">
                <span className="module-label">角色资产管理</span>
                <span className="module-desc">配置驱动的角色立绘与多角色清单已按公私分区隔离载入</span>
              </div>
              <div className="module-item">
                <span className="module-label">AI 对话扩展位</span>
                <span className="module-desc">预留通用桌面对话与多角色能力接入接口</span>
              </div>
            </div>
          </div>

          <div className="panel-card">
            <div className="panel-header">
              <h3>AI 角色注册表</h3>
              <span className="panel-tag">配置驱动扩展</span>
            </div>
            <div className="character-list">
              {characters.map((char) => {
                const charKey = char.qualifiedId ?? char.id;
                const activeKey = bootstrap.activeCharacterQualifiedId ?? activeCharacter.id;
                const isActive = charKey === activeKey;
                const zoneLabel = (char.zone ?? char.edition ?? 'public').toUpperCase();
                return (
                  <button
                    key={charKey}
                    type="button"
                    className={`character-slot ${isActive ? 'is-active' : ''}`}
                    onClick={() => onSelectCharacter(charKey)}
                  >
                    <div className="slot-main">
                      <span className="ai-badge small">{char.badge}</span>
                      <div className="slot-text">
                        <strong>{char.displayName}</strong>
                        <span>
                          [{zoneLabel}] {char.roleTitle}
                        </span>
                      </div>
                    </div>
                    <span className="slot-state">{isActive ? '当前激活' : '切换'}</span>
                  </button>
                );
              })}

              <div className="character-slot slot-future" aria-disabled="true">
                <div className="slot-main">
                  <span className="ai-badge small muted">+</span>
                  <div className="slot-text">
                    <strong>扩展新 AI 角色位</strong>
                    <span>新增 characters/&lt;id&gt;/character.json 即可接入</span>
                  </div>
                </div>
                <span className="slot-state">预留接口</span>
              </div>
            </div>
          </div>
        </section>
      </main>

      <footer className="launcher-footer">
        <span>配置源：{hasPrivateConfig ? 'Local Private Config' : 'Public Default'}</span>
        <span>·</span>
        <span>当前角色：{bootstrap.activeCharacterQualifiedId ?? activeCharacter.id}</span>
        <span>·</span>
        <span>逻辑画布：1920 × 1080 (16:9)</span>
      </footer>
    </div>
  );
}
