import * as fs from 'node:fs'
import * as path from 'node:path'
import { IPC } from '../src/shared/ipc'
import { loadSettings, readSettings, settingsFilePath } from '../src/main/settings'
import { openWelcomeWindow, registerWelcomeIpc } from '../src/main/welcomeWindow'
import { openSettingsWindow, registerSettingsIpc } from '../src/main/settingsWindow'
import { openHistoryWindow, registerHistoryIpc } from '../src/main/historyWindow'

interface MockWebContents {
  on(event: string, listener: (...args: unknown[]) => void): void
  once(event: string, listener: (...args: unknown[]) => void): void
  emit(event: string, ...args: unknown[]): void
  send(channel: string, ...args: unknown[]): void
  isDestroyed(): boolean
}

interface MockWindow {
  readonly id: number
  readonly webContents: MockWebContents
  loadedFile: string | null
  showCount: number
  focusCount: number
  visible: boolean
  destroyed: boolean
  emit(event: string, ...args: unknown[]): void
  close(): void
}

interface ElectronTestHarness {
  readonly windows: MockWindow[]
  readonly handlers: Map<string, (event: unknown, ...args: unknown[]) => unknown>
  nextLoadBehavior: ((win: MockWindow, file: string) => Promise<void>) | null
  openPathCalls: string[]
  openPathResult: string
}

const harness = (globalThis as unknown as { __windowRevealHarness: ElectronTestHarness })
  .__windowRevealHarness

let passed = 0
let failed = 0

function check(name: string, condition: boolean, detail = ''): void {
  if (condition) {
    passed += 1
    console.log(`PASS ${name}`)
  } else {
    failed += 1
    console.log(`FAIL ${name}${detail === '' ? '' : ` — ${detail}`}`)
  }
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 10))
}

async function main(): Promise<void> {
  const unhandledRejections: unknown[] = []
  process.on('unhandledRejection', (reason) => {
    unhandledRejections.push(reason)
  })

  const { settings } = loadSettings()
  settings.welcomeShown = false
  fs.writeFileSync(settingsFilePath(), JSON.stringify(settings, null, 2) + '\n', 'utf8')
  const welcomeShownInMemory = (): boolean => settings.welcomeShown

  registerWelcomeIpc(
    settings,
    {
      onCapture: () => {},
      onOpenSettings: () => openSettingsWindow(),
    },
    () => '',
  )
  registerSettingsIpc(settings)
  registerHistoryIpc(settings)

  harness.nextLoadBehavior = async () => {
    throw new Error('simulated welcome load failure')
  }
  openWelcomeWindow()
  const failedWelcome = harness.windows.at(-1)
  await flushMicrotasks()
  check(
    'Welcome loadFile failure destroys failed window without unhandled rejection',
    failedWelcome !== undefined && failedWelcome.destroyed && unhandledRejections.length === 0,
    `destroyed=${String(failedWelcome?.destroyed)}, unhandled=${unhandledRejections.length}`,
  )
  check(
    'Welcome loadFile failure does not mark welcomeShown in memory or on disk',
    !welcomeShownInMemory() && readSettings().welcomeShown === false,
    `memory=${String(welcomeShownInMemory())}, disk=${String(readSettings().welcomeShown)}`,
  )

  harness.nextLoadBehavior = async () => {}
  openWelcomeWindow()
  const crashedWelcome = harness.windows.at(-1)
  crashedWelcome?.webContents.emit('render-process-gone', {}, { reason: 'crashed' })
  await flushMicrotasks()
  check(
    'Welcome renderer crash before reveal destroys window and keeps welcomeShown false',
    crashedWelcome !== undefined &&
      crashedWelcome !== failedWelcome &&
      crashedWelcome.destroyed &&
      !welcomeShownInMemory() &&
      readSettings().welcomeShown === false,
    `same=${String(crashedWelcome === failedWelcome)}, destroyed=${String(crashedWelcome?.destroyed)}, shown=${String(welcomeShownInMemory())}`,
  )

  let welcomeGetOk = false
  let welcomeGetError = ''
  harness.nextLoadBehavior = async (win) => {
    const getHandler = harness.handlers.get(IPC.welcomeGet)
    try {
      const info = getHandler?.({ sender: win.webContents }) as { hotkey?: string } | undefined
      welcomeGetOk = typeof info?.hotkey === 'string' && info.hotkey.length > 0
    } catch (err) {
      welcomeGetError = err instanceof Error ? err.message : String(err)
    }
  }
  openWelcomeWindow()
  const recoveredWelcome = harness.windows.at(-1)
  await flushMicrotasks()
  check(
    'Welcome singleton is published before loadFile so welcome:get succeeds immediately',
    welcomeGetOk,
    welcomeGetError || 'welcome:get did not return hotkey',
  )
  recoveredWelcome?.webContents.emit('did-finish-load')
  await flushMicrotasks()
  check(
    'Welcome reveals and focuses via did-finish-load when ready-to-show is omitted',
    recoveredWelcome !== undefined &&
      recoveredWelcome !== crashedWelcome &&
      recoveredWelcome.showCount === 1 &&
      recoveredWelcome.focusCount === 1 &&
      recoveredWelcome.visible,
    `show=${String(recoveredWelcome?.showCount)}, focus=${String(recoveredWelcome?.focusCount)}`,
  )
  check(
    'Welcome persists welcomeShown only once revealed',
    welcomeShownInMemory() && readSettings().welcomeShown === true,
    `memory=${String(welcomeShownInMemory())}, disk=${String(readSettings().welcomeShown)}`,
  )
  recoveredWelcome?.emit('ready-to-show')
  check(
    'Welcome reveal is idempotent across did-finish-load and ready-to-show',
    recoveredWelcome?.showCount === 1,
    `show=${String(recoveredWelcome?.showCount)}`,
  )
  recoveredWelcome?.close()

  harness.nextLoadBehavior = async () => {
    throw new Error('simulated settings load failure')
  }
  openSettingsWindow()
  const failedSettings = harness.windows.at(-1)
  await flushMicrotasks()
  check(
    'Settings loadFile failure destroys failed window without unhandled rejection',
    failedSettings !== undefined && failedSettings.destroyed && unhandledRejections.length === 0,
    `destroyed=${String(failedSettings?.destroyed)}, unhandled=${unhandledRejections.length}`,
  )

  harness.nextLoadBehavior = async () => {}
  openSettingsWindow()
  const crashedSettings = harness.windows.at(-1)
  crashedSettings?.webContents.emit('render-process-gone', {}, { reason: 'crashed' })
  await flushMicrotasks()
  check(
    'Settings renderer crash destroys window and allows reopening',
    crashedSettings !== undefined && crashedSettings !== failedSettings && crashedSettings.destroyed,
    `same=${String(crashedSettings === failedSettings)}, destroyed=${String(crashedSettings?.destroyed)}`,
  )

  harness.nextLoadBehavior = async () => {}
  openSettingsWindow()
  const recoveredSettings = harness.windows.at(-1)
  recoveredSettings?.webContents.emit('did-finish-load')
  await flushMicrotasks()
  check(
    'Settings reveals and focuses via did-finish-load when ready-to-show is omitted',
    recoveredSettings !== undefined &&
      recoveredSettings !== crashedSettings &&
      recoveredSettings.showCount === 1 &&
      recoveredSettings.focusCount === 1 &&
      recoveredSettings.visible,
    `show=${String(recoveredSettings?.showCount)}, focus=${String(recoveredSettings?.focusCount)}`,
  )
  recoveredSettings?.emit('ready-to-show')
  check(
    'Settings reveal is idempotent across did-finish-load and ready-to-show',
    recoveredSettings?.showCount === 1,
    `show=${String(recoveredSettings?.showCount)}`,
  )
  recoveredSettings?.close()

  const openOutputHandler = harness.handlers.get(IPC.settingsOpenOutput)
  const blockerFile = path.join(path.dirname(settingsFilePath()), 'not-a-directory')
  fs.writeFileSync(blockerFile, 'file', 'utf8')
  const savedOutputDir = settings.outputDir
  settings.outputDir = path.join(blockerFile, 'nested-output')
  let openOutputThrew = false
  try {
    await openOutputHandler?.({})
  } catch {
    openOutputThrew = true
  }
  settings.outputDir = savedOutputDir
  check(
    'settings:open-output does not throw when outputDir cannot be created',
    !openOutputThrew && harness.openPathCalls.length === 0,
    `threw=${String(openOutputThrew)}, openPathCalls=${harness.openPathCalls.length}`,
  )

  harness.nextLoadBehavior = async () => {
    throw new Error('simulated history load failure')
  }
  openHistoryWindow()
  const failedHistory = harness.windows.at(-1)
  await flushMicrotasks()
  check(
    'History loadFile failure destroys window and clears singleton for retry',
    failedHistory !== undefined && failedHistory.destroyed && unhandledRejections.length === 0,
    `destroyed=${String(failedHistory?.destroyed)}, unhandled=${unhandledRejections.length}`,
  )

  harness.nextLoadBehavior = async () => {}
  openHistoryWindow()
  const recoveredHistory = harness.windows.at(-1)
  recoveredHistory?.webContents.emit('did-finish-load')
  await flushMicrotasks()
  check(
    'History reveals and focuses via did-finish-load when ready-to-show is omitted',
    recoveredHistory !== undefined &&
      recoveredHistory !== failedHistory &&
      recoveredHistory.showCount === 1 &&
      recoveredHistory.focusCount === 1 &&
      recoveredHistory.visible,
    `show=${String(recoveredHistory?.showCount)}, focus=${String(recoveredHistory?.focusCount)}`,
  )
  recoveredHistory?.emit('ready-to-show')
  check(
    'History reveal is idempotent across did-finish-load and ready-to-show',
    recoveredHistory?.showCount === 1,
    `show=${String(recoveredHistory?.showCount)}`,
  )
  recoveredHistory?.close()

  check(
    'zero unhandled promise rejections across all window failure scenarios',
    unhandledRejections.length === 0,
    `count=${unhandledRejections.length}`,
  )

  console.log(`\n${passed}/${passed + failed} window reveal checks passed.`)
  if (failed !== 0) process.exitCode = 1
}

void main()
