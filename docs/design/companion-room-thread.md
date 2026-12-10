# 编码会话右侧伴随栏（P2.4 `RoomThreadTab`）

版本：v1.0（2026-12-07）
关联文档：[L0 architecture](L0-architecture.md) §L5 · [L2 interfaces](L2-interfaces.md) §4.1/§4.2 · [development-plan](development-plan.md) P2.4 · [conversation-and-threading](conversation-and-threading.md)

## 一、背景与目标

开发者在看 `[Room] @b1-api` 这类**绑定到房间的编码会话**时，想知道「这个 Agent 现在在回哪个 Thread」，只能切回 OpenPals 工作台。P2.4 在会话右侧加一个伴随标签页：**不离开当前会话，就能读并回复关联房间的 Thread**。

目标：

1. 绑定房间的会话顶部出现「房间」按钮，一键打开右栏标签页；
2. 标签页展示该会话所属房间的那条 Thread（含根消息、回复、成员与活动态），并可直接回复；
3. 未绑定房间的会话**不出现任何入口**，宁可不猜；
4. 不改协议、不加后台房间同步，全部复用 P1 既有通道。

## 二、关键约束（决定方案形态）

浏览器侧（`ClientRoomModel`）**只为「当前激活房间」接收 `room.sync` / `room.push`**，非激活房间的帧会被丢弃（`model.ts` 的 `handleDownstream`，L2 §4.3）。这意味着：

- 右栏要显示某房间的 Thread，前提是**该房间已在模型里被激活**；
- 「激活」= `room.set_active`，是**全局唯一**的选择，会同时影响工作台面板；
- 因此**绝不在标签页挂载时自动切房间**，否则用户打开工作台会莫名跳到别的房间。

结论：**激活只能由显式用户动作触发**（点顶部的「房间」按钮），标签页本身只读当前状态，并在房间未激活时给出可点击的恢复入口。

## 三、核心方案

### 3.1 注册（DSH 两段式，核对于 `dsh 0.2.3-alpha.2`）

| 阶段 | 调用 | 说明 |
| :--- | :--- | :--- |
| 类型 | `ctx.sidebarRightTabs.register({ id: 'openpals-client-ui/room-thread', kind: 'room-thread', title })` | 页面型（page type），不声明 `patterns`，按 kind 打开 |
| 主体 | `ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({ name: 'sidebar.right.pane.tab', key: id, locale: NS, inject }, Body))` | keyed 槽，`key` 取类型 `id` |
| 标题 | 暂不注册 `.title` 槽 | 标签标题在打开时由类型 `title()` 捕获（「房间 Thread」）；实时标题（房间名 / thread 名）留作后续增强 |
| 入口 | `conversation.session.header.utilities`（list 槽） | 会话头部右侧「房间」按钮，未绑定时返回 `null` |

导航参数通过声明合并带类型：

```ts
declare module '@deepseek-ai/dsh-client-ui-sidebar-right/client' {
  interface SidebarRightTabParamsMap {
    'room-thread': { roomId: RoomId; threadId?: ThreadId }
  }
}
```

`@deepseek-ai/dsh-client-ui-conversation` 为 `conversation.session.header.utilities` 的声明方，需加入 `dsh.client.inject` 与 devDependencies。

### 3.2 会话 → 房间绑定解析

绑定源是 `registry.snapshot` 已下发的 `bindings: LocalAgentBinding[]`（含 `sessionId`、`roomId`、`actorId`、`handle`）：

```
sessionId → bindings.find(b => b.sessionId === sessionId) → { roomId, actorId }
```

纯函数 `resolveBindingForSession`，可单测，不依赖网络。

### 3.3 Thread 选择优先级

只有一个房间内视图可用，Thread 按以下顺序取第一条命中的：

1. 打开标签页时显式传入的 `params.threadId`（且该 Thread 仍存在）；
2. 该绑定 Agent **进行中任务**的 `sourceThreadId`（任务由该 Thread 派生，语义最贴近「他现在在做什么」）；
3. 房间内 `lastMessageAt` 最新的 Thread；
4. 都没有 → 空态「本房间还没有讨论串」。

规则集中在 `pickCompanionThread`，同样单测覆盖。

### 3.4 交互与状态机

```text
未绑定房间            → 头部不渲染按钮；标签页若被手动打开显示空态
已绑定、房间未激活    → 空态 + 「切换到该房间」（显式调用 selectRoom）
已绑定、已激活、首帧未到 → 空态「正在同步房间…」
已绑定、房间已激活    → 有 Thread = ThreadPane；无 Thread = 空态
断线（非 connected/hosting）→ 只读：隐藏发送能力（ThreadPane 的 online=false 已覆盖）
```

「房间」按钮的点击语义（**唯一会改变全局状态的地方**）：

1. `model.selectRoom(binding.roomId)` —— 让模型开始接收该房间同步；
2. `ctx.sidebarRight.openTab('room-thread', { params: { roomId, threadId? } })`。

发送复用 `model.sendMessage({ channelId, threadId })`：`actorId` 由模型内部取**本机人类**，服务端 `room.cmd` 强校验；前端不传、不绕。

### 3.5 i18n 与样式

文案全部进 `zh` / `en` 两套字典（`OpenPalsLocaleKey` 联合类型保证不漏 key）；样式只用 `--dsw-*` 变量与既有 `mp-*` 类，不引入第三方组件库。

## 四、边界与兼容

- **无 Node-only 依赖**：只 import 类型与 `dsh-client-ui-primitives` 组件。
- **不新增帧**：读取走既有 `registry.snapshot` / `room.sync` / `room.push`，写入走既有 `room.cmd`。
- **不猜**：会话没有绑定就不显示入口；Thread 解析失败给空态与原因，不伪造内容。
- **订阅生命周期**：只用 `model.observable` 单源订阅，标签页关闭后由 slot 注销回收，无手动 `addEventListener`；切换会话/房间不产生幽灵活动态。
- **切房间的副作用**：点「房间」按钮会同时切换工作台选中的房间。这是有意的显式行为，已在 §3.2 记录；若后续要彻底解耦，需要 host 侧支持「多房间只读订阅」的新帧（P3 议题，不在本次范围）。

## 五、测试与验证

1. **单测**（`tests/companion-tab.spec.ts`）：绑定解析、Thread 三级优先级、无绑定时返回 undefined。
2. **构建**：`pnpm run build && pnpm run typecheck && pnpm test` 全绿。
3. **手工/E2E**：绑定 Agent 的会话 → 点「房间」→ 右栏出现关联 Thread → 回一条消息 → 房间侧收到；未绑定会话头部无按钮；断线时输入框禁用。
