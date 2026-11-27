#!/usr/bin/env node
/**
 * Real Electron 44 (`44.11.6`, Node `v24.22.3`) Desktop verification for P1 MVP:
 * - Boots real `dsh --profile mp-p1-desktop` Host on `127.0.0.1:<OS-port>`
 * - Serves `dsh-app://app/` inside a hidden Electron `BrowserWindow` with `window.__DSH_TRANSPORT__.streamBaseUrl`
 *   and `webRequest.onBeforeSendHeaders` attaching Host credentials to `ws://127.0.0.1/*` (exact `apps/desktop` pattern)
 * - Verifies `node:sqlite` L1 schema + Chinese trigram FTS5 + single-file `hub-worker.js` inside Electron's Node runtime
 * - Verifies full P1 `@dsh-multiplayer/client-ui` `RoomWorkspacePage` inside `dsh-app://app/`:
 *   EmptyState -> HostRoomDialog -> Invite URI -> `#general` message post -> TaskBoard create & claim, with zero errors.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const rootDir = resolve(import.meta.dirname, '..')
const dshModulesDir = process.env.DSH_MODULES_DIR ?? join(rootDir, '.tools/dsh/node_modules')
const electronBin = process.env.ELECTRON_BIN
  ?? join(rootDir, '.tools/electron/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron')
const dshBin = process.env.DSH_BIN ?? join(dshModulesDir, '.bin/dsh')
const nodeBinDir = process.env.NODE_BIN_DIR ?? join(rootDir, '.tools/node/bin')
const pathPrefix = existsSync(nodeBinDir) ? `${nodeBinDir}:` : ''

if (!existsSync(dshBin) || !existsSync(electronBin)) {
  console.error('Missing DSH or Electron binary. Run `./scripts/setup-dev-tools.sh --with-electron` first.')
  process.exit(1)
}

const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-mp-electron-p1-'))
const dshHome = join(tempRoot, 'dsh-home')
const electronAppDir = join(tempRoot, 'electron-runner')

function runDshSync(args) {
  return new Promise((res, rej) => {
    const c = spawn(dshBin, args, {
      cwd: rootDir,
      env: { ...process.env, PATH: `${pathPrefix}${process.env.PATH ?? ''}`, DSH_HOME: dshHome, all_proxy: '', ALL_PROXY: '' },
    })
    let out = ''
    c.stdout.on('data', d => (out += d))
    c.stderr.on('data', d => (out += d))
    c.on('exit', code => (code === 0 ? res(out) : rej(new Error(out))))
  })
}

async function main() {
  let hostProc
  try {
    await runDshSync(['--profile', 'mp-p1-desktop', '--from-default-profile', 'web', '--dump-config'])
    await runDshSync(['plugin', '--profile', 'mp-p1-desktop', 'add', join(rootDir, 'packages/bundle')])

    hostProc = spawn(dshBin, ['--profile', 'mp-p1-desktop', '--no-open', '--port', '0', '--host', '127.0.0.1'], {
      cwd: rootDir,
      env: {
        ...process.env,
        PATH: `${pathPrefix}${process.env.PATH ?? ''}`,
        DSH_HOME: dshHome,
        all_proxy: '',
        ALL_PROXY: '',
      },
    })

    let logs = ''
    const entryUrl = await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error(`Timeout waiting for host:\n${logs}`)), 25_000)
      const onChunk = (d) => {
        logs += d.toString()
        const m = /http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+/.exec(logs)
        if (m) {
          clearTimeout(t)
          res(m[0])
        }
      }
      hostProc.stdout.on('data', onChunk)
      hostProc.stderr.on('data', onChunk)
      hostProc.once('exit', code => rej(new Error(`dsh exited early (${code}):\n${logs}`)))
    })

    // Exchange `?token=...` once to obtain the owner auth cookie (mirrors Desktop's private auth cookie)
    const tokenRes = await fetch(entryUrl, { redirect: 'manual' })
    const setCookies = tokenRes.headers.getSetCookie?.() ?? []
    const authCookie = setCookies.map(c => c.split(';')[0]).join('; ')
    const hostOrigin = new URL(entryUrl).origin

    mkdirSync(electronAppDir, { recursive: true })
    writeFileSync(
      join(electronAppDir, 'package.json'),
      JSON.stringify({ name: 'p1-electron-probe', main: 'main.mjs', type: 'module' }),
    )
    writeFileSync(
      join(electronAppDir, 'preload.cjs'),
      `window.__DSH_TRANSPORT__ = { streamBaseUrl: ${JSON.stringify(hostOrigin)} };\n`,
    )
    writeFileSync(
      join(electronAppDir, 'main.mjs'),
      `import { app, BrowserWindow, protocol, session } from 'electron';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

const hostOrigin = ${JSON.stringify(hostOrigin)};
const authCookie = ${JSON.stringify(authCookie)};
const rootDir = ${JSON.stringify(rootDir)};

protocol.registerSchemesAsPrivileged([
  { scheme: 'dsh-app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } }
]);

app.whenReady().then(async () => {
  try {
    // 1. Verify node:sqlite + single-file hub-worker inside Electron main process
    const { verifyHubSchema } = await import(pathToFileURL(join(rootDir, 'packages/host/lib/index.js')).href);
    const sql = verifyHubSchema(join(${JSON.stringify(tempRoot)}, 'desktop-p1.sqlite'));
    const worker = new Worker(pathToFileURL(join(rootDir, 'packages/host/lib/hub-worker.js')));
    const workerMsg = await new Promise((res, rej) => { worker.once('message', res); worker.once('error', rej); });
    worker.postMessage({ t: 'shutdown' });

    // 2. Forward dsh-app://app/* HTTP requests to Host with authCookie (same as apps/desktop)
    protocol.handle('dsh-app', async (request) => {
      const u = new URL(request.url);
      const target = new URL(u.pathname + u.search, hostOrigin);
      const headers = new Headers(request.headers);
      headers.set('cookie', authCookie);
      headers.set('origin', hostOrigin);
      headers.set('host', target.host);
      const body = request.method === 'GET' || request.method === 'HEAD' ? undefined : await request.arrayBuffer();
      const resp = await fetch(target, { method: request.method, headers, body, redirect: 'manual' });
      const outHeaders = new Headers(resp.headers);
      outHeaders.delete('transfer-encoding');
      outHeaders.delete('connection');
      outHeaders.delete('keep-alive');
      return new Response(resp.body, { status: resp.status, headers: outHeaders });
    });

    // 3. Attach authCookie & origin on ws://127.0.0.1/* upgrades (same as apps/desktop/src/main.ts)
    session.defaultSession.webRequest.onBeforeSendHeaders({ urls: ['ws://127.0.0.1/*'] }, (details, cb) => {
      const target = new URL(hostOrigin);
      cb({
        requestHeaders: {
          ...details.requestHeaders,
          Origin: target.origin,
          Cookie: authCookie,
          'Sec-Fetch-Site': 'same-origin',
        },
      });
    });

    const rendererErrors = [];
    const win = new BrowserWindow({
      show: false,
      width: 1440,
      height: 900,
      webPreferences: {
        preload: join(${JSON.stringify(electronAppDir)}, 'preload.cjs'),
        contextIsolation: false,
        sandbox: false,
      },
    });
    win.webContents.on('render-process-gone', (_e, details) => {
      rendererErrors.push('render-process-gone:' + details.reason);
    });
    win.webContents.on('console-message', (ev) => {
      if (ev.level === 'error' || Number(ev.level) >= 3) rendererErrors.push(ev.message);
    });

    await win.loadURL('dsh-app://app/');

    // Drive full P1 RoomWorkspacePage inside dsh-app://app/:
    const uiCheck = await win.webContents.executeJavaScript(\`(async () => {
      const sleep = (ms) => new Promise(r => setTimeout(r, ms));
      const setNativeInput = (el, val) => {
        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        setter.call(el, val);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      };
      const waitFor = async (fn, label, timeoutMs = 15000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const val = fn();
          if (val) return val;
          await sleep(100);
        }
        throw new Error('Timed out waiting for ' + label + ' | body=' + document.body.innerText.slice(0, 400));
      };
      const dismissForeignModals = async () => {
        for (let i = 0; i < 6; i++) {
          let closed = false;
          for (const d of document.querySelectorAll('[role="dialog"]')) {
            if (d.querySelector('[data-testid]')) continue;
            const closeBtn = d.querySelector('button[aria-label]');
            if (closeBtn instanceof HTMLElement) { closeBtn.click(); closed = true; break; }
          }
          if (!closed) break;
          await sleep(150);
        }
      };

      await waitFor(() => document.querySelector('[data-testid="multiplayer-sidebar-icon"]'), 'sidebar-icon');
      await sleep(300);
      await dismissForeignModals();
      document.querySelector('[data-testid="multiplayer-sidebar-icon"]').closest('button').click();

      await waitFor(() => document.querySelector('[data-testid="empty-host-btn"]'), 'empty-host-btn');
      await dismissForeignModals();
      document.querySelector('[data-testid="empty-host-btn"]').click();

      const nameInput = await waitFor(() => document.querySelector('[data-testid="host-room-name-input"]'), 'host-room-name-input');
      setNativeInput(nameInput, 'Desktop-P1-Room');
      await sleep(80);
      document.querySelector('[data-testid="host-dialog-confirm"]').click();

      const inviteEl = await waitFor(() => document.querySelector('[data-testid="invite-uri-display"]'), 'invite-uri-display');
      const inviteSample = (inviteEl.textContent || '').split('#')[0] + '#[REDACTED]';
      // Close invite modal via close button
      inviteEl.closest('[role="dialog"]').querySelector('button[aria-label]')?.click();

      const headerName = await waitFor(() => document.querySelector('[data-testid="room-header-name"]'), 'room-header-name');

      // Send a message in #general
      const composer = await waitFor(() => document.querySelector('[data-testid="channel-composer-input"]'), 'composer');
      setNativeInput(composer, 'Hello from Electron 44 Desktop!');
      await sleep(80);
      document.querySelector('[data-testid="channel-send-btn"]').click();
      await waitFor(() => (document.querySelector('[data-testid="channel-message-list"]')?.textContent || '').includes('Hello from Electron 44 Desktop!'), 'desktop-message');

      // Open TaskBoard -> create & claim task-1
      document.querySelector('[data-testid="toggle-tasks-btn"]').click();
      await waitFor(() => document.querySelector('[data-testid="task-new-toggle-btn"]'), 'task-new-toggle-btn');
      document.querySelector('[data-testid="task-new-toggle-btn"]').click();
      const subj = await waitFor(() => document.querySelector('[data-testid="task-subject-input"]'), 'task-subject-input');
      setNativeInput(subj, 'Electron Desktop Task');
      await sleep(80);
      document.querySelector('[data-testid="task-create-confirm-btn"]').click();
      const claimBtn = await waitFor(() => document.querySelector('[data-testid="task-claim-btn-task-1"]'), 'task-claim-btn-task-1');
      claimBtn.click();
      await waitFor(() => document.querySelector('[data-testid="task-complete-btn-task-1"]'), 'task-complete-btn-task-1');

      return {
        origin: location.origin,
        roomName: headerName.textContent,
        inviteSample,
        taskClaimed: true,
      };
    })()\`);

    const payload = {
      ok: sql.ok && workerMsg.port > 0 && uiCheck.roomName === 'Desktop-P1-Room' && uiCheck.taskClaimed && rendererErrors.length === 0,
      electronVersion: process.versions.electron,
      nodeVersion: process.version,
      sql,
      workerPort: workerMsg.port,
      uiCheck,
      rendererErrors,
    };
    console.log('P1_ELECTRON_RESULT=' + JSON.stringify(payload, null, 2));
    app.exit(payload.ok ? 0 : 1);
  } catch (err) {
    console.error(err);
    app.exit(1);
  }
});
`,
    )

    const electronOut = await new Promise((res, rej) => {
      const child = spawn(electronBin, [electronAppDir], {
        cwd: rootDir,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '', all_proxy: '', ALL_PROXY: '' },
      })
      let out = ''
      child.stdout.on('data', d => (out += d))
      child.stderr.on('data', d => (out += d))
      child.on('exit', code => (code === 0 ? res(out) : rej(new Error(`Electron exited ${code}:\n${out}`))))
    })
    console.log(electronOut.trim())
  } finally {
    if (hostProc) {
      hostProc.kill('SIGTERM')
      await new Promise(r => setTimeout(r, 300))
      hostProc.kill('SIGKILL')
    }
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error('[verify-p1-electron] FAILED:', err)
  process.exit(1)
})
