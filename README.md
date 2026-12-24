# 无限画布（Muse Space 源码）

Muse 无限画布 Space（slug: `wu-xian-hua-bu`）的源码导出，2026-12-24 更新版。

功能概览：无限画布节点式 AI 创作（图片/视频生成节点）、3D 预演台（建模 + 动画传画布）、短剧 Agent（四视图套图 → 场景图 → 逐镜视频 → 拼接）、外接多家模型 API（OpenAI 兼容等，真实厂商 logo）、Flow 云端浏览器桥接入口。

## 结构

- `client/` — React + TypeScript 前端（`client/src/`）
- `server/` — TypeScript 服务端 actions（`server/src/`）
- `drizzle/` — 数据库迁移 SQL
- `space.json` — Muse Space 元数据
- `package.json` / `bun.lock` / `bunfig.toml` / `tsconfig.base.json` — 构建配置

## 运行

这是 Muse 平台的 TypeScript Space，依赖 `@hatch/space-sdk`（见 `package.json`，指向 Muse 内部路径），在 Muse 环境内构建运行：

```bash
bun install
bun run build      # build:server + build:client
bun run typecheck
```

未验证：在 Muse 平台之外的独立运行未验证；`@hatch/space-sdk` 为内部依赖，公开环境无法直接安装。

## 本导出包的排除说明

为保护本地数据，本包**不含**：数据库（app.db）、blobs、生成素材与收件箱（gen-*）、角色/服装/姿势/素材库种子媒体（*-seeds）、audits、node_modules 与构建产物、DATA-PLAN.md、任何图片/视频/音频文件、.env/密钥文件。

注意：`client/src/Home.tsx` 引用的三张首页图（`client/src/assets/home-*.jpg`）已按上条排除，自行构建前需补回同名图片或改引用。`client/src/providerLogoData.ts` 内嵌了厂商 logo 的 data URI（源码的一部分，非用户本地文件），保留原样。
