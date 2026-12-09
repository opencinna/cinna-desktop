import { userRepo } from './db/users'
import { serviceCredentialService } from './services/serviceCredentials/service'
import { stopPeriodicSync, startPeriodicSync, runSyncOnce } from './agents/remote-sync'
import { stopAccountConfigPeriodicSync, startAccountConfigPeriodicSync, runAccountConfigSyncOnce } from './services/account-config-sync'
import { libraryService } from './services/libraryService'
import { initializeHubCore, shutdownHubCore } from './hub/core'
import { installDesktopFeatures } from './host/desktopFeatures'
import { developmentAgentContext, contextForDevelopmentAgent, restoreDevelopmentContext } from './localdev/developmentSessionService'
import { installRuntimeHost } from './host/runtimeHost'
import { installEventPublisher } from './host/events'
import { installAgentDetailsLocalFiles } from './services/agentDetails/agentDetails'
import { agentFileService } from './host/desktop/agentFiles'
import { createDesktopHost, desktopEventPublisher } from './host/desktop/runtimeHost'
import { installCredentialsLockSystemEvents, installCredentialsSealing } from './host/desktop/credentialsLockHost'
import { credentialsLockService } from './services/credentialsLock/credentialsLockService'
import { installDesktopVaultBackend } from './host/desktop/vault/installVaultBackend'
import { vaultService } from './vault/vaultService'
import { installExtraCaCertificates } from './host/desktop/extraCaCertificates'
import { recoverExtraCaCertsEnv } from './host/desktop/extraCaRecovery'
import { installHourCycleSource } from './host/desktop/hourCycle'
import { parseHourCycle } from '../shared/hourCycle'
import { taskRuntimeService } from './services/taskRuntimeService'
import { app, shell, BrowserWindow, Menu, dialog, powerMonitor, clipboard } from 'electron'
import { join } from 'path'
import { pathToFileURL } from 'url'
import { appendFileSync, renameSync, statSync } from 'fs'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import { registerAllIpcHandlers } from './ipc'
import { remoteTurnRecoveryService } from './services/remoteTurnRecoveryService'
import { userActivation } from './auth/activation'
import { getCurrentUserId } from './auth/session'
import { initAutoUpdater, checkForUpdatesManual } from './host/desktop/updater'
import { appIconService } from './host/desktop/appIconService'
import { syncService } from './services/syncService'
import { taskSyncScheduler } from './services/taskSyncScheduler'
import { localScheduleScheduler } from './services/localScheduleScheduler'
import { handoverScheduler } from './services/handoverScheduler'
import { trayService } from './host/desktop/trayService'
import { notificationService } from './host/desktop/notificationService'
import { speechService } from './speech/speechService'
import { coreRelayAccess } from './speech/coreRelayWiring'
import { syncTrayFromSettings } from './host/desktop/traySync'
import {
  installExternalControllerSerialPermission,
  stopExternalControllerForQuit,
  watchExternalControllerRenderer,
  syncExternalControllerFromSettings
} from './host/desktop/externalController'
import { createLogger } from './logger/logger'
import { installLogBroadcast } from './host/desktop/logBroadcast'
import { localDevService } from './localdev/localDevService'
import { syncOverviewService } from './localdev/syncOverviewService'
import { connectIntentService, registerConnectScheme } from './host/desktop/connectIntentService'
import { deepLinkService, deepLinkUrlFromArgv } from './host/desktop/deepLinkService'
import {
  clearOpenInBrowserCopiesAtStart,
  guardPreviewFrames,
  installHtmlPreviewSession,
  registerHtmlPreviewScheme
} from './host/desktop/htmlPreview'
import { clearPastedFilesAtStart } from './host/desktop/clipboard'
import { installEditContextMenu } from './host/desktop/editContextMenu'
import { failedUrlScheme, isRendererLoadFailure } from './host/desktop/rendererFailure'
import { mentionPathsFromArgv, pathMentionIntentService } from './host/desktop/pathMentionIntentService'
import { BACKGROUND_WINDOW, focusMainWindow, installWindowCreator, installWindowResolver } from './window/focus'
import { startupSplashArgs } from '../shared/startupSplash'
import { AGENT_SHORTCUT_SLOTS, type AppShortcut } from '../shared/appShortcuts'
import {
  loadWindowState,
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  trackWindowState
} from './window/windowState'

// A disposable profile for the E2E suite (`e2e/`). Read once, before anything
// derives a path from `userData` — the startup log, the database, the session
// file and the engine folder all do. `sessionData` is set too: since Electron
// 21 it no longer follows `userData`, and a test run must not leave Chromium
// cache in the real profile.
const overrideUserData = process.env['CINNA_USER_DATA']
if (overrideUserData) {
  app.setPath('userData', overrideUserData)
  app.setPath('sessionData', join(overrideUserData, 'session-data'))
}

// NODE_EXTRA_CA_CERTS, which the packaged NodeOptions fuse makes Electron
// ignore and delete from process.env. Recovered from the OS first (packaged
// only: unfused dev and E2E builds keep the variable, and an E2E sandbox must
// not pick up the developer's value), so the children envMerge builds get it
// back; then applied before anything opens a connection, since Node fetch (the
// LLM SDKs) uses the default CA set.
if (app.isPackaged) recoverExtraCaCertsEnv()
installExtraCaCertificates()

// The install handoff reads the clipboard once on first run, on Linux only.
// macOS is left out because a program reading the pasteboard without a user
// paste can raise "Allow Paste?". It is opt-in on macOS 15 and Apple means to
// turn it on for everyone. The bare-Mac probe with the preview on showed an
// `NSAlert` modal on main, and the app frozen behind it at first launch. A Mac
// user pastes the link into Server URL instead, or clicks the page's Open
// button. Under the E2E sandbox the developer's real pasteboard is never read
// — a `cinna://` link they happened to copy would hijack whichever first-run
// spec ran next — so the sandbox reads only the `CINNA_E2E_CLIPBOARD_TEXT`
// seam, on every platform so the renderer path stays testable, and nothing at
// all without it. The seam is ignored outside the sandbox.
const e2eClipboardText = process.env['CINNA_E2E_CLIPBOARD_TEXT']
connectIntentService.installClipboardSource(
  overrideUserData
    ? e2eClipboardText !== undefined
      ? () => e2eClipboardText
      : null
    : process.platform === 'linux'
      ? () => clipboard.readText()
      : null
)

// Note chips follow the macOS 12/24-hour override. The E2E sandbox never reads
// the developer's real setting (it would decide a spec's expected labels): it
// takes `CINNA_E2E_HOUR_CYCLE` (`h23`/`h12`) or follows the locale. The seam is
// ignored outside the sandbox. It is gated on `CINNA_USER_DATA` alone, so
// anyone launching with that variable set also stops following the macOS
// switch (and may force a clock with `CINNA_E2E_HOUR_CYCLE`); that is a
// display-only effect, accepted for the test seam.
if (overrideUserData) {
  const e2eHourCycle = parseHourCycle(process.env['CINNA_E2E_HOUR_CYCLE'])
  installHourCycleSource(() => e2eHourCycle)
}

let mainWindow: BrowserWindow | null = null
let startupComplete = false
const bootLogger = createLogger('boot')

// The logger buffers and console-writes on its own; this is the only thing that
// puts entries in front of the renderer, and it lives here because the window
// lives here. `getMainWindow` is a hoisted function declaration and reads
// `mainWindow` lazily, so installing before there is a window is correct.
const desktopHost = createDesktopHost()
installRuntimeHost(desktopHost)
installDesktopFeatures({
  authCompleted() { focusMainWindow(); deepLinkService.flush() },
  clearDevelopment: () => localDevService.clear(),
  reconcileDevelopment: (userId) => localDevService.reconcile(userId),
  developmentAgentContext,
  contextForDevelopmentAgent,
  restoreDevelopmentContext,
  developmentExecutionContext: (profileId) => localDevService.executionContext(profileId)
})
// A folder or vault agent's own Details file, read through the desktop's agent-file gate.
installAgentDetailsLocalFiles((agentId, rel, maxBytes) => agentFileService.readReservedFile(agentId, rel, maxBytes))
installEventPublisher(desktopEventPublisher(getMainWindow))
installLogBroadcast(getMainWindow)
installWindowResolver(getMainWindow)
installWindowCreator(createWindow)
deepLinkService.install(getMainWindow)

// ── The `cinna://` deep link ────────────────────────────────────────────────
//
// All of this is at module scope, before `whenReady`, and that is the whole
// trick. On macOS a cold launch from a link fires `open-url` *before* the app
// is ready — a handler installed inside `startup()` would miss the one delivery
// the feature exists for. `deepLinkService` routes each link by its action
// (`connect`, `skill`) to a service that buffers whatever arrives until
// there is a renderer to show it to, so being early costs nothing.
//
// The single-instance lock is what makes the running-app case work at all:
// without it a second click launches a second copy of Cinna, which registers
// nothing, shows its own window, and leaves the user's real profile behind the
// new one. With it, the second process exits and the first receives the URL
// through `second-instance`.
//
// Registration is skipped for the E2E suite's throwaway profile: claiming the
// machine's `cinna://` handler is a change to the developer's OS, and a test
// that leaves it pointing at a temporary sandbox has broken the machine it ran
// on. The suite drives the same funnel through `--cinna-connect-intent=`.
if (!overrideUserData) registerConnectScheme()

// The HTML preview frame's `cinna-preview:` scheme. Privileges can only be
// granted before `app` is ready; the handler is installed in `startup()`.
registerHtmlPreviewScheme()

if (!app.requestSingleInstanceLock()) {
  // A second copy started (a link click, a double-launch). The primary instance
  // is being handed our argv through `second-instance` right now; there is
  // nothing left for this process to do and staying alive would only fight over
  // the database.
  app.exit(0)
} else {
  app.on('second-instance', (_event, argv) => {
    const url = deepLinkUrlFromArgv(argv)
    if (url) deepLinkService.deliver(url, 'second-instance')
    // A second launch with no link is still the user asking for the app —
    // typically a Dock or launcher click while the window is behind something.
    else focusMainWindow()
  })

  app.on('open-url', (event, url) => {
    event.preventDefault()
    deepLinkService.deliver(url, 'open-url')
  })

  // "Mention in Cinna" in Finder: the Quick Action runs `open` with the
  // selected paths, and macOS hands each one over as its own `open-file`
  // event — on a cold launch before `ready`, which is why this is here and not
  // in `startup()`. The service validates, merges the burst and tells the
  // renderer once it settles.
  app.on('open-file', (event, path) => {
    event.preventDefault()
    void pathMentionIntentService.deliver(path, 'open-file')
  })
}

const STARTUP_LOG_NAME = 'cinna-errors.log'
const STARTUP_LOG_MAX_BYTES = 1024 * 1024

function startupLogPath(): string {
  return join(app.getPath('userData'), STARTUP_LOG_NAME)
}

/** Rename `cinna-errors.log` to `.old` if it has grown past the cap. */
function rotateStartupLog(): void {
  try {
    const path = startupLogPath()
    if (statSync(path).size > STARTUP_LOG_MAX_BYTES) {
      renameSync(path, `${path}.old`)
    }
  } catch {
    // No file or rename failed — best-effort.
  }
}

/**
 * Surface failures that would otherwise leave the user staring at a ghost app
 * (menu visible, no window). During startup any throw is fatal — there's no
 * recovery path and the user can't see anything else, so we show a native
 * error dialog and exit. After startup we route through the scoped logger
 * (so the entry shows in the Cmd+` overlay) and also persist to disk;
 * killing the app on every late unhandled rejection would brick it for
 * transient issues (network blips from LLM/MCP/auto-updater).
 */
function handleFatal(err: unknown, phase: string): void {
  const message = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err)
  let logPath = ''
  try {
    logPath = startupLogPath()
    appendFileSync(
      logPath,
      `[${new Date().toISOString()}] [${phase}]\n${message}\n\n`,
      'utf-8'
    )
  } catch {
    // userData may not exist if app isn't ready yet — best-effort only.
  }

  if (startupComplete) {
    // Logger broadcasts to the renderer overlay and writes to console.
    bootLogger.error(`fatal:${phase}`, err)
    return
  }

  // Pre-startup: logger has no window to broadcast to, so go straight to
  // console + native dialog so the user gets *something*.
  console.error(`[fatal:${phase}]`, err)
  try {
    dialog.showErrorBox(
      'Cinna Desktop failed to start',
      `${err instanceof Error ? err.message : String(err)}\n\n` +
        `Phase: ${phase}\n` +
        (logPath ? `Details written to:\n${logPath}` : '')
    )
  } catch {
    // Dialog requires app ready on some platforms — already logged to console.
  }
  app.exit(1)
}

/**
 * Surface renderer-side failures (crash, OOM, failed initial load) the same
 * way as main-process failures. Without this, the user sees a blank window
 * after the renderer dies — same ghost-app symptom, different root cause.
 */
function handleRendererFailure(reason: string, details: string): void {
  bootLogger.error('renderer-failure', { reason, details })
  try {
    dialog.showErrorBox(
      'Cinna Desktop renderer failed',
      `${reason}\n\n${details}\n\nPlease restart the app.`
    )
  } catch {
    // Best-effort
  }
  // Keep dev sessions alive — DevTools + hot reload are usually recoverable.
  if (!is.dev) app.exit(1)
}

process.on('uncaughtException', (err) => handleFatal(err, 'uncaughtException'))
process.on('unhandledRejection', (reason) => handleFatal(reason, 'unhandledRejection'))

function createWindow(): void {
  // Where the user left the window last time — validated against the displays
  // attached now, and falling back to a centered default size.
  const { isMaximized, ...bounds } = loadWindowState()

  mainWindow = new BrowserWindow({
    ...bounds,
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    show: false,
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 15, y: 10 },
    autoHideMenuBar: true,
    ...(process.platform === 'linux' ? { icon: appIconService.iconForCurrentTheme() } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.mjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      // The default, stated: the preload and `window.api` stay out of every
      // subframe, the HTML preview frame included.
      nodeIntegrationInSubFrames: false,
      // The E2E harness's fast startup splash (`CINNA_STARTUP_SPLASH=fast`);
      // empty in a packaged build.
      additionalArguments: startupSplashArgs(process.env, app.isPackaged)
    }
  })

  trackWindowState(mainWindow)
  // The experimental external controller API: known controller serial ports
  // are granted to this window's session (the default one) while the setting
  // is on; every other device request is refused, as before.
  installExternalControllerSerialPermission(mainWindow.webContents.session)
  watchExternalControllerRenderer(mainWindow)
  const appUrl =
    is.dev && process.env['ELECTRON_RENDERER_URL']
      ? process.env['ELECTRON_RENDERER_URL']
      : pathToFileURL(join(__dirname, '../renderer/index.html')).href
  guardPreviewFrames(mainWindow, appUrl)
  // Right-click in any text field: Cut / Copy / Paste / Select All.
  installEditContextMenu(mainWindow)

  mainWindow.on('ready-to-show', () => {
    if (isMaximized) mainWindow!.maximize()
    // `showInactive` under a background run: showing a window on macOS
    // activates the app, and an E2E suite that launches one app per test would
    // otherwise take the foreground away from whatever the developer is doing,
    // repeatedly. See `BACKGROUND_WINDOW`.
    if (BACKGROUND_WINDOW) mainWindow!.showInactive()
    else mainWindow!.show()
  })

  // Sync auto-discovery (P4): poll the pairing inbox only while the window is
  // focused, so a trusted, foregrounded device surfaces incoming pairing
  // requests without the user transferring a routing code. Stops on blur.
  mainWindow.on('focus', () => {
    syncService.setWindowFocused(true)
    void taskSyncScheduler.refresh()
    void localScheduleScheduler.refresh()
    void handoverScheduler.refresh()
  })
  mainWindow.on('blur', () => syncService.setWindowFocused(false))

  // The menu-bar tray lives only while a main window exists AND the user has
  // it enabled in Settings → Features → Interface. Closing the window (macOS
  // keeps the app alive) tears it down; `activate` rebuilds both.
  syncTrayFromSettings()

  mainWindow.on('closed', () => {
    syncService.setWindowFocused(false)
    trayService.destroy()
    mainWindow = null
  })

  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    if (details.reason === 'clean-exit') return
    handleRendererFailure(
      'render-process-gone',
      `reason: ${details.reason}, exitCode: ${details.exitCode}`
    )
  })

  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    // A subframe's failure (a Details page or preview refused a load) is that
    // frame's, never the app's: logged, no dialog, no exit.
    if (!isRendererLoadFailure({ errorCode, isMainFrame })) {
      if (!isMainFrame) bootLogger.warn('subframe-load-failed', { code: errorCode, scheme: failedUrlScheme(validatedURL) })
      return
    }
    handleRendererFailure(
      'did-fail-load',
      `code: ${errorCode}, desc: ${errorDescription}, url: ${validatedURL}`
    )
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    // Defense-in-depth: only forward http(s) URLs to the OS. Some link sources
    // (e.g. third-party MCP registry data) are untrusted, and shell.openExternal
    // will hand any registered scheme — file:, javascript:, custom protocol —
    // straight to the OS.
    try {
      const parsed = new URL(details.url)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        shell.openExternal(details.url)
      }
    } catch {
      // Invalid URL — ignore
    }
    return { action: 'deny' }
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

app.whenReady().then(async () => {
  try {
    // Async safeStorage only initialises after `ready`; availability is read
    // synchronously from here on, so nothing may touch the keystore earlier.
    await desktopHost.keystore.prepare()
    startup()
  } catch (err) {
    handleFatal(err, 'whenReady')
  }
})

function startup(): void {
  rotateStartupLog()

  // Before any window exists: an `accessory` app has no Dock tile and cannot
  // become the active application, which is what actually stops a test run from
  // stealing focus — `showInactive` alone still activates the app the first
  // time it is called.
  if (BACKGROUND_WINDOW && process.platform === 'darwin') app.setActivationPolicy('accessory')

  electronApp.setAppUserModelId('com.cinna.desktop')

  appIconService.apply(appIconService.getCurrentTheme())

  const toggleLogsOverlay = (): void => {
    const win = getMainWindow()
    if (win && !win.isDestroyed()) {
      win.webContents.send('logger:toggle-overlay')
    }
  }

  // One channel for every chat-starting shortcut; the renderer decides what
  // the key means on the screen the user is looking at.
  const sendShortcut = (shortcut: AppShortcut): void => {
    const win = getMainWindow()
    if (win && !win.isDestroyed()) {
      win.webContents.send('app:shortcut', shortcut)
    }
  }

  const menu = Menu.buildFromTemplate([
    {
      label: app.name,
      submenu: [
        { role: 'about' },
        {
          label: 'Check for Updates…',
          click: () => {
            void checkForUpdatesManual()
          }
        },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' }
      ]
    },
    {
      label: 'File',
      submenu: [
        {
          label: 'New Chat',
          accelerator: 'CommandOrControl+N',
          click: () => sendShortcut({ kind: 'new-chat' })
        },
        {
          label: 'New Chat with This Agent',
          accelerator: 'CommandOrControl+Shift+N',
          click: () => sendShortcut({ kind: 'new-chat-same-agent' })
        },
        // ⌘1–⌘9: hidden, since which agent a digit starts is per-profile data
        // the menu does not know; the renderer resolves the binding.
        ...AGENT_SHORTCUT_SLOTS.map((slot) => ({
          label: `Start Chat with Agent Shortcut ${slot}`,
          accelerator: `CommandOrControl+${slot}`,
          visible: false,
          acceleratorWorksWhenHidden: true,
          click: () => sendShortcut({ kind: 'agent', slot })
        }))
      ]
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'pasteAndMatchStyle' },
        { role: 'selectAll' }
      ]
    },
    {
      label: 'View',
      submenu: [
        {
          label: 'Toggle App Logs',
          accelerator: 'CommandOrControl+`',
          click: toggleLogsOverlay
        },
        {
          label: 'Toggle App Logs (alt)',
          accelerator: 'CommandOrControl+Shift+`',
          visible: false,
          acceleratorWorksWhenHidden: true,
          click: toggleLogsOverlay
        }
      ]
    },
    { role: 'windowMenu' }
  ])
  Menu.setApplicationMenu(menu)

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  // The vault backend core will use: VZ helper, the E2E fake, or none (with why).
  installDesktopVaultBackend()
  // Credentials Lock Phase 2 (sealed storage) rides that backend's helper session.
  installCredentialsSealing()
  initializeHubCore()
  // Credentials Lock: screen lock, sleep, user switch and logout lock every agent's credentials.
  installCredentialsLockSystemEvents((why) => credentialsLockService.lockAll(why))
  // OS notifications for a turn of the user's that stops while Cinna is in the
  // background: a desktop listener on core's turn notices.
  notificationService.install()
  registerAllIpcHandlers()
  installHtmlPreviewSession()
  clearOpenInBrowserCopiesAtStart()
  clearPastedFilesAtStart()
  // Providers are activated through auth flow (auth:get-startup / auth:login)

  createWindow()
  initAutoUpdater()
  // The external controller's loopback socket, when the experimental setting is on.
  syncExternalControllerFromSettings()
  // Whether voice input is available (macOS speech recognition): probed once,
  // off the startup path; `speech:status` awaits the cached answer.
  void speechService.startProbe()
  // Whether the active profile's Cinna server relays dictation: read fresh on
  // each profile activation (and switch), never awaited by `speech:status`.
  userActivation.onProfileReady(() => { void coreRelayAccess.refresh() })
  // The sync overview is machine-wide, but which group is the signed-in profile's follows a switch at once (no CLI spawn).
  userActivation.onProfileReady(() => { void syncOverviewService.regroup() })
  userActivation.onProfileClosing(() => { void syncOverviewService.regroup() })

  // Linux (and, later, Windows) deliver the URL by re-launching the app with it
  // appended to argv rather than through `open-url`; the E2E suite uses the
  // `--cinna-connect-intent=` form of the same thing. Both land in the funnel
  // the OS hooks above use, so nothing downstream can tell them apart.
  const startupIntentUrl = deepLinkUrlFromArgv(process.argv)
  if (startupIntentUrl) {
    deepLinkService.deliver(
      startupIntentUrl,
      startupIntentUrl.startsWith('cinna://') ? 'argv' : 'test-argv'
    )
  }

  // The E2E suite's form of an `open-file` delivery, into the same funnel.
  for (const path of mentionPathsFromArgv(process.argv)) {
    void pathMentionIntentService.deliver(path, 'test-argv')
  }
  // Paths that arrived while no profile was activated (login, lock, a profile
  // switch) are announced again once one is.
  userActivation.onProfileReady(() => pathMentionIntentService.profileReady())

  // Pause periodic sync around OS sleep so a token refresh can't be suspended
  // mid-flight and orphaned (→ rotation-replay self-logout on wake); re-arm +
  // catch up on resume. `powerMonitor` is only available after the app is ready.
  powerMonitor.on('suspend', () => {
    serviceCredentialService.setSuspended(true)
    stopPeriodicSync()
    stopAccountConfigPeriodicSync()
    libraryService.stop()
    localScheduleScheduler.setSuspended(true)
    handoverScheduler.setSuspended(true)
    taskRuntimeService.interruptAll('Execution paused when this device went to sleep. Review the conversation before resuming.')
    syncService.setSystemSuspended(true)
    taskSyncScheduler.setSuspended(true)
  })
  powerMonitor.on('resume', () => {
    serviceCredentialService.setSuspended(false)
    if (userActivation.isActivated() && userRepo.get(getCurrentUserId())?.type === 'cinna_user') {
      startPeriodicSync(getCurrentUserId()); void runSyncOnce(getCurrentUserId())
      startAccountConfigPeriodicSync(getCurrentUserId()); void runAccountConfigSyncOnce(getCurrentUserId())
      libraryService.start(getCurrentUserId())
    }
    localScheduleScheduler.setSuspended(false)
    handoverScheduler.setSuspended(false)
    syncService.setSystemSuspended(false)
    taskSyncScheduler.setSuspended(false)
    // A laptop that was closed for a week wakes with an expired account token
    // and possibly a server that has bumped its pins. The reconciler is
    // idempotent and single-flight, so this is a cheap check that costs nothing
    // when everything is already right.
    // `reconcile` answers `idle` for a local profile, so no guard is needed
    // here beyond asking the session who is active.
    void localDevService.reconcile(getCurrentUserId())
    // Remote turns that waited on a network the machine lost while asleep.
    if (userActivation.isActivated()) void remoteTurnRecoveryService.resume(getCurrentUserId())
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })

  startupComplete = true
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

let quitHeldForVaults = false
app.on('will-quit', (event) => {
  // The second pass, after the vault journals drained: let the quit through.
  if (quitHeldForVaults) return
  localScheduleScheduler.stop()
  // `bye quit` to every loopback controller and the discovery file removed.
  stopExternalControllerForQuit()
  // shutdownHubCore persists partial turns and signals children synchronously;
  // Electron does not await the subsequent process-exit promises.
  // Its poll timer is unref'd; a quit still should not leave it running.
  syncOverviewService.dispose()
  void shutdownHubCore()
  // Except one: a vault chat's saved rows are still in its journal queue, and
  // they exist nowhere else. Hold the quit (≤3 s inside the vault service)
  // while they are delivered; only when there is something to deliver.
  const drain = vaultService.pendingQuitDrain()
  if (!drain) return
  quitHeldForVaults = true
  event.preventDefault()
  const fallback = setTimeout(() => app.exit(0), 5_000)
  void drain.catch(() => {}).finally(() => {
    clearTimeout(fallback)
    app.exit(0)
  })
})

export function getMainWindow(): BrowserWindow | null {
  return mainWindow
}
