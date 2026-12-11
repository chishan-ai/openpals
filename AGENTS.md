# AGENTS.md

OpenPals (`openpals`) 是面向 DeepSeek Harness (`dsh`) 的多人多 Agent 协作插件（pnpm monorepo，纯 ESM / TypeScript）。

## 设计文档先行（Design Doc First）

所有**重大改动**在编写实现代码之前，必须提前将设计方案落到文档中（默认位于 `docs/design/`），经确认后再开始实现。

### 适用范围（重大改动）
- 新增核心功能模块，或涉及跨包（根目录 `openpals` / `protocol` / `host` / `client-ui` / `relay`）的协同改动
- 协议格式、加密与认证流程、存储结构或对外接口的变更
- 架构调整、核心状态机或并发/同步机制的改动
- 重大 UI 流程重构或交互范式变更

### 执行要求
1. **先落文档，再写代码**：在改动业务代码前，优先更新对应的现有设计文档（`docs/design/L0-architecture.md`、`L1-domain-and-protocol.md`、`L2-interfaces.md`、`development-plan.md`），或在 `docs/design/` 下新增专项设计文档并同步更新 `docs/README.md` 索引。
2. **方案内容完整**：设计文档应包含背景与目标、核心方案（架构/协议/接口/数据结构）、边界情况与兼容性/安全考量，以及测试与验证计划。
3. **保持多层文档一致**：遵循 `docs/README.md` 中的约束（`L2 > L1 > L0`），若改动影响多层设计，须在同一变更中同步修订相关文档，避免代码与文档脱节。
4. **注明关联文档并同步维护**：每个设计文档须明确注明其关联的其他文档；后续修改任一设计文档时，必须核对并同步更新所有关联文档，确保所有文档内容一致、准确。

## 前端核心样式设计流程（Mobbin → Figma → Code）

凡涉及**重要修改的前端核心样式**（如 `packages/client-ui` 中的核心页面布局、关键组件样式重构、设计系统或主题视觉改版、重要交互视图样式调整等），在修改代码前必须依次完成以下步骤：

1. **Mobbin 竞品调研**：先使用 Mobbin 对同类产品界面、布局模式与交互样式进行竞品调研，整理可参考的视觉与体验方案。
2. **Figma 视觉设计**：基于竞品调研结论，在 Figma 中完成视觉设计与核心样式方案，确认后再进入开发。
3. **代码实现**：严格依据确认后的 Figma 视觉设计修改前端代码。

## 文档索引与 DSH 基线

- **阅读顺序**：`docs/design/L0-architecture.md` → `L1-domain-and-protocol.md` → `L2-interfaces.md` → `development-plan.md`。
- **DSH 适配基线**：记录在 `.dsh-commit`，当前兼容范围 `dsh >=0.2.2-0 <0.3.0-0`；修改与 DSH 宿主/客户端集成相关代码时需核对基线兼容性。

## 仓库结构与包边界

| 包路径 | 包名 | 职责与边界约束 |
| :--- | :--- | :--- |
| `packages/protocol` | `openpals-protocol` | 共享类型、Zod 帧/事件定义与 E2EE 原语。根入口必须保持**浏览器安全**；Node 加密原语仅从 `openpals-protocol/node` 导出 |
| `packages/host` | `openpals-host` | RoomManager、RoomHub、hub-worker、AgentBridge、BrowserChannel、CloudflaredQuickTunnelManager |
| `packages/client-ui` | `openpals-client-ui` | Web / Electron 渲染进程 React 工作区 UI；**严禁引入 Node-only 依赖** |
| `packages/relay` | `openpals-relay` | **无状态、零落盘**的 E2EE 盲密文中继服务 |
| `.`（仓库根目录） | `openpals` | DSH Bundle 安装入口（`cordis.patch.yml`、`screenshots.json`）与零构建 ESM `openpals` CLI 启动器（`bin/`）；支持 npm 与 `github:chishan-ai/openpals` 直接安装，不依赖 `prepare` 构建脚本 |

## 构建、检查与测试

- **环境要求**：Node `^24.22.3 || >=26.13.1`，pnpm workspace。首次运行测试前若缺少本地 DSH 模块（`DSH_MODULES_DIR` 或 `.tools/dsh/node_modules`），先执行 `./scripts/setup-dev-tools.sh`。
- **改动后必跑验证**：
  ```sh
  pnpm run build
  pnpm run typecheck
  pnpm test
  ```
- **端到端验证脚本**（位于 `scripts/`）：`verify-p1-multiplayer-e2e.mjs`、`verify-p1-electron.mjs`、`verify-m6-ui-playwright.mjs`。
- **发版**：根目录 `openpals` 与 `packages/*` 下 4 个子包共 5 个包版本号保持一致，且根 `package.json` 的 `dependencies`（`openpals-host`、`openpals-client-ui`）须同步为精确同版本号（不可使用 `workspace:*`，确保 `github:chishan-ai/openpals` 可直接安装；本地依赖 `pnpm-workspace.yaml` 中的 `linkWorkspacePackages: true` 自动链接），发布使用 `pnpm run release:npm`。

## 代码与 TypeScript 约定

- 全仓使用 ESM（`"type": "module"`）与 `NodeNext` 模块解析（相对路径导入注意带 `.js` 后缀）。
- 遵循 `tsconfig.base.json` 的严格模式：`strict`、`noUncheckedIndexedAccess`、`verbatimModuleSyntax`（纯类型导入必须使用 `import type`）。

## 安全与 UI 约定

- **凭据与错误处理**：严禁在日志、终端输出或界面提示中泄露 `#psk`、私钥或明文凭据；面向用户的外部错误（如 `cloudflared` 隧道错误）须做脱敏与可读化处理。
- **国际化（i18n）**：`packages/client-ui` 支持 `zh` / `en` 双语，新增或修改界面文案时必须同步更新两套语言资源。
