#!/usr/bin/env node
/**
 * Live P0 E2E verifier against the real `@deepseek-ai/dsh@0.2.3-alpha.2` Web Host + Headless Chrome:
 * - V1: Standalone `client-ui` bundle loads, renders sidebar entry + unread badge + main page, switches zh/en
 * - V2: Browser `ctx.connection.openWebSocket('/multiplayer/ws')` exchanges ping/pong; unauthenticated WS rejected
 * - V4 (Web Host): `node:sqlite` L1 schema + FTS5 trigram + single-file `hub-worker.js` active inside real `dsh` process
 * - V5 & V9 (UI): Bound `[Room] @test-agent` appears in sidebar session list; `room-message` (`relay`) and
 *   `room-notice` (`notice`) render cleanly inside DSH's real `ui-conversation` transcript view.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import WebSocket from 'ws'

const rootDir = resolve(import.meta.dirname, '..')
const dshModulesDir = process.env.DSH_MODULES_DIR ?? join(rootDir, '.tools/dsh/node_modules')
if (!existsSync(dshModulesDir)) {
  console.error(`Missing DSH runtime modules at ${dshModulesDir}. Run ./scripts/setup-dev-tools.sh first.`)
  process.exit(1)
}
const requireFromTools = createRequire(join(dshModulesDir, '@deepseek-ai/dsh/package.json'))
const { chromium } = requireFromTools('playwright-core')

const dshBin = process.env.DSH_BIN ?? join(dshModulesDir, '.bin/dsh')
const nodeBinDir = process.env.NODE_BIN_DIR ?? join(rootDir, '.tools/node/bin')
const pathPrefix = existsSync(nodeBinDir) ? `${nodeBinDir}:` : ''
const chromePath = process.env.CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-mp-p0-e2e-'))
const dshHome = join(tempRoot, 'dsh-home')
const testWorkspace = join(tempRoot, 'demo-repo')

function runSyncStep(args, extraEnv = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(dshBin, args, {
      cwd: rootDir,
      env: {
        ...process.env,
        PATH: `${pathPrefix}${process.env.PATH ?? ''}`,
        DSH_HOME: dshHome,
        all_proxy: '',
        ALL_PROXY: '',
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.on('data', d => (out += d.toString()))
    child.stderr.on('data', d => (out += d.toString()))
    child.on('exit', (code) => {
      if (code === 0) resolvePromise(out)
      else rejectPromise(new Error(`dsh ${args.join(' ')} exited ${code}:\n${out}`))
    })
  })
}

async function main() {
  const results = {}
  let serverProc
  let browser

  try {
    const { mkdirSync, writeFileSync } = await import('node:fs')
    mkdirSync(testWorkspace, { recursive: true })
    writeFileSync(join(testWorkspace, 'README.md'), '# Demo Workspace\n')

    // 1. Seed `mp-dev` from `web` template and link `./packages/bundle`
    await runSyncStep(['--profile', 'mp-dev', '--from-default-profile', 'web', '--dump-config'])
    await runSyncStep(['plugin', '--profile', 'mp-dev', 'add', join(rootDir, 'packages/bundle')])
    const dumped = await runSyncStep(['--profile', 'mp-dev', '--dump-config'])
    results.dumpConfigHasRows = dumped.includes('id: multiplayer-host') && dumped.includes('id: multiplayer-ui')

    // 2. Start live `dsh --profile mp-dev --no-open --port 0`
    serverProc = spawn(dshBin, ['--profile', 'mp-dev', '--no-open', '--port', '0', '--host', '127.0.0.1'], {
      cwd: rootDir,
      env: {
        ...process.env,
        PATH: `${pathPrefix}${process.env.PATH ?? ''}`,
        DSH_HOME: dshHome,
        DSH_ROOM_HOST: 'p0-room',
        all_proxy: '',
        ALL_PROXY: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let serverLogs = ''
    const entryUrl = await new Promise((resolveUrl, rejectUrl) => {
      const timeout = setTimeout(() => rejectUrl(new Error(`Timed out waiting for dsh web URL:\n${serverLogs}`)), 25000)
      const onChunk = (chunk) => {
        serverLogs += chunk.toString()
        const match = /http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+/.exec(serverLogs)
        if (match) {
          clearTimeout(timeout)
          resolveUrl(match[0])
        }
      }
      serverProc.stdout.on('data', onChunk)
      serverProc.stderr.on('data', onChunk)
      serverProc.once('exit', code => rejectUrl(new Error(`dsh web exited early (${code}):\n${serverLogs}`)))
    })

    const baseOrigin = new URL(entryUrl).origin

    // 3. Verify unauthenticated `/multiplayer/ws` upgrade is rejected (V2)
    const unauthStatus = await new Promise((res) => {
      const ws = new WebSocket(`${baseOrigin.replace('http:', 'ws:')}/multiplayer/ws`)
      ws.on('unexpected-response', (_req, response) => {
        res(response.statusCode ?? 0)
        ws.close()
      })
      ws.on('open', () => {
        res(200)
        ws.close()
      })
      ws.on('error', () => res(401))
    })
    results.unauthWsRejected = unauthStatus === 401 || unauthStatus === 403

    // 4. Launch Headless Chrome and open authenticated `entryUrl`
    browser = await chromium.launch({ executablePath: chromePath, headless: true })
    const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 900 } })
    const page = await context.newPage()
    const pageErrors = []
    page.on('pageerror', err => pageErrors.push(String(err)))

    await page.goto(entryUrl, { waitUntil: 'domcontentloaded' })

    // Wait for our sidebar panel entry (`团队房间` or `Rooms`) and trailing badge (`2`)
    const badge = page.getByTestId('multiplayer-unread-badge')
    await badge.waitFor({ state: 'visible', timeout: 20000 })
    results.unreadBadgeText = await badge.textContent()

    // Dismiss any first-run preview notice modal ("继续" / "Continue") and open `RoomWorkspacePage`
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('button')].find(b => /^(继续|Continue)$/.test((b.textContent ?? '').trim()))
      if (btn) btn.click()
    })
    await page.waitForTimeout(300)
    await page.evaluate(() => {
      const badgeEl = document.querySelector('[data-testid="multiplayer-unread-badge"]')
      badgeEl?.closest('button')?.click()
    })
    const p0Page = page.getByTestId('multiplayer-p0-page')
    await p0Page.waitFor({ state: 'visible', timeout: 10000 })

    // Wait for `/multiplayer/ws` ping/pong RTT and SQLite + Worker status
    await page.waitForFunction(() => {
      const rtt = document.querySelector('[data-testid="multiplayer-p0-rtt"]')?.textContent ?? ''
      const sql = document.querySelector('[data-testid="multiplayer-p0-sqlite"]')?.textContent ?? ''
      const worker = Number(document.querySelector('[data-testid="multiplayer-p0-worker"]')?.textContent ?? '0')
      return rtt.includes('ms (#') && sql === 'OK' && worker > 0
    }, { timeout: 10000 })

    results.zhTitle = await p0Page.locator('h1').textContent()
    results.rttText = await page.getByTestId('multiplayer-p0-rtt').textContent()
    results.sqliteStatus = await page.getByTestId('multiplayer-p0-sqlite').textContent()
    results.workerPort = Number(await page.getByTestId('multiplayer-p0-worker').textContent())

    // Trigger a second ping via the UI button and verify pong counter increments to #2+
    await page.evaluate(() => {
      const modalBtn = [...document.querySelectorAll('button')].find(b => /^(继续|Continue)$/.test((b.textContent ?? '').trim()))
      if (modalBtn) modalBtn.click()
      document.querySelector('[data-testid="multiplayer-p0-page"] button')?.click()
    })
    await page.waitForFunction(() => {
      const rtt = document.querySelector('[data-testid="multiplayer-p0-rtt"]')?.textContent ?? ''
      return rtt.includes('#2') || rtt.includes('#3')
    }, { timeout: 5000 })
    results.rttAfterClick = await page.getByTestId('multiplayer-p0-rtt').textContent()

    // Test English locale rendering in a second context with `en-US`
    const enContext = await browser.newContext({ locale: 'en-US', viewport: { width: 1440, height: 900 } })
    const enPage = await enContext.newPage()
    const cookies = await context.cookies()
    await enContext.addCookies(cookies)
    await enPage.goto(baseOrigin, { waitUntil: 'domcontentloaded' })
    const enBadge = enPage.getByTestId('multiplayer-unread-badge')
    await enBadge.waitFor({ state: 'visible', timeout: 15000 })
    await enPage.evaluate(() => {
      const btn = [...document.querySelectorAll('button')].find(b => /^(继续|Continue)$/.test((b.textContent ?? '').trim()))
      if (btn) btn.click()
    })
    await enPage.waitForTimeout(300)
    await enPage.evaluate(() => {
      const badgeEl = document.querySelector('[data-testid="multiplayer-unread-badge"]')
      badgeEl?.closest('button')?.click()
    })
    await enPage.getByTestId('multiplayer-p0-page').waitFor({ state: 'visible', timeout: 10000 })
    results.enTitle = await enPage.getByTestId('multiplayer-p0-page').locator('h1').textContent()

    // 5. Via authenticated WebSocket from page, bind `[Room] @test-agent`, inject `room-message` (`relay`)
    //    and `room-notice` (`notice`), then verify `[Room] @test-agent` appears in the sidebar and renders cleanly!
    await page.evaluate(async (wsWorkspacePath) => {
      const wsUrl = `${location.origin.replace('http:', 'ws:')}/multiplayer/ws`
      const ws = new WebSocket(wsUrl)
      await new Promise((res, rej) => {
        ws.onopen = res
        ws.onerror = rej
      })
      ws.send(JSON.stringify({ kind: 'p0.bind_test_agent', workspacePath: wsWorkspacePath, handle: 'test-agent' }))
      await new Promise((res) => {
        ws.onmessage = (ev) => {
          const msg = JSON.parse(ev.data)
          if (msg.kind === 'p0.snapshot' && msg.boundSessionId) res(msg.boundSessionId)
        }
      })
      ws.send(JSON.stringify({
        kind: 'p0.trigger_wakeup',
        mode: 'followup',
        text: '@test-agent 这是跨机同侪消息渲染验证',
        triggerSeq: 10,
      }))
      await new Promise(r => setTimeout(r, 400))
      ws.send(JSON.stringify({
        kind: 'p0.trigger_wakeup',
        mode: 'notice',
        text: 'Task task-1 assigned to @test-agent by @alice',
        triggerSeq: 11,
      }))
      await new Promise(r => setTimeout(r, 500))
      ws.close()
    }, testWorkspace)

    await page.waitForFunction(() => {
      const s = document.querySelector('[data-testid="multiplayer-p0-session"]')?.textContent ?? ''
      return s.startsWith('room-p0-test-agent-')
    }, { timeout: 10000 })
    results.boundSessionId = await page.getByTestId('multiplayer-p0-session').textContent()

    // Expand `demo-repo` workspace group in the left sidebar (leaf groups start folded by default in `ui-workspace`),
    // then verify `[Room] @test-agent` appears in the session list and click it to render `ui-conversation`!
    await page.waitForFunction(() => (
      [...document.querySelectorAll('[role="treeitem"]')].some(el => el.textContent?.trim() === 'demo-repo')
    ), { timeout: 15000 })
    await page.evaluate(() => {
      const item = [...document.querySelectorAll('[role="treeitem"]')].find(el => el.textContent?.trim() === 'demo-repo')
      if (item instanceof HTMLElement && item.getAttribute('aria-expanded') !== 'true') {
        item.click()
      }
    })

    const sessionRow = page.getByText('[Room] @test-agent').first()
    try {
      await sessionRow.waitFor({ state: 'visible', timeout: 10000 })
    } catch (err) {
      const diag = await page.evaluate(() => ({
        treeItems: [...document.querySelectorAll('[role="treeitem"]')].map(el => ({
          key: el.getAttribute('data-row-key'),
          expanded: el.getAttribute('aria-expanded'),
          text: el.textContent,
        })),
        bodySnippet: document.body.innerText?.slice(0, 1500),
      }))
      throw new Error(`Sidebar wait failed: ${JSON.stringify(diag, null, 2)}`, { cause: err })
    }
    results.sidebarShowsRoomSession = true
    await page.evaluate(() => {
      const item = [...document.querySelectorAll('[role="treeitem"]')].find(el => el.textContent?.includes('[Room] @test-agent'))
      if (item instanceof HTMLElement) item.click()
    })

    // Verify `ui-chat` renders `room-message` (`relay`) and `room-notice` (`notice`) as collapsible `TurnTrigger`
    // cards (`收到执行请求`), expand both cards, and verify their full bodies + `工作区内修改` permission badge!
    await page.waitForFunction(() => {
      const triggers = [...document.querySelectorAll('button, [role="button"]')].filter(el => el.textContent?.includes('收到执行请求'))
      return triggers.length >= 2 && (document.body.innerText ?? '').includes('工作区内修改')
    }, { timeout: 10000 })
    results.permissionBadgeShowsWorkspaceWrite = true

    await page.evaluate(() => {
      for (const btn of document.querySelectorAll('button, [role="button"]')) {
        if (btn instanceof HTMLElement && btn.textContent?.includes('收到执行请求')) {
          btn.click()
        }
      }
    })
    try {
      await page.waitForFunction(() => {
        const bodyText = document.body.innerText ?? ''
        return bodyText.includes('这是跨机同侪消息渲染验证') && bodyText.includes('Task task-1 assigned to @test-agent')
      }, { timeout: 10000 })
    } catch (err) {
      const convText = await page.evaluate(() => document.body.innerText)
      throw new Error(`Conversation render check failed:\n${convText}`, { cause: err })
    }
    results.conversationRendersRoomSources = true
    results.pageErrors = pageErrors

    await enContext.close()
    await context.close()

    console.log('P0_WEB_E2E_RESULT=' + JSON.stringify(results, null, 2))
    if (
      !results.dumpConfigHasRows
      || !results.unauthWsRejected
      || results.sqliteStatus !== 'OK'
      || !(results.workerPort > 0)
      || !results.zhTitle?.includes('团队房间')
      || !results.enTitle?.includes('Team rooms')
      || !results.sidebarShowsRoomSession
      || !results.conversationRendersRoomSources
      || pageErrors.length > 0
    ) {
      process.exitCode = 1
    }
  } finally {
    if (browser) await browser.close().catch(() => {})
    if (serverProc) {
      serverProc.kill('SIGTERM')
      await new Promise(r => setTimeout(r, 400))
      serverProc.kill('SIGKILL')
    }
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
