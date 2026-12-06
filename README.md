# Project AQUA

> **Give every AI a face. Give every encounter a little warmth.**  
> 为每个 AI 赋予鲜活面孔，让每一次桌面端对话唤起都充满温度。

![Version](https://img.shields.io/badge/version-v0.4.0-d47a4a?style=flat-square)
![Electron](https://img.shields.io/badge/Electron-35-47848F?style=flat-square&logo=electron&logoColor=white)
![React](https://img.shields.io/badge/React-TypeScript-61DAFB?style=flat-square&logo=react&logoColor=black)
![GSAP](https://img.shields.io/badge/Animation-GSAP-88CE02?style=flat-square)

**Project AQUA** 是一款基于 Electron 与 React 构建的复古像素风桌面端 AI 伙伴启动器。它将日常高频切换的本地 AI 工具与网页端模型整合进一座温暖的 16-bit RPG 舞台——每位伙伴都拥有独立的三态立绘、方向性舞台幕布、像素粒子特效与角色联动台词，点击「开始对话」即可一键唤起对应工作区。

---

## ✨ v0.4.0 核心特性

- **Pixel-Hybrid 像素混合舞台引擎**
  - 原生支持 `112×112`（可配置 `gridSize`）最近邻硬像素网格（`pixelSnap`），杜绝非整数缩放带来的边缘模糊。
  - 完整支持 **入场（`portrait-surprised`）→ 常驻（`portrait`）→ 告别（`portrait-pout`）** 三态立绘流转，以及自定义局部动态叠加层（`blinkLayer`，可用于眨眼、翻书、咀嚼等细节帧）与点击互动反应。
  - 内置多种通用动作编排协议（`motionStyle`：`default` / `literary` / `tsundere` / `foodie` 等）与像素级触地投影。
- **多向无缝舞台幕布与像素特效（`stageTheme`）**
  - 片头开场与主舞台共享底层背景系统，支持基于 GSAP `clip-path` 的多原点方向性扫屏过渡（如 `purple-starlight`、`moonlit-lake`、`warm-reading`、`twilight-gothic`、`sea-salt-kitchen`）。
  - 独立像素 `<canvas>` 渲染切入过场特效（`switchFx`）与避开面部区域的常驻微粒子（`ambientFx`）。
- **Live2D 舞台兼容**
  - 内置 `Live2DStage` 与表情调度模块，支持在同一套启动器框架下运行 Live2D 角色。
- **角色联动与时段问候**
  - 支持配置角色互切台词（`reactions.from`），不同 AI 伙伴之间切换时会触发专属对话互动；顶部状态栏随系统时间自动切换问候语。
- **三列网格响应式像素 UI**
  - 采用三列 CSS Grid 锁定伙伴栏、舞台立绘与 RPG 对话框的相对比例，配合离散像素字号档位，从紧凑窗口到 2K / 4K 全屏均保持清晰锐利。
- **零配置 `.zip` 角色包导入**
  - 内置安全校验的角色包导入器（`electron/characterImporter.ts`），支持通过界面一键导入自定义 `.zip` 角色包。
- **三区隔离与自动化隐私审计（`PUBLIC / PRIVATE / LOCAL`）**
  - 仓库严格分离公开示例资产与本地私有角色配置，内置 `npm run audit:public` 审计门禁，确保私有素材与本机路径不会进入公开提交历史。

---

## 📁 目录结构

```text
Project-AQUA/
├── build/                    # 应用图标与打包构建资源
├── characters/
│   └── aqua-demo/            # 公开内置示例角色（AQUA Demo）
├── config/
│   └── launcher.public.json  # 公开启动器默认配置
├── electron/
│   ├── appMain.ts            # Electron 主进程窗口、IPC 通信与系统启动桥接
│   ├── characterImporter.ts  # .zip 角色包安全解压、结构校验与导入
│   ├── security.ts           # 角色清单白名单校验与路径安全守卫
│   └── zones.ts              # PUBLIC / PRIVATE / LOCAL 三分区加载器
├── scripts/
│   └── check-privacy.mjs     # 公开仓库隐私与构建产物审计脚本
└── src/
    ├── components/           # MainLauncher、PortraitFrame、StageBackdropLayer、PixelUI、Live2DStage 等
    ├── engine/               # 配置加载、立绘预加载与 Live2D 表情控制
    ├── styles/               # tokens.css、global.css、pixel.css 像素样式体系
    └── types/                # 角色协议与主题类型定义
```

---

## 🚀 快速开始

### 环境要求

* **Node.js** 18+（推荐 20 LTS）
* **Windows 10 / 11**（完整支持本地应用唤起与桌面窗口特性）

### 安装与运行

```bash
# 1. 安装依赖
npm install

# 2. 启动开发环境（Vite + Electron）
npm run dev

# 3. 类型检查（前端 + Electron 主进程）
npm run typecheck

# 4. 构建生产版本
npm run build
npm run build:electron:prod

# 5. 运行公开仓库隐私安全审计
npm run audit:public
```

---

## 🧩 自定义 `.zip` 角色包规范

点击界面左下角「导入角色」或「空位 · 添加新伙伴」即可导入符合以下结构的 `.zip` 角色包：

```text
my-companion.zip
├── character.json
└── assets/
    ├── thumbnail.png           # 112×112 列表头像
    ├── portrait.png            # 112×112 常驻立绘
    ├── portrait-surprised.png  # 112×112 切入立绘（可选）
    ├── portrait-pout.png       # 112×112 切出立绘（可选）
    └── blink.png               # 112×112 局部叠加动态帧（可选）
```

### `character.json` 配置示例

```json
{
  "id": "my-companion",
  "displayName": "My AI · 伙伴名",
  "badge": "AI",
  "greeting": "准备好开始今天的工作了吗？",
  "onLeave": "有需要随时再叫我。",
  "reactions": {
    "from": {
      "aqua-demo": "刚从示例舞台切换过来呀，交给我吧！"
    }
  },
  "pixelHybrid": {
    "enabled": true,
    "gridSize": 112,
    "pixelSnap": true,
    "sparkleOverlay": true,
    "blinkLayer": "assets/blink.png",
    "motionStyle": "default",
    "ambientFx": "none"
  },
  "stageTheme": {
    "contactShadow": true,
    "switchFx": "none",
    "backdrop": "default",
    "accentColor": "#6B8EAE"
  },
  "extensions": {
    "launchTarget": "https://example.com"
  }
}
```

---

## 🔒 隐私与分区说明

Project AQUA 在设计上将代码框架与个人角色资产解耦：

* **`characters/`**：仅存放公开示例角色（如 `aqua-demo`），随 Git 仓库分发。
* **`private/` 与 `local/`**：默认列入 `.gitignore` 并受 `scripts/check-privacy.mjs` 监控，用于存放个人定制立绘、私有角色包及本机可执行文件启动路径。

---

## 📄 License

MIT License
