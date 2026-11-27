import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

/**
 * Real Electron 44 (`44.11.6`, Node `v24.22.3`) Desktop verification for P0 V3 & V4:
 * - Boots real `dsh --profile mp-dev` Host on `127.0.0.1:<OS-port>`
 * - Serves `dsh-app://app/` inside a hidden Electron `BrowserWindow` with `window.__DSH_TRANSPORT__.streamBaseUrl`
 *   and `webRequest.onBeforeSendHeaders` attaching Host credentials to `ws://127.0.0.1/*` (exact `apps/desktop` pattern)
 * - Verifies standalone `@dsh-multiplayer/client-ui` loads under `dsh-app://app/` and exchanges ping/pong over `/multiplayer/ws`
 * - Verifies `node:sqlite` L1 schema + Chinese trigram FTS5 + single-file `hub-worker.js` inside Electron's Node runtime.
 */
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

const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-mp-electron-p0-'))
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
    await runDshSync(['--profile', 'mp-dev', '--from-default-profile', 'web', '--dump-config'])
    await runDshSync(['plugin', '--profile', 'mp-dev', 'add', join(rootDir, 'packages/bundle')])

    hostProc = spawn(dshBin, ['--profile', 'mp-dev', '--no-open', '--port', '0', '--host', '127.0.0.1'], {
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
      const t = setTimeout(() => rej(new Error(`Timeout waiting for host:\n${logs}`)), 25000)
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
    })

    // Exchange `?token=...` once to obtain the owner auth cookie (mirrors Desktop's private auth cookie)
    const tokenRes = await fetch(entryUrl, { redirect: 'manual' })
    const setCookies = tokenRes.headers.getSetCookie?.() ?? []
    const authCookie = setCookies.map(c => c.split(';')[0]).join('; ')
    const hostOrigin = new URL(entryUrl).origin

    const { mkdirSync } = await import('node:fs')
    mkdirSync(electronAppDir, { recursive: true })
    writeFileSync(join(electronAppDir, 'package.json'), JSON.stringify({ name: 'p0-electron-probe', main: 'main.mjs', type: 'module' }))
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
    const sql = verifyHubSchema(join(${JSON.stringify(tempRoot)}, 'desktop-v4.sqlite'));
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

    // 3. Attach authCookie & origin on ws://127.0.0.1/* upgrades (same as apps/desktop/src/main.ts:852)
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

    const win = new BrowserWindow({
      show: false,
      width: 1200,
      height: 800,
      webPreferences: {
        preload: join(${JSON.stringify(electronAppDir)}, 'preload.cjs'),
        contextIsolation: false,
        sandbox: false,
      },
    });

    await win.loadURL('dsh-app://app/');

    // Wait for sidebar badge ('multiplayer-unread-badge') rendered by @dsh-multiplayer/client-ui, click '团队房间'/'Rooms', and read RTT!
    const uiCheck = await win.webContents.executeJavaScript(\`new Promise((resolve, reject) => {
      const deadline = Date.now() + 20000;
      const tick = () => {
        const continueBtn = [...document.querySelectorAll('button')].find(b => /^(继续|Continue)$/.test((b.textContent || '').trim()));
        if (continueBtn) continueBtn.click();
        const badge = document.querySelector('[data-testid="multiplayer-unread-badge"]');
        if (badge) {
          const row = badge.closest('button');
          if (row) row.click();
        }
        const rtt = document.querySelector('[data-testid="multiplayer-p0-rtt"]')?.textContent ?? '';
        const sqlite = document.querySelector('[data-testid="multiplayer-p0-sqlite"]')?.textContent ?? '';
        const wPort = Number(document.querySelector('[data-testid="multiplayer-p0-worker"]')?.textContent ?? '0');
        if (rtt.includes('ms (#') && sqlite === 'OK' && wPort > 0) {
          resolve({ origin: location.origin, rtt, sqlite, wPort });
          return;
        }
        if (Date.now() > deadline) {
          reject(new Error('Electron UI timeout: body=' + document.body.innerText.slice(0, 300)));
          return;
        }
        setTimeout(tick, 200);
      };
      tick();
    })\`);

    console.log('P0_ELECTRON_V3_V4_RESULT=' + JSON.stringify({
      electronVersion: process.versions.electron,
      nodeVersion: process.version,
      sql,
      workerPort: workerMsg.port,
      uiCheck,
    }, null, 2));
    app.exit(0);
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
  console.error(err)
  process.exit(1)
})
