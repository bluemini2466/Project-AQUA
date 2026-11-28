# Project AQUA

> **Give every AI a face. Give every encounter a little warmth.**  
> 一款基于 Electron + React + TypeScript 构建的 Windows 桌面端 AI 角色启动器与桌面伴侣。

![Version](https://img.shields.io/badge/version-v0.2.0-3b82f6?style=flat-square)
![Platform](https://img.shields.io/badge/platform-Windows-0ea5e9?style=flat-square)
![Stack](https://img.shields.io/badge/Electron_35-React_%7C_TypeScript_%7C_GSAP-1e293b?style=flat-square)
![Privacy](https://img.shields.io/badge/Privacy_Guard-3--Zone_Isolation-10b981?style=flat-square)

---

## ✨ 核心特性（V0.2.0）

- **8 秒四阶段 GSAP 唤醒序列**  
  启动时呈现深蓝冷调极简光效：粒子聚拢 → 双瞳微光苏醒 → 角色立绘显影 → 专属欢迎语逐字浮现。支持随时按 `ENTER` 加速进入主界面、`ESC` 优雅跳过，或点击右上角随时重播。
- **三区物理隔离与隐私守护（3-Zone Isolation）**  
  严格区分 `PUBLIC`（公开内置示例）、`PRIVATE`（本地私有覆写配置，完全排除在版本控制与公开构建之外）与 `LOCAL`（用户运行时导入的本地角色资产），内置自动化静态审计与 `pre-commit` 防泄密门禁。
- **动态角色注册表与本地 `.zip` 角色包导入**  
  支持通过标准 `character.json` 规范扩展新 AI 角色位，可在运行时一键导入自定义 `.zip` 角色包并即时切换立绘与状态。
- **1920 × 1080 逻辑画布自适应架构**  
  主进程与渲染进程严格通过 `contextIsolation` 与安全 IPC 通道通信，支持本地密钥加密存储与原子化文件写入。

---

## 🏗️ 架构与目录结构

- `build/`：Windows NSIS 打包配置与图标资源
- `characters/`：公开内置示例角色 (`public:aqua-demo`)
- `config/`：公开默认配置与本地覆写配置示例
- `electron/`：Electron 主进程、安全 IPC、三区隔离与注册表引擎
- `scripts/`：生产构建、公开打包与隐私合规审计脚本
- `src/`：React + TypeScript + GSAP 前端界面与动画引擎

---

## 🚀 快速开始

- **环境要求**：Windows 10 / 11 (x64)、Node.js >= 20.x、Python >= 3.10（可选，用于辅助图像处理脚本）
- **安装依赖**：`npm install`
- **启动开发环境**：`npm run dev`
- **运行公开合规审计**：`npm run audit:public`
- **构建生产版本与安装包**：依次运行 `npm run build:prod` 与 `npm run package:public`

---

## 🎨 自定义本地角色包规范（`.zip`）

在应用主界面导入符合以下结构的 `.zip` 压缩包，即可将其注册为本地专属角色：

- `character.json`：角色元数据（ID、名称、欢迎语、主题色等）
- `assets/portrait.png`：角色立绘（支持 PNG / JPG / SVG）

---

## 🗺️ 路线图（Roadmap）

- [x] **V0.1 – V0.2**：8 秒四阶段唤醒动画、三区隔离架构、自动化隐私门禁、本地 `.zip` 角色包导入与 Windows NSIS 公开安装包构建
- [ ] **V0.3**：多角色快捷切换面板、AI 应用启动自动联动唤醒、Anime 角色立绘超分辨率增强（Real-ESRGAN）与社区分享包支持

---

## 📄 License

本项目遵循开源社区规范发布，欢迎提交 Issue 与 Pull Request 共同完善桌面端 AI 交互体验。
