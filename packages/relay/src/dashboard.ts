/**
 * Self-contained, zero-dependency HTML shell for `GET /dashboard` on `openpals-relay`.
 *
 * Security invariants:
 * - Embeds ZERO telemetry numbers, IPs, room IDs, or tokens in the HTML payload.
 * - Never reads tokens from URL query strings (prevents leakage into browser history & access logs).
 * - Fetches `/stats` using `Authorization: Bearer <token>` (or unauthenticated on loopback).
 * - Fetches public npm download series directly from `https://api.npmjs.org` in the browser,
 *   keeping the relay server strictly zero-egress and zero-disk.
 */

export const DASHBOARD_CONTENT_SECURITY_POLICY =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self' https://api.npmjs.org; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"

const DASHBOARD_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="referrer" content="no-referrer" />
<title>OpenPals Relay 统计看板</title>
<style>
:root {
  --bg: #f6f7f9;
  --surface: #ffffff;
  --surface-subtle: #f1f4f8;
  --border: #e4e8ef;
  --text: #0f172a;
  --text-muted: #5b677a;
  --text-faint: #8793a6;
  --accent: #4f46e5;
  --accent-soft: rgba(79, 70, 229, 0.12);
  --teal: #0d9488;
  --teal-soft: rgba(13, 148, 136, 0.12);
  --amber: #d97706;
  --amber-soft: rgba(217, 119, 6, 0.12);
  --green: #16a34a;
  --green-soft: rgba(22, 163, 74, 0.12);
  --red: #dc2626;
  --red-soft: rgba(220, 38, 38, 0.10);
  --shadow: 0 1px 2px rgba(15, 23, 42, 0.04), 0 4px 16px rgba(15, 23, 42, 0.03);
  --radius: 14px;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0b0e14;
    --surface: #121722;
    --surface-subtle: #181f2e;
    --border: #232c3d;
    --text: #eef2f8;
    --text-muted: #98a4b8;
    --text-faint: #6c788e;
    --accent: #818cf8;
    --accent-soft: rgba(129, 140, 248, 0.16);
    --teal: #2dd4bf;
    --teal-soft: rgba(45, 212, 191, 0.15);
    --amber: #f59e0b;
    --amber-soft: rgba(245, 158, 11, 0.15);
    --green: #4ade80;
    --green-soft: rgba(74, 222, 128, 0.14);
    --red: #f87171;
    --red-soft: rgba(248, 113, 113, 0.15);
    --shadow: 0 1px 2px rgba(0, 0, 0, 0.35), 0 8px 24px rgba(0, 0, 0, 0.25);
  }
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background: var(--bg);
  color: var(--text);
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  font-size: 14px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
.tabular { font-variant-numeric: tabular-nums; }
.hidden { display: none !important; }

/* Auth Gate */
.gate-wrap {
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
}
.gate-card {
  width: 100%;
  max-width: 420px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 18px;
  padding: 28px;
  box-shadow: var(--shadow);
}
.brand-row {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 14px;
}
.brand-dot {
  width: 28px;
  height: 28px;
  border-radius: 8px;
  background: linear-gradient(135deg, #4f46e5, #0d9488);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: #fff;
  font-weight: 700;
  font-size: 13px;
  flex: none;
}
.gate-title {
  margin: 0;
  font-size: 18px;
  font-weight: 650;
  letter-spacing: -0.01em;
}
.gate-desc {
  margin: 0 0 18px;
  color: var(--text-muted);
  font-size: 13px;
}
.field-label {
  display: block;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-muted);
  margin-bottom: 6px;
}
.input {
  width: 100%;
  height: 40px;
  padding: 0 12px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: var(--surface-subtle);
  color: var(--text);
  font-size: 14px;
  outline: none;
  transition: border-color 0.15s, box-shadow 0.15s;
}
.input:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-soft);
}
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 36px;
  padding: 0 14px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text);
  font-size: 13px;
  font-weight: 550;
  cursor: pointer;
  transition: background 0.15s, border-color 0.15s, opacity 0.15s;
}
.btn:hover { background: var(--surface-subtle); }
.btn:disabled { opacity: 0.55; cursor: not-allowed; }
.btn-primary {
  background: var(--accent);
  border-color: transparent;
  color: #fff;
}
.btn-primary:hover { opacity: 0.92; background: var(--accent); }
.btn-block { width: 100%; height: 40px; margin-top: 12px; }
.gate-error {
  margin-top: 10px;
  padding: 9px 11px;
  border-radius: 10px;
  background: var(--red-soft);
  color: var(--red);
  font-size: 12.5px;
}
.gate-footnote {
  margin-top: 16px;
  font-size: 12px;
  color: var(--text-faint);
}

/* Main Dashboard */
.container {
  max-width: 1120px;
  margin: 0 auto;
  padding: 24px 20px 56px;
}
.topbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  margin-bottom: 22px;
}
.topbar-left {
  display: flex;
  align-items: center;
  gap: 12px;
}
.topbar-title {
  margin: 0;
  font-size: 19px;
  font-weight: 700;
  letter-spacing: -0.02em;
}
.topbar-sub {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 2px;
  font-size: 12px;
  color: var(--text-muted);
}
.status-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  background: var(--green-soft);
  color: var(--green);
}
.status-pill.err {
  background: var(--red-soft);
  color: var(--red);
}
.status-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: currentColor;
}
.topbar-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.select {
  height: 36px;
  padding: 0 10px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text);
  font-size: 13px;
}

/* Cards & Grids */
.kpi-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 12px;
  margin-bottom: 18px;
}
.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 16px 18px;
  box-shadow: var(--shadow);
}
.kpi-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-muted);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.kpi-value {
  margin-top: 8px;
  font-size: 28px;
  font-weight: 700;
  letter-spacing: -0.025em;
  line-height: 1.15;
}
.kpi-sub {
  margin-top: 6px;
  font-size: 12px;
  color: var(--text-muted);
}
.badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  background: var(--surface-subtle);
  color: var(--text-muted);
}
.badge-accent { background: var(--accent-soft); color: var(--accent); }
.badge-teal { background: var(--teal-soft); color: var(--teal); }
.badge-amber { background: var(--amber-soft); color: var(--amber); }
.badge-green { background: var(--green-soft); color: var(--green); }
.badge-red { background: var(--red-soft); color: var(--red); }

.section {
  margin-top: 18px;
}
.section-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 14px;
}
.section-title {
  margin: 0;
  font-size: 15px;
  font-weight: 650;
  letter-spacing: -0.01em;
}
.section-sub {
  margin: 2px 0 0;
  font-size: 12px;
  color: var(--text-muted);
}
.legend {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 14px;
  font-size: 12px;
  color: var(--text-muted);
}
.legend-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.swatch {
  width: 10px;
  height: 10px;
  border-radius: 3px;
  display: inline-block;
}
.swatch-dashed {
  width: 14px;
  height: 0;
  border-top: 2px dashed var(--amber);
  display: inline-block;
}
.chart-wrap {
  width: 100%;
  overflow-x: auto;
}
.chart-svg {
  width: 100%;
  min-width: 520px;
  height: 220px;
  display: block;
}
.chart-empty {
  padding: 36px 12px;
  text-align: center;
  color: var(--text-faint);
  font-size: 13px;
}

/* Tables */
.table-wrap {
  width: 100%;
  overflow-x: auto;
  margin-top: 14px;
}
table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}
th, td {
  padding: 9px 10px;
  text-align: right;
  border-bottom: 1px solid var(--border);
  white-space: nowrap;
}
th:first-child, td:first-child { text-align: left; }
th {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--text-muted);
  background: var(--surface-subtle);
}
th:first-child { border-top-left-radius: 8px; border-bottom-left-radius: 8px; }
th:last-child { border-top-right-radius: 8px; border-bottom-right-radius: 8px; }
tr:last-child td { border-bottom: none; }

/* Compact strip */
.strip-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(145px, 1fr));
  gap: 10px;
}
.strip-item {
  background: var(--surface-subtle);
  border-radius: 10px;
  padding: 11px 13px;
}
.strip-label { font-size: 11.5px; color: var(--text-muted); }
.strip-val { margin-top: 4px; font-size: 18px; font-weight: 650; }

/* NPM mini cards & version chips */
.npm-kpis {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
  gap: 10px;
  margin-bottom: 14px;
}
.npm-kpi {
  background: var(--surface-subtle);
  border-radius: 10px;
  padding: 12px 14px;
}
.ver-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 12px;
}
.ver-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border-radius: 9px;
  border: 1px solid var(--border);
  background: var(--surface-subtle);
  font-size: 12px;
}
.ver-chip strong { font-weight: 650; }
.ver-chip span { color: var(--text-muted); }
.note-bar {
  margin-top: 14px;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--surface-subtle);
  color: var(--text-muted);
  font-size: 12px;
}
.banner-err {
  margin-bottom: 14px;
  padding: 10px 14px;
  border-radius: 10px;
  background: var(--red-soft);
  color: var(--red);
  font-size: 13px;
}
@media (max-width: 640px) {
  .container { padding: 16px 14px 40px; }
  .kpi-value { font-size: 24px; }
  .chart-svg { min-width: 420px; height: 190px; }
}
</style>
</head>
<body>

<div id="gate" class="gate-wrap hidden">
  <div class="gate-card">
    <div class="brand-row">
      <div class="brand-dot">OP</div>
      <h1 class="gate-title">OpenPals Relay 统计看板</h1>
    </div>
    <p class="gate-desc">请输入服务器配置的 <code>RELAY_STATS_TOKEN</code> 以查看中继实时在线数与日活统计。</p>
    <form id="token-form">
      <label class="field-label" for="token-input">访问令牌（Bearer Token）</label>
      <input id="token-input" class="input" type="password" autocomplete="current-password" placeholder="粘贴 RELAY_STATS_TOKEN" required />
      <button id="token-submit" class="btn btn-primary btn-block" type="submit">解锁看板</button>
    </form>
    <div id="gate-error" class="gate-error hidden"></div>
    <div class="gate-footnote">令牌仅保存在当前浏览器的本地存储中，并通过 Authorization 请求头校验，绝不会出现在 URL 中。</div>
  </div>
</div>

<div id="app" class="container hidden">
  <header class="topbar">
    <div class="topbar-left">
      <div class="brand-dot">OP</div>
      <div>
        <h1 class="topbar-title">OpenPals Relay 统计看板</h1>
        <div class="topbar-sub">
          <span id="status-pill" class="status-pill"><span class="status-dot"></span><span id="status-text">在线</span></span>
          <span id="uptime-text" class="tabular"></span>
          <span id="updated-text" class="tabular"></span>
        </div>
      </div>
    </div>
    <div class="topbar-actions">
      <select id="refresh-select" class="select" aria-label="自动刷新间隔">
        <option value="0">自动刷新：关闭</option>
        <option value="10000">每 10 秒刷新</option>
        <option value="30000" selected>每 30 秒刷新</option>
        <option value="60000">每 60 秒刷新</option>
      </select>
      <button id="refresh-btn" class="btn" type="button">刷新</button>
      <button id="logout-btn" class="btn hidden" type="button">清除令牌</button>
    </div>
  </header>

  <div id="app-error" class="banner-err hidden"></div>

  <section class="kpi-grid" id="kpi-grid"></section>

  <section class="card section">
    <div class="section-head">
      <div>
        <h2 class="section-title">云中继每日活跃趋势（UTC）</h2>
        <p class="section-sub">基于每日随机轮换盐的 HMAC-SHA256 内存去重（仅统计认证通过的跨网中继连接）</p>
      </div>
      <div class="legend">
        <span class="legend-item"><span class="swatch" style="background:var(--accent)"></span>独立 IP（近似 DAU）</span>
        <span class="legend-item"><span class="swatch" style="background:var(--teal)"></span>活跃房间数</span>
      </div>
    </div>
    <div id="relay-chart" class="chart-wrap"></div>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>日期 (UTC)</th>
            <th>独立 IP</th>
            <th>房主 / 成员 IP</th>
            <th>活跃房间</th>
            <th>峰值 (房 / 成员)</th>
            <th>绑定 / 加入</th>
            <th>转发密文</th>
          </tr>
        </thead>
        <tbody id="relay-days-body" class="tabular"></tbody>
      </table>
    </div>
    <div class="note-bar">
      隐私与口径说明：中继保持零落盘（read-only 容器），跨 UTC 零点自动丢弃当日随机盐与哈希集合，仅保留纯数字日报；重启容器会重置内存历史。此统计仅覆盖走默认云中继 <code>wss://relay.openpals.dev</code> 的跨网房间，不含本地双 Agent Demo 与直连/Tunnel 房间。
    </div>
  </section>

  <section class="card section">
    <div class="section-head">
      <div>
        <h2 class="section-title">累计连接与安全观测</h2>
        <p class="section-sub" id="started-at-text"></p>
      </div>
      <span id="capped-badge" class="badge badge-green">去重容量正常</span>
    </div>
    <div id="totals-strip" class="strip-grid tabular"></div>
  </section>

  <section class="card section">
    <div class="section-head">
      <div>
        <h2 class="section-title">npm 下载量 &amp; 爬虫基线对照</h2>
        <p class="section-sub">浏览器直连 <code>api.npmjs.org</code>（中继零外网请求），以非依赖包 <code>openpals-relay</code> 作为镜像同步/扫描器噪音对照组</p>
      </div>
      <div class="topbar-actions">
        <div class="legend">
          <span class="legend-item"><span class="swatch" style="background:var(--accent)"></span>openpals</span>
          <span class="legend-item"><span class="swatch-dashed"></span>openpals-relay（噪音基线）</span>
        </div>
        <button id="npm-refresh-btn" class="btn" type="button">刷新 npm</button>
      </div>
    </div>
    <div id="npm-status" class="note-bar hidden"></div>
    <div id="npm-kpis" class="npm-kpis tabular"></div>
    <div id="npm-chart" class="chart-wrap"></div>
    <div id="npm-versions-wrap" class="hidden">
      <div class="section-sub" style="margin-top:14px;font-weight:600;color:var(--text);">openpals 近 7 天分版本下载（旧版本持续有下载即为镜像/扫描器特征）</div>
      <div id="npm-versions" class="ver-grid tabular"></div>
    </div>
    <div class="note-bar">
      说明：每次发布新版本会触发全球 npm 镜像与安全扫描器拉取约 150–250 次下载；而中国大陆用户若通过国内镜像源（npmmirror）安装，其个人下载不会计入 npmjs.org。因此真实活跃人数请优先以「云中继独立 IP / 活跃房间」为准。
    </div>
  </section>
</div>

<script>
(function () {
  var STORAGE_KEY = 'openpals_relay_stats_token';
  var token = '';
  try { token = window.localStorage.getItem(STORAGE_KEY) || ''; } catch (_) {}
  var refreshTimer = null;
  var npmLoaded = false;

  var $gate = document.getElementById('gate');
  var $app = document.getElementById('app');
  var $tokenForm = document.getElementById('token-form');
  var $tokenInput = document.getElementById('token-input');
  var $tokenSubmit = document.getElementById('token-submit');
  var $gateError = document.getElementById('gate-error');
  var $appError = document.getElementById('app-error');
  var $statusPill = document.getElementById('status-pill');
  var $statusText = document.getElementById('status-text');
  var $uptimeText = document.getElementById('uptime-text');
  var $updatedText = document.getElementById('updated-text');
  var $refreshSelect = document.getElementById('refresh-select');
  var $refreshBtn = document.getElementById('refresh-btn');
  var $logoutBtn = document.getElementById('logout-btn');
  var $kpiGrid = document.getElementById('kpi-grid');
  var $relayChart = document.getElementById('relay-chart');
  var $relayDaysBody = document.getElementById('relay-days-body');
  var $startedAtText = document.getElementById('started-at-text');
  var $cappedBadge = document.getElementById('capped-badge');
  var $totalsStrip = document.getElementById('totals-strip');
  var $npmRefreshBtn = document.getElementById('npm-refresh-btn');
  var $npmStatus = document.getElementById('npm-status');
  var $npmKpis = document.getElementById('npm-kpis');
  var $npmChart = document.getElementById('npm-chart');
  var $npmVersionsWrap = document.getElementById('npm-versions-wrap');
  var $npmVersions = document.getElementById('npm-versions');

  function esc(val) {
    return String(val == null ? '' : val)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function num(val) {
    var n = Number(val);
    return Number.isFinite(n) ? n : 0;
  }

  function fmtNum(val) {
    return num(val).toLocaleString('zh-CN');
  }

  function fmtBytes(bytes) {
    var b = num(bytes);
    if (b < 1024) return b + ' B';
    if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
    if (b < 1024 * 1024 * 1024) return (b / (1024 * 1024)).toFixed(2) + ' MB';
    return (b / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
  }

  function fmtDuration(seconds) {
    var s = Math.max(0, Math.floor(num(seconds)));
    var d = Math.floor(s / 86400);
    var h = Math.floor((s % 86400) / 3600);
    var m = Math.floor((s % 3600) / 60);
    if (d > 0) return d + ' 天 ' + h + ' 小时';
    if (h > 0) return h + ' 小时 ' + m + ' 分';
    return m + ' 分 ' + (s % 60) + ' 秒';
  }

  function showGate(msg) {
    stopAutoRefresh();
    $app.classList.add('hidden');
    $gate.classList.remove('hidden');
    if (msg) {
      $gateError.textContent = msg;
      $gateError.classList.remove('hidden');
    } else {
      $gateError.classList.add('hidden');
    }
    $tokenInput.focus();
  }

  function showApp() {
    $gate.classList.add('hidden');
    $app.classList.remove('hidden');
    $logoutBtn.classList.toggle('hidden', !token);
  }

  function setStatus(ok, text) {
    $statusPill.classList.toggle('err', !ok);
    $statusText.textContent = text;
  }

  function stopAutoRefresh() {
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
  }

  function startAutoRefresh() {
    stopAutoRefresh();
    var ms = num($refreshSelect.value);
    if (ms > 0) {
      refreshTimer = setInterval(function () { fetchRelayStats(false); }, ms);
    }
  }

  function buildHeaders() {
    var headers = { Accept: 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    return headers;
  }

  async function fetchRelayStats(isSubmit) {
    $refreshBtn.disabled = true;
    try {
      var res = await fetch('/stats', {
        method: 'GET',
        headers: buildHeaders(),
        cache: 'no-store'
      });
      if (res.status === 401 || res.status === 403) {
        if (isSubmit || token) {
          token = '';
          try { window.localStorage.removeItem(STORAGE_KEY); } catch (_) {}
          showGate(res.status === 401 ? '令牌无效或已失效，请重新输入 RELAY_STATS_TOKEN。' : '服务端未配置 RELAY_STATS_TOKEN，公网访问已被拒绝。');
        } else {
          showGate('');
        }
        return false;
      }
      if (!res.ok) {
        throw new Error('HTTP ' + res.status);
      }
      var data = await res.json();
      if (token) {
        try { window.localStorage.setItem(STORAGE_KEY, token); } catch (_) {}
      }
      showApp();
      $appError.classList.add('hidden');
      setStatus(true, '在线');
      renderRelay(data);
      startAutoRefresh();
      if (!npmLoaded) {
        npmLoaded = true;
        fetchNpmStats();
      }
      return true;
    } catch (err) {
      if ($app.classList.contains('hidden')) {
        showGate('请求 /stats 失败：' + (err && err.message ? err.message : '网络错误'));
      } else {
        setStatus(false, '刷新异常');
        $appError.textContent = '拉取 /stats 失败：' + (err && err.message ? err.message : '网络错误');
        $appError.classList.remove('hidden');
      }
      return false;
    } finally {
      $refreshBtn.disabled = false;
    }
  }

  function renderRelay(snap) {
    var cur = snap.current || {};
    var tot = snap.totals || {};
    var today = snap.today || {};
    var yest = snap.yesterday || null;

    $uptimeText.textContent = '运行 ' + fmtDuration(snap.uptimeSeconds);
    $updatedText.textContent = '更新于 ' + new Date().toLocaleTimeString('zh-CN', { hour12: false });

    var startedLocal = snap.startedAt ? new Date(snap.startedAt).toLocaleString('zh-CN', { hour12: false }) : '—';
    $startedAtText.textContent = '进程启动于 ' + startedLocal + '（UTC ' + (snap.startedAt || '—') + '）';

    var dauDelta = '';
    if (yest) {
      var diff = num(today.uniqueIps) - num(yest.uniqueIps);
      var cls = diff > 0 ? 'badge-green' : diff < 0 ? 'badge-amber' : '';
      var sign = diff > 0 ? '+' : '';
      dauDelta = '<span class="badge ' + cls + '">较昨日 ' + sign + diff + '</span>';
    }

    var cards = [
      {
        label: '当前在线房间',
        badge: '<span class="badge badge-green">实时</span>',
        val: fmtNum(cur.activeRooms),
        sub: '内存保留房间 ' + fmtNum(cur.reservedRooms)
      },
      {
        label: '当前在线成员',
        badge: '<span class="badge badge-teal">Peers</span>',
        val: fmtNum(cur.totalPeers),
        sub: '当前 WS 连接 ' + fmtNum(cur.totalConnections)
      },
      {
        label: '今日独立 IP',
        badge: dauDelta || '<span class="badge badge-accent">近似 DAU</span>',
        val: fmtNum(today.uniqueIps),
        sub: '房主 ' + fmtNum(today.uniqueHostIps) + ' · 成员 ' + fmtNum(today.uniquePeerIps)
      },
      {
        label: '今日活跃房间',
        badge: '<span class="badge">' + esc(today.date || 'UTC') + '</span>',
        val: fmtNum(today.uniqueRooms),
        sub: '峰值 ' + fmtNum(today.peakActiveRooms) + ' 房 / ' + fmtNum(today.peakTotalPeers) + ' 成员'
      },
      {
        label: '昨日独立 IP',
        badge: '<span class="badge">' + esc(yest ? yest.date : '暂无') + '</span>',
        val: yest ? fmtNum(yest.uniqueIps) : '—',
        sub: yest ? ('活跃房间 ' + fmtNum(yest.uniqueRooms) + ' · 绑定 ' + fmtNum(yest.hostBinds) + ' 次') : '跨首个 UTC 零点后生成'
      },
      {
        label: '累计密文转发',
        badge: '<span class="badge">E2EE</span>',
        val: fmtBytes(tot.binaryBytesRelayed),
        sub: fmtNum(tot.binaryFramesRelayed) + ' 帧 · 成员加入 ' + fmtNum(tot.clientJoins) + ' 次'
      }
    ];

    $kpiGrid.innerHTML = cards.map(function (c) {
      return '<div class="card">' +
        '<div class="kpi-label"><span>' + esc(c.label) + '</span>' + c.badge + '</div>' +
        '<div class="kpi-value tabular">' + esc(c.val) + '</div>' +
        '<div class="kpi-sub tabular">' + esc(c.sub) + '</div>' +
        '</div>';
    }).join('');

    // Build chronological daily series (oldest -> newest) for chart, newest -> oldest for table
    var recent = Array.isArray(snap.recentDays) ? snap.recentDays : [];
    var allDesc = [today].concat(recent.filter(function (d) { return d && d.date !== today.date; }));
    var allAsc = allDesc.slice().reverse();

    renderRelayChart(allAsc);

    $relayDaysBody.innerHTML = allDesc.map(function (d, idx) {
      var tag = idx === 0 ? ' <span class="badge badge-accent">今日</span>' : '';
      return '<tr>' +
        '<td>' + esc(d.date || '—') + tag + '</td>' +
        '<td><strong>' + fmtNum(d.uniqueIps) + '</strong></td>' +
        '<td>' + fmtNum(d.uniqueHostIps) + ' / ' + fmtNum(d.uniquePeerIps) + '</td>' +
        '<td>' + fmtNum(d.uniqueRooms) + '</td>' +
        '<td>' + fmtNum(d.peakActiveRooms) + ' / ' + fmtNum(d.peakTotalPeers) + '</td>' +
        '<td>' + fmtNum(d.hostBinds) + ' / ' + fmtNum(d.clientJoins) + '</td>' +
        '<td>' + esc(fmtBytes(d.binaryBytesRelayed)) + '</td>' +
        '</tr>';
    }).join('');

    if (today.capped) {
      $cappedBadge.className = 'badge badge-red';
      $cappedBadge.textContent = '当日去重集合已触及上限';
    } else {
      $cappedBadge.className = 'badge badge-green';
      $cappedBadge.textContent = '去重容量正常';
    }

    var stripItems = [
      { label: 'WS 升级总数', val: fmtNum(tot.wsUpgrades) },
      { label: '房主绑定 (hostBinds)', val: fmtNum(tot.hostBinds) },
      { label: '成员加入 (clientJoins)', val: fmtNum(tot.clientJoins) },
      { label: '认证失败 (authFailures)', val: fmtNum(tot.authFailures) },
      { label: '限流拦截 (rateLimited)', val: fmtNum(tot.rateLimited) },
      { label: '今日密文流量', val: fmtBytes(today.binaryBytesRelayed) }
    ];
    $totalsStrip.innerHTML = stripItems.map(function (item) {
      return '<div class="strip-item"><div class="strip-label">' + esc(item.label) + '</div><div class="strip-val">' + esc(item.val) + '</div></div>';
    }).join('');
  }

  function renderRelayChart(daysAsc) {
    if (!daysAsc.length) {
      $relayChart.innerHTML = '<div class="chart-empty">暂无日活记录</div>';
      return;
    }
    var W = 760, H = 220, padL = 38, padR = 16, padT = 18, padB = 30;
    var plotW = W - padL - padR;
    var plotH = H - padT - padB;
    var maxVal = 1;
    daysAsc.forEach(function (d) {
      maxVal = Math.max(maxVal, num(d.uniqueIps), num(d.uniqueRooms));
    });
    var yMax = Math.max(4, Math.ceil(maxVal * 1.25));

    var parts = ['<svg class="chart-svg" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="云中继日活趋势图">'];
    // Grid lines
    var ticks = 4;
    for (var t = 0; t <= ticks; t++) {
      var val = Math.round((yMax * t) / ticks);
      var y = padT + plotH - (plotH * t) / ticks;
      parts.push('<line x1="' + padL + '" y1="' + y.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + y.toFixed(1) + '" stroke="var(--border)" stroke-dasharray="' + (t === 0 ? '' : '3 3') + '" />');
      parts.push('<text x="' + (padL - 8) + '" y="' + (y + 4).toFixed(1) + '" text-anchor="end" font-size="11" fill="var(--text-faint)">' + val + '</text>');
    }

    var n = daysAsc.length;
    var slotW = plotW / Math.max(n, 1);
    var groupW = Math.min(48, slotW * 0.68);
    var barW = Math.max(4, (groupW - 4) / 2);
    var labelStep = n > 14 ? Math.ceil(n / 10) : 1;

    daysAsc.forEach(function (d, i) {
      var cx = padL + slotW * (i + 0.5);
      var ips = num(d.uniqueIps);
      var rooms = num(d.uniqueRooms);
      var hIp = (ips / yMax) * plotH;
      var hRoom = (rooms / yMax) * plotH;
      var xIp = cx - barW - 2;
      var xRoom = cx + 2;
      var yIp = padT + plotH - hIp;
      var yRoom = padT + plotH - hRoom;
      var tip = esc(d.date) + ' · 独立 IP: ' + ips + '（房主 ' + num(d.uniqueHostIps) + ' / 成员 ' + num(d.uniquePeerIps) + '）· 活跃房间: ' + rooms;

      parts.push('<rect x="' + xIp.toFixed(1) + '" y="' + yIp.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + Math.max(2, hIp).toFixed(1) + '" rx="3" fill="var(--accent)"><title>' + tip + '</title></rect>');
      parts.push('<rect x="' + xRoom.toFixed(1) + '" y="' + yRoom.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + Math.max(2, hRoom).toFixed(1) + '" rx="3" fill="var(--teal)"><title>' + tip + '</title></rect>');

      if (n <= 12) {
        parts.push('<text x="' + (xIp + barW / 2).toFixed(1) + '" y="' + (yIp - 5).toFixed(1) + '" text-anchor="middle" font-size="10.5" font-weight="600" fill="var(--text-muted)">' + ips + '</text>');
        parts.push('<text x="' + (xRoom + barW / 2).toFixed(1) + '" y="' + (yRoom - 5).toFixed(1) + '" text-anchor="middle" font-size="10.5" fill="var(--text-faint)">' + rooms + '</text>');
      }

      if (i % labelStep === 0 || i === n - 1) {
        var shortDate = String(d.date || '').slice(5);
        parts.push('<text x="' + cx.toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle" font-size="11" fill="var(--text-faint)">' + esc(shortDate) + '</text>');
      }
    });

    parts.push('</svg>');
    $relayChart.innerHTML = parts.join('');
  }

  async function fetchNpmStats() {
    $npmRefreshBtn.disabled = true;
    $npmStatus.classList.remove('hidden');
    $npmStatus.textContent = '正在从 api.npmjs.org 拉取近 30 天下载数据…';
    try {
      var urls = [
        'https://api.npmjs.org/downloads/range/last-month/openpals',
        'https://api.npmjs.org/downloads/range/last-month/openpals-host',
        'https://api.npmjs.org/downloads/range/last-month/openpals-relay',
        'https://api.npmjs.org/versions/openpals/last-week'
      ];
      var results = await Promise.all(urls.map(function (u) {
        return fetch(u).then(function (r) {
          if (!r.ok) throw new Error('npm API HTTP ' + r.status);
          return r.json();
        });
      }));
      $npmStatus.classList.add('hidden');
      renderNpm(results[0], results[1], results[2], results[3]);
    } catch (err) {
      $npmStatus.classList.remove('hidden');
      $npmStatus.textContent = '拉取 npm 下载统计失败（不影响云中继统计）：' + (err && err.message ? err.message : '网络不可达');
    } finally {
      $npmRefreshBtn.disabled = false;
    }
  }

  function sumLast(arr, count) {
    var slice = arr.slice(Math.max(0, arr.length - count));
    return slice.reduce(function (acc, item) { return acc + num(item && item.downloads); }, 0);
  }

  function renderNpm(pkgMain, pkgHost, pkgRelay, versionsData) {
    var mainArr = Array.isArray(pkgMain && pkgMain.downloads) ? pkgMain.downloads : [];
    var hostArr = Array.isArray(pkgHost && pkgHost.downloads) ? pkgHost.downloads : [];
    var relayArr = Array.isArray(pkgRelay && pkgRelay.downloads) ? pkgRelay.downloads : [];

    var main7 = sumLast(mainArr, 7);
    var main30 = sumLast(mainArr, mainArr.length);
    var host7 = sumLast(hostArr, 7);
    var relay7 = sumLast(relayArr, 7);
    var relay30 = sumLast(relayArr, relayArr.length);
    var diff7 = main7 - relay7;

    $npmKpis.innerHTML = [
      {
        label: 'openpals 近 7 天下载',
        val: fmtNum(main7),
        sub: '近 30 天累计 ' + fmtNum(main30) + '（含镜像与扫描器）'
      },
      {
        label: 'openpals-relay 对照组（7 天）',
        val: fmtNum(relay7),
        sub: '近 30 天累计 ' + fmtNum(relay30) + '（非依赖包，爬虫基线）'
      },
      {
        label: '扣除基线净差值（7 天）',
        val: (diff7 >= 0 ? '+' : '') + fmtNum(diff7),
        sub: '必需依赖 openpals-host 近 7 天：' + fmtNum(host7)
      }
    ].map(function (c) {
      return '<div class="npm-kpi"><div class="strip-label">' + esc(c.label) + '</div><div class="strip-val">' + esc(c.val) + '</div><div class="kpi-sub">' + esc(c.sub) + '</div></div>';
    }).join('');

    // Trim leading all-zero days (keep 1 context zero day before first non-zero if possible)
    var relayByDay = {};
    relayArr.forEach(function (d) { if (d && d.day) relayByDay[d.day] = num(d.downloads); });
    var firstIdx = 0;
    for (var i = 0; i < mainArr.length; i++) {
      var day = mainArr[i].day;
      if (num(mainArr[i].downloads) > 0 || num(relayByDay[day]) > 0) {
        firstIdx = Math.max(0, i - 1);
        break;
      }
    }
    var trimmed = mainArr.slice(firstIdx).map(function (d) {
      return {
        day: d.day,
        main: num(d.downloads),
        relay: num(relayByDay[d.day])
      };
    });

    renderNpmChart(trimmed);

    var verMap = (versionsData && versionsData.downloads) || {};
    var verEntries = Object.keys(verMap).map(function (k) {
      return { version: k, count: num(verMap[k]) };
    }).sort(function (a, b) {
      return b.version.localeCompare(a.version, undefined, { numeric: true });
    });

    if (verEntries.length) {
      $npmVersionsWrap.classList.remove('hidden');
      $npmVersions.innerHTML = verEntries.map(function (v) {
        return '<div class="ver-chip"><strong>' + esc(v.version) + '</strong><span>' + fmtNum(v.count) + '</span></div>';
      }).join('');
    } else {
      $npmVersionsWrap.classList.add('hidden');
    }
  }

  function renderNpmChart(series) {
    if (!series.length) {
      $npmChart.innerHTML = '<div class="chart-empty">暂无 npm 下载数据</div>';
      return;
    }
    var W = 760, H = 220, padL = 46, padR = 18, padT = 18, padB = 30;
    var plotW = W - padL - padR;
    var plotH = H - padT - padB;
    var maxVal = 10;
    series.forEach(function (d) {
      maxVal = Math.max(maxVal, d.main, d.relay);
    });
    var yMax = Math.ceil(maxVal * 1.15);

    var parts = [
      '<svg class="chart-svg" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="npm 下载量对比图">',
      '<defs><linearGradient id="npmArea" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="var(--accent)" stop-opacity="0.24"/><stop offset="100%" stop-color="var(--accent)" stop-opacity="0.01"/></linearGradient></defs>'
    ];

    var ticks = 4;
    for (var t = 0; t <= ticks; t++) {
      var val = Math.round((yMax * t) / ticks);
      var y = padT + plotH - (plotH * t) / ticks;
      parts.push('<line x1="' + padL + '" y1="' + y.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + y.toFixed(1) + '" stroke="var(--border)" stroke-dasharray="' + (t === 0 ? '' : '3 3') + '" />');
      parts.push('<text x="' + (padL - 8) + '" y="' + (y + 4).toFixed(1) + '" text-anchor="end" font-size="11" fill="var(--text-faint)">' + val + '</text>');
    }

    var n = series.length;
    var stepX = n > 1 ? plotW / (n - 1) : 0;
    var mainPts = [];
    var relayPts = [];
    series.forEach(function (d, i) {
      var x = n > 1 ? padL + stepX * i : padL + plotW / 2;
      var yM = padT + plotH - (d.main / yMax) * plotH;
      var yR = padT + plotH - (d.relay / yMax) * plotH;
      mainPts.push({ x: x, y: yM, d: d });
      relayPts.push({ x: x, y: yR, d: d });
    });

    if (mainPts.length > 1) {
      var lineMain = mainPts.map(function (p, i) { return (i === 0 ? 'M' : 'L') + p.x.toFixed(1) + ' ' + p.y.toFixed(1); }).join(' ');
      var areaMain = lineMain + ' L' + mainPts[mainPts.length - 1].x.toFixed(1) + ' ' + (padT + plotH) + ' L' + mainPts[0].x.toFixed(1) + ' ' + (padT + plotH) + ' Z';
      var lineRelay = relayPts.map(function (p, i) { return (i === 0 ? 'M' : 'L') + p.x.toFixed(1) + ' ' + p.y.toFixed(1); }).join(' ');
      parts.push('<path d="' + areaMain + '" fill="url(#npmArea)" />');
      parts.push('<path d="' + lineMain + '" fill="none" stroke="var(--accent)" stroke-width="2.2" stroke-linejoin="round" />');
      parts.push('<path d="' + lineRelay + '" fill="none" stroke="var(--amber)" stroke-width="2" stroke-dasharray="5 4" stroke-linejoin="round" />');
    }

    var labelStep = n > 12 ? Math.ceil(n / 9) : 1;
    mainPts.forEach(function (p, i) {
      var tip = esc(p.d.day) + ' · openpals: ' + p.d.main + ' · openpals-relay 基线: ' + p.d.relay + ' · 差值: ' + (p.d.main - p.d.relay);
      parts.push('<circle cx="' + p.x.toFixed(1) + '" cy="' + p.y.toFixed(1) + '" r="3.5" fill="var(--accent)"><title>' + tip + '</title></circle>');
      parts.push('<circle cx="' + relayPts[i].x.toFixed(1) + '" cy="' + relayPts[i].y.toFixed(1) + '" r="3" fill="var(--amber)"><title>' + tip + '</title></circle>');
      if (i % labelStep === 0 || i === n - 1) {
        parts.push('<text x="' + p.x.toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle" font-size="11" fill="var(--text-faint)">' + esc(String(p.d.day || '').slice(5)) + '</text>');
      }
    });

    parts.push('</svg>');
    $npmChart.innerHTML = parts.join('');
  }

  $tokenForm.addEventListener('submit', async function (e) {
    e.preventDefault();
    var val = ($tokenInput.value || '').trim();
    if (!val) return;
    $tokenSubmit.disabled = true;
    $gateError.classList.add('hidden');
    token = val;
    var ok = await fetchRelayStats(true);
    $tokenSubmit.disabled = false;
    if (ok) $tokenInput.value = '';
  });

  $refreshBtn.addEventListener('click', function () { fetchRelayStats(false); });
  $npmRefreshBtn.addEventListener('click', function () { fetchNpmStats(); });
  $refreshSelect.addEventListener('change', function () { startAutoRefresh(); });
  $logoutBtn.addEventListener('click', function () {
    token = '';
    try { window.localStorage.removeItem(STORAGE_KEY); } catch (_) {}
    showGate('');
  });

  // Auto-try on load: works directly on loopback (127.0.0.1:8788) or when token is already stored.
  fetchRelayStats(false);
})();
</script>
</body>
</html>
`

export function renderRelayDashboardHtml(): string {
  return DASHBOARD_HTML
}
