import { app, BrowserWindow, clipboard, dialog, ipcMain, screen, shell } from 'electron'
import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  DOM_PROTOCOL_VERSION,
  domBridgeStatus,
  setDomRetention,
  startDomBridge,
  stopDomBridge,
} from './chrome/domBridge'
import {
  forgetActionSecret,
  hasActionSecret,
  storeActionSecret,
} from './actions/host'
import {
  extensionDir,
  bundledExtensionVersion,
  findOurExtensionIds,
  nativeHostState,
  refreshHostManifestIfInstalled,
  registerBrowsers,
  syncExtensionIfChanged,
  unregisterBrowsers,
  writeHostManifest,
} from './chrome/install'

import { IPC } from '../shared/ipc'
import type {
  ChromeIntegrationStatus,
  McpStatus,
  SettingsDisplayOption,
  SettingsGetResult,
  SettingsSetResult,
  SettingsStatusResult,
  StoragePurgeResult,
  StorageUsage,
} from '../shared/ipc'
import { resolveLanguage } from '../shared/i18n'
import { purgeOlderThan, startRetentionScheduler, storageUsage } from './storage'
import type { Settings } from '../shared/types'
import { logError, logInfo, logWarn } from './log'
import { restartCapture } from './capture'
import { updateContextRetention, updateContextUiaEnabled } from './context/runtime'
import {
  currentCaptureHotkey,
  currentImageCaptureHotkey,
  registerCaptureHotkey,
  registerImageCaptureHotkey,
} from './hotkey'
import { uiLanguage, uiT } from './locale'
import { mcpAppliedSettings, mcpStatus, restartMcpServer } from './mcp/service'
import { applyPartial, clearOutputDirOverride, persistSettings } from './settings'
import { uiaPluginStatus } from './uia'
import { setAutoUpdateCheck } from './updater'

const GUIDE_URL = 'https://capturepack.dev/guide'

const EXTENSIONS_URL = 'chrome://extensions'

async function browserExePath(exe: string): Promise<string | null> {
  const { execFile } = await import('node:child_process')
  const key = `Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exe}`
  for (const root of ['HKCU', 'HKLM']) {
    const found = await new Promise<string | null>((resolve) => {
      execFile(
        'reg',
        ['query', `${root}\\${key}`, '/ve'],
        { windowsHide: true },
        (err, stdout) => {
          if (err) {
            resolve(null)
            return
          }
          const match = /REG_SZ\s+(.+)/.exec(stdout)
          const value = match?.[1]?.trim().replace(/^"|"$/g, '') ?? ''
          resolve(value !== '' && fs.existsSync(value) ? value : null)
        },
      )
    })
    if (found !== null) return found
  }
  return null
}

// Resolve and launch directly; cmd start returns 0 even when the browser is missing.
async function openExtensionsPage(): Promise<string | null> {
  const { execFile } = await import('node:child_process')
  const candidates: readonly { exe: string; label: string }[] = [
    { exe: 'chrome.exe', label: 'Chrome' },
    { exe: 'msedge.exe', label: 'Edge' },
    { exe: 'brave.exe', label: 'Brave' },
    { exe: 'chromium.exe', label: 'Chromium' },
  ]
  for (const candidate of candidates) {
    const exePath = await browserExePath(candidate.exe)
    if (exePath === null) continue
    try {
      const child = execFile(exePath, [EXTENSIONS_URL], { windowsHide: false })
      child.unref()
      logInfo(`[chrome] opened ${EXTENSIONS_URL} in ${candidate.label}`)
      return candidate.label
    } catch (err) {
      logError(`[chrome] could not start ${candidate.label}:`, err)
    }
  }
  logWarn('[chrome] no Chromium browser found in App Paths — the page must be opened by hand')
  return null
}

type ChromeHostState = Awaited<ReturnType<typeof nativeHostState>>
type DetectedChromeExtension = ReturnType<typeof findOurExtensionIds>[number]

interface ChromeInstallSnapshot {
  atMs: number
  host: ChromeHostState
  detected: readonly DetectedChromeExtension[]
}

// Cache disk/registry checks because Secure Preferences can be multi-MB per profile.
const CHROME_INSTALL_STATUS_TTL_MS = 15_000
let chromeInstallSnapshot: ChromeInstallSnapshot | null = null

async function chromeInstallStatus(force: boolean): Promise<ChromeInstallSnapshot> {
  const now = Date.now()
  if (
    !force &&
    chromeInstallSnapshot !== null &&
    now - chromeInstallSnapshot.atMs < CHROME_INSTALL_STATUS_TTL_MS
  ) {
    return chromeInstallSnapshot
  }
  const hostPromise = nativeHostState()
  const detected = findOurExtensionIds()
  const host = await hostPromise
  const snapshot: ChromeInstallSnapshot = { atMs: now, host, detected }
  chromeInstallSnapshot = snapshot
  return snapshot
}

async function chromeStatus(forceInstallRefresh = false): Promise<ChromeIntegrationStatus> {
  const bridge = domBridgeStatus()
  const { host, detected } = await chromeInstallStatus(forceInstallRefresh)
  return {
    listening: bridge.listening,
    hostSeen: bridge.hostSeen,
    extensionConnected: bridge.extensionConnected,
    browserGranted: bridge.browserGranted,
    extensionVersion: bridge.extensionVersion,
    protocolVersion: bridge.protocolVersion,
    appProtocolVersion: DOM_PROTOCOL_VERSION,
    protocolCompatible: bridge.protocolCompatible,
    manifestWritten: host.manifestWritten,
    manifestPath: host.manifestPath,
    allowedExtensionIds: host.allowedExtensionIds,
    browsers: host.browsers,
    bundledExtensionVersion: bundledExtensionVersion(),
    extensionDir: host.extensionDir,
    extensionDirExists: host.extensionDirExists,
    legacyExtensionLoaded: detected.some((d) => d.legacy === true),
    legacyExtensionDir: host.legacyExtensionDir,
    events: bridge.events,
    elementPicks: bridge.elementPicks,
    rejected: bridge.rejected,
    lastRejection: bridge.lastRejection,
    picker: bridge.picker,
    detected,
  }
}

let settingsWindow: BrowserWindow | null = null
let liveSettings: Settings | null = null

export interface SettingsIpcHooks {
  onLanguageChanged?: () => void
  onCapture?: () => void
  onImageCapture?: () => void
  onHotkeyChanged?: () => void
  onImageHotkeyChanged?: () => void
  onLaunchAtLoginChanged?: (enabled: boolean) => void
}

export function registerSettingsIpc(live: Settings, hooks: SettingsIpcHooks = {}): void {
  liveSettings = live

  startRetentionScheduler(live)

  ipcMain.handle(IPC.settingsGet, (): SettingsGetResult => {
    return {
      settings: { ...live },
      displays: listDisplays(live),
      appVersion: app.getVersion(),
      status: liveStatus(live),
      uiLanguage: uiLanguage(live),
      systemLanguage: resolveLanguage('system', app.getLocale()),
    }
  })

  ipcMain.handle(IPC.settingsStatus, (): SettingsStatusResult => liveStatus(live))

  ipcMain.handle(IPC.settingsMcpRestart, async (): Promise<SettingsStatusResult> => {
    const restarted: McpStatus = await restartMcpServer(live)
    return { ...liveStatus(live), mcp: restarted }
  })

  ipcMain.handle(IPC.settingsSet, async (_event, patch: unknown): Promise<SettingsSetResult> => {
    const safePatch =
      patch !== null && typeof patch === 'object' && !Array.isArray(patch)
        ? (patch as Record<string, unknown>)
        : {}
    const before = { ...live }
    const applied = applyPartial(live, safePatch)
    Object.assign(live, applied)
    if (typeof safePatch.outputDir === 'string' && applied.outputDir === safePatch.outputDir) {
      clearOutputDirOverride()
    }
    let hotkeyFailed = false
    const hotkeyPatched = typeof safePatch.captureHotkey === 'string'
    if (
      live.captureHotkey !== before.captureHotkey ||
      (hotkeyPatched && currentCaptureHotkey() !== live.captureHotkey)
    ) {
      hotkeyFailed = !applyCaptureHotkey(live, before.captureHotkey, hooks)
    }
    let imageHotkeyFailed = false
    const imageHotkeyPatched = typeof safePatch.imageCaptureHotkey === 'string'
    if (
      live.imageCaptureHotkey !== before.imageCaptureHotkey ||
      (imageHotkeyPatched && currentImageCaptureHotkey() !== live.imageCaptureHotkey)
    ) {
      imageHotkeyFailed = !applyImageCaptureHotkey(
        live,
        before.imageCaptureHotkey,
        hooks,
      )
    }
    try {
      persistSettings({ ...live })
    } catch (err) {
      console.error('capturepack: settings write failed:', errorMessage(err))
    }
    if (
      live.recordingEnabled !== before.recordingEnabled ||
      live.captureDisplay !== before.captureDisplay ||
      live.fps !== before.fps ||
      live.replaySeconds !== before.replaySeconds ||
      live.replayMaxWidth !== before.replayMaxWidth
    ) {
      void restartCapture(live)
    }
    if (live.replaySeconds !== before.replaySeconds) {
      updateContextRetention(live.replaySeconds * 1000)
      setDomRetention(live.replaySeconds * 1000)
    }
    if (live.uiaEnabled !== before.uiaEnabled) {
      updateContextUiaEnabled(live.uiaEnabled)
    }
    if (live.chromeDomEnabled !== before.chromeDomEnabled) {
      if (live.chromeDomEnabled) {
        syncExtensionIfChanged()
        void refreshHostManifestIfInstalled()
        startDomBridge()
      } else {
        stopDomBridge()
      }
      chromeInstallSnapshot = null
    }
    if (live.autoUpdateCheck !== before.autoUpdateCheck) {
      setAutoUpdateCheck(live.autoUpdateCheck)
    }
    if (live.launchAtLogin !== before.launchAtLogin) {
      hooks.onLaunchAtLoginChanged?.(live.launchAtLogin)
    }
    if (live.language !== before.language) {
      hooks.onLanguageChanged?.()
    }
    if (live.mcpEnabled !== before.mcpEnabled) {
      await restartMcpServer(live)
    }
    return { settings: { ...live }, hotkeyFailed, imageHotkeyFailed }
  })

  ipcMain.handle(IPC.settingsPickOutputDir, async (): Promise<string | null> => {
    const options: Electron.OpenDialogOptions = {
      title: uiT(live)('settings.chooseOutputFolder'),
      defaultPath: live.outputDir,
      properties: ['openDirectory', 'createDirectory'],
    }
    const result =
      settingsWindow !== null && !settingsWindow.isDestroyed()
        ? await dialog.showOpenDialog(settingsWindow, options)
        : await dialog.showOpenDialog(options)
    if (result.canceled) return null
    return result.filePaths[0] ?? null
  })

  ipcMain.handle(IPC.settingsOpenOutput, async (): Promise<void> => {
    try {
      fs.mkdirSync(live.outputDir, { recursive: true })
    } catch (err) {
      logWarn(`[settings] could not create the output folder: ${errorMessage(err)}`)
      return
    }
    try {
      const error = await shell.openPath(live.outputDir)
      if (error !== '') logWarn(`[settings] could not open the output folder: ${error}`)
    } catch (err) {
      logWarn(`[settings] could not open the output folder: ${errorMessage(err)}`)
    }
  })

  ipcMain.handle(IPC.settingsChromeStatus, async (): Promise<ChromeIntegrationStatus> => {
    return chromeStatus()
  })

  ipcMain.handle(
    IPC.settingsChromeInstall,
    async (_event, extensionId: unknown): Promise<ChromeIntegrationStatus> => {
      const id = typeof extensionId === 'string' ? extensionId.trim().toLowerCase() : ''
      if (!/^[a-p]{32}$/.test(id)) throw new Error('that is not a Chrome extension ID')
      try {
        writeHostManifest([id])
        await registerBrowsers()
      } catch (err) {
        logError('capturepack: installing the native messaging host failed:', err)
      }
      return chromeStatus(true)
    },
  )

  ipcMain.handle(IPC.settingsChromeUninstall, async (): Promise<ChromeIntegrationStatus> => {
    await unregisterBrowsers()
    return chromeStatus(true)
  })

  // shell.openExternal rejects chrome:// URLs, so launch the browser directly.
  ipcMain.handle(IPC.settingsChromeOpenExtensionsPage, async (): Promise<string | null> => {
    return openExtensionsPage()
  })

  ipcMain.handle(IPC.settingsChromeDetect, async (): Promise<ChromeIntegrationStatus> => {
    const found = findOurExtensionIds()
    if (found.length > 0) {
      try {
        writeHostManifest(found.map((f) => f.id))
        await registerBrowsers()
        logInfo(`[chrome] found this extension as ${found.map((f) => f.id).join(', ')}`)
      } catch (err) {
        logError('capturepack: registering the detected extension failed:', err)
      }
    }
    return chromeStatus(true)
  })

  ipcMain.handle(IPC.settingsStorageUsage, async (): Promise<StorageUsage> => {
    return storageUsage(live)
  })

  ipcMain.handle(
    IPC.settingsStoragePurge,
    async (_event, days: unknown): Promise<StoragePurgeResult> => {
      const olderThanDays = typeof days === 'number' && Number.isFinite(days) ? days : NaN
      if (!(olderThanDays >= 0)) {
        return { ok: false, packsDeleted: 0, bytesFreed: 0, error: 'unsupported age' }
      }
      return purgeOlderThan(live, olderThanDays)
    },
  )

  ipcMain.handle(
    IPC.settingsActionSetSecret,
    async (_event, configIdOrPayload: unknown, secretArg?: unknown): Promise<boolean> => {
      let configId = ''
      let secret = ''
      if (
        configIdOrPayload !== null &&
        typeof configIdOrPayload === 'object' &&
        'configId' in configIdOrPayload &&
        'secret' in configIdOrPayload
      ) {
        configId = String((configIdOrPayload as { configId: unknown }).configId ?? '').trim()
        secret = String((configIdOrPayload as { secret: unknown }).secret ?? '')
      } else if (typeof configIdOrPayload === 'string') {
        configId = configIdOrPayload.trim()
        secret = typeof secretArg === 'string' ? secretArg : ''
      }
      if (configId === '' || secret === '') return false
      return storeActionSecret(configId, secret)
    },
  )

  ipcMain.handle(
    IPC.settingsActionHasSecret,
    async (_event, configIdOrPayload: unknown): Promise<boolean> => {
      let configId = ''
      if (
        configIdOrPayload !== null &&
        typeof configIdOrPayload === 'object' &&
        'configId' in configIdOrPayload
      ) {
        configId = String((configIdOrPayload as { configId: unknown }).configId ?? '').trim()
      } else if (typeof configIdOrPayload === 'string') {
        configId = configIdOrPayload.trim()
      }
      if (configId === '') return false
      return hasActionSecret(configId)
    },
  )

  ipcMain.handle(
    IPC.settingsActionForgetSecret,
    async (_event, configIdOrPayload: unknown): Promise<void> => {
      let configId = ''
      if (
        configIdOrPayload !== null &&
        typeof configIdOrPayload === 'object' &&
        'configId' in configIdOrPayload
      ) {
        configId = String((configIdOrPayload as { configId: unknown }).configId ?? '').trim()
      } else if (typeof configIdOrPayload === 'string') {
        configId = configIdOrPayload.trim()
      }
      if (configId === '') return
      forgetActionSecret(configId)
    },
  )

  ipcMain.on(IPC.settingsChromeCopyPath, () => {
    const dir = extensionDir()
    if (dir !== '') clipboard.writeText(dir)
  })

  ipcMain.on(IPC.settingsChromeOpenFolder, () => {
    const dir = extensionDir()
    if (dir === '') return
    void shell.openPath(dir)
  })

  ipcMain.on(IPC.settingsOpenGuide, () => {
    void shell.openExternal(GUIDE_URL).catch((err: unknown) => {
      console.error(
        'capturepack: could not open the guide:',
        err instanceof Error ? err.message : err,
      )
    })
  })
}

const SETTINGS_STARTUP_TIMEOUT_MS = 10_000

export function openSettingsWindow(): void {
  if (settingsWindow !== null && !settingsWindow.isDestroyed()) {
    if (settingsWindow.isMinimized()) settingsWindow.restore()
    settingsWindow.focus()
    return
  }
  const win = new BrowserWindow({
    width: 760,
    height: 600,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    autoHideMenuBar: true,
    backgroundColor: '#121216',
    title: liveSettings !== null ? uiT(liveSettings)('settings.windowTitle') : 'CapturePack',
    show: false,
    webPreferences: {
      preload: path.join(app.getAppPath(), 'dist', 'preload', 'settings.js'),
    },
  })
  win.setMenuBarVisibility(false)
  let revealed = false
  let startupTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    startupTimer = null
    if (revealed || win.isDestroyed() || win.isVisible()) return
    logWarn(
      `[settings] Settings window did not become visible within ${SETTINGS_STARTUP_TIMEOUT_MS} ms — closing it`,
    )
    if (settingsWindow === win) settingsWindow = null
    win.destroy()
  }, SETTINGS_STARTUP_TIMEOUT_MS)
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
  }
  // Windows/GPU startup can omit ready-to-show; did-finish-load is the fallback.
  win.once('ready-to-show', reveal)
  win.webContents.once('did-finish-load', reveal)
  win.webContents.once('render-process-gone', (_event, details) => {
    logWarn(`[settings] Settings renderer exited (${details.reason})`)
    clearStartupTimer()
    if (settingsWindow === win) settingsWindow = null
    if (!win.isDestroyed()) win.destroy()
  })
  win.on('closed', () => {
    clearStartupTimer()
    if (settingsWindow === win) settingsWindow = null
  })
  settingsWindow = win
  void win
    .loadFile(path.join(app.getAppPath(), 'dist', 'renderer', 'settings', 'settings.html'))
    .catch((err: unknown) => {
      clearStartupTimer()
      if (settingsWindow === win) settingsWindow = null
      if (win.isDestroyed()) return
      logWarn(`[settings] could not load the Settings window: ${errorMessage(err)}`)
      win.destroy()
    })
}

function applyCaptureHotkey(live: Settings, previous: string, hooks: SettingsIpcHooks): boolean {
  const handler = hooks.onCapture
  if (handler === undefined) return true
  if (registerCaptureHotkey(live.captureHotkey, handler)) {
    hooks.onHotkeyChanged?.()
    return true
  }
  live.captureHotkey = previous
  registerCaptureHotkey(previous, handler)
  return false
}

function applyImageCaptureHotkey(
  live: Settings,
  previous: string,
  hooks: SettingsIpcHooks,
): boolean {
  const handler = hooks.onImageCapture
  if (handler === undefined) return true
  if (registerImageCaptureHotkey(live.imageCaptureHotkey, handler)) {
    hooks.onImageHotkeyChanged?.()
    return true
  }
  live.imageCaptureHotkey = previous
  registerImageCaptureHotkey(previous, handler)
  return false
}

function listDisplays(live: Settings): SettingsDisplayOption[] {
  const t = uiT(live)
  const primaryId = screen.getPrimaryDisplay().id
  return screen.getAllDisplays().map((d) => {
    const w = Math.round(d.size.width * d.scaleFactor)
    const h = Math.round(d.size.height * d.scaleFactor)
    const primary = d.id === primaryId ? ` — ${t('settings.primary')}` : ''
    return { id: String(d.id), label: `${w}×${h} at ${d.bounds.x},${d.bounds.y}${primary}` }
  })
}

function liveStatus(live: Settings): SettingsStatusResult {
  return {
    mcp: mcpStatus(),
    mcpSettings: { ...(mcpAppliedSettings() ?? live) },
    uia: uiaPluginStatus(live.uiaEnabled),
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

