/**
 * Proceso principal: arranca la app, crea las ventanas y conecta
 * el atajo global, la bandeja, los servicios y los canales IPC.
 */
import { app, dialog, globalShortcut, ipcMain, Menu } from 'electron'
import { IPC, type ExecuteRequest, type ExecuteResponse, type QueryRequest, type QueryResponse } from '../shared/ipc'
import {
  barHidden,
  closeBar,
  createBarWindow,
  getBarWindow,
  onBarVisibilityChange,
  openBar,
  toggleBar
} from './barWindow'
import {
  bubbleAction,
  bubbleDismissed,
  bubbleHidden,
  bubbleResized,
  createBubbleWindow,
  getBubbleWebContents,
  repositionBubble
} from './bubbleWindow'
import { chatSnapshot, copyAnswer, resetChat, sendToAi, stopAi } from './ai/aiChat'
import { aiStatus, freeAiMemory, onAiStatusChange, pullModel, refreshAiStatus, setAiModel, shutdownAi, startOllama } from './ai/aiService'
import { appInfo, execute, query } from './commandRunner'
import { startChatter } from './chatter'
import { handleDroppedPaths, isClipboardEnabled, setClipboardEnabled, startFeatures } from './features'
import { robotMood } from './robotMood'
import {
  createRobotWindow,
  dragEnd,
  dragStart,
  getRobotWindow,
  onRobotMoved
} from './robotWindow'
import { denyAllPermissions, isFrom } from './security'
import { startUiTheme } from './uiTheme'
import { batteryReported, syncStatusIndicators } from './status'
import { changeVolume, stopVolume } from './services/volume'
import { registerPanel, stopPanel } from './panel'
import { addToDrawer } from './drawer'
import { dropDone, dropIncoming, mascotVisible, needRobot, revealMascot, setMascotVisible, setRobotWithBar, showInitialTab } from './dock'
import { createTabWindow, getTabWindow, setTabDropping, setTabInfo, setTabVolumeOpen, showTabVolume, tabAlertResized } from './tabWindow'
import { applySettingsPatch, getSettingsView, notifySettingsChanged, onSettingsChange } from './settings'
import { closeSettings, getSettingsWindow, openSettings } from './settingsWindow'
import { launcherService, refreshIndex } from './services/launcher'
import { pomodoroService } from './services/pomodoro'
import { registerShortcut } from './shortcut'
import { openedAtLogin, refreshLoginItem } from './startup'
import { getConfig, setConfig } from './store'
import { createTray } from './tray'
import { musicAction, musicSeek, startMusic, stopMusic, syncMusic } from './music'
import { checkForUpdates, installOnQuit, installUpdate, onUpdateChange, startUpdater, updateView } from './updater'
import { activeSeason, onSeasonChange, startSeasons } from './seasons'
import { setLang, t } from '../shared/i18n'
import { startLogFile } from './logFile'
import { routinePath } from '../shared/routines'
import { diskVersion, isOutdated, onWindowGone, relaunchFresh } from './selfHeal'

// Registro en disco desde el primer momento (para saber qué pasó si no arranca).
startLogFile()

// Una sola instancia: si se lanza otra vez, abrimos la barra de la que ya corre.
// La nueva le dice su versión: si es otra, la vieja se reinicia (ver selfHeal.ts).
if (!app.requestSingleInstanceLock({ version: app.getVersion() })) {
  console.warn('[arranque] ya hay otra Mascota abierta: se le pasa el aviso y esta se cierra')
  app.quit()
} else {
  // Abrirla otra vez (menú Inicio, acceso directo): que se vea y abrir la barra.
  app.on('second-instance', (_event, _argv, _cwd, data) => {
    const other = (data as { version?: unknown } | null)?.version
    if (isOutdated(other)) return relaunchFresh(`abrieron la ${String(other ?? diskVersion())} y esta es la ${app.getVersion()}`)
    // Si sus ventanas están rotas, mejor empezar de cero que no enseñar nada.
    const tab = getTabWindow()
    if (!tab || tab.webContents.isCrashed()) return relaunchFresh('la abrieron otra vez y su isla no estaba')
    console.log('[arranque] la abrieron otra vez: se enseña')
    revealMascot()
    openBar()
  })
  // Una ventana rota se recarga sola (o la app se reinicia si hay versión nueva en disco).
  app.on('render-process-gone', (_event, wc, details) => onWindowGone(wc, details.reason))
  app
    .whenReady()
    .then(start)
    .catch((err) => console.error('[arranque] falló al arrancar:', err))
}

// Identificador de la app para Windows. En desarrollo tiene que ser la ruta de
// electron.exe para que las notificaciones nativas aparezcan.
app.setAppUserModelId(app.isPackaged ? 'com.jmfl2.mascota' : process.execPath)

// La app vive en la bandeja: cerrar ventanas no la termina.
app.on('window-all-closed', () => {
  /* no salir */
})

app.on('will-quit', () => {
  globalShortcut.unregisterAll()
  shutdownAi()
  stopMusic()
  stopVolume()
  stopPanel()
  installOnQuit()
})

/**
 * Trabajo de fondo escalonado tras arrancar: si todo empieza a la vez (música,
 * índice de apps, IA), el PC da tirones los primeros segundos.
 */
const STARTUP_MUSIC_MS = 3000
const STARTUP_AI_MS = 8000
const STARTUP_INDEX_MS = 15_000

/** Solo para depurar (MASCOTA_LAG=1): apunta cuándo se bloquea el proceso principal. */
function watchLag(): void {
  const t0 = Date.now()
  let last = Date.now()
  setInterval(() => {
    const now = Date.now()
    const lag = now - last - 20
    if (lag > 50) console.log(`[lag] ${((now - t0) / 1000).toFixed(1)} s: bloqueado ${lag} ms`)
    last = now
  }, 20)
}

function start(): void {
  if (process.env.MASCOTA_LAG) watchLag()
  setLang(getConfig().language)
  startUiTheme() // antes de crear las ventanas: les pone el tema y el color de acento
  // Abierta a mano (no al iniciar sesión): la mascota se ve aunque se ocultara
  // antes. Si no, quien la ocultó por error no tendría forma de recuperarla.
  if (!openedAtLogin() && !getConfig().robotVisible) setConfig({ robotVisible: true })
  refreshLoginItem()
  denyAllPermissions()
  registerIpc()

  const robotWin = createRobotWindow()
  const tabWin = createTabWindow()
  tabWin.once('ready-to-show', showInitialTab)
  const refreshTabInfo = () => setTabInfo(getConfig().personality.name, getConfig().shortcut, activeSeason()?.emoji)
  refreshTabInfo()
  onSettingsChange(refreshTabInfo)
  onSeasonChange(refreshTabInfo)
  // La música, un poco después de que la isla esté cargada: su PowerShell no
  // compite con el arranque (y al cambiar los ajustes o el modo).
  tabWin.webContents.once('did-finish-load', () => setTimeout(startMusic, STARTUP_MUSIC_MS))
  onSettingsChange(syncMusic)
  // Batería junto a la isla y sus avisos.
  tabWin.webContents.once('did-finish-load', syncStatusIndicators)
  onSettingsChange(syncStatusIndicators)
  createBarWindow()
  const bubbleWin = createBubbleWindow()

  // El robot escucha mientras la barra está abierta; el bocadillo lo sigue al moverse.
  onBarVisibilityChange((open) => {
    robotMood.setBarOpen(open)
    needRobot('bar', open) // si está activado, el robot baja de la isla mientras la barra está abierta
    // Por si se instaló o arrancó Ollama mientras tanto. El modelo no se carga
    // aquí: solo al entrar en un comando de IA (ver commandRunner.query).
    if (open) void refreshAiStatus()
  })
  onRobotMoved(repositionBubble)

  registerShortcut(getConfig().shortcut, toggleBar)
  // Los avisos esperan a que el robot y el bocadillo estén listos; si no, un
  // recordatorio vencido al arrancar saldría como notificación de Windows.
  void Promise.all([
    new Promise((resolve) => robotWin.once('ready-to-show', () => resolve(null))),
    new Promise((resolve) => bubbleWin.webContents.once('did-finish-load', () => resolve(null)))
  ]).then(() =>
    setTimeout(() => {
      startFeatures()
      startChatter()
      startUpdater()
      startSeasons()
    }, 600)
  )
  // Indexa las apps del menú Inicio (y sus iconos) en segundo plano, cuando ya
  // pasó el arranque: así no da tirones. Si abres la barra antes, la búsqueda
  // lo lanza ella misma.
  setTimeout(() => void refreshIndex(), STARTUP_INDEX_MS)
  setTimeout(() => void refreshAiStatus(), STARTUP_AI_MS)
  setInterval(() => void refreshAiStatus(), 60_000)

  const tray = createTray({
    toggleRobot: () => setMascotVisible(!mascotVisible()),
    isRobotVisible: mascotVisible,
    isRobotWithBar: () => getConfig().robotWithBar,
    setRobotWithBar,
    openBar,
    changeShortcut: (accelerator) => registerShortcut(accelerator, toggleBar),
    isClipboardEnabled,
    setClipboardEnabled,
    isPomodoroRunning: () => pomodoroService.status() !== null,
    stopPomodoro: () => pomodoroService.stop(),
    aiStatus,
    setAiModel,
    startOllama: () => void startOllama(),
    pullModel: () => void pullModel(),
    freeAiMemory: () => void freeAiMemory(),
    openSettings: () => openSettings(),
    updateState: updateView,
    checkForUpdates: () => void checkForUpdates(true),
    installUpdate: () => installUpdate(),
    robotName: () => getConfig().personality.name,
    changed: notifySettingsChanged,
    quit: () => app.quit()
  })
  onAiStatusChange(() => tray.rebuild())
  onUpdateChange(() => {
    tray.rebuild()
    notifySettingsChanged()
  })
  onSettingsChange(() => tray.rebuild())
}

/** Valida que algo sea un string de longitud razonable. */
function isShortString(v: unknown, max: number): v is string {
  return typeof v === 'string' && v.length <= max
}

function isInt(v: unknown, min: number, max: number): v is number {
  return Number.isInteger(v) && (v as number) >= min && (v as number) <= max
}

function registerIpc(): void {
  registerPanel()
  const robot = () => getRobotWindow()?.webContents
  const bar = () => getBarWindow()?.webContents
  const bubble = () => getBubbleWebContents()

  // Idioma: lo pide el preload de cada página al cargar (solo nuestras ventanas).
  ipcMain.on(IPC.appLang, (event) => {
    const ours = [robot(), bar(), bubble(), getTabWindow()?.webContents, getSettingsWindow()?.webContents]
    event.returnValue = ours.some((wc) => isFrom(event, wc)) ? getConfig().language : 'es'
  })

  // --- Robot ---
  ipcMain.on(IPC.robotDragStart, (event) => {
    if (isFrom(event, robot())) dragStart()
  })
  ipcMain.handle(IPC.robotDragEnd, (event) => {
    if (!isFrom(event, robot())) return { moved: false }
    return dragEnd()
  })
  ipcMain.on(IPC.robotClick, (event) => {
    if (isFrom(event, robot())) toggleBar()
  })
  ipcMain.on(IPC.robotDrop, (event, paths: unknown) => {
    if (!isFrom(event, robot())) return
    dropDone()
    handleDroppedPaths(paths)
  })
  ipcMain.on(IPC.robotContextMenu, (event) => {
    const win = getRobotWindow()
    if (!isFrom(event, robot()) || !win) return
    Menu.buildFromTemplate([
      { label: t('Abrir barra', 'Open bar'), click: () => openBar() },
      { label: t('Ajustes…', 'Settings…'), click: () => openSettings() },
      { type: 'separator' },
      { label: t('Ocultar la mascota', 'Hide the mascot'), click: () => setMascotVisible(false) }
    ]).popup({ window: win })
  })

  // --- Pestaña (modo pestaña) ---
  const tab = () => getTabWindow()?.webContents
  ipcMain.on(IPC.tabClick, (event) => {
    if (isFrom(event, tab())) toggleBar()
  })
  // Avisos dentro de la isla: las mismas acciones que el bocadillo.
  ipcMain.on(IPC.tabAlertAction, (event, payload: unknown) => {
    const p = (payload ?? {}) as Record<string, unknown>
    if (isFrom(event, tab()) && isShortString(p.bubbleId, 64) && isShortString(p.actionId, 32)) bubbleAction(p.bubbleId, p.actionId)
  })
  ipcMain.on(IPC.tabAlertDismiss, (event, id: unknown) => {
    if (isFrom(event, tab()) && isShortString(id, 64)) bubbleDismissed(id)
  })
  ipcMain.on(IPC.tabAlertSize, (event, size: unknown) => {
    const s = (size ?? {}) as Record<string, unknown>
    if (isFrom(event, tab()) && typeof s.width === 'number' && typeof s.height === 'number') tabAlertResized(s.width, s.height)
  })
  ipcMain.on(IPC.tabDragOver, (event) => {
    if (!isFrom(event, tab())) return
    dropIncoming()
    setTabDropping(true)
  })
  // Lo que se suelta en la isla va al cajón (en la mascota sale el menú de "¿Qué hago con…?").
  ipcMain.handle(IPC.tabDrop, (event, paths: unknown) => {
    if (!isFrom(event, tab())) return 0
    dropDone()
    setTabDropping(false)
    return addToDrawer(paths)
  })
  ipcMain.on(IPC.tabMediaAction, (event, action: unknown) => {
    if (isFrom(event, tab())) musicAction(action)
  })
  ipcMain.on(IPC.tabMediaSeek, (event, seconds: unknown) => {
    if (isFrom(event, tab())) musicSeek(seconds)
  })
  // Barra de volumen de la isla: arrastrar y silenciar.
  ipcMain.on(IPC.tabVolumeSet, (event, level: unknown) => {
    if (isFrom(event, tab()) && typeof level === 'number' && Number.isFinite(level)) void changeVolume({ kind: 'set', level })
  })
  ipcMain.on(IPC.tabVolumeMute, (event) => {
    if (!isFrom(event, tab())) return
    void changeVolume({ kind: 'mute' }).then((state) => state && showTabVolume(state))
  })
  ipcMain.on(IPC.tabVolumeOpen, (event, open: unknown) => {
    if (isFrom(event, tab())) setTabVolumeOpen(open === true)
  })
  ipcMain.on(IPC.tabBattery, (event, report: unknown) => {
    if (isFrom(event, tab())) batteryReported(report)
  })
  ipcMain.on(IPC.tabContextMenu, (event) => {
    const win = getTabWindow()
    if (!isFrom(event, tab()) || !win) return
    Menu.buildFromTemplate([
      { label: t('Abrir barra', 'Open bar'), click: () => openBar() },
      { label: t('Ajustes…', 'Settings…'), click: () => openSettings() },
      { type: 'separator' },
      {
        label: t('Bajar al abrir la barra', 'Come down when the bar opens'),
        type: 'checkbox',
        checked: getConfig().robotWithBar,
        click: (item) => {
          setRobotWithBar(item.checked)
          notifySettingsChanged()
        }
      },
      { label: t('Ocultar la mascota', 'Hide the mascot'), click: () => setMascotVisible(false) }
    ]).popup({ window: win })
  })

  // --- Ajustes ---
  const settingsWc = () => getSettingsWindow()?.webContents
  ipcMain.handle(IPC.settingsGet, (event) => (isFrom(event, settingsWc()) ? getSettingsView() : null))
  ipcMain.on(IPC.settingsUpdate, (event, patch: unknown) => {
    if (isFrom(event, settingsWc())) applySettingsPatch(patch)
  })
  // Elegir archivos, programas o carpetas para un atajo con el diálogo de Windows.
  ipcMain.handle(IPC.settingsPickPaths, async (event, kind: unknown) => {
    const win = getSettingsWindow()
    if (!isFrom(event, settingsWc()) || !win || (kind !== 'file' && kind !== 'folder')) return []
    const result = await dialog.showOpenDialog(win, {
      title: kind === 'file' ? t('Elige archivos o programas', 'Choose files or programs') : t('Elige carpetas', 'Choose folders'),
      properties: kind === 'file' ? ['openFile', 'multiSelections', 'dontAddToRecent'] : ['openDirectory', 'multiSelections', 'dontAddToRecent'],
      ...(kind === 'file'
        ? {
            filters: [
              { name: t('Todos los archivos', 'All files'), extensions: ['*'] },
              { name: t('Programas', 'Programs'), extensions: ['exe', 'lnk', 'bat', 'cmd', 'msc'] }
            ]
          }
        : {})
    })
    if (result.canceled) return []
    return result.filePaths.map((p) => routinePath(p)).filter((p): p is string => p !== null)
  })
  ipcMain.handle(IPC.settingsSearchApps, async (event, query: unknown) => {
    if (!isFrom(event, settingsWc()) || !isShortString(query, 100) || !query.trim()) return []
    const found = await launcherService.search(query.trim(), 6)
    return found.map(({ id, name, icon }) => ({ id, name, ...(icon ? { icon } : {}) }))
  })
  ipcMain.on(IPC.settingsClose, (event) => {
    if (isFrom(event, settingsWc())) closeSettings()
  })

  // --- Barra ---
  ipcMain.handle(IPC.barQuery, async (event, req: unknown): Promise<QueryResponse> => {
    const r = (req ?? {}) as Partial<QueryRequest>
    if (!isFrom(event, bar()) || !isInt(r.seq, 0, Number.MAX_SAFE_INTEGER) || !isShortString(r.text, 2000)) {
      return { seq: -1, items: [] }
    }
    const commandId = isShortString(r.commandId, 32) ? r.commandId : null
    return query({ seq: r.seq, commandId, text: r.text })
  })
  ipcMain.handle(IPC.barExecute, async (event, req: unknown): Promise<ExecuteResponse> => {
    const r = (req ?? {}) as Partial<ExecuteRequest>
    if (!isFrom(event, bar()) || !isInt(r.seq, 0, Number.MAX_SAFE_INTEGER) || !isInt(r.index, 0, 1000)) {
      return { kind: 'stale' }
    }
    return execute({ seq: r.seq, index: r.index, secondary: r.secondary === true }, closeBar)
  })
  ipcMain.on(IPC.barHidden, (event) => {
    if (isFrom(event, bar())) barHidden()
  })
  ipcMain.on(IPC.barRequestClose, (event) => {
    if (isFrom(event, bar())) closeBar()
  })
  ipcMain.on(IPC.barError, (event) => {
    if (isFrom(event, bar())) robotMood.flash('confused')
  })
  ipcMain.handle(IPC.appInfo, (event) => (isFrom(event, bar()) ? appInfo() : null))

  // --- Bocadillo ---
  ipcMain.on(IPC.bubbleResize, (event, height: unknown) => {
    if (isFrom(event, bubble()) && typeof height === 'number') bubbleResized(height)
  })
  ipcMain.on(IPC.bubbleAction, (event, payload: unknown) => {
    const p = (payload ?? {}) as Record<string, unknown>
    if (isFrom(event, bubble()) && isShortString(p.bubbleId, 64) && isShortString(p.actionId, 32)) {
      bubbleAction(p.bubbleId, p.actionId)
    }
  })
  ipcMain.on(IPC.bubbleDismiss, (event, bubbleId: unknown) => {
    if (isFrom(event, bubble()) && isShortString(bubbleId, 64)) bubbleDismissed(bubbleId)
  })
  ipcMain.on(IPC.bubbleHidden, (event) => {
    if (isFrom(event, bubble())) bubbleHidden()
  })

  // --- Chat con la IA (desde la barra) ---
  ipcMain.on(IPC.aiSend, (event, payload: unknown) => {
    const p = (payload ?? {}) as Record<string, unknown>
    const provider = p.provider === 'claude' ? 'claude' : 'local'
    if (isFrom(event, bar()) && isShortString(p.text, 20_000)) void sendToAi('chat', p.text, provider)
  })
  ipcMain.on(IPC.aiStop, (event) => {
    if (isFrom(event, bar())) stopAi()
  })
  ipcMain.on(IPC.aiReset, (event) => {
    if (isFrom(event, bar())) resetChat()
  })
  ipcMain.on(IPC.aiCopy, (event, index: unknown) => {
    if (isFrom(event, bar()) && isInt(index, 0, 1000)) copyAnswer(index)
  })
  ipcMain.handle(IPC.aiSnapshot, (event) => (isFrom(event, bar()) ? chatSnapshot() : null))
}
