import { app, BrowserWindow, clipboard, ipcMain, nativeImage, shell } from 'electron'
import type { IpcMainEvent, IpcMainInvokeEvent } from 'electron'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import * as path from 'node:path'
import { IPC } from '../shared/ipc'
import type { TranslateFn } from '../shared/i18n'
import type {
  HistoryActionResult,
  HistoryAnnotatedState,
  ActionRetryResult,
  HistoryCreateShareResult,
  HistoryCreateZipResult,
  HistoryListResult,
  HistoryPackSummary,
  HistoryRenameResult,
  HistoryRenderStatusPayload,
  HistorySharePlan,
  HistorySharePlanResult,
  HistoryShareStillResult,
  StorageUsage,
} from '../shared/ipc'
import type { ActionResult } from '../shared/actions'
import { onActionResultsChange, parseActionResults, readActionResults, retryAction } from './actions/host'
import { stripUtf8Bom } from '../shared/json'
import { readSettings } from './settings'
import { DEFAULT_CAPTURE_HOTKEY } from '../shared/types'
import type { Annotation, Manifest, Settings } from '../shared/types'
import { captureKindOf } from '../shared/captureMedia'
import {
  isRenderInFlight,
  onRenderStateChange,
  startAnnotatedRender,
  startDisplayRender,
  startKeyframeStill,
} from './annotatedRender'
import { createPackZip, replayMimeType } from './exporter'
import type { PackHandle as ExportPackHandle } from './exporter'
import { packDocLanguage, uiLanguage, uiT } from './locale'
import { createPackStore, openPack } from './mcp/store'
import type { PackHandle as StorePackHandle, PackStore, RawPackEntry } from './mcp/store'
import { moveNoReplace } from './moveNoReplace'
import {
  archiveStem,
  archiveSuffix,
  hasOtherSiblingArchive,
  shareBundlePath,
  siblingArchive,
  siblingShareBundle,
} from './packArchive'
import { directoryHoldsCapturePack } from '../shared/packIdentity'
import { beginPackOperation } from './packOperations'
import {
  createShareBundle,
  planShareBundle,
  readCanonicalShareStill,
  ShareBundleError,
  type ShareBundlePlan,
} from './shareBundle'
import { analyzePrompt } from './saveToast'
import { startEditFlow } from './session'
import { openSettingsWindow } from './settingsWindow'
import { invalidateStorageUsage, storageUsage } from './storage'
import { copyTextToClipboard } from './clipboard'
import {
  historyAnnotatedState,
  historyRerenderKind,
  planHistoryRerender,
  type HistoryRerenderPlan,
} from './historyRerenderPlan'
import { safeViewerPath } from './viewer'

const THUMB_WIDTH = 320
const MAX_PACK_NAME_LENGTH = 180
const HISTORY_STARTUP_TIMEOUT_MS = 10_000
const SHARE_PREVIEW_WIDTH = 240
const SHARE_PREVIEW_HEIGHT = 180
const INVALID_NAME_CHARS = /[<>:"/\\|?*\u0000-\u001f]/
const RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i
const PACK_EXT = '.zip'

let historyWindow: BrowserWindow | null = null
let ipcRegistered = false
let liveSettings: Settings | null = null

let store: PackStore | null = null
let storeDir: string | null = null
let unsubscribeStore: (() => void) | null = null

const summaryCache = new Map<string, { stamp: number; summary: HistoryPackSummary }>()
const searchTextCache = new Map<string, { stamp: number; text: string }>()
const thumbCache = new Map<string, { stamp: number; dataUrl: string | null }>()
const sizeCache = new Map<string, { stamp: number; bytes: number }>()
const sharePlanCache = new Map<string, ShareBundlePlan>()
let historyShareOperationInFlight = false

export function registerHistoryIpc(live: Settings): void {
  liveSettings = live
  if (ipcRegistered) return
  ipcRegistered = true

  onRenderStateChange((dirPath, state, ratio) => {
    if (historyWindow !== null && !historyWindow.isDestroyed()) {
      const payload: HistoryRenderStatusPayload = {
        path: dirPath,
        state,
        ...(ratio === undefined ? {} : { ratio }),
      }
      historyWindow.webContents.send(IPC.historyRenderStatus, payload)
    }
  })

  onActionResultsChange((packDir) => {
    forgetDerivedPackData(packDir)
    invalidateStorageUsage()
    notifyHistoryChanged()
  })

  ipcMain.handle(IPC.historyList, (event): HistoryListResult => {
    if (!fromHistory(event)) {
      return { outputDir: '', packs: [], uiLanguage: 'en', captureHotkey: DEFAULT_CAPTURE_HOTKEY }
    }
    const s = getStore()
    const entries = s.entries()
    pruneCaches(new Set(entries.map((e) => e.path)))
    return {
      outputDir: s.outputDir,
      packs: entries.map(safeSummarize),
      uiLanguage: uiLanguage(live),
      captureHotkey: live.captureHotkey,
      actionConfigs: live.actionConfigs,
    }
  })

  ipcMain.handle(IPC.historyThumb, (event, ref: unknown): string | null => {
    if (!fromHistory(event)) return null
    const entry = entryFor(ref)
    if (entry === null) return null
    const stamp = packStamp(entry)
    const cached = thumbCache.get(entry.path)
    if (cached && cached.stamp === stamp) return cached.dataUrl
    let dataUrl: string | null = null
    try {
      const png = openPack(entry.path, entry.kind, entry.id).readBinary('snapshot.png')
      if (png !== null) {
        let image = nativeImage.createFromBuffer(png)
        if (!image.isEmpty()) {
          if (image.getSize().width > THUMB_WIDTH) image = image.resize({ width: THUMB_WIDTH })
          dataUrl = image.toDataURL()
        }
      }
    } catch {
      dataUrl = null
    }
    thumbCache.set(entry.path, { stamp, dataUrl })
    return dataUrl
  })

  ipcMain.handle(IPC.historySize, async (event, ref: unknown): Promise<number | null> => {
    if (!fromHistory(event)) return null
    const entry = entryFor(ref)
    if (entry === null) return null
    const stamp = packStamp(entry)
    const cached = sizeCache.get(entry.path)
    if (cached && cached.stamp === stamp) return cached.bytes
    try {
      const bytes = entry.kind === 'zip' ? (await stat(entry.path)).size : await dirSize(entry.path)
      sizeCache.set(entry.path, { stamp, bytes })
      return bytes
    } catch {
      return null
    }
  })

  ipcMain.handle(IPC.historyUsage, (event): StorageUsage | null => {
    if (!fromHistory(event)) return null
    return liveSettings === null ? null : storageUsage(liveSettings)
  })

  ipcMain.handle(IPC.historySearchText, (event, ref: unknown): string => {
    if (!fromHistory(event)) return ''
    const entry = entryFor(ref)
    if (entry === null) return ''
    const stamp = packStamp(entry)
    const cached = searchTextCache.get(entry.path)
    if (cached && cached.stamp === stamp) return cached.text
    let text = ''
    try {
      const pack = openPack(entry.path, entry.kind, entry.id)
      const report = pack.report() ?? ''
      const note = pack.manifest()?.note
      const annotationTexts = annotationsOf(pack)
        .map((a) => (typeof a.text === 'string' ? a.text : ''))
        .join('\n')
      text = `${report}\n${typeof note === 'string' ? note : ''}\n${annotationTexts}`.toLowerCase()
    } catch {
      text = ''
    }
    searchTextCache.set(entry.path, { stamp, text })
    return text
  })

  ipcMain.handle(IPC.historyOpenPack, (event, ref: unknown): HistoryActionResult => {
    if (!fromHistory(event)) return { ok: false, error: 'not the history window' }
    const entry = entryFor(ref)
    const t = uiT(live)
    if (entry === null) return { ok: false, error: t('history.errPackNotFound') }
    if (entry.kind !== 'dir') return { ok: false, error: t('history.editZipTooltip') }
    if (liveSettings === null) return { ok: false, error: t('history.couldNotEdit') }
    if (isRenderInFlight(entry.path)) {
      return { ok: false, error: t('history.shareErrNotReady') }
    }
    return startEditFlow(entry.path, liveSettings)
      ? { ok: true }
      : { ok: false, error: t('history.errFlowBusy') }
  })

  ipcMain.handle(IPC.historyPlay, async (event, ref: unknown): Promise<HistoryActionResult> => {
    if (!fromHistory(event)) return { ok: false, error: 'not the history window' }
    const entry = entryFor(ref)
    const t = uiT(live)
    if (entry === null) return { ok: false, error: t('history.errPackNotFound') }
    if (entry.kind !== 'dir') return { ok: false, error: t('history.errZipPlay') }
    const pack = openPack(entry.path, entry.kind, entry.id)
    const manifest = pack.manifest()
    const file = resolveHistoryPlayFile(entry.path, manifest)
    if (file === null) return { ok: false, error: t('history.errNotRendered') }
    const result = await shell.openPath(file)
    return result === '' ? { ok: true } : { ok: false, error: result }
  })

  ipcMain.handle(IPC.historyCreateZip, async (event, ref: unknown): Promise<HistoryCreateZipResult> => {
    if (!fromHistory(event)) return { ok: false, error: 'not the history window' }
    const entry = entryFor(ref)
    const t = uiT(live)
    if (entry === null) return { ok: false, error: t('history.errPackNotFound') }
    if (entry.kind !== 'dir') return { ok: false, error: t('history.errAlreadyZip') }
    if (isRenderInFlight(entry.path)) {
      return { ok: false, error: t('history.shareErrNotReady') }
    }
    const release = beginPackOperation(entry.path)
    if (release === null) return { ok: false, error: t('history.shareErrBusy') }
    try {
      if (isRenderInFlight(entry.path)) {
        return { ok: false, error: t('history.shareErrNotReady') }
      }
      const zipPath = await createPackZip(entry.path)
      invalidateStorageUsage()
      return { ok: true, zipPath }
    } catch (err) {
      const error = errorMessage(err)
      console.error('capturepack: history Create ZIP failed:', error)
      return { ok: false, error }
    } finally {
      release()
    }
  })

  ipcMain.handle(
    IPC.historyPlanShare,
    async (event, ref: unknown): Promise<HistorySharePlanResult> => {
      if (!fromHistory(event)) return { ok: false, error: 'not the history window' }
      const entry = entryFor(ref)
      const t = uiT(live)
      if (entry === null) return { ok: false, error: t('history.errPackNotFound') }
      if (entry.kind !== 'dir') return { ok: false, error: t('history.shareErrFolderOnly') }
      if (isRenderInFlight(entry.path)) {
        return { ok: false, error: t('history.shareErrNotReady') }
      }
      const release = beginHistoryShareOperation(entry.path)
      if (release === null) return { ok: false, error: t('history.shareErrBusy') }
      try {
        if (isRenderInFlight(entry.path)) {
          return { ok: false, error: t('history.shareErrNotReady') }
        }
        const plan = await planShareBundle(entry.path, { opaqueRedaction: true })
        const historyPlan = await sharePlanForHistory(plan)
        if (!fromHistory(event)) {
          return { ok: false, error: 'history window closed' }
        }
        sharePlanCache.set(entry.path, plan)
        return { ok: true, plan: historyPlan }
      } catch (err) {
        sharePlanCache.delete(entry.path)
        return { ok: false, error: shareErrorMessage(err, t) }
      } finally {
        release()
      }
    },
  )

  ipcMain.handle(
    IPC.historyShareStill,
    async (
      event,
      ref: unknown,
      revision: unknown,
      index: unknown,
    ): Promise<HistoryShareStillResult> => {
      if (!fromHistory(event)) return { ok: false, error: 'not the history window' }
      const entry = entryFor(ref)
      const t = uiT(live)
      if (entry === null) return { ok: false, error: t('history.errPackNotFound') }
      if (entry.kind !== 'dir') return { ok: false, error: t('history.shareErrFolderOnly') }
      if (
        typeof revision !== 'string' ||
        !/^[0-9a-f]{64}$/u.test(revision) ||
        typeof index !== 'number' ||
        !Number.isInteger(index) ||
        index < 0
      ) {
        return { ok: false, error: t('history.shareErrReviewAgain') }
      }
      if (isRenderInFlight(entry.path)) {
        return { ok: false, error: t('history.shareErrNotReady') }
      }
      const release = beginHistoryShareOperation(entry.path)
      if (release === null) return { ok: false, error: t('history.shareErrBusy') }
      try {
        if (isRenderInFlight(entry.path)) {
          return { ok: false, error: t('history.shareErrNotReady') }
        }
        const plan = sharePlanCache.get(entry.path)
        const planned = plan?.entries[index]
        if (plan === undefined || plan.revision !== revision || planned === undefined) {
          return { ok: false, error: t('history.shareErrReviewAgain') }
        }
        const still = await readCanonicalShareStill(planned)
        return {
          ok: true,
          revision,
          index,
          width: still.width,
          height: still.height,
          // Copy exact slice so Buffer shared slab is not exposed over IPC.
          pngBytes: Uint8Array.from(still.bytes),
        }
      } catch (err) {
        sharePlanCache.delete(entry.path)
        return { ok: false, error: shareErrorMessage(err, t) }
      } finally {
        release()
      }
    },
  )

  ipcMain.handle(
    IPC.historyCreateShare,
    async (event, ref: unknown, revision: unknown): Promise<HistoryCreateShareResult> => {
      if (!fromHistory(event)) return { ok: false, error: 'not the history window' }
      const entry = entryFor(ref)
      const t = uiT(live)
      if (entry === null) return { ok: false, error: t('history.errPackNotFound') }
      if (entry.kind !== 'dir') return { ok: false, error: t('history.shareErrFolderOnly') }
      if (typeof revision !== 'string' || revision === '') {
        return { ok: false, error: t('history.shareErrReviewAgain') }
      }
      if (isRenderInFlight(entry.path)) {
        return { ok: false, error: t('history.shareErrNotReady') }
      }
      const release = beginHistoryShareOperation(entry.path)
      if (release === null) return { ok: false, error: t('history.shareErrBusy') }
      try {
        if (isRenderInFlight(entry.path)) {
          return { ok: false, error: t('history.shareErrNotReady') }
        }
        const result = await createShareBundle(entry.path, revision, { opaqueRedaction: true })
        sharePlanCache.delete(entry.path)
        invalidateStorageUsage()
        return { ok: true, bundlePath: result.zipPath }
      } catch (err) {
        sharePlanCache.delete(entry.path)
        return { ok: false, error: shareErrorMessage(err, t) }
      } finally {
        release()
      }
    },
  )

  ipcMain.on(IPC.historyOpenFolder, (event, ref: unknown) => {
    if (!fromHistory(event)) return
    const entry = entryFor(ref)
    if (entry === null) return
    if (entry.kind === 'dir') void shell.openPath(entry.path)
    else shell.showItemInFolder(entry.path)
  })

  ipcMain.on(IPC.historyOpenSettings, (event) => {
    if (!fromHistory(event)) return
    openSettingsWindow()
  })

  ipcMain.on(IPC.historyCopyPath, (event, ref: unknown) => {
    if (!fromHistory(event)) return
    const entry = entryFor(ref)
    if (entry !== null) clipboard.writeText(entry.path)
  })

  ipcMain.handle(IPC.historyCopyPrompt, async (event, ref: unknown): Promise<boolean> => {
    if (!fromHistory(event)) return false
    const entry = entryFor(ref)
    if (entry === null) return false
    return copyTextToClipboard(analyzePrompt(entry.path))
  })

  ipcMain.handle(IPC.historyRerender, (event, ref: unknown): HistoryActionResult => {
    if (!fromHistory(event)) return { ok: false, error: 'not the history window' }
    const entry = entryFor(ref)
    if (entry === null) return { ok: false, error: uiT(live)('history.errPackNotFound') }
    if (entry.kind !== 'dir') return { ok: false, error: uiT(live)('history.errZipRerender') }
    return startRerender(entry)
  })

  ipcMain.handle(IPC.historyRename, async (event, ref: unknown, newName: unknown): Promise<HistoryRenameResult> => {
    if (!fromHistory(event)) return { ok: false, error: 'not the history window' }
    const entry = entryFor(ref)
    const t = uiT(live)
    if (entry === null) return { ok: false, error: t('history.errPackNotFound') }
    const release = beginPackOperation(entry.path)
    if (release === null) return { ok: false, error: t('history.shareErrBusy') }
    try {
      const result = await renamePack(entry, typeof newName === 'string' ? newName : '')
      if (result.ok) invalidateStorageUsage()
      return result
    } finally {
      release()
    }
  })

  ipcMain.handle(IPC.historyDelete, async (event, ref: unknown): Promise<HistoryActionResult> => {
    if (!fromHistory(event)) return { ok: false, error: 'not the history window' }
    const entry = entryFor(ref)
    const t = uiT(live)
    if (entry === null) return { ok: false, error: t('history.errPackNotFound') }
    const release = beginPackOperation(entry.path)
    if (release === null) return { ok: false, error: t('history.shareErrBusy') }
    let changed = false
    try {
      // Trash companion copies first so a lock failure cannot orphan them.
      if (entry.kind === 'dir') {
        const copies = [shareTwinPath(entry), siblingArchive(entry.path)].filter(
          (candidate): candidate is string => candidate !== null,
        )
        for (const copy of copies) {
          try {
            await shell.trashItem(copy)
            changed = true
          } catch (err) {
            return { ok: false, error: errorMessage(err) }
          }
        }
      }
      try {
        await shell.trashItem(entry.path)
        changed = true
      } catch (err) {
        return { ok: false, error: errorMessage(err) }
      }
      return { ok: true }
    } finally {
      if (changed) invalidateStorageUsage()
      release()
    }
  })

  ipcMain.handle(IPC.historyActionResults, (event, ref: unknown): ActionResult[] => {
    if (!fromHistory(event)) return []
    const entry = entryFor(ref)
    if (entry === null) return []
    if (entry.kind === 'dir') {
      return readActionResults(entry.path)
    }
    const pack = openPack(entry.path, entry.kind, entry.id)
    return readZipActionResults(pack)
  })

  ipcMain.handle(IPC.historyActionRetry, async (event, ref: unknown, configId: unknown): Promise<ActionRetryResult> => {
    if (!fromHistory(event)) return { ok: false, error: 'not the history window' }
    if (typeof configId !== 'string' || configId === '') {
      return { ok: false, error: 'Invalid config id' }
    }
    const entry = entryFor(ref)
    if (entry === null) return { ok: false, error: 'Pack not found' }
    if (entry.kind !== 'dir') {
      return { ok: false, error: 'Cannot retry actions on an archived pack' }
    }
    const settings = liveSettings ?? readSettings()
    const config = settings.actionConfigs.find((c) => c.configId === configId)
    if (config === undefined || !config.enabled) {
      return { ok: false, error: 'Action configuration is disabled or not found' }
    }
    const manifestPath = path.join(entry.path, 'manifest.json')
    if (!fs.existsSync(manifestPath)) {
      return { ok: false, error: 'Manifest not found' }
    }
    let packId = ''
    try {
      const raw = fs.readFileSync(manifestPath, 'utf8')
      const parsed: unknown = JSON.parse(stripUtf8Bom(raw))
      if (typeof parsed === 'object' && parsed !== null) {
        const id = (parsed as Record<string, unknown>).id
        packId = typeof id === 'string' ? id : ''
      }
    } catch {
      return { ok: false, error: 'Could not read pack manifest' }
    }
    if (packId === '') {
      return { ok: false, error: 'Empty pack id' }
    }
    try {
      const result = await retryAction(
        {
          packDir: entry.path,
          packId,
          packState: 'complete',
          configs: settings.actionConfigs,
          webhooks: settings.actionWebhooks,
        },
        configId,
      )
      if (result === null) {
        return { ok: false, error: 'Action retry returned no result' }
      }
      summaryCache.delete(entry.path)
      return { ok: true, result }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })
}

export function openHistoryWindow(): void {
  if (historyWindow !== null && !historyWindow.isDestroyed()) {
    if (historyWindow.isMinimized()) historyWindow.restore()
    historyWindow.focus()
    return
  }
  const win = new BrowserWindow({
    width: 900,
    height: 640,
    minWidth: 720,
    minHeight: 480,
    autoHideMenuBar: true,
    backgroundColor: '#121216',
    title: liveSettings !== null ? uiT(liveSettings)('history.windowTitle') : 'CapturePack',
    show: false,
    webPreferences: {
      preload: path.join(app.getAppPath(), 'dist', 'preload', 'history.js'),
    },
  })
  historyWindow = win
  win.setMenuBarVisibility(false)
  let revealed = false
  let startupTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    startupTimer = null
    if (revealed || win.isDestroyed() || win.isVisible()) return
    console.error(
      `capturepack: History did not become visible within ${HISTORY_STARTUP_TIMEOUT_MS} ms — closing it`,
    )
    if (historyWindow === win) {
      historyWindow = null
      sharePlanCache.clear()
    }
    win.destroy()
  }, HISTORY_STARTUP_TIMEOUT_MS)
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
  win.on('closed', () => {
    clearStartupTimer()
    if (historyWindow === win) {
      historyWindow = null
      sharePlanCache.clear()
    }
  })
  win.on('focus', () => {
    if (!win.isDestroyed()) win.webContents.send(IPC.historyChanged)
  })
  win.once('show', clearStartupTimer)
  win.webContents.once('render-process-gone', (_event, details) => {
    console.error(`capturepack: History renderer exited (${details.reason})`)
    clearStartupTimer()
    if (historyWindow === win) {
      historyWindow = null
      sharePlanCache.clear()
    }
    if (!win.isDestroyed()) win.destroy()
  })
  void win
    .loadFile(path.join(app.getAppPath(), 'dist', 'renderer', 'history', 'history.html'))
    .catch((err: unknown) => {
      clearStartupTimer()
      if (historyWindow === win) {
        historyWindow = null
        sharePlanCache.clear()
      }
      console.error('capturepack: loading History failed:', errorMessage(err))
      if (!win.isDestroyed()) win.destroy()
    })
}

function liveT(): ReturnType<typeof uiT> {
  return uiT(liveSettings ?? ({ language: 'system', packLanguage: 'ui' } as Settings))
}

export function notifyHistoryChanged(): void {
  if (historyWindow !== null && !historyWindow.isDestroyed()) {
    historyWindow.webContents.send(IPC.historyChanged)
  }
}

export function disposeHistory(): void {
  unsubscribeStore?.()
  unsubscribeStore = null
  store?.dispose()
  store = null
  storeDir = null
  sharePlanCache.clear()
}

function getStore(): PackStore {
  const settings = liveSettings
  if (settings === null) throw new Error('history IPC is not registered')
  if (store !== null && storeDir === settings.outputDir) return store
  unsubscribeStore?.()
  store?.dispose()
  const created = createPackStore({ outputDir: settings.outputDir, watch: true })
  store = created
  storeDir = settings.outputDir
  unsubscribeStore = created.onDidChange(() => {
    if (historyWindow !== null && !historyWindow.isDestroyed()) {
      historyWindow.webContents.send(IPC.historyChanged)
    }
  })
  return created
}

function fromHistory(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
  return (
    historyWindow !== null &&
    !historyWindow.isDestroyed() &&
    event.sender === historyWindow.webContents
  )
}

function beginHistoryShareOperation(packPath: string): (() => void) | null {
  if (historyShareOperationInFlight) return null
  historyShareOperationInFlight = true
  const releasePack = beginPackOperation(packPath)
  if (releasePack === null) {
    historyShareOperationInFlight = false
    return null
  }
  let released = false
  return () => {
    if (released) return
    released = true
    releasePack()
    historyShareOperationInFlight = false
  }
}

function entryFor(ref: unknown): RawPackEntry | null {
  if (typeof ref !== 'string' || ref === '') return null
  return getStore().entries().find((e) => e.path === ref) ?? null
}

export function safePackPath(baseDir: string, rel: unknown): string | null {
  const safeRel = safeViewerPath(rel)
  if (safeRel === null) return null
  try {
    const resolvedBase = path.resolve(baseDir)
    const resolvedTarget = path.resolve(resolvedBase, safeRel)
    const relFromBase = path.relative(resolvedBase, resolvedTarget)
    if (relFromBase === '' || relFromBase.startsWith('..') || path.isAbsolute(relFromBase)) {
      return null
    }
    return resolvedTarget
  } catch {
    return null
  }
}

export function resolveHistoryPlayFile(entryPath: string, manifest: Manifest | null): string | null {
  const declaredAnnotated =
    typeof manifest?.media?.replay_annotated === 'string' && manifest.media.replay_annotated.trim() !== ''
      ? manifest.media.replay_annotated.trim()
      : null
  const declaredReplay =
    typeof manifest?.media?.replay === 'string' && manifest.media.replay.trim() !== ''
      ? manifest.media.replay.trim()
      : null

  const targetAnnotated =
    declaredAnnotated ?? (declaredReplay?.endsWith('.mp4') ? 'replay_annotated.mp4' : 'replay_annotated.webm')
  const annotatedPath = safePackPath(entryPath, targetAnnotated)
  if (annotatedPath !== null && fs.existsSync(annotatedPath)) {
    return annotatedPath
  }

  if (declaredReplay !== null) {
    const replayPath = safePackPath(entryPath, declaredReplay)
    if (replayPath !== null && fs.existsSync(replayPath)) {
      return replayPath
    }
  }

  return null
}

// Windows in-place file rewrites do not update parent dir mtime; fold key file mtimes.
function packStamp(entry: RawPackEntry): number {
  if (entry.kind === 'zip') return entry.mtimeMs
  let stamp = entry.mtimeMs
  for (const rel of ['manifest.json', 'annotations.json', 'report.md', 'snapshot.png', 'plugins/action-results.json']) {
    try {
      const m = fs.statSync(path.join(entry.path, rel)).mtimeMs
      if (m > stamp) stamp = m
    } catch {
    }
  }
  return stamp
}

function annotationsOf(pack: StorePackHandle): Annotation[] {
  const file = pack.annotations()
  if (!Array.isArray(file?.annotations)) return []
  return file.annotations.filter((a) => a !== null && typeof a === 'object')
}

function readZipActionResults(pack: StorePackHandle): ActionResult[] {
  try {
    const text = pack.readText('plugins/action-results.json')
    if (text === null) return []
    return parseActionResults(text)
  } catch {
    return []
  }
}

function safeSummarize(entry: RawPackEntry): HistoryPackSummary {
  try {
    return summarize(entry)
  } catch (err) {
    return {
      id: entry.id,
      path: entry.path,
      kind: entry.kind,
      name: entry.kind === 'zip' ? archiveStem(entry.path) : path.basename(entry.path),
      title: null,
      capturedAt: null,
      app: null,
      captureKind: 'unknown',
      hasReplay: false,
      replayDurationMs: null,
      annotationCount: 0,
      numberedCount: 0,
      hasBlur: false,
      annotated: 'none',
      renderInFlight: isRenderInFlight(entry.path),
      zipTwin: zipTwinPresent(entry),
      shareTwin: shareTwinPresent(entry),
      warning: liveT()('history.errUnreadablePack', { error: errorMessage(err) }),
      actionResults: [],
    }
  }
}

export function summarize(entry: RawPackEntry): HistoryPackSummary {
  const stamp = packStamp(entry)
  const cached = summaryCache.get(entry.path)
  if (cached && cached.stamp === stamp) {
    // Deleting files under frames/ does not bump pack mtime on Windows; re-check stills.
    const annotated =
      entry.kind === 'dir'
      && (cached.summary.captureKind === 'image' || !cached.summary.hasReplay)
      && cached.summary.annotationCount > 0
        ? (() => {
            const pack = openPack(entry.path, entry.kind, entry.id)
            const manifest = pack.manifest()
            return manifest === null
              ? cached.summary.annotated
              : historyAnnotatedState(
                  manifest,
                  cached.summary.annotationCount,
                  (rel) => safeViewerPath(rel) !== null && pack.fileSize(rel) !== null,
                )
          })()
        : cached.summary.annotated
    return {
      ...cached.summary,
      annotated,
      renderInFlight: isRenderInFlight(entry.path),
      zipTwin: zipTwinPresent(entry),
      shareTwin: shareTwinPresent(entry),
    }
  }

  const pack = openPack(entry.path, entry.kind, entry.id)
  const manifest = pack.manifest()
  const annotations = annotationsOf(pack)
  const hasReplay = typeof manifest?.media?.replay === 'string'
  const annotated: HistoryAnnotatedState = manifest === null
    ? 'none'
    : historyAnnotatedState(
        manifest,
        annotations.length,
        (rel) => safeViewerPath(rel) !== null && pack.fileSize(rel) !== null,
      )
  const replayDurationMs =
    hasReplay && typeof manifest?.media?.replay_duration_ms === 'number'
      ? manifest.media.replay_duration_ms
      : null
  const manifestTitle = typeof manifest?.title === 'string' ? manifest.title.trim() : ''
  const summary: HistoryPackSummary = {
    id: typeof manifest?.id === 'string' ? manifest.id : entry.id,
    path: entry.path,
    kind: entry.kind,
    name: entry.kind === 'zip' ? archiveStem(entry.path) : path.basename(entry.path),
    title: manifestTitle !== '' ? manifestTitle : reportFirstSentence(pack.report()),
    capturedAt: typeof manifest?.created_at === 'string' ? manifest.created_at : null,
    app: typeof manifest?.environment?.app === 'string' ? manifest.environment.app : null,
    captureKind: manifest === null ? 'unknown' : captureKindOf(manifest),
    hasReplay,
    replayDurationMs,
    annotationCount: annotations.length,
    numberedCount: annotations.filter((a) => a.numbered === true).length,
    hasBlur: annotations.some((a) => a.blur === true),
    annotated,
    renderInFlight: isRenderInFlight(entry.path),
    zipTwin: zipTwinPresent(entry),
    shareTwin: shareTwinPresent(entry),
    warning: manifest === null ? (pack.warnings()[0] ?? liveT()('history.errManifestBad')) : null,
    actionResults: entry.kind === 'dir' ? readActionResults(entry.path) : readZipActionResults(pack),
  }
  summaryCache.set(entry.path, { stamp, summary })
  return summary
}

function zipTwinPresent(entry: RawPackEntry): boolean {
  if (entry.kind === 'zip') return true
  return siblingArchive(entry.path) !== null
}

function shareTwinPath(entry: RawPackEntry): string | null {
  if (entry.kind !== 'dir') return null
  return siblingShareBundle(entry.path)
}

function shareTwinPresent(entry: RawPackEntry): boolean {
  return shareTwinPath(entry) !== null
}

async function sharePlanForHistory(plan: ShareBundlePlan): Promise<HistorySharePlan> {
  const stills = plan.entries.filter((entry) => entry.kind === 'annotated-still')
  const previews: string[] = []
  for (const entry of stills) {
    const canonical = await readCanonicalShareStill(entry)
    let image = nativeImage.createFromBuffer(canonical.bytes)
    if (image.isEmpty()) {
      throw new ShareBundleError('derived-media-missing', entry.sourceRel)
    }
    const size = image.getSize()
    const widthRatio = SHARE_PREVIEW_WIDTH / size.width
    const heightRatio = SHARE_PREVIEW_HEIGHT / size.height
    if (widthRatio < 1 || heightRatio < 1) {
      image = widthRatio <= heightRatio
        ? image.resize({ width: SHARE_PREVIEW_WIDTH })
        : image.resize({ height: SHARE_PREVIEW_HEIGHT })
    }
    if (image.isEmpty()) {
      throw new ShareBundleError('derived-media-missing', entry.sourceRel)
    }
    previews.push(image.toDataURL())
  }
  const lanes = new Set(plan.entries.map((entry) => String(entry.display ?? 'capture')))
  return {
    revision: plan.revision,
    outputName: plan.outputName,
    media: stills.map((entry) => ({
      file: entry.archivePath,
      kind: entry.kind,
      display: entry.display,
      width: entry.pixelWidth,
      height: entry.pixelHeight,
    })),
    previewDataUrls: previews,
    previewCount: previews.length,
    stillCount: stills.length,
    displayCount: lanes.size,
    hasBlur: plan.hasBlur,
    visibleLabels: plan.visibleLabels,
    blockers: plan.blockers,
    opaqueRedaction: plan.opaqueRedaction,
  }
}

function shareErrorMessage(err: unknown, t: TranslateFn): string {
  if (!(err instanceof ShareBundleError)) return errorMessage(err)
  switch (err.code) {
    case 'invalid-pack':
      return t('history.shareErrInvalidPack')
    case 'invalid-annotations':
      return t('history.shareErrInvalidAnnotations')
    case 'unsafe-media-path':
      return t('history.shareErrUnsafeMedia')
    case 'derived-media-missing':
    case 'derived-media-not-ready':
      return t('history.shareErrNotReady')
    case 'pack-changed':
      return t('history.shareErrChanged')
    case 'blocked':
      return t('history.shareErrBlurLabel')
    case 'output-conflict':
      return t('history.shareErrOutputConflict')
  }
}

function reportFirstSentence(report: string | null): string | null {
  if (report === null) return null
  for (const raw of report.split('\n')) {
    const line = raw.replace(/^#+\s*/, '').trim()
    if (line === '' || line.startsWith('-') || line.startsWith('|')) continue
    const sentence = /^(.*?[.!?])\s/.exec(`${line} `)?.[1] ?? line
    return sentence === '' ? null : sentence
  }
  return null
}

function pruneCaches(live: Set<string>): void {
  for (const cache of [summaryCache, searchTextCache, thumbCache, sizeCache]) {
    for (const key of [...cache.keys()]) {
      if (!live.has(key)) cache.delete(key)
    }
  }
  for (const key of [...sharePlanCache.keys()]) {
    if (!live.has(key)) sharePlanCache.delete(key)
  }
}

function forgetDerivedPackData(packDir: string): void {
  const key = (p: string): string => {
    const resolved = path.resolve(p)
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  }
  const target = key(packDir)
  for (const cache of [summaryCache, sizeCache]) {
    for (const cached of [...cache.keys()]) {
      if (key(cached) === target) cache.delete(cached)
    }
  }
}

async function dirSize(dir: string): Promise<number> {
  let total = 0
  let dirents: fs.Dirent[]
  try {
    dirents = await readdir(dir, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const d of dirents) {
    const full = path.join(dir, d.name)
    try {
      if (d.isDirectory()) total += await dirSize(full)
      else if (d.isFile()) total += (await stat(full)).size
    } catch {
    }
  }
  return total
}

function startRerender(entry: RawPackEntry): HistoryActionResult {
  const settings = liveSettings
  if (settings === null) return { ok: false, error: 'settings unavailable' }
  if (isRenderInFlight(entry.path)) return { ok: true }
  const pack = openPack(entry.path, entry.kind, entry.id)
  const manifest = pack.manifest()
  const t = uiT(settings)
  if (manifest === null) return { ok: false, error: t('history.errManifestBad') }
  const replayRel = manifest.media?.replay
  const annotationsFile = pack.annotations()
  if (
    annotationsFile === null ||
    typeof annotationsFile.reference_width !== 'number' ||
    typeof annotationsFile.reference_height !== 'number'
  ) {
    return { ok: false, error: t('history.errAnnotationsBad') }
  }
  const replayDurationMs =
    typeof manifest.media.replay_duration_ms === 'number' ? manifest.media.replay_duration_ms : 0
  const annotations = annotationsOf(pack)
  const plan = planHistoryRerender(manifest, annotations)
  const rerenderKind = historyRerenderKind(manifest)
  let focusedSource: Buffer
  if (rerenderKind === 'replay') {
    if (typeof replayRel !== 'string') {
      return { ok: false, error: t('history.errNoReplayRender') }
    }
    const replayWebm = pack.readBinary(replayRel)
    if (replayWebm === null) {
      return { ok: false, error: t('history.errFileMissing', { file: replayRel }) }
    }
    focusedSource = replayWebm
  } else {
    const snapshotRel =
      typeof manifest.media?.snapshot === 'string' && manifest.media.snapshot.trim() !== ''
        ? manifest.media.snapshot.trim()
        : 'snapshot.png'
    const snapshotPng = pack.readBinary(snapshotRel)
    if (snapshotPng === null) {
      return { ok: false, error: t('history.errFileMissing', { file: snapshotRel }) }
    }
    focusedSource = snapshotPng
  }
  const displaySources: Array<{
    plan: HistoryRerenderPlan['displays'][number]
    snapshotPng: Buffer
    replayWebm: Buffer | null
  }> = []
  for (const display of plan.displays) {
    const snapshotPng = pack.readBinary(display.snapshot)
    if (snapshotPng === null) {
      return { ok: false, error: t('history.errFileMissing', { file: display.snapshot }) }
    }
    const displayReplay = display.replay === null ? null : pack.readBinary(display.replay)
    if (display.replay !== null && displayReplay === null) {
      return { ok: false, error: t('history.errFileMissing', { file: display.replay }) }
    }
    displaySources.push({ plan: display, snapshotPng, replayWebm: displayReplay })
  }
  const handle = { id: manifest.id, dirPath: entry.path }
  const common = {
    annotations: plan.focusedAnnotations,
    motionSpace: plan.motionSpace,
    displayNumbers: plan.displayNumbers,
    ...(plan.focusedDisplay === undefined ? {} : { focusedDisplay: plan.focusedDisplay }),
    width: annotationsFile.reference_width,
    height: annotationsFile.reference_height,
    docLanguage: packDocLanguage(settings),
  }
  if (rerenderKind === 'replay' && typeof replayRel === 'string') {
    startAnnotatedRender(
      handle,
      {
        ...common,
        replayWebm: focusedSource,
        replayMimeType: replayMimeType(replayRel),
        fps: settings.fps,
        replayDurationMs,
      },
      () => {},
    )
  } else {
    startKeyframeStill(handle, {
      ...common,
      snapshotPng: focusedSource,
    })
  }
  startHistoryDisplayRenders(
    handle,
    displaySources,
    plan,
    settings,
  )
  return { ok: true }
}

function startHistoryDisplayRenders(
  handle: ExportPackHandle,
  sources: ReadonlyArray<{
    plan: HistoryRerenderPlan['displays'][number]
    snapshotPng: Buffer
    replayWebm: Buffer | null
  }>,
  renderPlan: HistoryRerenderPlan,
  settings: Settings,
): void {
  for (const source of sources) {
    const display = source.plan
    const common = {
      motionSpace: renderPlan.motionSpace,
      displayNumbers: renderPlan.displayNumbers,
      ...(renderPlan.focusedDisplay === undefined
        ? {}
        : { focusedDisplay: renderPlan.focusedDisplay }),
      width: display.width,
      height: display.height,
      docLanguage: packDocLanguage(settings),
      display: display.index,
    }
    if (source.replayWebm !== null && display.replay !== null && display.replayDurationMs > 0) {
      startDisplayRender(handle, {
        ...common,
        replayWebm: source.replayWebm,
        replayMimeType: replayMimeType(display.replay),
        annotations: display.annotations,
        fps: settings.fps,
        replayDurationMs: display.replayDurationMs,
      })
    } else {
      startKeyframeStill(handle, {
        ...common,
        snapshotPng: source.snapshotPng,
        annotations: display.stillAnnotations,
      })
    }
  }
}

async function renamePack(entry: RawPackEntry, rawName: string): Promise<HistoryRenameResult> {
  const newName = rawName.trim()
  const invalid = validatePackName(newName)
  if (invalid !== null) return { ok: false, error: invalid }

  const parent = path.dirname(entry.path)
  const currentName = entry.kind === 'zip' ? archiveStem(entry.path) : path.basename(entry.path)
  if (newName === currentName) return { ok: true, path: entry.path }

  const target =
    entry.kind === 'zip'
      ? path.join(parent, `${newName}${archiveSuffix(entry.path) ?? PACK_EXT}`)
      : path.join(parent, newName)
  const caseOnly = target.toLowerCase() === entry.path.toLowerCase()
  const stemTarget = path.join(parent, newName)
  if (
    (!caseOnly && fs.existsSync(target)) ||
    (entry.kind === 'zip'
      ? directoryHoldsCapturePack(stemTarget) ||
        hasCaseInsensitivePackDirectory(stemTarget) ||
        hasOtherSiblingArchive(stemTarget, entry.path)
      : !caseOnly &&
        (siblingArchive(target) !== null ||
          hasOtherSiblingArchive(target, entry.path) ||
          fs.existsSync(shareBundlePath(target))))
  ) {
    return { ok: false, error: liveT()('history.errNameExists') }
  }
  const oldZip = entry.kind === 'dir' ? siblingArchive(entry.path) : null
  const oldShare = entry.kind === 'dir' ? shareTwinPath(entry) : null
  const companionMoves: Array<{ from: string; to: string }> = []
  if (oldZip !== null) {
    companionMoves.push({
      from: oldZip,
      to: `${target}${archiveSuffix(oldZip) ?? PACK_EXT}`,
    })
  }
  if (oldShare !== null) {
    companionMoves.push({ from: oldShare, to: shareBundlePath(target) })
  }

  const moved: Array<{ from: string; to: string }> = []
  try {
    for (const move of companionMoves) {
      await moveHistoryNoReplace(move.from, move.to)
      moved.push(move)
    }
    await moveHistoryNoReplace(entry.path, target)
    return { ok: true, path: target }
  } catch (err) {
    const rollbackErrors: string[] = []
    let rollbackConflict = false
    for (const move of [...moved].reverse()) {
      try {
        await moveHistoryNoReplace(move.to, move.from)
      } catch (rollbackErr) {
        rollbackConflict ||= isMoveDestinationConflict(rollbackErr)
        rollbackErrors.push(errorMessage(rollbackErr))
      }
    }
    const failure = isMoveDestinationConflict(err) || rollbackConflict
      ? liveT()('history.errNameExists')
      : errorMessage(err)
    return {
      ok: false,
      error:
        rollbackErrors.length === 0
          ? failure
          : `${failure} (rollback failed: ${rollbackErrors.join('; ')})`,
    }
  }
}

async function moveHistoryNoReplace(source: string, destination: string): Promise<void> {
  if (source !== destination && source.toLowerCase() === destination.toLowerCase()) {
    const temporary = path.join(
      path.dirname(source),
      `.capturepack-case-rename-${randomUUID()}.tmp`,
    )
    await moveNoReplace(source, temporary)
    try {
      await moveNoReplace(temporary, destination)
    } catch (error) {
      try {
        await moveNoReplace(temporary, source)
      } catch (rollbackError) {
        const combined = new Error(
          `${errorMessage(error)} (case-only rollback failed: ${errorMessage(rollbackError)})`,
        ) as Error & { code?: string }
        if (isMoveDestinationConflict(error) || isMoveDestinationConflict(rollbackError)) {
          combined.code = 'EEXIST'
        }
        throw combined
      }
      throw error
    }
    return
  }
  await moveNoReplace(source, destination)
}

function hasCaseInsensitivePackDirectory(stemPath: string): boolean {
  const parent = path.dirname(stemPath)
  const want = path.basename(stemPath).toLowerCase()
  try {
    for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
      if (
        entry.isDirectory() &&
        entry.name.toLowerCase() === want &&
        directoryHoldsCapturePack(path.join(parent, entry.name))
      ) {
        return true
      }
    }
  } catch {
  }
  return false
}

function isMoveDestinationConflict(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'EEXIST'
  )
}

function validatePackName(name: string): string | null {
  const t = liveT()
  if (name === '') return t('history.errNameEmpty')
  if (name.length > MAX_PACK_NAME_LENGTH) return t('history.errNameTooLong', { max: MAX_PACK_NAME_LENGTH })
  if (INVALID_NAME_CHARS.test(name)) return t('history.errNameInvalid')
  if (RESERVED_NAMES.test(name)) return t('history.errNameReserved')
  if (name.endsWith('.') || name !== name.trimEnd()) return t('history.errNameDotSpace')
  if (name === '.' || name === '..') return t('history.errNameNotAllowed')
  return null
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

