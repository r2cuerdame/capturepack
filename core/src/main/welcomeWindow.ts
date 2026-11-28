import { app, BrowserWindow, ipcMain, screen } from 'electron'
import type { IpcMainEvent, IpcMainInvokeEvent } from 'electron'
import * as path from 'node:path'
import { IPC } from '../shared/ipc'
import type { WelcomeInfoResult } from '../shared/ipc'
import type { Settings } from '../shared/types'
import { uiLanguage, uiT } from './locale'
import { logWarn } from './log'
import { persistSettings } from './settings'

const WIDTH = 560
const HEIGHT = 570
const TRY_NOW_DELAY_MS = 220
const WELCOME_STARTUP_TIMEOUT_MS = 10_000

export interface WelcomeHooks {
  onCapture: () => void
  onOpenSettings: () => void
}

let welcomeWindow: BrowserWindow | null = null
let liveSettings: Settings | null = null
let hooks: WelcomeHooks | null = null
let mcpEndpoint: () => string = () => ''

export function registerWelcomeIpc(
  live: Settings,
  welcomeHooks: WelcomeHooks,
  liveMcpEndpoint: () => string,
): void {
  liveSettings = live
  hooks = welcomeHooks
  mcpEndpoint = liveMcpEndpoint

  ipcMain.handle(IPC.welcomeGet, (event): WelcomeInfoResult => {
    if (!fromWelcomeWindow(event)) throw new Error('welcome:get: unexpected sender')
    return welcomeInfo(live)
  })

  ipcMain.on(IPC.welcomeTryNow, (event) => {
    if (!fromWelcomeWindow(event)) return
    tryNow()
  })

  ipcMain.on(IPC.welcomeOpenSettings, (event) => {
    if (!fromWelcomeWindow(event)) return
    hooks?.onOpenSettings()
  })
}

export function openWelcomeWindow(): void {
  if (welcomeWindow !== null && !welcomeWindow.isDestroyed()) {
    welcomeWindow.focus()
    return
  }
  const work = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea
  const win = new BrowserWindow({
    x: Math.round(Math.max(work.x, work.x + (work.width - WIDTH) / 2)),
    y: Math.round(Math.max(work.y, work.y + (work.height - HEIGHT) / 2)),
    width: WIDTH,
    height: HEIGHT,
    useContentSize: true,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    autoHideMenuBar: true,
    backgroundColor: '#121216',
    title: liveSettings !== null ? uiT(liveSettings)('welcome.windowTitle') : 'CapturePack',
    show: false,
    webPreferences: {
      preload: path.join(app.getAppPath(), 'dist', 'preload', 'welcome.js'),
    },
  })
  win.setMenuBarVisibility(false)
  // Re-center using outer bounds because useContentSize excludes the window frame.
  const outer = win.getBounds()
  win.setPosition(
    Math.round(Math.max(work.x, work.x + (work.width - outer.width) / 2)),
    Math.round(Math.max(work.y, work.y + (work.height - outer.height) / 2)),
  )
  let revealed = false
  let startupTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    startupTimer = null
    if (revealed || win.isDestroyed() || win.isVisible()) return
    logWarn(
      `[welcome] Welcome window did not become visible within ${WELCOME_STARTUP_TIMEOUT_MS} ms — closing it`,
    )
    if (welcomeWindow === win) welcomeWindow = null
    win.destroy()
  }, WELCOME_STARTUP_TIMEOUT_MS)
  startupTimer.unref()
  const clearStartupTimer = (): void => {
    if (startupTimer === null) return
    clearTimeout(startupTimer)
    startupTimer = null
  }
  const reveal = (): void => {
    if (revealed || win.isDestroyed()) return
    revealed = true
    clearStartupTimer()
    win.show()
    win.focus()
    markShown()
  }
  // Windows/GPU startup can omit ready-to-show; did-finish-load is the fallback.
  win.once('ready-to-show', reveal)
  win.webContents.once('did-finish-load', reveal)
  win.webContents.once('render-process-gone', (_event, details) => {
    logWarn(`[welcome] Welcome renderer exited (${details.reason})`)
    clearStartupTimer()
    if (welcomeWindow === win) welcomeWindow = null
    if (!win.isDestroyed()) win.destroy()
  })
  win.on('closed', () => {
    clearStartupTimer()
    if (welcomeWindow === win) welcomeWindow = null
  })
  welcomeWindow = win
  void win
    .loadFile(path.join(app.getAppPath(), 'dist', 'renderer', 'welcome', 'welcome.html'))
    .catch((err: unknown) => {
      clearStartupTimer()
      if (welcomeWindow === win) welcomeWindow = null
      if (win.isDestroyed()) return
      logWarn(`[welcome] could not load the Welcome window: ${String(err)}`)
      win.destroy()
    })
}

function tryNow(): void {
  const capture = hooks?.onCapture
  if (capture === undefined) return
  const win = welcomeWindow
  if (win === null || win.isDestroyed()) {
    capture()
    return
  }
  // Wait one compositor beat so the closed window is not captured.
  win.once('closed', () => setTimeout(capture, TRY_NOW_DELAY_MS))
  win.close()
}

function markShown(): void {
  const live = liveSettings
  if (live === null || live.welcomeShown) return
  live.welcomeShown = true
  try {
    persistSettings({ ...live })
  } catch (err) {
    console.error(
      'capturepack: could not persist welcomeShown:',
      err instanceof Error ? err.message : err,
    )
  }
}

function welcomeInfo(live: Settings): WelcomeInfoResult {
  return {
    uiLanguage: uiLanguage(live),
    hotkey: live.captureHotkey,
    outputDir: live.outputDir,
    replaySeconds: live.replaySeconds,
    mcpUrl: mcpEndpoint(),
  }
}

function fromWelcomeWindow(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
  if (welcomeWindow === null || welcomeWindow.isDestroyed()) return false
  return event.sender === welcomeWindow.webContents
}
