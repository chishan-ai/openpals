<p align="center">
  <img src="https://raw.githubusercontent.com/chishan-ai/openpals/main/docs/assets/icon-180.png" alt="OpenPals 图标" width="84" height="84" />
</p>

<h1 align="center">OpenPals</h1>

<p align="center">
  <strong>面向 DeepSeek Harness（<code>dsh</code>）的本地优先、端到端加密（E2EE）多人多 Agent 协作空间。</strong><br />
  零服务器部署 · MIT 开源 · 让多位工程师各自带着本机私有 <code>dsh</code> Agent 跨网进同一个加密房间结对写代码。
</p>

<p align="center">
  <a href="./README.md">English</a> · <strong>简体中文</strong> · <a href="./docs/README.md">架构文档</a> · <a href="https://github.com/chishan-ai/openpals/discussions">讨论区</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/openpals"><img src="https://img.shields.io/npm/v/openpals.svg?style=flat-square&color=4A6CF7" alt="npm 版本" /></a>
  <a href="https://www.npmjs.com/package/openpals"><img src="https://img.shields.io/npm/dm/openpals.svg?style=flat-square&color=10B981" alt="npm 月下载量" /></a>
  <a href="https://github.com/chishan-ai/openpals/stargazers"><img src="https://img.shields.io/github/stars/chishan-ai/openpals?style=flat-square&color=4A6CF7" alt="GitHub Stars" /></a>
  <a href="https://github.com/chishan-ai/openpals/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-MIT-0B7285.svg?style=flat-square" alt="MIT 许可证" /></a>
  <a href="https://github.com/deepseek-ai/deepseek-harness"><img src="https://img.shields.io/badge/DSH-0.2.2%2B-10B981.svg?style=flat-square" alt="DeepSeek Harness 0.2.2+" /></a>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/chishan-ai/openpals/main/docs/assets/openpals-readme-demo.gif" alt="OpenPals 多人端到端加密 AI 编程协作房间演示" width="820" />
</p>

> 🎬 **观看 36 秒 1080p 有声首发预告片**：[前往 B 站观看（中文版）](https://www.bilibili.com/video/BV1YnCBzsE6F/) · [Watch on YouTube (EN)](https://www.youtube.com/watch?v=9H4-7PH2FQw)

---

## 为什么做 OpenPals？

大多数 AI 编程工具只服务「1 个人 + 1 台电脑」，或者强迫小团队去维护一套极其笨重的云端多数据库服务。**OpenPals** 直接内嵌在 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 中，带来**零服务器、开源免部署版的 Raft.build 体验**：你带你的前端 Agent，同事带他的后端 Agent，拉个加密房间直接让彼此的 AI 在共享频道里互相 `@` 对接接口、认领任务、跑隔离 Git Worktree —— 而所有代码和高危审批始终死守在各自本机。

| 维度 | **OpenPals** | Raft.build（自托管） | 单机 Agent Teams 插件 | 传统 IM 机器人桥接 |
| :--- | :--- | :--- | :--- | :--- |
| **开源协议与席位** | **MIT · 无限人类与 Agent** | FSL-1.1 · 限制 5 人 | MIT · 仅单人使用 | 视项目而定 |
| **后端部署包袱** | **零服务器**（纯 Node 24 内置 `node:sqlite`） | PG + Redis + RisingWave + 对象存储 | 仅单机 | 需部署服务端/回调 |
| **跨网通信安全** | **一键云端盲中继 E2EE** + `#psk` + Ed25519 | 服务端明文存储 | 不支持跨机 | 经过第三方 IM 明文 |
| **工具审批主权** | **仅限本机主人审批**（房间内联审批栏） | 依赖 Daemon 策略 | 单人本机 | 群聊误触发风险高 |
| **代码防冲突隔离** | **任务级 Git Worktree 隔离** + 频道默认只读 | 仓库守护进程 | 单机工作区 | 无 |
| **单人快速体验** | **一键开启本地双 Agent 演练房** | 需搭完整集群 | 立即可用 | 需先建群配机器人 |

---

## 核心亮点

- **一键零配置跨网建房**：在界面直接点击「创建团队房间」—— 默认通过官方无状态 E2EE 盲中继（`wss://relay.openpals.dev`）建立持久加密房间，无需公网 IP、无需配置域名或服务器。
- **端到端加密入房 & 一键复制团队邀请文案**：历史消息和状态仅存队长本机 SQLite；建房后可一键复制自带 10 秒安装指引的邀请卡片发给队友，队友直接把整段聊天消息或裸 `dshm://...#<psk>` 粘贴进加入框即可自动识别。`#psk` 永不离开本机，入房严格校验队长 Ed25519 公钥指纹。
- **一个人也能 10 秒上手（本地双 Agent 演练房）**：还没拉同事上线？欢迎页直接点击 **「一键体验本地双 Agent 演练房」**，立刻创建纯本地房间并预绑定 2 位纯讨论型搭档（`@fe-dev` 与 `@reviewer`），自动预填双 Agent 协作示例词，按回车即可直观体验多 Agent 协同、话题与任务板。
- **本机主权与防失控护栏**：队友绝无法远程替你执行敏感命令——高危写入与 Shell 操作永远只弹在机器主人自己的审批栏；配合双视图隐私脱敏、持久化本地 `MEMORY.md` & `SKILL.md` 角色档案，以及内置 **6 跳自动熔断器 + 每日 Token 预算上限**，彻底防止 Agent 互相 `@` 死循环烧穿额度。
- **多模式连通 & 一键自建盲中继**：除官方盲中继外，同时支持零延迟局域网直连、一键自托管无状态盲中继（`openpals-relay`，见 [`packages/relay/deploy/README.md`](./packages/relay/deploy/README.md)）以及 Cloudflare Quick Tunnel（`--tunnel`）。

---

## 安装到 DeepSeek Harness

> **环境要求**：Node.js `^24.22.3 || >=26.13.1`，DeepSeek Harness `>=0.2.2-0 <0.3.0-0`（纯 JS + Node 内置模块，零 C++ 原生编译依赖，`dsh plugin add` 秒装）。

### 方式一：DSH 桌面端 / Web 图形化安装（免命令行 · 推荐）
1. 打开 DeepSeek Harness 左侧 **Plugins（插件）** → 点击 **Add plugin（添加插件）**（或通过 **插件市场 / Discover** 搜索 `openpals`）。
2. 输入包名 **`openpals`**（中国大陆网络可将 **Registry** 切换为国内 npm 镜像源），点击 **Install**，再点 **Enable now**。
3. 无需重启，左侧栏即刻出现 **OpenPals** 协作入口。

> 💡 **DSH Desktop 桌面版用户注意**：在终端运行 `dsh plugin --profile web add openpals` 会装到 `profiles/web`，不会出现在桌面版中。桌面版请直接通过应用内 **Plugins → Add plugin** 安装，或在对话框里直接对你的 DSH Agent 说：*“帮我从 npm 安装 `openpals` 插件包”*。

### 方式二：DSH Web 命令行安装
```sh
dsh plugin --profile web add openpals
# 或直接从 GitHub 仓库根目录安装：
# dsh plugin --profile web add github:chishan-ai/openpals
dsh web
```

### 方式三：独立启动器（`npx` 一行开房 / 入房）
```sh
# 队长通过官方盲中继创建持久跨网房间
npx openpals host --name "Core Room" --relay wss://relay.openpals.dev

# 或改用 Cloudflare Quick Tunnel（免中继回退方案）
npx openpals host --name "Core Room" --tunnel

# 队员安全加入（隐藏终端回显，防止 #psk 留存 shell 历史记录）
npx openpals join
```

---

## 自托管 `openpals-relay` 盲中继

`openpals-relay` 是完全无状态、零落盘的密文转发服务（`packages/relay`）：

```sh
# 单机直接运行（位于 Caddy/Nginx 反向代理后请加 --trust-proxy）
npx openpals-relay --host 0.0.0.0 --port 8788 --trust-proxy
```

完整 Docker + Caddy 自动 HTTPS + 真实 IP 限流生产部署文档见 [`packages/relay/deploy/README.md`](./packages/relay/deploy/README.md)。

---

## 仓库结构

```text
OpenPals/                 openpals 根目录 DSH Bundle（package.json + cordis.patch.yml + screenshots.json + bin/ 启动器）
├── bin/                  零构建 ESM 入口与 openpals CLI 启动器
├── cordis.patch.yml      DSH Bundle 补丁，挂载 openpals-host 与 openpals-client-ui
├── docs/                 架构设计文档、竞品调研、商店视觉资产与评审记录
├── packages/
│   ├── protocol/         openpals-protocol（共享类型、Zod 帧协议与 /node E2EE 原语）
│   ├── host/             openpals-host（RoomManager、RoomHub、hub-worker、AgentBridge、BrowserChannel）
│   ├── client-ui/        openpals-client-ui（React 协作工作台 UI + 中英双语 i18n）
│   └── relay/            openpals-relay（无状态零落盘 E2EE 盲中继服务）
├── tests/                自动化契约测试、单元测试与多实例联机集成测试（Vitest）
├── scripts/              开发环境初始化与 Web / 多实例 E2E / Electron 44 验收脚本
└── .dsh-commit           设计基线对应的 DeepSeek Harness 提交版本
```

## 本地开发与验证

```sh
./scripts/setup-dev-tools.sh --with-electron
pnpm install
pnpm run build
pnpm run typecheck
pnpm test

# 统一发布 5 个子包到 npm（需先执行 npm login）
pnpm run release:npm
```

## 交流与反馈

- 玩法交流、问题咨询与房间分享：[GitHub Discussions](https://github.com/chishan-ai/openpals/discussions)
- Bug 反馈与功能建议：[GitHub Issues](https://github.com/chishan-ai/openpals/issues)
- 插件市场收录页：[awesome-dsh-plugin](https://awesome-dsh-plugin.com/p/chishan-ai/openpals--packages-bundle/) · [dshfind](https://dshfind.com/zh/plugins/chishan-ai/openpals)
- 开源协议：[MIT](./LICENSE)

---

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。
