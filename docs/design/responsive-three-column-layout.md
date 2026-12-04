# OpenPals 响应式三栏布局与宿主侧栏联动设计（v1.0）

> [!NOTE]
> **关联文档**：
> - [L0 架构总览（`L0-architecture.md`）](L0-architecture.md)
> - [L2 模块接口与控制台界面（`L2-interfaces.md` v3.13）](L2-interfaces.md)
> - [对话流与话题协作设计（`conversation-and-threading.md`）](conversation-and-threading.md)
> - [工作空间与生命周期设计（`workspace-and-lifecycle.md`）](workspace-and-lifecycle.md)
> - **Figma 详细设计稿**：[OpenPals Responsive 3-Column Layout Design](https://www.figma.com/design/aAwgtEyUpQf5Le3DA5BfQI)

---

## 1. 背景与目标

### 1.1 问题诊断

在 DeepSeek Harness (`dsh`) 桌面端与浏览器端中，原有 OpenPals 布局在进入房间后默认同时展示 4 栏（打开话题回复时甚至扩展到 **5 栏**）：

| 栏位 | 组件 | 原宽度 | 空间问题 |
| :--- | :--- | :--- | :--- |
| 第 1 栏 | DSH 宿主左侧栏 | `≥ 264px`（最高 `420px`） | 进入房间后仍常驻，形成“双侧栏” |
| 第 2 栏 | `RoomSidebar` | `252px`（话题展开 `236px`） | 不可手动折叠，且略偏宽 |
| 第 4 栏 | `RoomInspector` | 默认打开 `tasks`，宽 `460px` | 默认占用过大且不可拖拽调整 |
| 第 5 栏 | `ThreadPane` | `340px` | 与 `RoomInspector` 并存时合计占 `1240px+` |

在常见 `1280px ~ 1440px` 视口下，核心聊天区 `ChannelView` 仅剩 `304px ~ 464px`，Markdown 与代码块严重折行。

### 1.2 核心目标

1. **同屏最多保留 3 栏**：`1440px` 窗口下核心聊天区宽度由 `304px` 提升至 **`840px`**（+176%），确保聊天区在各断点均维持舒适的阅读宽度。
2. **消除“双侧栏”**：进入房间时自动幂等收起 DSH 宿主左侧栏，并完整处理 macOS 窗口红绿灯与 DSH `leadingSeat` 的安全区避让。
3. **右侧单槽位互斥 + 可拖拽调宽**：`ThreadPane` 与 `RoomInspector` 共享同一右侧 `ContextDrawer` 槽位，彻底杜绝 5 栏并存；支持 `320px–520px` 拖拽调宽与本地持久化。
4. **三档响应式断点**：根据 `.mp-root` 容器宽度自动适配宽屏（3 栏）、中屏（2 栏）、窄屏（1 栏 + 浮层抽屉），并支持手动折叠 `RoomSidebar`。

---

## 2. 核心方案

### 2.1 P0 · 进入房间自动收起 DSH 宿主左侧栏与 macOS 安全区避让

#### 2.1.1 DSH `ctx.layout` 联动与幂等探测

- 在 `packages/client-ui/src/client/index.tsx` 中通过可选依赖 `ctx.inject(['layout'], ...)` 获取 DSH `ILayout`（兼容无 `layout` 服务的独立测试环境）。
- 基于 DSH `0.2.3-alpha.2`（[`@deepseek-ai/dsh-client-ui-layout`](../../.dsh-commit)），`ILayout` 暴露了 `toggleSidebar(): void`，暂未提供 `isSidebarCollapsed` 只读属性。
- **幂等收起策略**：
  - 当 OpenPals 首次进入有激活房间的状态（`activeRoomId !== null`）且本轮进入尚未执行过自动收起时，向 DOM 祖先查找 `[data-sidebar-collapsed]` 属性（由 DSH `AppFrame` 维护）。
  - 仅当存在宿主帧元素（或检测到宿主侧栏当前处于展开态，即不存在 `data-sidebar-collapsed`）时调用一次 `layout.toggleSidebar()`。
  - **尊重用户手动操作**：自动收起仅在“从空态/未入房 → 进入房间”时触发一次；用户之后若手动点击左上角按钮重新展开 DSH 侧栏，不会在切频道、切房间或重渲染时再次强行收起。

#### 2.1.2 macOS 顶部安全区避让

- DSH 左侧栏在 macOS Electron 桌面端收起时，`AppFrame` 会在 `main` 面板左上角悬浮 `leadingSeat`（系统红绿灯 + 展开侧栏 / 新会话按钮），并设置：
  - `html[data-platform=darwin]` → `--dsh-frame-top-clearance: 48px`
  - `.frame[data-sidebar-collapsed]` → `--dsh-frame-leading-clearance: 160px`（全屏下 `84px`）
- **避让规则**：
  - 监听宿主帧的 `data-sidebar-collapsed` 与 `data-sidebar-drawer` 状态（通过 `MutationObserver`）：
  - 当左侧 `RoomSidebar` 处于可见常驻态（宽屏/中屏）且宿主侧栏已收起（或处于抽屉模式）时，`RoomSidebar` 顶部增加 `padding-top: var(--dsh-frame-top-clearance, 0px)`，让 `RoomSwitcher` 下移避开红绿灯与展开按钮。
  - 当 `RoomSidebar` 被折叠（手动折叠或窄屏 `< 800px`）且宿主侧栏已收起时，`RoomHeader` 左侧增加 `padding-left: calc(var(--dsh-frame-leading-clearance, 0px) + 10px)`，避免 `RoomHeader` 左侧的侧栏折叠按钮与 `# general` 标题被左上角悬浮控件遮挡。
  - 当 `RoomSidebar` 在窄屏下作为浮层抽屉滑出时，抽屉内部同样应用 `padding-top: var(--dsh-frame-top-clearance, 0px)`。

---

### 2.2 P0 · 右侧单槽位互斥（`ContextDrawer`）与拖拽调宽

#### 2.2.1 状态机与互斥规则（`ClientRoomModel`）

- 在 `ClientRoomModel` 中维护：
  - `inspectorTab: 'tasks' | 'members' | 'execution' | null`（初始值 `'tasks'`，保持与已有契约及单测兼容）
  - `lastInspectorTab: 'tasks' | 'members' | 'execution'`（记忆上次打开的 Inspector 标签，用于从话题一键返回）
  - `activeThreadId: ThreadId | null` 与 `draftThreadRootMessageId: MessageId | null`
- **严格互斥**：
  1. 调用 `selectThread(threadId)`（非 `null`）或 `startDraftThread(rootMessageId)` 时：
     - 若当前 `inspectorTab !== null`，将其记录到 `lastInspectorTab`；
     - 将 `inspectorTab` 置为 `null`（右侧槽位仅渲染 `ThreadPane`）。
  2. 调用 `openInspectorTab(tab)` 或 `setInspectorTab(tab)`（非 `null`）或 `selectExecutionRun(runId, true)` 时：
     - 同步清空 `activeThreadId = null`、`draftThreadRootMessageId = null`，并将 `lastInspectorTab = tab`（右侧槽位仅渲染 `RoomInspector`）。
  3. 在 `ThreadPane` 顶部提供「`← 任务看板` / `← 成员` / `← 本机执行`」快捷返回按钮（根据 `lastInspectorTab` 动态展示标签，点击即调 `openInspectorTab(lastInspectorTab)`）。
  4. 点击 `ThreadPane` 右上角 `×` 关闭话题后，右侧槽位收起，`RoomHeader` 立即展示 `任务 / 成员 / 本机执行` 胶囊入口（保证 `data-testid="toggle-tasks-btn"` 等测试锚点始终可达）。

#### 2.2.2 宽度收敛与拖拽调宽

- 右侧 `ContextDrawer` 默认宽度从 `460px` 收敛至 **`380px`**（统一适用于 `tasks` / `members` / `execution` / `thread`）。
- 左侧边缘增加 `6px` 交互热区（内含 `1px` 分割线与 hover/拖拽态高亮指示条 `data-testid="drawer-resize-handle"`）：
  - 支持 Pointer Drag 横向拖拽调宽，范围限制在 **`320px ~ 520px`**（并确保在宽屏下主聊天区至少保留 `420px`）。
  - 双击手柄重置为默认 `380px`。
  - 拖拽结果持久化至 `localStorage`（key: `openpals:drawerWidth`）。

---

### 2.3 P1 · 响应式三档断点策略

在 `RoomWorkspacePage` 根节点 `.mp-root` 上挂载 `ResizeObserver`（并抽出纯函数 `resolveLayoutTier(width)` 便于单元测试）：

| 断点档位 | 容器宽度 | `RoomSidebar` | `ContextDrawer`（右侧） | 交互行为 |
| :--- | :--- | :--- | :--- | :--- |
| **`wide`** | `≥ 1100px` | 默认展开（`220px`，可手动折叠） | 默认展开（`380px`，可拖拽 `320–520px`） | 标准 3 栏聚焦模式 |
| **`medium`** | `800px – 1099px` | 默认展开（`216px`，可手动折叠） | 进入该档位时默认自动收起；点顶栏胶囊后以右侧浮层抽屉（`360px`）或内联展开 | 2 栏聚焦模式，`ChannelView` 宽 `584–883px` |
| **`narrow`** | `< 800px` | 默认折叠；点顶栏按钮以 `240px` 左侧浮层抽屉 + 半透明遮罩滑出 | 默认收起；打开时以右侧浮层抽屉（`min(360px, 88%)`）+ 遮罩滑出 | 单栏专注模式，点击遮罩或 `Esc` 关闭浮层 |

- **顶栏紧凑入口胶囊（`RoomHeader`）**：
  - 当右侧 `ContextDrawer` 未展开（`inspectorTab === null && !threadPaneOpen`）时，`RoomHeader` 右侧展示紧凑入口胶囊：`任务 N`、`成员 N`、`本机执行`（有待审批时显示角标数），点击即打开对应 Tab。
  - 在 `narrow` 档位下适当精简状态胶囊文字，保证顶栏单行不溢出。

---

### 2.4 P2 · `RoomSidebar` 瘦身与手动折叠

- 宽度由 `252px` 精简至 **`220px`**（`medium` 档位下 `216px`，`narrow` 浮层抽屉 `240px`）。
- 在 `RoomHeader` 最左侧增加 `RoomSidebar` 折叠/展开图标按钮（`data-testid="toggle-sidebar-btn"`，支持中英文 `aria-label` 与 `title`），允许用户在任意断点手动折叠/展开左侧房间栏；宽屏下折叠状态记录于组件状态，切回窄屏自动收起。
- `RoomSidebar` 浮层抽屉右上角（或安全区右侧）提供关闭按钮，且切换频道后在窄屏浮层模式下自动收起抽屉，减少一次点击。

---

## 3. 边界情况、兼容性与安全考量

1. **DSH 宿主兼容性**：
   - `layout` 通过可选 `ctx.inject(['layout'], ...)` 注入；若宿主版本变更或独立测试环境无 `layout` 服务，自动降级为仅生效 OpenPals 内部三栏响应式与手动折叠，不抛异常。
   - DOM 属性探测 `[data-sidebar-collapsed]` 只读不写，绝不绕过 DSH 状态机直接修改宿主样式或 DOM。
2. **既有测试与 `data-testid` 兼容**：
   - `ClientRoomModel` 初始 `inspectorTab` 保持 `'tasks'`，确保无浏览器视口的单元测试断言不受影响。
   - `toggle-tasks-btn`、`toggle-members-btn`、`toggle-execution-btn`、`room-inspector`、`thread-pane`、`room-sidebar` 等既有 `data-testid` 均保持稳定语义。
3. **无安全/凭据影响**：纯前端布局与 `localStorage` 数值宽度偏好，不涉及任何密钥、房间凭据或协议变更。
4. **双语国际化（i18n）**：新增折叠侧栏、返回 Inspector、拖拽调宽等文案均同步补充 `zh` / `en` 两套词条。

---

## 4. 测试与验证计划

1. **单元测试（`tests/responsive-layout.spec.ts`）**：
   - 覆盖 `resolveLayoutTier(width)` 三档断点边界值（`799` / `800` / `1099` / `1100`）、`clampDrawerWidth` 边界值（`< 320`、`> 520`、可用宽度约束）。
   - 覆盖 `ClientRoomModel` 右侧槽位互斥状态机：打开 Thread 自动隐藏 Inspector 并记住 `lastInspectorTab`；打开 Inspector 自动关闭 Thread；关闭 Thread 后维持收起态。
2. **全仓构建与回归验证**：
   ```sh
   pnpm run build
   pnpm run typecheck
   pnpm test
   ```
