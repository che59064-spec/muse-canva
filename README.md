# muse-canva

无限画布 · Infinite Canvas — 把图片、视频和 AI 生成节点铺在一张无限画布上：拖拽、连线、把参考图喂给生成节点，一条创作流水线就在画布上跑完。

![无限画布封面](docs/images/github-hero.webp)

## 功能

- **无限画布** — 平移 / 缩放 / 小地图 / 框选 / 多选，节点自由拖放，窗口尺寸跟随素材真实比例
- **多画布** — 新建、命名、切换、删除多张画布，每张独立保存
- **AI 生图 / 生视频** — 生成节点写提示词即可出图出片；参考图连线接入，图生图、多图参考、比例与时长可选
- **素材库** — 角色 / 动作 / 衣服 / 人物分组保存，一点放到任意画布复用
- **仓库** — 全部生成成品按时间收拢，随时放回画布，不用重新生成
- **3D 预演台** — 现场建模 + 动画，一句话修改，成片传回画布
- **短剧 Agent** — 对话框一条龙：四视图套图 → 场景图 → 逐镜视频 → 拼接
- **外接模型 API** — 23 家 + 自定义中转，真实厂商 logo；默认走 Muse 内部生成
- **Flow 桥接** — 云端浏览器直达 Flow 创作页，成品存素材库
- **黑 / 白双主题** — 毛玻璃界面 + macOS 式弹出动画，深色浅色一键切换

![节点连线工作流](docs/images/github-workflow.webp)

## 工作流

1. 上传一张参考图，或从素材库点一张图放到画布
2. 从图片两侧圆点拖一条线，连到生成节点
3. 在生成面板写提示词、选比例，点生成 — 成品自动进仓库

![素材库与仓库](docs/images/github-library.webp)

![3D 预演台真实界面](docs/images/canvas-real-10.jpg)

![无限画布真实界面](docs/images/canvas-real-3.jpg)

![无限画布真实界面](docs/images/canvas-real-18.jpg)

## 技术栈

- React + TypeScript + Tailwind CSS v4（前端）
- 服务端 Actions + SQLite / Drizzle（画布文档、素材库、生成任务）
- 图片 / 视频生成经 Muse 工具链桥接（生成任务状态机 + 看门狗）

## 结构

- `client/` — React + TypeScript 前端（`client/src/`）
- `server/` — TypeScript 服务端 actions（`server/src/`）
- `drizzle/` — 数据库迁移 SQL
- `space.json` — Muse Space 元数据
- `package.json` / `bun.lock` / `bunfig.toml` / `tsconfig.base.json` — 构建配置

## 本地运行

这是 Muse 平台的 TypeScript Space，依赖 `@hatch/space-sdk`（见 `package.json`，指向 Muse 内部路径），在 Muse 环境内构建运行：

```bash
bun install
bun run build      # build:server + build:client
bun run typecheck
```

未验证：在 Muse 平台之外的独立运行未验证；`@hatch/space-sdk` 为内部依赖，公开环境无法直接安装。`client/src/Home.tsx` 引用的三张首页图（`client/src/assets/home-*.jpg`）未随源码发布，自行构建前需补回同名图片或改引用。`client/src/providerLogoData.ts` 内嵌了厂商 logo 的 data URI（源码的一部分），保留原样。

> 本仓库只包含代码与文档配图，不包含任何个人画布数据、生成图片 / 视频与素材库图片。

## 仓库

`https://github.com/che59064-spec/muse-canva`

## License

MIT — 见 [LICENSE](LICENSE)。素材库导入的第三方参考图各自遵循其来源许可，不在本仓库 MIT 授权范围内，仓库中亦不包含这些图片。
