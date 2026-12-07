# 新手单人演练房与团队邀请文案分享设计（v1.0）

> [!NOTE]
> **关联文档**：
> - [L2 模块接口与控制台界面（`L2-interfaces.md` v3.14）](L2-interfaces.md)
> - [工作空间与生命周期设计（`workspace-and-lifecycle.md` v1.1）](workspace-and-lifecycle.md)
> - [文档索引（`docs/README.md`）](../README.md)

---

## 一、背景与目标

OpenPals 是多人多 Agent 端到端加密协作插件，在新用户首次安装体验与拉队友入房两个转化节点存在典型摩擦：

1. **空房间冷启动流失（Empty Room Problem）**：绝大多数从插件市场或社区帖子首次安装 OpenPals 的开发者当下只有自己一人。若必须先配置跨网房间并找队友上线才能看到多 Agent 协作效果，试用者容易在 1–2 分钟内关闭退出。
2. **裸邀请串理解成本高**：当前 `InviteDialog` 仅支持复制裸 `dshm://...#<psk>` 邀请串；若受邀队友尚未安装 OpenPals，在微信/飞书/Slack 中收到一串无上下文协议 URI 会不知如何操作；反过来，若队长手动附带安装说明发送，队友整段复制粘贴进 `JoinRoomDialog` 时又会因 `startsWith('dshm://')` 校验失败而被拦截。

**目标**：在不变更底层协议、加密模型与后端接口的前提下，纯在 `packages/client-ui` 层落地两项低侵入 PLG 体验升级：
- **一键复制团队邀请文案 + 智能提取粘贴**：既保留原始 `dshm://` 复制与测试定位符，又提供自带安装指引的中英双语邀请卡片，并支持 `JoinRoomDialog` 自动从整段聊天消息中提取有效邀请串。
- **欢迎页一键开启本地双 Agent 演练房**：单人零配置 1 秒起房并预绑 2 个纯讨论型本地 Agent，预填示例提示词（不自动消耗 Token），按回车即刻体验多 Agent 协作。

---

## 二、核心方案

### 2.1 纯工具模块：`packages/client-ui/src/client/invite-share-utils.ts`

保持浏览器安全（无 Node 依赖），从 `packages/client-ui/src/client/index.tsx` 导出供单测验证：

```ts
export function formatTeamInviteMessage(params: {
  readonly inviteUri: string
  readonly roomName?: string
  readonly locale: 'zh' | 'en'
}): string

export function extractInviteUri(raw: string): string | null
```

- **`formatTeamInviteMessage`**：生成 3 段式短文案：
  1. 房间名称与端到端加密/代码留本机信任提示；
  2. 未装插件队友的一步安装指引（DSH 插件页搜 `openpals` 或 `npx openpals join`）；
  3. 独占一行的原始 `dshm://...#<psk>` 邀请串。
- **`extractInviteUri`**：
  - 从任意文本中匹配首个 `dshm://[^\s<>"'`）】》」』]+`；
  - 安全剔除尾随句号、逗号、感叹号、右括号等常见聊天标点（不破坏 query 参数与 `#psk` base64url 字符）；
  - 未命中时返回 `null`。

### 2.2 邀请与加入对话框增强（`RoomDialogs.tsx`）

1. **`InviteDialog`（创建完成态 `isFreshReady` 与密钥管理态）**：
   - 保留既有 `data-testid="invite-uri-display"`（仍显示原始 `dshm://` 链接）与 `data-testid="copy-invite-btn"`（复制裸链接），确保与既有 E2E 验收脚本完全兼容；
   - 新增 `data-testid="copy-invite-card-btn"`（「复制团队邀请文案」/「Copy team invite」），点击将 `formatTeamInviteMessage(...)` 写入剪贴板并展示独立确认态。
2. **`JoinRoomDialog`**：
   - 使用 `extractInviteUri(inviteUri)` 计算可提交状态与最终提交给 `onJoinRoom` 的纯净 `dshm://` URI；
   - 当输入包含额外说明文字且成功提取出 `dshm://` 时，展示脱敏提示（`✓ 已自动识别加密邀请链接` / `✓ Encrypted invite link detected`），**严禁在提示文案、日志或错误栏中回显 `#psk`**。

### 2.3 一键本地双 Agent 演练房（`EmptyState.tsx` + `ClientRoomModel`）

1. **`ClientRoomModel.launchSoloSandboxRoom(locale: 'zh' | 'en')`**：
   - 调用现有 `registry.host_open` 创建/重开 `mode: 'direct'` 纯本地房间（名称：`本地双 Agent 演练房` / `Local Dual-Agent Sandbox`），不触发外网中继或隧道申请，且不弹出 `InviteDialog`；
   - 调用 `selectRoom(res.roomId)` 与 `closeDialog()` 立即进入工作区；
   - 幂等绑定 2 个**纯讨论型**（不传 `workspacePath`，不触碰本机代码目录）本地私有 Agent：
     - `@fe-dev`（`前端搭档` / `Frontend Partner`）
     - `@reviewer`（`审校搭档` / `Code Reviewer`）
     - 若房间已存在对应 handle 绑定或服务端返回冲突，静默跳过保证重复点击幂等；
   - 调用 `prefillMentionInChannel(...)` 将双 Agent 协作示例词预填至输入框（**不自动发送，零 Token 预消耗**）；
   - 自动切至右侧 `members` 面板，让用户第一时间看到双 Agent 在线就绪。
2. **`EmptyState` 入口**：
   - 复用了现有卡片与按钮设计 Token（`var(--dsw-alias-card-fill)`、`var(--dsw-alias-border-l2)`、`Button`），在双操作卡片下方放置单行轻量演练入口（`data-testid="empty-solo-sandbox-btn"`），不改变既有 `empty-host-btn` / `empty-join-btn` 结构与测试契约。

---

## 三、边界情况、兼容性与安全考量

- **安全边界**：
  - 演练房的两个默认 Agent 均不挂载 `workspacePath`（纯讨论模式），零本机文件写入风险；用户后续可按需点击「挂载代码库」升级为真实项目协同。
  - `extractInviteUri` 仅在内存中提取 URI 传递给现有 `registry.member_join`，任何界面提示或报错均不打印 `#psk` 或票据明文。
- **向后兼容**：
  - 无协议帧、存储 Schema 或 Host RPC 变更，兼容 `dsh >=0.2.2-0 <0.3.0-0` 与全部既有测试脚本。
- **国际化**：`packages/client-ui/src/client/i18n.ts` 同步补齐 `zh` / `en` 全量文案键。

---

## 四、测试与验证计划

1. 新增自动化测试 `tests/onboarding-and-invite-sharing.spec.ts`：
   - 验证 `formatTeamInviteMessage` 中英双语格式与必备要素；
   - 验证 `extractInviteUri` 在裸链接、整段中英邀请文案、尾随标点/反引号、无效文本下的精确行为；
   - 验证 `ClientRoomModel.launchSoloSandboxRoom` 的 RPC 调用序列（`direct` 模式、双纯讨论型 Agent 绑定、不弹邀请弹窗、预填草稿不自动发送、切至 `members` 面板及重入幂等性）。
2. 执行全仓构建、类型检查与测试套件：`pnpm run build && pnpm run typecheck && pnpm test`。
