/**
 * Pestaña de arriba (modo pestaña): una píldora fina pegada al borde superior
 * de la pantalla principal. Crece al acercar el ratón y, al hacerle clic, baja
 * el robot y se abre la barra.
 *
 * Igual que el robot, la ventana deja pasar los clics salvo cuando el cursor
 * está encima de la píldora. La cercanía la calcula el proceso principal con la
 * posición global del cursor: así funciona aunque la ventana no reciba eventos.
 */
import { BrowserWindow, screen, type Rectangle } from 'electron'
import { formatAccelerator } from '../shared/accelerator'
import { IPC, type BubbleView, type PomodoroView, type TabInfo, type TabMediaView, type TabStatusView, type TabVolumeView } from '../shared/ipc'
import { loadPage, PRELOAD_PATH } from './paths'
import { distanceToRect, nearness } from './tabGeometry'
import { hardenWebContents, secureWebPreferences } from './security'
import { getConfig } from './store'

/** Ventana con margen para la sombra de la isla más grande (la isla grande o un aviso) y la cápsula de estado a su derecha. */
export const TAB_SIZE = { width: 720, height: 500 }
/** Píldora abierta (coincide con tab.css), relativa a la ventana. */
const OPEN_PILL = { width: 208, height: 34 }
/** Píldora abierta con música: carátula, título y controles (tab.css, .has-music). */
const MUSIC_PILL = { width: 320, height: 56 }
/** Con la barra de volumen (tab.css, .has-volume). */
const VOLUME_PILL = { width: 300, height: 44 }
/** Con la barra de la canción debajo (tab.css, .has-timeline). */
const MUSIC_TIMELINE_PILL = { width: 320, height: 76 }
/** Arrastrando un archivo encima: la isla se hace un hueco para soltarlo (tab.css, .is-drop). */
const DROP_PILL = { width: 400, height: 104 }
/** Al cambiar de canción, la píldora se asoma abierta este rato. */
const PEEK_MS = 3500
/**
 * Cada cuánto se mira el cursor: más despacio si está lejos. Con 120 ms la isla
 * tardaba en reaccionar al acercarse; leer el cursor cuesta casi nada.
 */
const POLL_NEAR_MS = 16
const POLL_FAR_MS = 50

let win: BrowserWindow | null = null
let pollTimer: NodeJS.Timeout | null = null
let lastNear = -1
let clickable = false
let info: TabInfo = { name: 'Mascota', shortcut: '' }
let pomodoro: PomodoroView = null
let media: TabMediaView = null
let peekUntil = 0
/** Aviso dentro de la isla y su tamaño (lo mide la página). */
let alert: BubbleView | null = null
let alertSize = { width: 380, height: 90 }

/** La isla grande perdió el foco con el ratón dentro (otro programa se lo llevó), y desde cuándo está lejos. */
let lostFocusAt = 0
let awayFrom = 0
const PANEL_LEAVE_PX = 60
const PANEL_LEAVE_MS = 700

/** Isla grande abierta y su tamaño (lo mide la página), o null. */
let panel: { width: number; height: number } | null = null
/** Se avisa cuando el ratón se acerca a la isla (para tener lista la isla grande). */
let onApproach: (() => void) | null = null

/** Hasta cuándo se está arrastrando algo encima (la página avisa mientras tanto). */
let dropUntil = 0
const DROP_HOLD_MS = 800

const openPill = () => (panel ?? (Date.now() < dropUntil ? DROP_PILL : alert ? alertSize : volumeOpen ? VOLUME_PILL : media ? (media.timeline ? MUSIC_TIMELINE_PILL : MUSIC_PILL) : OPEN_PILL))

export function getTabWindow(): BrowserWindow | null {
  return win && !win.isDestroyed() ? win : null
}

/** Arriba en el centro de la pantalla principal (por debajo de la barra de tareas si está arriba). */
function tabBounds(): Rectangle {
  const area = screen.getPrimaryDisplay().workArea
  return { x: Math.round(area.x + (area.width - TAB_SIZE.width) / 2), y: area.y, ...TAB_SIZE }
}

/** Rectángulo de la píldora abierta en coordenadas de pantalla. */
function pillRect(): Rectangle | null {
  const w = getTabWindow()
  if (!w) return null
  const b = w.getBounds()
  const pill = openPill()
  return { x: b.x + (b.width - pill.width) / 2, y: b.y, width: pill.width, height: pill.height }
}

function poll(): void {
  pollTimer = null
  const w = getTabWindow()
  const rect = pillRect()
  if (!w || !rect || !w.isVisible()) return
  const distance = distanceToRect(screen.getCursorScreenPoint(), rect)
  // Recién cambiada la canción, se enseña abierta aunque el ratón esté lejos.
  const near = Date.now() < peekUntil ? 1 : nearness(distance)
  // Al acercar el ratón, la isla se vuelve a poner encima de todo: otras
  // ventanas "siempre encima" pueden haberla tapado mientras tanto.
  if (near > 0 && lastNear <= 0) w.moveTop()
  if (near > 0.5 && lastNear <= 0.5) onApproach?.()
  if (near !== lastNear) {
    lastNear = near
    w.webContents.send(IPC.tabNear, near)
  }
  // Isla grande abierta sin foco (ver 'blur'): se cierra al apartar el ratón un momento.
  if (panel && lostFocusAt && !w.isFocused()) {
    if (distance < PANEL_LEAVE_PX) awayFrom = 0
    else if (!awayFrom) awayFrom = Date.now()
    else if (Date.now() - awayFrom > PANEL_LEAVE_MS) {
      lostFocusAt = 0
      awayFrom = 0
      w.webContents.send(IPC.tabPanelClose)
    }
  }
  const inside = distance === 0
  if (inside !== clickable) {
    clickable = inside
    w.setIgnoreMouseEvents(!inside, { forward: true })
  }
  pollTimer = setTimeout(poll, near > 0 || panel ? POLL_NEAR_MS : POLL_FAR_MS)
}

function startPolling(): void {
  if (!pollTimer) poll()
}

function stopPolling(): void {
  if (pollTimer) clearTimeout(pollTimer)
  pollTimer = null
  lastNear = -1
  clickable = false
}

export function createTabWindow(): BrowserWindow {
  win = new BrowserWindow({
    ...tabBounds(),
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    thickFrame: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    focusable: false, // hacer clic no roba el foco a la app activa
    title: 'Mascota: pestaña',
    webPreferences: secureWebPreferences(PRELOAD_PATH)
  })
  win.setAlwaysOnTop(true, 'floating')
  win.setIgnoreMouseEvents(true, { forward: true })
  hardenWebContents(win.webContents)

  win.webContents.on('did-finish-load', () => {
    win?.webContents.send(IPC.tabInfo, info)
    win?.webContents.send(IPC.tabPomodoro, pomodoro)
    win?.webContents.send(IPC.tabMedia, media)
    win?.webContents.send(IPC.tabAlert, alert)
    win?.webContents.send(IPC.tabStatus, status)
  })
  // Clic fuera de la isla grande: se cierra.
  win.on('blur', () => {
    if (!panel) return
    const rect = pillRect()
    // Con el ratón dentro no es un clic fuera: otro programa (uno que arranca la
    // propia Mascota, como el que saca los iconos) se ha llevado el foco. Se
    // recupera y la isla sigue abierta; si Windows no lo deja, se cierra al
    // apartar el ratón (en poll).
    if (rect && distanceToRect(screen.getCursorScreenPoint(), rect) === 0) {
      lostFocusAt = Date.now()
      setTimeout(() => {
        if (panel && !win?.isFocused()) win?.focus()
      }, 50)
      return
    }
    win?.webContents.send(IPC.tabPanelClose)
  })
  win.on('focus', () => {
    lostFocusAt = 0
  })
  win.on('show', startPolling)
  win.on('hide', stopPolling)
  win.on('closed', () => {
    stopPolling()
    win = null
  })
  // Si cambia la resolución o la barra de tareas, se vuelve a centrar.
  const recenter = () => getTabWindow()?.setBounds(tabBounds())
  screen.on('display-metrics-changed', recenter)
  screen.on('display-added', recenter)
  screen.on('display-removed', recenter)

  void loadPage(win, 'tab')
  return win
}

export function showTab(): void {
  const w = getTabWindow()
  if (!w) return
  w.setBounds(tabBounds())
  w.showInactive()
  w.moveTop()
}

export function hideTab(): void {
  getTabWindow()?.hide()
}

/** Abajo del todo de la píldora, en pantalla: el robot cuelga justo debajo. */
export function tabAnchor(): { centerX: number; bottom: number } {
  const b = tabBounds()
  return { centerX: b.x + b.width / 2, bottom: b.y + openPill().height }
}

export function setTabInfo(name: string, accelerator: string, emoji?: string): void {
  info = { name, shortcut: formatAccelerator(accelerator), ...(emoji ? { emoji } : {}) }
  getTabWindow()?.webContents.send(IPC.tabInfo, info)
}

/** Enseña (o quita, con null) un aviso dentro de la isla. */
export function setTabAlert(view: BubbleView | null): void {
  alert = view
  getTabWindow()?.webContents.send(IPC.tabAlert, view)
}

export function updateTabAlert(patch: { id: string; title?: string; text?: string }): void {
  if (alert?.id !== patch.id) return
  alert = { ...alert, ...patch }
  getTabWindow()?.webContents.send(IPC.tabAlertUpdate, patch)
}

/** La página dice cuánto mide la isla con el aviso (para saber dónde se puede hacer clic). */
export function tabAlertResized(width: number, height: number): void {
  if (!Number.isFinite(width) || !Number.isFinite(height)) return
  alertSize = { width: Math.min(Math.max(Math.round(width), 100), TAB_SIZE.width), height: Math.min(Math.max(Math.round(height), 30), TAB_SIZE.height) }
}

/** ¿Está la isla a la vista (para enseñar ahí los avisos)? */
export function tabShowing(): boolean {
  return getTabWindow()?.isVisible() ?? false
}

/** Canción que enseñar en la pestaña. `peek`: asomarse abierta un momento (canción nueva). */
export function setTabMedia(view: TabMediaView, peek = false): void {
  media = view
  if (peek && view && !getConfig().doNotDisturb) peekUntil = Date.now() + PEEK_MS
  getTabWindow()?.webContents.send(IPC.tabMedia, view)
}

let status: TabStatusView = { enabled: false }
/** ¿Se ve la barra de volumen en la isla? (lo dice la página) */
let volumeOpen = false

/** Enseña la barra de volumen en la isla con este valor. Devuelve false si la isla no se ve. */
export function showTabVolume(view: TabVolumeView): boolean {
  const w = getTabWindow()
  if (!w?.isVisible()) return false
  w.webContents.send(IPC.tabVolume, view)
  return true
}

export function setTabVolumeOpen(open: boolean): void {
  volumeOpen = open
}

/** Si la isla enseña la batería (cápsula a su derecha). */
export function setTabStatus(view: TabStatusView): void {
  status = view
  getTabWindow()?.webContents.send(IPC.tabStatus, view)
}

export function sendTabPomodoro(view: PomodoroView): void {
  pomodoro = view
  getTabWindow()?.webContents.send(IPC.tabPomodoro, view)
}

/**
 * La isla grande se abre (con el tamaño que mide la página) o se cierra.
 * Abierta, la ventana acepta el foco: así se sabe cuándo se hace clic fuera
 * (pierde el foco) y funciona la tecla Esc.
 */
export function setTabPanel(open: boolean, width?: number, height?: number): void {
  const w = getTabWindow()
  if (!w) return
  if (!open) {
    if (!panel) return
    panel = null
    lostFocusAt = 0
    awayFrom = 0
    if (w.isFocused()) w.blur()
    w.setFocusable(false)
    return
  }
  const wasOpen = !!panel
  panel = {
    width: Math.min(Math.max(Math.round(Number(width) || 440), 200), TAB_SIZE.width),
    height: Math.min(Math.max(Math.round(Number(height) || 300), 60), TAB_SIZE.height)
  }
  if (!wasOpen) {
    w.setFocusable(true)
    w.moveTop()
    w.focus()
  }
}

export function tabPanelOpen(): boolean {
  return !!panel
}

export function onTabApproach(cb: () => void): void {
  onApproach = cb
}

/** Se arrastra algo encima de la isla (`on`) o ya se soltó: mientras, se puede soltar en todo el hueco. */
export function setTabDropping(on: boolean): void {
  dropUntil = on ? Date.now() + DROP_HOLD_MS : 0
}
