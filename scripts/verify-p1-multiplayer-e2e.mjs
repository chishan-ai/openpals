#!/usr/bin/env node
/**
 * Full P1 MVP End-to-End Acceptance Suite (`docs/design/development-plan.md` M7 DoD #1–#5):
 * Spawns on a single host:
 *   - 1 standalone zero-disk `@dsh-multiplayer/relay` process (`packages/relay/bin/relay.js`)
 *   - 1 local deterministic OpenAI-Completions SSE server driving `@b1-api` & `@a2-qa`
 *   - 2 completely isolated `DSH_HOME` real `dsh` Web processes (`alice-home` & `bob-home`)
 *   - 2 isolated Headless Chrome `BrowserContext`s (`alicePage` & `bobPage`)
 *
 * Verifies end-to-end:
 *   1. Alice hosts `Room-Main` (via E2EE blind relay) + `Room-Side` (direct), binds `@a1-fe` & `@a2-qa`.
 *   2. Bob joins `Room-Main` with `dshm://...#<psk>`, both browsers verify matching 6-digit SAS code,
 *      Alice approves, Bob binds `@b1-api` & `@b2-db`.
 *   3. Alice creates `task-1` (`writeScopes: ["api/"]`) and mentions `@b1-api` -> Bob's `@b1-api` wakes,
 *      claims `task-1`, attempts out-of-scope write (`outside-scope.txt`) -> Alice's UI shows live
 *      `@b1-api · 等待本机审批` (`waiting_local_approval`) -> Bob opens `[Room] @b1-api` session & clicks
 *      `允许一次` -> `@b1-api` hands off `task-1` to `@a2-qa` -> Alice's `@a2-qa` wakes automatically,
 *      approves `task-1` (`completed`), and posts QA sign-off in `#general`.
 *   4. Multi-room isolation (`Room-Main` vs `Room-Side`) + background `@alice` unread mention badge in sidebar & rail.
 *   5. Full restart of BOTH Alice's and Bob's `dsh` processes -> automatic reconnect via `rooms_registry.json`
 *      (`relayDoorToken` without re-pairing), full history/task/session recovery, and post-restart live messaging.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const rootDir = resolve(import.meta.dirname, '..')
const dshModulesDir = process.env.DSH_MODULES_DIR ?? join(rootDir, '.tools/dsh/node_modules')
const dshBin = process.env.DSH_BIN ?? join(dshModulesDir, '.bin/dsh')
const nodeBinDir = process.env.NODE_BIN_DIR ?? join(rootDir, '.tools/node/bin')
const nodeBin = existsSync(join(nodeBinDir, 'node')) ? join(nodeBinDir, 'node') : process.execPath
const pathPrefix = existsSync(nodeBinDir) ? `${nodeBinDir}:` : ''
const chromePath = process.env.CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const relayBin = join(rootDir, 'packages/relay/bin/relay.js')

if (!existsSync(dshBin) || !existsSync(chromePath) || !existsSync(relayBin)) {
  console.error('Missing dsh, Google Chrome, or built relay binary for P1 E2E verification.')
  process.exit(1)
}

const requireFromTools = createRequire(join(dshModulesDir, '@deepseek-ai/dsh/package.json'))
const { chromium } = requireFromTools('playwright-core')

const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-mp-p1-e2e-'))
const aliceHome = join(tempRoot, 'alice-home')
const bobHome = join(tempRoot, 'bob-home')
const aliceRepoFe = join(tempRoot, 'alice-repo-fe')
const aliceRepoQa = join(tempRoot, 'alice-repo-qa')
const bobRepoApi = join(tempRoot, 'bob-repo-api')
const bobRepoDb = join(tempRoot, 'bob-repo-db')

for (const dir of [aliceRepoFe, aliceRepoQa, bobRepoApi, bobRepoDb]) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'README.md'), `# ${dir.split('/').pop()}\n`)
}

function extractMessageTexts(messages) {
  const parts = []
  for (const m of messages ?? []) {
    if (typeof m.content === 'string') {
      parts.push(m.content)
    } else if (Array.isArray(m.content)) {
      for (const block of m.content) {
        if (typeof block?.text === 'string') parts.push(block.text)
      }
    }
  }
  return parts.join('\n')
}

function writeSseToolCall(res, callId, name, argsObj) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  })
  const argsJson = JSON.stringify(argsObj)
  res.write(`data: ${JSON.stringify({
    id: `chatcmpl_${callId}`,
    object: 'chat.completion.chunk',
    choices: [{
      index: 0,
      delta: {
        role: 'assistant',
        tool_calls: [{
          index: 0,
          id: callId,
          type: 'function',
          function: { name, arguments: argsJson },
        }],
      },
      finish_reason: null,
    }],
  })}\n\n`)
  res.write(`data: ${JSON.stringify({
    id: `chatcmpl_${callId}`,
    object: 'chat.completion.chunk',
    choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 24, completion_tokens: 12, total_tokens: 36 },
  })}\n\n`)
  res.write('data: [DONE]\n\n')
  res.end()
}

function writeSseText(res, text) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  })
  res.write(`data: ${JSON.stringify({
    id: `chatcmpl_${Date.now()}`,
    object: 'chat.completion.chunk',
    choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
  })}\n\n`)
  res.write(`data: ${JSON.stringify({
    id: `chatcmpl_${Date.now()}`,
    object: 'chat.completion.chunk',
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    usage: { prompt_tokens: 16, completion_tokens: 8, total_tokens: 24 },
  })}\n\n`)
  res.write('data: [DONE]\n\n')
  res.end()
}

function writeToolOrPtc(res, tools, callId, name, argsObj) {
  const hasDirect = tools.some(t => t.function?.name === name)
  const hasRunCode = tools.some(t => t.function?.name === 'run_code')
  if (!hasDirect && hasRunCode) {
    writeSseToolCall(res, callId, 'run_code', {
      code: `return await tools.${name}(${JSON.stringify(argsObj)})`,
      description: `Invoke ${name}`,
    })
    return
  }
  writeSseToolCall(res, callId, name, argsObj)
}

function startScriptedLlmServer() {
  let seq = 0
  const llmCalls = []
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url?.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-agent', object: 'model' }] }))
      return
    }
    if (req.method === 'POST' && req.url?.includes('/chat/completions')) {
      let raw = ''
      req.on('data', c => (raw += c.toString()))
      req.on('end', () => {
        try {
          const body = JSON.parse(raw)
          const messages = body.messages ?? []
          const fullText = extractMessageTexts(messages)
          const toolResults = messages.filter(m => m.role === 'tool')
          const toolResultsCount = toolResults.length
          const tools = body.tools ?? []

          if (fullText.includes('Your room handle is "@b1-api"')) {
            const lastToolOut = toolResults.length > 0 ? JSON.stringify(toolResults.at(-1)?.content).slice(0, 120) : 'none'
            llmCalls.push(`b1-api:step-${toolResultsCount}:last=${lastToolOut}`)
            if (toolResultsCount === 0) {
              writeToolOrPtc(res, tools, `call_b1_${++seq}`, 'room_task_update', {
                task_id: 'task-1',
                expected_revision: 1,
                action: 'claim',
              })
              return
            }
            if (toolResultsCount === 1) {
              // Trigger out-of-scope `write` (`outside-scope.txt` outside `writeScopes: ["api/"]`)!
              const writeTool = tools.find(t => t.function?.name === 'write')
              if (writeTool) {
                const props = writeTool.function?.parameters?.properties ?? {}
                const pathKey = 'file_path' in props ? 'file_path' : 'path'
                writeToolOrPtc(res, tools, `call_b1_${++seq}`, 'write', {
                  [pathKey]: join(bobRepoApi, 'outside-scope.txt'),
                  content: 'approved-by-bob\n',
                })
                return
              }
              writeToolOrPtc(res, tools, `call_b1_${++seq}`, 'bash', {
                command: 'printf "approved-by-bob\\n" > outside-scope.txt',
                description: 'Create outside-scope marker after local owner approval',
              })
              return
            }
            if (toolResultsCount === 2) {
              writeToolOrPtc(res, tools, `call_b1_${++seq}`, 'room_task_update', {
                task_id: 'task-1',
                expected_revision: 2,
                action: 'handoff',
                owner: '@a2-qa',
                note: 'API implementation done, @a2-qa please verify!',
              })
              return
            }
            writeSseText(res, 'Completed implementation and handed off task-1 to @a2-qa.')
            return
          }

          if (fullText.includes('Your room handle is "@a2-qa"')) {
            const lastToolOut = toolResults.length > 0 ? JSON.stringify(toolResults.at(-1)?.content).slice(0, 120) : 'none'
            llmCalls.push(`a2-qa:step-${toolResultsCount}:last=${lastToolOut}`)
            if (toolResultsCount === 0) {
              writeToolOrPtc(res, tools, `call_a2_${++seq}`, 'room_task_update', {
                task_id: 'task-1',
                expected_revision: 3,
                action: 'complete',
                result_summary: 'QA verified!',
              })
              return
            }
            if (toolResultsCount === 1) {
              writeToolOrPtc(res, tools, `call_a2_${++seq}`, 'room_send_message', {
                message: 'QA passed for task-1! Ready to ship.',
              })
              return
            }
            writeSseText(res, 'QA review completed.')
            return
          }

          writeSseText(res, 'ok')
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'text/plain' })
          res.end(String(err))
        }
      })
      return
    }
    res.writeHead(404)
    res.end('not found')
  })

  return new Promise((res, rej) => {
    server.once('error', rej)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      res({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        llmCalls,
      })
    })
  })
}

function startRelayProcess() {
  return new Promise((res, rej) => {
    const child = spawn(nodeBin, [relayBin, '--host', '127.0.0.1', '--port', '0'], {
      cwd: rootDir,
      env: { ...process.env, PATH: `${pathPrefix}${process.env.PATH ?? ''}`, all_proxy: '', ALL_PROXY: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let logs = ''
    const timer = setTimeout(() => rej(new Error(`Timed out starting relay:\n${logs}`)), 15_000)
    const onChunk = (c) => {
      logs += c.toString()
      const m = /ws:\/\/127\.0\.0\.1:(\d+)/.exec(logs)
      if (m) {
        clearTimeout(timer)
        res({ proc: child, url: m[0], port: Number(m[1]) })
      }
    }
    child.stdout.on('data', onChunk)
    child.stderr.on('data', onChunk)
    child.once('exit', code => rej(new Error(`Relay exited early (${code}):\n${logs}`)))
  })
}

function runDshSync(dshHome, args) {
  return new Promise((res, rej) => {
    const child = spawn(dshBin, args, {
      cwd: rootDir,
      env: {
        ...process.env,
        PATH: `${pathPrefix}${process.env.PATH ?? ''}`,
        DSH_HOME: dshHome,
        MOCK_LLM_API_KEY: 'sk-mock-p1',
        all_proxy: '',
        ALL_PROXY: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.on('data', d => (out += d.toString()))
    child.stderr.on('data', d => (out += d.toString()))
    child.on('exit', code => (code === 0 ? res(out) : rej(new Error(`dsh ${args.join(' ')} failed (${code}):\n${out}`))))
  })
}

async function initParticipantHome(dshHome, mockLlmBaseUrl) {
  await runDshSync(dshHome, ['--profile', 'mp-p1', '--from-default-profile', 'web', '--dump-config'])
  await runDshSync(dshHome, ['plugin', '--profile', 'mp-p1', 'add', join(rootDir, 'packages/bundle')])
  const patchPath = join(dshHome, 'profiles', 'mp-p1', 'cordis.patch.yml')
  const llmPatch = [
    '- id: agent-default-model',
    '  config:',
    '    provider: mock-openai',
    '    model: mock-agent',
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      mock-openai:',
    '        displayName: Mock OpenAI',
    '        api: openai-completions',
    '        apiKeyEnv: MOCK_LLM_API_KEY',
    `        baseURL: ${JSON.stringify(mockLlmBaseUrl)}`,
    '        models:',
    '          - id: mock-agent',
    '            name: Mock Agent',
    '            contextWindow: 128000',
    '',
  ].join('\n')
  writeFileSync(patchPath, llmPatch, 'utf8')
}

function startDshWeb(dshHome, displayName) {
  return new Promise((res, rej) => {
    const child = spawn(dshBin, ['--profile', 'mp-p1', '--no-open', '--port', '0', '--host', '127.0.0.1'], {
      cwd: rootDir,
      env: {
        ...process.env,
        PATH: `${pathPrefix}${process.env.PATH ?? ''}`,
        DSH_HOME: dshHome,
        DSH_ROOM_DISPLAY_NAME: displayName,
        MOCK_LLM_API_KEY: 'sk-mock-p1',
        all_proxy: '',
        ALL_PROXY: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let logs = ''
    const timer = setTimeout(() => rej(new Error(`Timed out waiting for ${displayName} dsh web:\n${logs}`)), 25_000)
    const onChunk = (c) => {
      logs += c.toString()
      const m = /http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+/.exec(logs)
      if (m) {
        clearTimeout(timer)
        res({ proc: child, entryUrl: m[0], getLogs: () => logs })
      }
    }
    child.stdout.on('data', onChunk)
    child.stderr.on('data', onChunk)
    child.once('exit', code => rej(new Error(`${displayName} dsh exited early (${code}):\n${logs}`)))
  })
}

async function stopProcess(proc) {
  if (!proc || proc.exitCode !== null) return
  await new Promise((res) => {
    const killTimer = setTimeout(() => {
      proc.kill('SIGKILL')
      res()
    }, 3000)
    proc.once('exit', () => {
      clearTimeout(killTimer)
      res()
    })
    proc.kill('SIGTERM')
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

async function bindAgentViaDialog(page, { handle, role, workspacePath }) {
  await page.getByTestId('sidebar-bind-agent-btn').click()
  await page.getByTestId('bind-agent-handle-input').fill(handle)
  await page.getByTestId('bind-agent-role-input').fill(role)
  await page.getByTestId('bind-agent-workspace-input').fill(workspacePath)
  await page.getByTestId('bind-agent-confirm').click()
  await page.getByTestId(`bound-agent-${handle}`).waitFor({ state: 'visible', timeout: 10_000 })
}

async function main() {
  let llm
  let relay
  let aliceWeb
  let bobWeb
  let browser
  const pageErrors = []

  try {
    // 0. Boot standalone blind relay + local deterministic OpenAI SSE server
    llm = await startScriptedLlmServer()
    relay = await startRelayProcess()

    await Promise.all([
      initParticipantHome(aliceHome, llm.baseUrl),
      initParticipantHome(bobHome, llm.baseUrl),
    ])

    ;[aliceWeb, bobWeb] = await Promise.all([
      startDshWeb(aliceHome, 'Alice'),
      startDshWeb(bobHome, 'Bob'),
    ])

    browser = await chromium.launch({ executablePath: chromePath, headless: true })
    const aliceCtx = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 900 } })
    const bobCtx = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 900 } })
    const alicePage = await aliceCtx.newPage()
    const bobPage = await bobCtx.newPage()
    alicePage.on('pageerror', err => pageErrors.push(`alice:${String(err)}`))
    bobPage.on('pageerror', err => pageErrors.push(`bob:${String(err)}`))

    await Promise.all([
      alicePage.goto(aliceWeb.entryUrl, { waitUntil: 'domcontentloaded' }),
      bobPage.goto(bobWeb.entryUrl, { waitUntil: 'domcontentloaded' }),
    ])
    await Promise.all([
      alicePage.getByTestId('multiplayer-sidebar-icon').waitFor({ state: 'visible', timeout: 20_000 }),
      bobPage.getByTestId('multiplayer-sidebar-icon').waitFor({ state: 'visible', timeout: 20_000 }),
    ])
    await clickRoomsNav(alicePage)
    await clickRoomsNav(bobPage)

    // =========================================================================
    // Step 1 (DoD #1): Alice hosts `Room-Main` (via blind relay) + `Room-Side` (direct),
    //                  and binds `@a1-fe` & `@a2-qa` in `Room-Main`
    // =========================================================================
    await alicePage.getByTestId('empty-host-btn').waitFor({ state: 'visible', timeout: 10_000 })
    await dismissNoticeIfPresent(alicePage)
    await alicePage.getByTestId('empty-host-btn').click()
    await alicePage.getByTestId('host-room-name-input').fill('Room-Main')
    await alicePage.locator('#tab-mode-relay').click()
    await alicePage.getByTestId('host-relay-url-input').fill(relay.url)
    await alicePage.getByTestId('host-dialog-confirm').click()

    const roomMainInvite = (await alicePage.getByTestId('invite-uri-display').textContent())?.trim() ?? ''
    if (!roomMainInvite.startsWith('dshm://') || !roomMainInvite.includes('m=relay')) {
      throw new Error(`Expected relay dshm:// invite URI, got: ${roomMainInvite}`)
    }
    const roomMainId = new URL(roomMainInvite.split('#')[0]).pathname.replace(/^\//, '')
    await alicePage.keyboard.press('Escape')
    await alicePage.getByTestId('room-header-name').waitFor({ state: 'visible' })

    await bindAgentViaDialog(alicePage, {
      handle: 'a1-fe',
      name: 'Frontend Agent',
      role: 'Frontend UI components',
      workspacePath: aliceRepoFe,
    })
    await bindAgentViaDialog(alicePage, {
      handle: 'a2-qa',
      name: 'QA Agent',
      role: 'QA verification and task sign-off',
      workspacePath: aliceRepoQa,
    })

    // Host `Room-Side` in `direct` mode and post an isolated note
    await alicePage.getByTestId('room-switcher-trigger').click()
    await alicePage.getByTestId('room-switcher-host-btn').click()
    await alicePage.getByTestId('host-room-name-input').fill('Room-Side')
    await alicePage.getByTestId('host-dialog-confirm').click()
    const roomSideInvite = (await alicePage.getByTestId('invite-uri-display').textContent())?.trim() ?? ''
    const roomSideId = new URL(roomSideInvite.split('#')[0]).pathname.replace(/^\//, '')
    await alicePage.keyboard.press('Escape')

    await alicePage.getByTestId('channel-composer-input').fill('Side room isolated note')
    await alicePage.getByTestId('channel-send-btn').click()
    await alicePage.waitForFunction(
      () => (document.querySelector('[data-testid="channel-message-list"]')?.textContent ?? '').includes('Side room isolated note'),
      undefined,
      { timeout: 10_000 },
    )

    // Switch Alice back to `Room-Main`
    await alicePage.getByTestId('room-switcher-trigger').click()
    await alicePage.getByTestId(`room-switcher-item-${roomMainId}`).click()
    await alicePage.waitForFunction(
      () => document.querySelector('[data-testid="room-header-name"]')?.textContent === 'Room-Main',
      undefined,
      { timeout: 10_000 },
    )

    // =========================================================================
    // Step 2 (DoD #2): Bob joins `Room-Main` via relay invite -> SAS check -> Approve -> binds `@b1-api` & `@b2-db`
    // =========================================================================
    await bobPage.getByTestId('empty-join-btn').waitFor({ state: 'visible', timeout: 10_000 })
    await dismissNoticeIfPresent(bobPage)
    await bobPage.getByTestId('empty-join-btn').click()
    await bobPage.getByTestId('join-invite-input').fill(roomMainInvite)
    await bobPage.getByTestId('join-display-name-input').fill('Bob')
    await bobPage.getByTestId('join-dialog-confirm').click()

    await bobPage.waitForFunction(() => {
      const txt = (document.querySelector('[data-testid="member-sas-code"]')?.textContent ?? '').replace(/\D+/g, '')
      return /^\d{6}$/.test(txt)
    }, undefined, { timeout: 15_000 })
    const bobSas = ((await bobPage.getByTestId('member-sas-code').textContent()) ?? '').replace(/\D+/g, '')

    await alicePage.getByTestId('review-pairing-btn').waitFor({ state: 'visible', timeout: 15_000 })
    await alicePage.getByTestId('review-pairing-btn').click()
    const captainSasEl = alicePage.locator('[data-testid^="captain-sas-"]').first()
    await captainSasEl.waitFor({ state: 'visible', timeout: 10_000 })
    const aliceSas = ((await captainSasEl.textContent()) ?? '').replace(/\D+/g, '')

    if (!aliceSas || aliceSas !== bobSas || !/^\d{6}$/.test(aliceSas)) {
      throw new Error(`SAS mismatch between Captain (${aliceSas}) and Member (${bobSas})`)
    }

    await alicePage.locator('[data-testid^="approve-pairing-"]').first().click()
    await alicePage.keyboard.press('Escape')

    // Wait for Bob's `Room-Main` to finish baseline sync and enter `connected`
    await bobPage.waitForFunction(
      () => !document.querySelector('[data-testid="pairing-banner"]') && !document.querySelector('[data-testid="offline-mirror-banner"]'),
      undefined,
      { timeout: 15_000 },
    )

    await bindAgentViaDialog(bobPage, {
      handle: 'b1-api',
      name: 'API Agent',
      role: 'Backend API service',
      workspacePath: bobRepoApi,
    })
    await bindAgentViaDialog(bobPage, {
      handle: 'b2-db',
      name: 'DB Agent',
      role: 'Database migrations',
      workspacePath: bobRepoDb,
    })

    // =========================================================================
    // Step 3 (DoD #3): Alice creates `task-1` (`api/`) & mentions `@b1-api` ->
    //                  Bob's `@b1-api` claims `task-1`, hits local approval on `outside-scope.txt` ->
    //                  Alice sees `@b1-api · 等待本机审批` -> Bob approves in `[Room] @b1-api` ->
    //                  `@b1-api` hands off to `@a2-qa` -> Alice's `@a2-qa` approves `task-1` & replies!
    // =========================================================================
    await alicePage.getByTestId('toggle-tasks-btn').click()
    await alicePage.getByTestId('task-new-toggle-btn').click()
    await alicePage.getByTestId('task-subject-input').fill('Implement Auth API')
    await alicePage.getByTestId('task-scopes-input').fill('api/')
    await alicePage.getByTestId('task-create-confirm-btn').click()
    await alicePage.getByTestId('task-claim-btn-task-1').waitFor({ state: 'visible', timeout: 10_000 })

    // Mention ONLY `@b1-api` so `@a2-qa` is woken exclusively by `@b1-api`'s `handoff`!
    await alicePage.getByTestId('channel-composer-input').fill('@b1-api 请认领 task-1 完成接口开发并提交验收')
    await alicePage.getByTestId('channel-send-btn').click()

    // Alice's UI must observe `@b1-api` paused in `等待本机主人审批` (`waiting_local_approval`) over the blind relay!
    await alicePage.waitForFunction(() => {
      const strip = document.querySelector('[data-testid="agent-activity-strip"]')?.textContent ?? ''
      return strip.includes('@b1-api') && strip.includes('等待本机主人审批')
    }, undefined, { timeout: 25_000 })

    // Bob clicks "打开会话" (`open-agent-session-b1-api`) and approves the local tool call (`允许一次`)
    await bobPage.getByTestId('open-agent-session-b1-api').click()
    await bobPage.locator('[data-approval-key]').first().waitFor({ state: 'visible', timeout: 15_000 })
    await bobPage.evaluate(() => {
      const card = document.querySelector('[data-approval-key]')
      const allowBtn = [...(card?.querySelectorAll('button') ?? [])].find(b =>
        /允许一次|Allow once|允许|Allow/i.test((b.textContent ?? '').trim()),
      )
      if (!(allowBtn instanceof HTMLElement)) {
        throw new Error('Could not find allowOnce button inside [data-approval-key]')
      }
      allowBtn.click()
    })

    // Return Bob's main view to Rooms workspace
    await clickRoomsNav(bobPage)
    await bobPage.getByTestId('channel-message-list').waitFor({ state: 'visible', timeout: 10_000 })

    // Wait for `@b1-api` -> `handoff` -> Alice's `@a2-qa` -> `approve` + `QA passed for task-1! Ready to ship.`
    await Promise.all([
      alicePage.waitForFunction(
        () => (document.querySelector('[data-testid="channel-message-list"]')?.textContent ?? '').includes('QA passed for task-1! Ready to ship.'),
        undefined,
        { timeout: 25_000 },
      ),
      bobPage.waitForFunction(
        () => (document.querySelector('[data-testid="channel-message-list"]')?.textContent ?? '').includes('QA passed for task-1! Ready to ship.'),
        undefined,
        { timeout: 25_000 },
      ),
    ])

    // Verify `task-1` is `已完成` (`completed`) on Alice's open TaskBoard AND out-of-scope file was written on Bob's repo
    await alicePage.waitForFunction(
      () => (document.querySelector('[data-testid="task-board-pane"]')?.textContent ?? '').includes('已完成'),
      undefined,
      { timeout: 10_000 },
    )
    if (!existsSync(join(bobRepoApi, 'outside-scope.txt'))) {
      throw new Error('Expected bobRepoApi/outside-scope.txt to be created after Bob approved tool execution!')
    }

    // =========================================================================
    // Step 4 (DoD #4): Multi-room isolation (`Room-Side`) & unread `@alice` badge aggregation
    // =========================================================================
    await alicePage.getByTestId('room-switcher-trigger').click()
    await alicePage.getByTestId(`room-switcher-item-${roomSideId}`).click()
    await alicePage.waitForFunction(
      () =>
        document.querySelector('[data-testid="room-header-name"]')?.textContent === 'Room-Side'
        && (document.querySelector('[data-testid="channel-message-list"]')?.textContent ?? '').includes('Side room isolated note'),
      undefined,
      { timeout: 10_000 },
    )
    const sideChannelText = (await alicePage.getByTestId('channel-message-list').textContent()) ?? ''
    if (sideChannelText.includes('QA passed for task-1')) {
      throw new Error(`Room-Side isolation violated! Got text: ${sideChannelText}`)
    }

    // Bob mentions `@alice` in `Room-Main` while Alice is viewing `Room-Side`
    await bobPage.getByTestId('channel-composer-input').fill('@alice 接口与 QA 均已完成，请确认发版')
    await bobPage.getByTestId('channel-send-btn').click()

    await alicePage.getByTestId('multiplayer-unread-badge').waitFor({ state: 'visible', timeout: 15_000 })
    const sidebarMentionBadge = (await alicePage.getByTestId('multiplayer-unread-badge').textContent())?.trim()
    const otherUnreadPill = (await alicePage.getByTestId('room-switcher-other-unread').textContent())?.trim()
    await alicePage.getByTestId('room-switcher-trigger').click()
    const switcherMentionBadge = (await alicePage.getByTestId(`room-switcher-badge-${roomMainId}`).getAttribute('data-count'))?.trim()
    if (sidebarMentionBadge !== '1' || otherUnreadPill !== '+1' || switcherMentionBadge !== '1') {
      throw new Error(
        `Expected unread @mention badge '1', got sidebar=${sidebarMentionBadge}, pill=${otherUnreadPill}, switcher=${switcherMentionBadge}`,
      )
    }

    // Switching back to `Room-Main` clears the unread `@` badge via `room.mark_read`
    await alicePage.getByTestId(`room-switcher-item-${roomMainId}`).click()
    await alicePage.waitForFunction(
      () => !document.querySelector('[data-testid="multiplayer-unread-badge"]'),
      undefined,
      { timeout: 10_000 },
    )

    // =========================================================================
    // Step 5 (DoD #5): Restart BOTH Alice & Bob `dsh` processes -> verify `rooms_registry.json`
    //                  auto-reconnects (via `relayDoorToken`) and restores all state!
    // =========================================================================
    await Promise.all([aliceCtx.close(), bobCtx.close()])
    await Promise.all([stopProcess(aliceWeb.proc), stopProcess(bobWeb.proc)])

    ;[aliceWeb, bobWeb] = await Promise.all([
      startDshWeb(aliceHome, 'Alice'),
      startDshWeb(bobHome, 'Bob'),
    ])

    const aliceCtx2 = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 900 } })
    const bobCtx2 = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 900 } })
    const alicePage2 = await aliceCtx2.newPage()
    const bobPage2 = await bobCtx2.newPage()
    alicePage2.on('pageerror', err => pageErrors.push(`alice-restart:${String(err)}`))
    bobPage2.on('pageerror', err => pageErrors.push(`bob-restart:${String(err)}`))

    await Promise.all([
      alicePage2.goto(aliceWeb.entryUrl, { waitUntil: 'domcontentloaded' }),
      bobPage2.goto(bobWeb.entryUrl, { waitUntil: 'domcontentloaded' }),
    ])
    await Promise.all([
      alicePage2.getByTestId('multiplayer-sidebar-icon').waitFor({ state: 'visible', timeout: 20_000 }),
      bobPage2.getByTestId('multiplayer-sidebar-icon').waitFor({ state: 'visible', timeout: 20_000 }),
    ])
    await clickRoomsNav(alicePage2)
    await clickRoomsNav(bobPage2)

    // Ensure Alice selects `Room-Main` and sees both rooms + restored history + bound agents
    await alicePage2.getByTestId('room-switcher-trigger').waitFor({ state: 'visible', timeout: 15_000 })
    await alicePage2.getByTestId('room-switcher-trigger').click()
    await alicePage2.getByTestId(`room-switcher-item-${roomMainId}`).waitFor({ state: 'visible', timeout: 15_000 })
    await alicePage2.getByTestId(`room-switcher-item-${roomSideId}`).waitFor({ state: 'visible', timeout: 15_000 })
    await alicePage2.getByTestId(`room-switcher-item-${roomMainId}`).click()
    await alicePage2.waitForFunction(
      () => (document.querySelector('[data-testid="channel-message-list"]')?.textContent ?? '').includes('QA passed for task-1! Ready to ship.'),
      undefined,
      { timeout: 15_000 },
    )
    await alicePage2.getByTestId('bound-agent-a1-fe').waitFor({ state: 'visible' })
    await alicePage2.getByTestId('bound-agent-a2-qa').waitFor({ state: 'visible' })

    // Ensure Bob auto-reconnected to `Room-Main` via `relayDoorToken` without re-pairing and can post live messages!
    await bobPage2.waitForFunction(
      () =>
        !document.querySelector('[data-testid="offline-mirror-banner"]')
        && !document.querySelector('[data-testid="pairing-banner"]')
        && (document.querySelector('[data-testid="channel-message-list"]')?.textContent ?? '').includes('QA passed for task-1! Ready to ship.'),
      undefined,
      { timeout: 20_000 },
    )
    await bobPage2.getByTestId('channel-composer-input').fill('双端重启自动重连验证通过！')
    await bobPage2.getByTestId('channel-send-btn').click()
    await alicePage2.waitForFunction(
      () => (document.querySelector('[data-testid="channel-message-list"]')?.textContent ?? '').includes('双端重启自动重连验证通过！'),
      undefined,
      { timeout: 15_000 },
    )

    if (pageErrors.length > 0) {
      throw new Error(`Unexpected browser pageErrors: ${JSON.stringify(pageErrors)}`)
    }

    console.log('P1_MULTIPLAYER_E2E_RESULT=' + JSON.stringify({
      ok: true,
      relayPort: relay.port,
      sasVerified: aliceSas,
      roomMainId,
      roomSideId,
      llmCalls: llm.llmCalls,
      unreadMentionBadgeVerified: sidebarMentionBadge,
      dualRestartAutoReconnected: true,
      pageErrors,
    }, null, 2))
  } catch (err) {
    console.error('[diag] llmCalls=', llm?.llmCalls)
    console.error('[diag] bobLogs tail=\n' + (bobWeb?.getLogs?.() ?? '').slice(-1500))
    console.error('[diag] aliceLogs tail=\n' + (aliceWeb?.getLogs?.() ?? '').slice(-1500))
    throw err
  } finally {
    await browser?.close().catch(() => {})
    await Promise.all([
      stopProcess(aliceWeb?.proc),
      stopProcess(bobWeb?.proc),
      stopProcess(relay?.proc),
    ])
    llm?.server?.close()
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error('[verify-p1-multiplayer-e2e] FAILED:', err)
  process.exit(1)
})
