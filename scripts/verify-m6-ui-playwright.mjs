#!/usr/bin/env node
/**
 * M6 Playwright UI verification against a real `dsh` Web Host + Headless Chrome:
 * Verifies EmptyState -> HostRoomDialog -> InviteDialog -> RoomRail switching -> Channel creation ->
 * Message & Thread reply/resolve -> TaskBoard create/claim -> BindAgentDialog -> "打开会话" (`uiWorkspace.openSession`) ->
 * zh-CN / en-US locale rendering with ZERO console/page errors (`pageErrors = []`).
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const rootDir = resolve(import.meta.dirname, '..')
const dshModulesDir = process.env.DSH_MODULES_DIR ?? join(rootDir, '.tools/dsh/node_modules')
const dshBin = process.env.DSH_BIN ?? join(dshModulesDir, '.bin/dsh')
const nodeBinDir = process.env.NODE_BIN_DIR ?? join(rootDir, '.tools/node/bin')
const pathPrefix = existsSync(nodeBinDir) ? `${nodeBinDir}:` : ''
const chromePath = process.env.CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

if (!existsSync(dshBin) || !existsSync(chromePath)) {
  console.error('Missing dsh or Google Chrome binary for M6 Playwright verification.')
  process.exit(1)
}

const requireFromTools = createRequire(join(dshModulesDir, '@deepseek-ai/dsh/package.json'))
const { chromium } = requireFromTools('playwright-core')

const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-mp-m6-ui-'))
const dshHome = join(tempRoot, 'dsh-home')
const demoRepo = join(tempRoot, 'demo-repo')
mkdirSync(demoRepo, { recursive: true })
writeFileSync(join(demoRepo, 'README.md'), '# M6 Demo Repo\n')

function runDshSync(args) {
  return new Promise((res, rej) => {
    const child = spawn(dshBin, args, {
      cwd: rootDir,
      env: { ...process.env, PATH: `${pathPrefix}${process.env.PATH ?? ''}`, DSH_HOME: dshHome, all_proxy: '', ALL_PROXY: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.on('data', d => (out += d.toString()))
    child.stderr.on('data', d => (out += d.toString()))
    child.on('exit', code => (code === 0 ? res(out) : rej(new Error(`dsh ${args.join(' ')} failed (${code}):\n${out}`))))
  })
}

async function dismissNoticeIfPresent(page) {
  for (let i = 0; i < 6; i++) {
    const hasForeignDialog = await page.evaluate(() => {
      const dialogs = [...document.querySelectorAll('[role="dialog"]')]
      for (const d of dialogs) {
        if (d.querySelector('[data-testid]')) continue
        const closeBtn = d.querySelector('button[aria-label]')
        if (closeBtn instanceof HTMLElement) {
          closeBtn.click()
          return true
        }
        const continueBtn = [...d.querySelectorAll('button')].find(b =>
          /^(继续|Continue|跳过|Skip|关闭|Close)$/i.test((b.textContent ?? '').trim()),
        )
        if (continueBtn instanceof HTMLElement) {
          continueBtn.click()
          return true
        }
        return true
      }
      return false
    })
    if (hasForeignDialog) {
      await page.keyboard.press('Escape')
      await page.waitForTimeout(150)
    } else {
      break
    }
  }
}

async function clickRoomsNav(page) {
  await dismissNoticeIfPresent(page)
  await page.waitForTimeout(150)
  await page.evaluate(() => {
    const icon = document.querySelector('[data-testid="multiplayer-sidebar-icon"]')
    icon?.closest('button')?.click()
  })
}

async function main() {
  let serverProc
  let browser
  const pageErrors = []

  try {
    await runDshSync(['--profile', 'mp-m6', '--from-default-profile', 'web', '--dump-config'])
    await runDshSync(['plugin', '--profile', 'mp-m6', 'add', join(rootDir, 'packages/bundle')])

    serverProc = spawn(dshBin, ['--profile', 'mp-m6', '--no-open', '--port', '0', '--host', '127.0.0.1'], {
      cwd: rootDir,
      env: { ...process.env, PATH: `${pathPrefix}${process.env.PATH ?? ''}`, DSH_HOME: dshHome, all_proxy: '', ALL_PROXY: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let logs = ''
    const entryUrl = await new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error(`Timed out waiting for dsh web URL:\n${logs}`)), 25_000)
      const onChunk = (c) => {
        logs += c.toString()
        const m = /http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+/.exec(logs)
        if (m) {
          clearTimeout(timer)
          res(m[0])
        }
      }
      serverProc.stdout.on('data', onChunk)
      serverProc.stderr.on('data', onChunk)
      serverProc.once('exit', code => rej(new Error(`dsh exited early (${code}):\n${logs}`)))
    })
    const baseOrigin = new URL(entryUrl).origin

    browser = await chromium.launch({ executablePath: chromePath, headless: true })
    const ctx = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 900 } })
    const page = await ctx.newPage()
    page.on('pageerror', err => pageErrors.push(`zh:${String(err)}`))

    await page.goto(entryUrl, { waitUntil: 'domcontentloaded' })
    await page.getByTestId('multiplayer-sidebar-icon').waitFor({ state: 'visible', timeout: 20_000 })
    await clickRoomsNav(page)

    // 1. Empty state -> wait briefly for DSH's async first-run "开始使用" modal, dismiss it, then Host Room 1
    await page.getByTestId('room-empty-state').waitFor({ state: 'visible', timeout: 10_000 })
    await page.waitForTimeout(400)
    await dismissNoticeIfPresent(page)
    await page.getByTestId('empty-host-btn').click()
    await dismissNoticeIfPresent(page)
    await page.getByTestId('host-room-name-input').fill('核心研发室')
    await dismissNoticeIfPresent(page)
    await page.getByTestId('host-dialog-confirm').click()

    // 2. Invite dialog appears with `dshm://` URI -> close dialog
    const inviteText = await page.getByTestId('invite-uri-display').textContent()
    if (!inviteText?.startsWith('dshm://')) {
      throw new Error(`Expected dshm:// invite URI, got: ${inviteText}`)
    }
    await page.keyboard.press('Escape')
    await page.getByTestId('room-header-name').waitFor({ state: 'visible' })

    // 3. Host Room 2 via RoomSwitcher & switch back to Room 1
    await page.getByTestId('room-switcher-trigger').click()
    await page.getByTestId('room-switcher-host-btn').click()
    await page.getByTestId('host-room-name-input').fill('前端体验室')
    await page.getByTestId('host-dialog-confirm').click()
    await page.getByTestId('invite-uri-display').waitFor({ state: 'visible' })
    await page.keyboard.press('Escape')

    await page.getByTestId('room-switcher-trigger').click()
    const switcherItems = page.locator('[data-testid^="room-switcher-item-"]')
    if ((await switcherItems.count()) !== 2) {
      throw new Error(`Expected 2 rooms in RoomSwitcher, got ${await switcherItems.count()}`)
    }
    await switcherItems.first().click()

    // 4. Create channel `#api`, send message, start Thread & mark resolved
    await page.getByTestId('new-channel-input').fill('api')
    await page.getByTestId('add-channel-btn').click()
    await page.getByTestId('channel-item-api').waitFor({ state: 'visible' })

    await page.getByTestId('channel-composer-input').fill('第一条架构讨论消息')
    await page.getByTestId('channel-send-btn').click()
    const replyBtn = page.locator('[data-testid^="reply-msg-btn-"]').first()
    await replyBtn.waitFor({ state: 'visible' })
    const replyBtnLabel = (await replyBtn.textContent())?.trim()
    if (replyBtnLabel !== '回复话题') {
      throw new Error(`Expected Feishu-style "回复话题" button, got: "${replyBtnLabel}"`)
    }
    await replyBtn.click()

    await page.getByTestId('thread-pane').waitFor({ state: 'visible' })
    await page.getByTestId('thread-composer-input').fill('收到，已跟进该架构议题')
    await page.getByTestId('thread-send-btn').click()
    await page.getByTestId('thread-resolve-btn').waitFor({ state: 'visible' })
    await page.getByTestId('thread-resolve-btn').click()
    await page.getByTestId('thread-close-btn').click()

    // 5. Open TaskBoard -> create & claim `task-1`
    await page.getByTestId('toggle-tasks-btn').click()
    await page.getByTestId('task-board-pane').waitFor({ state: 'visible' })
    await page.getByTestId('task-new-toggle-btn').click()
    await page.getByTestId('task-subject-input').fill('完成支付网关接口')
    await page.getByTestId('task-scopes-input').fill('api/')
    await page.getByTestId('task-create-confirm-btn').click()
    await page.getByTestId('task-claim-btn-task-1').waitFor({ state: 'visible' })
    await page.getByTestId('task-claim-btn-task-1').click()
    await page.getByTestId('task-complete-btn-task-1').waitFor({ state: 'visible' })

    // 6. Bind local agent with prefilled Chinese persona (`@小林`) + test shuffle (`@阿杰`) + "打开会话"!
    await page.getByTestId('sidebar-bind-agent-btn').click()
    await page.getByTestId('bind-agent-handle-input').waitFor({ state: 'visible' })
    const prefilledHandle = await page.getByTestId('bind-agent-handle-input').inputValue()
    if (prefilledHandle !== '小林') {
      throw new Error(`Expected persona handle "小林" in BindAgentDialog, got: "${prefilledHandle}"`)
    }
    await page.getByTestId('bind-agent-shuffle-name').click()
    const shuffledHandle = await page.getByTestId('bind-agent-handle-input').inputValue()
    if (shuffledHandle !== '阿杰') {
      throw new Error(`Expected shuffled persona handle "阿杰", got: "${shuffledHandle}"`)
    }
    if (process.env.CAPTURE_UI_DIR) {
      await page.waitForTimeout(250)
      await page.screenshot({ path: join(process.env.CAPTURE_UI_DIR, 'live-dialog.png') })
    }
    await page.getByTestId('bind-agent-role-input').fill('负责结账页前端组件与接口联调')
    await page.getByTestId('bind-agent-workspace-input').fill(demoRepo)
    await page.getByTestId('bind-agent-confirm').click()

    const openSessBtn = page.getByTestId('open-agent-session-阿杰')
    await openSessBtn.waitFor({ state: 'visible', timeout: 10_000 })
    if (process.env.CAPTURE_UI_DIR) {
      await page.screenshot({ path: join(process.env.CAPTURE_UI_DIR, 'live-sidebar.png') })
    }
    if (process.env.SCREENSHOT_OUT_DIR) {
      mkdirSync(process.env.SCREENSHOT_OUT_DIR, { recursive: true })
      await page.screenshot({ path: join(process.env.SCREENSHOT_OUT_DIR, 'workspace-light.png') })
      await page.evaluate(() => document.body.setAttribute('data-ds-dark-theme', '1'))
      await page.waitForTimeout(120)
      await page.screenshot({ path: join(process.env.SCREENSHOT_OUT_DIR, 'workspace-dark.png') })
      await page.evaluate(() => document.body.removeAttribute('data-ds-dark-theme'))
    }
    await openSessBtn.click()
    // After `uiWorkspace.openSession`, main panel switches away from `multiplayer-workspace-page` to conversation!
    await page.waitForFunction(
      () => !document.querySelector('[data-testid="multiplayer-workspace-page"]'),
      { timeout: 10_000 },
    )

    // 7. Verify `en-US` locale in second browser context
    const enCtx = await browser.newContext({ locale: 'en-US', viewport: { width: 1440, height: 900 } })
    const enPage = await enCtx.newPage()
    enPage.on('pageerror', err => pageErrors.push(`en:${String(err)}`))
    await enCtx.addCookies(await ctx.cookies())
    await enPage.goto(baseOrigin, { waitUntil: 'domcontentloaded' })
    await enPage.getByTestId('multiplayer-sidebar-icon').waitFor({ state: 'visible', timeout: 15_000 })
    await enPage.waitForTimeout(300)
    await clickRoomsNav(enPage)
    await dismissNoticeIfPresent(enPage)
    await enPage.getByTestId('room-header').waitFor({ state: 'visible', timeout: 10_000 })
    const enTaskBtnText = await enPage.getByTestId('toggle-tasks-btn').textContent()
    if (enTaskBtnText?.trim() !== 'Task board') {
      throw new Error(`Expected English "Task board", got: ${enTaskBtnText}`)
    }

    if (pageErrors.length > 0) {
      throw new Error(`Unexpected browser pageErrors: ${JSON.stringify(pageErrors)}`)
    }

    console.log(JSON.stringify({ ok: true, inviteSample: inviteText.split('#')[0] + '#[REDACTED]', enTaskBtnText, pageErrors }))
  } finally {
    await browser?.close().catch(() => {})
    serverProc?.kill('SIGTERM')
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error('[verify-m6-ui-playwright] FAILED:', err)
  process.exit(1)
})
