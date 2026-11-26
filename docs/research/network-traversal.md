# `dsh-multiplayer` 异地开房与跨网穿透方案调研报告

当队长在本机执行一行命令开启 `RoomHub` 时，如何让**不在同一个局域网**的队友也能一键连入？

这件事表面看是一个小功能，实际上直接决定了 **GitHub 新手尝鲜成功率**、**国内 DeepSeek 开发者可用性** 以及 **`dsh plugin add` 能否零报错秒装**。目前业界共有 **4 大技术路线**，下面逐一拆解各自的真实表现与暗坑。

---

## 一、 四大主流技术路线横向评测

| 方案类别 | 代表实现 | 客户端额外安装 | 国内大陆可用性 | 对称型 NAT / 公司防火墙穿透率 | 连接稳定性与限制 | 综合适配度 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **1. 局域网 / 虚拟组网直连** | LAN IP / Tailscale / EasyTier / 公司 VPN | 同网零安装（异地需已有组网工具） | ⭐⭐⭐⭐⭐ 极佳 | ⭐⭐⭐⭐⭐（组网工具已处理） | **1～20ms 最低延迟**，永不断连，零带宽限制 | **必做默认底座** |
| **2A. 免账号 HTTP/WS 快隧** | `cloudflared` Quick Tunnel (`*.trycloudflare.com`) | 需调用/自动拉取 `cloudflared` 单文件二进制 (~35MB) | ⭐ **极差**（`trycloudflare.com` 常被 DNS 污染或阻断） | ⭐⭐⭐⭐⭐（海外极稳） | 并发上限 200；**100 秒无流量强制掐断 WS**（需协议层 25s 心跳保活）；重启换域名 | **海外极佳 / 国内慎作唯一默认** |
| **2B. 免安装系统 SSH 隧道** | `localhost.run` / `Pinggy` (`ssh -R`) | **零安装**（直接调系统自带 `ssh`） | ⭐⭐⭐ 一般（跨国 SSH 偶有高延迟） | ⭐⭐⭐⭐（走 22 或 443 端口） | `Pinggy` 免费版 **60 分钟强制断线**；`localhost.run` 免费版域名随机 | **适合零依赖临时救急 / 录 Demo** |
| **3. 纯 P2P 打洞网络** | `Hyperswarm` (Holepunch) / `Iroh` (Rust QUIC) | **重依赖原生 C / Rust N-API 编译包** | ⭐⭐⭐ 一般（公共 DHT 易受 UDP QoS 干扰） | `Hyperswarm` ⭐⭐（双对称 NAT 必死，不转发数据）<br/>`Iroh` ⭐⭐⭐⭐⭐（带官方加密 Relay 兜底） | 破坏纯 JS/ESM 结构，极易导致不同系统用户 `dsh plugin add` 安装时卡在二进制拉取或编译 | **❌ 不推荐进核心包** |
| **4. 无状态端到端加密盲中继 (E2EE Blind Relay)** | 自研 ~120 行纯 WS 转发器（可跑在 CF Durable Objects 休眠实例或 99元/年国内轻量云） | **零安装**（纯出站标准 WebSocket + Node 内置 `node:crypto`） | ⭐⭐⭐⭐⭐（可配国内/海外双节点或一行命令自建） | ⭐⭐⭐⭐⭐ **100% 穿透**（队长和队员全部只发起出站 443 WS 连接！） | 权威 SQLite 与 Agent 仍在队长本机；Relay 不落盘、只转发 AES-256-GCM 密文帧，空闲零开销 | **🌟 跨公网终极最优解** |

---

## 二、 关键暗坑剖析（为什么很多开源工具在这翻车？）

1. **为什么不能只绑死 `cloudflared`？**
   * `DeepSeek Harness` 有极高比例的中国大陆开发者。`cloudflared tunnel --url` 生成的免费域名固定为 `*.trycloudflare.com`，在国内家庭宽带/公司网下直连失败率极高。如果把 `--tunnel` 写死成唯一异地手段，国内用户一试不通就会直接关掉仓库。
2. **为什么果断排除 `Hyperswarm` / `Iroh` 等 P2P 库？**
   * `dsh` 插件机制（[`docs/user/develop/basic/publish.md`](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/docs/user/develop/basic/publish.md#L161-L186)）对含原生安装脚本（`allowBuilds` / native addons）的包极其严格；一旦引入 C/Rust 原生网络库，Windows / macOS Intel / Linux musl 用户装插件极易报错。
   * 更致命的是，国内运营商普遍是多层大内网（CGNAT + 对称型 NAT），纯 UDP 打洞在跨运营商和公司网下有 20%～35% 的硬失败率，一旦连不上用户根本没法排查。
3. **为什么「队长内嵌 Hub + 可选 E2EE 盲中继（Blind Relay）」是神仙组合？**
   * 注意它和 `Raft.build` 重后端的本质区别：`Raft` 的服务器要跑 **Postgres + Redis + RisingWave** 存所有业务数据；
   * 而 **Blind Relay（盲中继）完全无状态、无数据库（代码仅约 120 行）**！所有 SQLite 数据、任务状态机、常驻公共 Agent 全都在队长本机内存和硬盘里。
   * 当异地需要穿透时，队长本机的 `RoomHub` 主动向 Relay 发起一条**出站** WebSocket 注册房间通道，队员也向 Relay 发起**出站** WebSocket。双方用邀请链接 `#fragment` 里的对称密钥（**`#` 后的内容按 HTTP 规范永远不会发给中继服务器**）做端到端 AES-256-GCM 加密。既实现了 **100% 穿透率 + 零二进制安装**，又保证了中继节点零隐私泄露风险，团队还能随时一行 `npx @dsh-multiplayer/relay` 私部署自己的中继！

---

## 三、 给 `dsh-multiplayer` 的最终推荐方案：**「统一传输插槽 + 三级自适应连通」**

我们不需要二选一赌命，只需在 L0/L1 的传输层把「网络连接建立」与「房间业务帧协议」解耦为统一的双向帧流接口（`FrameDuplex`），原生内置以下三级能力：

```mermaid
flowchart LR
    Invite["🎟️ 队长执行开房命令"] --> Mode1["<b>Level 1：智能直连（默认零配置）</b><br/>自动探测本机局域网 IP 与 Tailscale / EasyTier 虚拟网卡 IP<br/>同办公室 / 同 VPN / 已装组网工具的队友 <5ms 直连"]
    Invite --> Mode2["<b>Level 2：一键反向隧道 (--tunnel)</b><br/>支持调用本机 cloudflared 或系统内置 ssh (localhost.run)<br/>配合协议层 25s 自动心跳防掐断，满足海外极客零成本公网开房"]
    Invite --> Mode3["<b>Level 3：端到端加密盲中继 (--relay [url])</b><br/>队长与队员双双出站连接 ~120 行无状态 E2EE WS Relay<br/>100% 穿透国内宽带/企业防火墙，支持官方公共体验节点或一键自建"]
```

### 交付节奏建议（极轻、不拖慢 MVP）

1. **MVP 第一步（立即实现，纯 Node 标准库 + `ws`）**：
   * 原生打通 **Level 1（LAN + Tailscale/EasyTier 网卡自动识别直连）** + **`--public-url` 自定义入口**；
   * 同时在协议握手中**直接预留好 `E2EE 密钥派生` 与 `25 秒保活心跳`**。
2. **MVP 第二步（各仅需 ~100 行胶水代码，作为可插拔 Adapter）**：
   * 加上 **`--tunnel` 子进程适配器**（自动检测系统有 `cloudflared` 就优先用，否则可回退系统 `ssh` 隧道并解析出公网 URL 拼入邀请码）；
   * 提供极简开源包 **`@dsh-multiplayer/relay`**（约 120 行无状态 WS 盲转发器，既可部署在任意国内 1C1G 云主机，也可一键部署到 Cloudflare Workers Durable Objects），让 `--relay` 彻底兜底一切复杂异地网络！
