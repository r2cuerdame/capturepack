import { app, BrowserWindow, dialog, globalShortcut, Notification, powerMonitor, shell } from 'electron'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { UpdaterStatusPayload } from '../shared/ipc'
import { openAboutWindow, pushAboutState, registerAboutIpc } from './aboutWindow'
import {
  disposeCapture,
  getRecorderDisplayIds,
  getRecorderState,
  onRecorderStateChanged,
  setupDisplayMediaHandler,
  recoverSessionCapture,
  restartCapture,
  startCapture,
} from './capture'
import type { RecorderState } from './capture'
import { shouldSimulateNoFrames } from './displayMediaPolicy'
import {
  contextNowMs,
  startContextRuntime,
  stopContextRuntime,
  updateContextRetention,
} from './context/runtime'
import {
  onBrowserPageCaptured,
  setDomClock,
  setDomRetention,
  startDomBridge,
  stopDomBridge,
} from './chrome/domBridge'
import { refreshHostManifestIfInstalled, syncExtensionIfChanged } from './chrome/install'
import { disposeHistory, notifyHistoryChanged, openHistoryWindow, registerHistoryIpc } from './historyWindow'
import {
  registerCaptureHotkey,
  registerImageCaptureHotkey,
} from './hotkey'
import {
  beginRun,
  endRun,
  noteExitIntent,
  noteUnhandledError,
  previousRunVanished,
} from './lifecycle'
import { uiLanguage, uiT } from './locale'
import { initForensics, logError, logInfo, logWarn } from './log'
import { mcpEndpoint, startMcpAtBoot, stopMcpServer } from './mcp/service'
import { isRenderInFlight, onRenderStateChange } from './annotatedRender'
import {
  armSaveNow,
  awaitedRenderDirPath,
  noteRenderEnded,
  saveNowRequest,
} from './saveNow'
import { captureOrSaveInProgress } from './captureActivity'
import { scheduleCaptureWhenRecording } from './captureNow'
import { anyPackOperationActive } from './packOperations'
import { setToastLiveSettings } from './saveToast'
import { captureFlowActive, startBrowserPageFlow, startCaptureFlow, startImageCaptureFlow } from './session'
import { loadSettings, persistSettings } from './settings'
import { openSettingsWindow, registerSettingsIpc } from './settingsWindow'
import { createTray } from './tray'
import type { TrayControls } from './tray'
import {
  dailyTelemetryLaunchPolicy,
  startDailyTelemetryScheduler,
  stopDailyTelemetryScheduler,
  telemetryOs,
} from './telemetry'
import {
  checkNow,
  holdSessionEndForUpdate,
  initUpdater,
  installPendingUpdateBeforeCapture,
  owesUpToDateNotice,
  prepareSessionEnd,
  quitWhenIdle,
  restartAndUpdate,
  setUpdateInstallBusyProbe,
  updaterState,
} from './updater'
import { shouldAnnounceUpdate } from './updateNotice'
import { openWelcomeWindow, registerWelcomeIpc } from './welcomeWindow'
import { capProcessesAtNormal } from './processPriority'

const LOGIN_HIDDEN_ARG = '--openAsHidden'
const LOGIN_ITEM_NAME = 'CapturePack'

// Chrome native messaging launches the exe with chrome-extension:// instead of --native-host.
function startedAsNativeHost(): boolean {
  if (process.argv.includes('--native-host')) return true
  return process.argv.some((arg) => arg.startsWith('chrome-extension://'))
}

if (startedAsNativeHost()) {
  // Run before single-instance lock; stdout carries native messaging protocol frames.
  void import('./chrome/nativeHost').then(async ({ runNativeHostMode }) => {
    await runNativeHostMode()
    app.exit(0)
  })
} else if (process.argv.includes('--smoke')) {
  // Run before single-instance lock so an installed instance does not short-circuit CI smoke.
  void app.whenReady().then(() => {
    loadSettings()
    app.quit()
  })
} else if (!app.requestSingleInstanceLock()) {
  logInfo('[app] another instance already holds the single-instance lock — this one exits')
  app.quit()
} else {
  main()
}

function main(): void {
  // Prevent Chromium from throttling or stopping hidden capture windows on Windows.
  app.commandLine.appendSwitch('disable-renderer-backgrounding')
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')

  // Match electron-builder appId so Windows toasts attribute to CapturePack instead of Electron.
  if (process.platform === 'win32') {
    app.setAppUserModelId('io.github.r2cuerdame.capturepack')
  }

  initForensics({ onUnhandledError: noteUnhandledError })
  const previous = beginRun()

  let stopRecorderStateListener: () => void = () => {}
  let launchUiReady = false
  let queuedLaunchArgv: readonly string[] | null = null

  const openSecondLaunchUi = (argv: readonly string[]): void => {
    if (argv.includes('--show-settings')) {
      openSettingsWindow()
      return
    }
    if (argv.includes('--show-history')) {
      openHistoryWindow()
      return
    }
    if (argv.includes('--show-welcome')) {
      openWelcomeWindow()
      return
    }
    logInfo('[app] manual second launch: opening About')
    openAboutWindow()
  }

  app.on('second-instance', (_event, argv) => {
    if (argv.includes(LOGIN_HIDDEN_ARG)) return
    if (!launchUiReady) {
      queuedLaunchArgv = argv
      logInfo('[app] manual second launch queued until window IPC is ready')
      return
    }
    openSecondLaunchUi(argv)
  })

  app.on('window-all-closed', () => {
    // Keep tray app running with zero windows.
  })

  app.on('will-quit', () => {
    globalShortcut.unregisterAll()
    stopRecorderStateListener()
    stopDailyTelemetryScheduler()
    stopContextRuntime()
    stopDomBridge()
    disposeCapture()
    disposeHistory()
    void stopMcpServer()
    endRun()
  })

  void app.whenReady().then(async () => {
    clearInstallerStandDown()
    if (process.platform === 'win32') {
      const capAppPriority = (): void => {
        capProcessesAtNormal(app.getAppMetrics().map((metric) => metric.pid))
      }
      capAppPriority()
      setInterval(capAppPriority, 60_000).unref()
    }
    const { settings, firstRun } = loadSettings()
    if (await installPendingUpdateBeforeCapture(settings.autoUpdateCheck)) {
      app.quit()
      return
    }
    setUpdateInstallBusyProbe(
      () => captureOrSaveInProgress(captureFlowActive()) || anyPackOperationActive(),
      (kind) => {
        new Notification({
          title: 'CapturePack',
          body: uiT(settings)(kind === 'quit' ? 'update.quitWaitsForSave' : 'update.restartWaitsForSave'),
        }).show()
      },
    )
    let sessionEnding = false
    app.on('browser-window-created', (_event, window) => {
      window.on('query-session-end', (event) => {
        const held = holdSessionEndForUpdate(
          event.reasons,
          {
            autoInstall: settings.autoUpdateCheck,
            launchAtLogin: settings.launchAtLogin,
            message: (version) => uiT(settings)('update.installingAtShutdown', { version }),
          },
          LOGIN_HIDDEN_ARG,
        )
        if (held) event.preventDefault()
      })
      window.on('session-end', (event) => {
        if (sessionEnding) return
        sessionEnding = true
        prepareSessionEnd(
          event.reasons,
          { autoInstall: settings.autoUpdateCheck, launchAtLogin: settings.launchAtLogin },
          LOGIN_HIDDEN_ARG,
        )
      })
    })
    void new BrowserWindow({ show: false, width: 1, height: 1, skipTaskbar: true, focusable: false })
    const telemetryPolicy = dailyTelemetryLaunchPolicy(app.isPackaged, process.env)
    if (telemetryPolicy.enabled) {
      void startDailyTelemetryScheduler({
        statePath: path.join(app.getPath('userData'), telemetryPolicy.stateFile),
        version: app.getVersion(),
        os: telemetryOs(),
        ...(telemetryPolicy.environment === undefined ? {} : { environment: telemetryPolicy.environment }),
      })
    }
    const loginState = readLoginItemSettings()
    const openedAtLogin =
      process.argv.includes(LOGIN_HIDDEN_ARG) || loginState?.wasOpenedAtLogin === true
    reconcileLoginItem(settings.launchAtLogin, loginState)
    if (openedAtLogin && firstRun && !settings.welcomeShown) {
      settings.welcomeDeferredFromLogin = true
      try {
        persistSettings({ ...settings })
      } catch (err) {
        logError('capturepack: could not defer welcome window:', err)
      }
    }
    logInfo(
      `[app] launch: ${openedAtLogin ? 'at login' : 'manual'}, language ${uiLanguage(settings)}, ` +
        `displays ${settings.captureDisplay}, replay ${settings.replaySeconds}s @ ${settings.fps}fps`,
    )

    startMcpAtBoot(settings)

    setupDisplayMediaHandler()
    let tray: TrayControls | null = null
    let recordingStartHandled = false
    let failureAnnounced = false
    let quitting = false
    app.on('before-quit', () => {
      quitting = true
    })

    const handleRecorderState = (state: RecorderState): void => {
      if (tray === null || quitting) return
      tray.refresh()
      if (state.status === 'recording') {
        failureAnnounced = false
        if (recordingStartHandled) return
        recordingStartHandled = true
        if (settings.notifyOnRecordingStart) tray.showRecordingStarted()
        return
      }
      if (state.status === 'starting') {
        // Only 'recording' resets failureAnnounced so continuous retry loops do not spam toasts.
        return
      }
      if (failureAnnounced) return
      failureAnnounced = true
      tray.showRecordingFailure()
    }
    stopRecorderStateListener = onRecorderStateChanged(handleRecorderState)

    await startCapture(settings)

    startContextRuntime({
      replayMs: settings.replaySeconds * 1000,
      fps: settings.fps,
      uiaEnabled: settings.uiaEnabled,
    })
    setDomClock(() => contextNowMs() ?? Date.now())
    setDomRetention(settings.replaySeconds * 1000)
    if (settings.chromeDomEnabled) {
      syncExtensionIfChanged()
      void refreshHostManifestIfInstalled()
      startDomBridge()
    }
    onBrowserPageCaptured((page) => startBrowserPageFlow(settings, page))

    const capture = (): void => {
      if (!settings.recordingEnabled) {
        new Notification({
          title: 'CapturePack',
          body: uiT(settings)('app.recordingOff'),
        }).show()
        return
      }
      void startCaptureFlow(settings)
    }
    const imageCapture = (): void => {
      void startImageCaptureFlow(settings)
    }
    registerSettingsIpc(settings, {
      onLanguageChanged: () => {
        tray?.refresh()
        notifyHistoryChanged()
        pushAboutState()
      },
      onCapture: capture,
      onImageCapture: imageCapture,
      onHotkeyChanged: () => {
        tray?.refresh()
        notifyHistoryChanged()
      },
      onImageHotkeyChanged: () => {
        tray?.refresh()
      },
      onLaunchAtLoginChanged: (enabled) => reconcileLoginItem(enabled),
    })
    registerHistoryIpc(settings)
    registerAboutIpc(settings)
    setToastLiveSettings(settings)
    registerWelcomeIpc(
      settings,
      {
        onCapture: capture,
        onOpenSettings: () => openSettingsWindow(),
      },
      () => mcpEndpoint(),
    )
    launchUiReady = true
    if (queuedLaunchArgv !== null) {
      const argv = queuedLaunchArgv
      queuedLaunchArgv = null
      openSecondLaunchUi(argv)
    }

    tray = createTray(
      {
        onCapture: capture,
        onImageCapture: imageCapture,
        onToggleRecording: (enabled) => {
          settings.recordingEnabled = enabled
          try {
            persistSettings({ ...settings })
          } catch (err) {
            logWarn(`[tray] could not save the recording switch: ${String(err)}`)
          }
          void restartCapture(settings)
          logInfo(`[capture] recording ${enabled ? 'ON' : 'OFF'} (tray)`)
          tray?.refresh()
        },
        onOpenHistory: () => openHistoryWindow(),
        onOpenOutput: () => {
          try {
            fs.mkdirSync(settings.outputDir, { recursive: true })
          } catch (err) {
            logWarn(`[tray] could not create the output folder: ${String(err)}`)
            return
          }
          void shell
            .openPath(settings.outputDir)
            .then((error) => {
              if (error !== '') logWarn(`[tray] could not open the output folder: ${error}`)
            })
            .catch((err: unknown) => {
              logWarn(`[tray] could not open the output folder: ${String(err)}`)
            })
        },
        onOpenSettings: () => openSettingsWindow(),
        onCheckUpdates: () => void checkNow(),
        onAbout: () => openAboutWindow(),
        onRestartUpdate: () => restartAndUpdate(),
        onQuit: () => {
          noteExitIntent('user-quit')
          quitWhenIdle(() => app.quit())
        },
      },
      () => uiLanguage(settings),
      () => settings.captureHotkey,
      () => settings.imageCaptureHotkey,
      () => settings.replaySeconds,
      () => getRecorderState(),
      () => updaterState(),
      () => settings.recordingEnabled,
    )
    const trayControls = tray
    handleRecorderState(getRecorderState())

    if (process.argv.includes('--simulate-uncaught-error')) {
      setTimeout(() => {
        throw new Error('simulated uncaught exception (--simulate-uncaught-error)')
      }, 1_000)
      setTimeout(() => {
        void Promise.reject(new Error('simulated unhandled rejection (--simulate-uncaught-error)'))
      }, 1_500)
    }

    if (previous !== null && previousRunVanished()) {
      trayControls.showPreviousRunUnclean(
        new Date(previous.record.lastAliveAt).toLocaleString(uiLanguage(settings)),
      )
    }

    if (!openedAtLogin) {
      if (process.argv.includes('--show-settings')) openSettingsWindow()
      if (process.argv.includes('--show-history')) openHistoryWindow()
      if (process.argv.includes('--show-about')) openAboutWindow()
      const captureNow = process.argv.find((arg) => arg.startsWith('--capture-now'))
      if (captureNow !== undefined) {
        const seconds = Number(captureNow.split('=')[1] ?? '0')
        const delayMs = Number.isFinite(seconds) && seconds > 0 ? seconds * 1_000 : 0
        if (delayMs === 0) capture()
        else if (
          process.argv.includes('--simulate-no-frames') ||
          getRecorderDisplayIds().some((displayId) =>
            shouldSimulateNoFrames(process.argv, String(displayId)),
          )
        ) {
          setTimeout(() => {
            void capture()
          }, delayMs)
        } else {
          logInfo(
            `[capture] --capture-now: capturing ${String(seconds)}s after the recorder is ready`,
          )
          scheduleCaptureWhenRecording(
            delayMs,
            getRecorderState,
            onRecorderStateChanged,
            () => {
              void capture()
            },
          )
        }
      }
      const saveNow = saveNowRequest(process.argv)
      if (saveNow !== null) {
        logInfo(
          `[capture] --save-now: the editor will save without a person; ` +
            `deadline ${String(Math.round(saveNow.deadlineMs / 1_000))}s` +
            (saveNow.renderDeadlineMs === null
              ? ''
              : `, then up to ${String(Math.round(saveNow.renderDeadlineMs / 1_000))}s for the derived render`),
        )
        if (saveNow.renderDeadlineMs !== null) {
          onRenderStateChange((dirPath, state) => {
            if (state !== 'done' && state !== 'failed') return
            const awaited = awaitedRenderDirPath()
            if (awaited === null || path.resolve(dirPath) !== path.resolve(awaited)) return
            if (isRenderInFlight(dirPath)) return
            noteRenderEnded(state)
          })
        }
        void armSaveNow(saveNow).then((verdict) => {
          logInfo(
            `[capture] --save-now: ${verdict.result} (exit ${String(verdict.exitCode)})` +
              (verdict.dirPath === null ? '' : ` — ${verdict.dirPath}`),
          )
          noteExitIntent('unattended-save')
          // Run will-quit cleanup before applying the exit code via app.exit().
          app.once('will-quit', () => app.exit(verdict.exitCode))
          app.quit()
        })
      }
      if (process.argv.includes('--show-welcome')) {
        settings.welcomeDeferredFromLogin = false
        openWelcomeWindow()
      } else if (
        (firstRun || settings.welcomeDeferredFromLogin) &&
        !settings.welcomeShown
      ) {
        settings.welcomeDeferredFromLogin = false
        openWelcomeWindow()
      }
    }

    const wantsHotkey = !process.argv.includes('--no-global-shortcut')
    const hotkeyRegistered = wantsHotkey && registerCaptureHotkey(settings.captureHotkey, capture)
    const wantsImageHotkey = !process.argv.includes('--no-global-shortcut')
    const imageHotkeyRegistered =
      wantsImageHotkey &&
      registerImageCaptureHotkey(settings.imageCaptureHotkey, imageCapture)
    if (!wantsHotkey) logInfo('[hotkey] not registered (--no-global-shortcut)')
    else if (hotkeyRegistered) logInfo(`[hotkey] registered ${settings.captureHotkey}`)
    else logWarn(`[hotkey] REFUSED ${settings.captureHotkey} — another application holds it`)
    if (wantsHotkey && !hotkeyRegistered) {
      const message = uiT(settings)('app.hotkeyFailed', { hotkey: settings.captureHotkey })
      if (openedAtLogin) {
        new Notification({ title: 'CapturePack', body: message }).show()
      } else {
        void dialog.showMessageBox({
          type: 'error',
          title: 'CapturePack',
          message,
        })
      }
    }
    if (!wantsImageHotkey) {
      logInfo('[hotkey] image capture not registered (--no-global-shortcut)')
    } else if (imageHotkeyRegistered) {
      logInfo(`[hotkey] registered image capture ${settings.imageCaptureHotkey}`)
    } else {
      logWarn(
        `[hotkey] REFUSED image capture ${settings.imageCaptureHotkey} — ` +
          'another application or the video action holds it',
      )
      const message = uiT(settings)('app.hotkeyFailed', {
        hotkey: settings.imageCaptureHotkey,
      })
      if (openedAtLogin) {
        new Notification({ title: 'CapturePack', body: message }).show()
      } else {
        void dialog.showMessageBox({
          type: 'error',
          title: 'CapturePack',
          message,
        })
      }
    }

    let notifiedVersion: string | null = null
    let notifiedAtMs = 0
    // Defer update-ready toast while locked so Windows private-notification badges do not look like capture errors.
    let sessionLocked = false
    let deferredUpdateToast: string | null = null
    const showUpdateToast = (version: string): void => {
      const note = new Notification({
        title: 'CapturePack',
        body: uiT(settings)('app.updateReady', { version }),
      })
      note.on('click', () => restartAndUpdate())
      note.show()
    }
    powerMonitor.on('lock-screen', () => {
      sessionLocked = true
    })
    powerMonitor.on('unlock-screen', () => {
      sessionLocked = false
      recoverSessionCapture()
      const held = deferredUpdateToast
      if (held === null) return
      deferredUpdateToast = null
      logInfo(`[updater] showing the update-ready notice held over the lock screen (v${held})`)
      showUpdateToast(held)
    })
    powerMonitor.on('suspend', () => {
      sessionLocked = true
    })
    powerMonitor.on('resume', () => {
      sessionLocked = false
      recoverSessionCapture()
    })
    initUpdater({
      autoCheck: settings.autoUpdateCheck,
      onStatus: (status: UpdaterStatusPayload) => {
        const readyVersion =
          status.state === 'downloaded' && status.version !== undefined && status.version !== ''
            ? status.version
            : null
        if (readyVersion !== null) {
          trayControls.setUpdateReady(readyVersion)
        } else {
          trayControls.refresh()
        }
        pushAboutState()
        logInfo(
          `[updater] ${status.state}` +
            (status.version === undefined ? '' : ` v${status.version}`) +
            (status.message === undefined ? '' : ` — ${status.message}`),
        )
        if (owesUpToDateNotice(status)) {
          new Notification({
            title: 'CapturePack',
            body: uiT(settings)('app.upToDate', { version: app.getVersion() }),
          }).show()
          return
        }
        if (readyVersion === null) return
        if (
          !shouldAnnounceUpdate({
            readyVersion,
            announcedVersion: notifiedVersion,
            announcedAtMs: notifiedAtMs,
            nowMs: Date.now(),
          })
        ) {
          return
        }
        notifiedVersion = readyVersion
        notifiedAtMs = Date.now()
        if (sessionLocked) {
          deferredUpdateToast = readyVersion
          logInfo(`[updater] update-ready notice held while the screen is locked (v${readyVersion})`)
          return
        }
        showUpdateToast(readyVersion)
      },
    })
  }).catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err)
    logError('capturepack: startup failed:', err)
    void dialog
      .showMessageBox({
        type: 'error',
        title: 'CapturePack',
        message: `CapturePack failed to start: ${message}`,
      })
      .then(() => {
        noteExitIntent('startup-failure')
        app.quit()
      })
  })
}

// Name kept for compatibility with build/installer.nsh and 0.3.4 upgrade handoff.
function clearInstallerStandDown(): void {
  if (process.platform !== 'win32') return
  try {
    fs.rmSync(path.join(app.getPath('userData'), 'supervision-standdown'), { force: true })
  } catch (err) {
    logWarn(`[app] could not clear the installer stand-down flag: ${String(err)}`)
  }
}

function loginItemQuery(): { path: string; args: string[] } {
  return { path: process.execPath, args: [LOGIN_HIDDEN_ARG] }
}

function canManageLoginItem(): boolean {
  return (
    process.platform === 'win32' &&
    app.isPackaged &&
    !process.argv.includes('--no-login-item')
  )
}

function readLoginItemSettings(): Electron.LoginItemSettings | null {
  if (!canManageLoginItem()) return null
  try {
    return app.getLoginItemSettings(loginItemQuery())
  } catch (err) {
    logError('capturepack: could not read login item:', err)
    return null
  }
}

function sameArgs(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index])
}

function reconcileLoginItem(
  enabled: boolean,
  current: Electron.LoginItemSettings | null = readLoginItemSettings(),
): void {
  if (!canManageLoginItem()) return
  const query = loginItemQuery()
  const item = current?.launchItems.find(
    (candidate) =>
      candidate.scope === 'user' &&
      candidate.name === LOGIN_ITEM_NAME &&
      candidate.path.toLocaleLowerCase() === query.path.toLocaleLowerCase(),
  )
  const entryExists = item !== undefined || current?.openAtLogin === true
  const entryMatches = item !== undefined ? sameArgs(item.args, query.args) : current?.openAtLogin === true
  const entryEnabled =
    item !== undefined ? item.enabled : current?.executableWillLaunchAtLogin === true
  const matches = current !== null && (enabled ? entryExists && entryMatches && entryEnabled : !entryExists)
  if (matches) return
  try {
    app.setLoginItemSettings({
      openAtLogin: enabled,
      enabled,
      name: LOGIN_ITEM_NAME,
      ...query,
    })
  } catch (err) {
    logError('capturepack: could not update login item:', err)
  }
}

