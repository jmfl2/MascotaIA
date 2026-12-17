/**
 * Isla grande: al hacer clic en la isla se despliega con la música, el volumen,
 * el brillo, Bluetooth, Wi‑Fi, los sonidos de la mascota y No molestar.
 *
 * Aquí se contestan sus preguntas y se hacen sus cambios. Lo del PC va por
 * services/pcControls.ts; se pide al acercar el ratón para que al abrirla ya
 * esté todo listo.
 */
import { ipcMain, shell } from 'electron'
import { IPC, type PanelAction, type PanelMixerApp, type PanelState } from '../shared/ipc'
import { openBar } from './barWindow'
import { isFrom } from './security'
import { APP_KEY, changePc, getPcState, listBtDevices, listMixer, listOutputs, mixerPeaks, stopPcControls, type PcState } from './services/pcControls'
import { extractIcons } from './services/iconExtractor'
import { clearClips, copyClip, listClips, startClipHistory } from './clipHistory'
import { clearDrawer, dragFromDrawer, listDrawer, openFromDrawer, removeFromDrawer } from './drawer'
import { lockPc } from './services/systemControl'
import { getVolume } from './services/volume'
import { openSettings } from './settingsWindow'
import { getConfig, setConfig } from './store'
import { getTabWindow, onTabApproach, setTabPanel } from './tabWindow'

/** Lo último que se leyó del PC y cuándo. */
let pc: PcState | null = null
let pcAt = 0
let reading: Promise<PcState | null> | null = null
/** Leído hace menos de esto: vale tal cual (se lee al acercar el ratón, justo antes del clic). */
const FRESH_MS = 5000
/** Al acercar el ratón se vuelve a leer si tiene más de esto. */
const PREFETCH_MS = 4000

function readPc(): Promise<PcState | null> {
  reading ??= getPcState()
    .then((state) => {
      if (state) {
        pc = state
        pcAt = Date.now()
      }
      return pc
    })
    .finally(() => {
      reading = null
    })
  return reading
}

async function panelState(fresh = true): Promise<PanelState> {
  const [state, volume] = await Promise.all([fresh && Date.now() - pcAt > FRESH_MS ? readPc() : Promise.resolve(pc), getVolume()])
  const { sounds, doNotDisturb } = getConfig()
  return {
    volume,
    brightness: state?.brightness ?? null,
    bluetooth: state?.bluetooth ?? null,
    wifi: state?.wifi ?? null,
    output: state?.output ?? null,
    sounds,
    doNotDisturb
  }
}

const isBool = (v: unknown): v is boolean => typeof v === 'boolean'

/** Valida lo que llega de la página: solo acciones conocidas con datos del tipo correcto. */
export function validPanelAction(raw: unknown): PanelAction | null {
  if (!raw || typeof raw !== 'object') return null
  const a = raw as Record<string, unknown>
  switch (a.kind) {
    case 'brightness':
      return typeof a.level === 'number' && Number.isFinite(a.level) ? { kind: 'brightness', level: Math.round(Math.min(Math.max(a.level, 0), 100)) } : null
    case 'bluetooth':
    case 'wifi':
    case 'sounds':
    case 'dnd':
      return isBool(a.on) ? { kind: a.kind, on: a.on } : null
    case 'output':
      return typeof a.id === 'string' && a.id.length < 100 ? { kind: 'output', id: a.id } : null
    case 'app-volume':
      return typeof a.key === 'string' && APP_KEY.test(a.key) && typeof a.level === 'number' && Number.isFinite(a.level)
        ? { kind: 'app-volume', key: a.key, level: Math.round(Math.min(Math.max(a.level, 0), 100)) }
        : null
    case 'app-mute':
      return typeof a.key === 'string' && APP_KEY.test(a.key) && isBool(a.on) ? { kind: 'app-mute', key: a.key, on: a.on } : null
    case 'clip-copy':
      return typeof a.id === 'string' && a.id.length < 64 ? { kind: 'clip-copy', id: a.id } : null
    case 'clip-clear':
    case 'drawer-clear':
      return { kind: a.kind }
    case 'drawer-open':
    case 'drawer-remove':
      return typeof a.id === 'string' && a.id.length < 64 ? { kind: a.kind, id: a.id } : null
    case 'search':
    case 'screenshot':
    case 'lock':
    case 'settings':
    case 'bt-settings':
    case 'sound-settings':
      return { kind: a.kind }
    default:
      return null
  }
}

/** Cierra la isla grande y espera a que se encoja (para que no salga en una captura). */
function closePanel(): Promise<void> {
  getTabWindow()?.webContents.send(IPC.tabPanelClose)
  return new Promise((resolve) => setTimeout(resolve, 350))
}

async function runAction(action: PanelAction): Promise<PanelState | null> {
  switch (action.kind) {
    case 'brightness': {
      const ok = await changePc({ kind: 'brightness', level: action.level })
      if (ok && pc) pc = { ...pc, brightness: action.level }
      return ok ? panelState(false) : null
    }
    case 'bluetooth':
    case 'wifi': {
      const ok = await changePc({ kind: 'radio', radio: action.kind === 'bluetooth' ? 'bt' : 'wifi', on: action.on })
      if (!ok) return null
      pcAt = 0
      // El Wi‑Fi tarda unos segundos en conectarse a la red: se vuelve a mirar luego.
      return panelState()
    }
    case 'output': {
      const ok = await changePc({ kind: 'output', id: action.id })
      if (!ok) return null
      pcAt = 0
      return panelState()
    }
    case 'app-volume':
    case 'app-mute':
      return (await changePc(action.kind === 'app-volume' ? { kind: 'app-volume', key: action.key, level: action.level } : { kind: 'app-mute', key: action.key, on: action.on }))
        ? panelState(false)
        : null
    case 'clip-copy':
      // Se cierra la isla para poder pegarlo ya donde estabas.
      if (!copyClip(action.id)) return null
      await closePanel()
      return null
    case 'clip-clear':
      clearClips()
      return panelState(false)
    case 'drawer-open':
      if (!(await openFromDrawer(action.id))) return null
      await closePanel()
      return null
    case 'drawer-remove':
      removeFromDrawer(action.id)
      return panelState(false)
    case 'drawer-clear':
      clearDrawer()
      clearClips()
      return panelState(false)
    case 'sounds':
      setConfig({ sounds: action.on })
      return panelState(false)
    case 'dnd':
      setConfig({ doNotDisturb: action.on })
      return panelState(false)
    case 'search':
      await closePanel()
      openBar()
      return null
    case 'screenshot':
      await closePanel()
      void shell.openExternal('ms-screenclip:')
      return null
    case 'lock':
      await closePanel()
      void lockPc()
      return null
    case 'settings':
      await closePanel()
      openSettings()
      return null
    case 'bt-settings':
      await closePanel()
      void shell.openExternal('ms-settings:bluetooth')
      return null
    case 'sound-settings':
      await closePanel()
      void shell.openExternal('ms-settings:sound')
      return null
  }
}

export function registerPanel(): void {
  const tab = () => getTabWindow()?.webContents
  ipcMain.on(IPC.tabPanelOpen, (event, payload: unknown) => {
    if (!isFrom(event, tab())) return
    const p = (payload ?? {}) as Record<string, unknown>
    setTabPanel(p.open === true, Number(p.width), Number(p.height))
  })
  ipcMain.handle(IPC.tabPanelState, (event) => (isFrom(event, tab()) ? panelState() : null))
  ipcMain.handle(IPC.tabPanelOutputs, (event) => (isFrom(event, tab()) ? listOutputs() : []))
  ipcMain.handle(IPC.tabPanelBtDevices, (event) => (isFrom(event, tab()) ? listBtDevices() : []))
  ipcMain.handle(IPC.tabPanelMixer, (event) => (isFrom(event, tab()) ? mixerApps() : []))
  ipcMain.handle(IPC.tabPanelPeaks, async (event) => {
    if (!isFrom(event, tab())) return {}
    return Object.fromEntries(await mixerPeaks())
  })
  ipcMain.handle(IPC.tabPanelClips, (event) => (isFrom(event, tab()) ? { enabled: getConfig().clipboardEnabled, clips: listClips() } : { enabled: false, clips: [] }))
  startClipHistory()
  ipcMain.handle(IPC.tabPanelDrawer, (event) => (isFrom(event, tab()) ? listDrawer() : []))
  // Se resuelve al soltar el archivo (Windows arrastra en un bucle propio).
  ipcMain.handle(IPC.tabDrawerDrag, (event, id: unknown) => (isFrom(event, tab()) && typeof id === 'string' && id.length < 64 ? dragFromDrawer(id, event.sender) : false))
  ipcMain.handle(IPC.tabPanelAction, (event, raw: unknown) => {
    if (!isFrom(event, tab())) return null
    const action = validPanelAction(raw)
    return action ? runAction(action) : null
  })
  // Al acercar el ratón a la isla se lee el PC, para que al abrirla ya esté.
  onTabApproach(() => {
    if (Date.now() - pcAt > PREFETCH_MS) void readPc()
  })
}

/** Iconos de los programas del mezclador (ruta del .exe -> data URL), para no sacarlos cada vez. */
const icons = new Map<string, string>()
const iconsPending = new Set<string>()

/** Apps del mezclador con su icono, si ya se tiene (los que faltan se sacan aparte). */
async function mixerApps(): Promise<PanelMixerApp[]> {
  const apps = await listMixer()
  const missing = [...new Set(apps.map((a) => a.path).filter((p): p is string => !!p && !icons.has(p) && !iconsPending.has(p)))]
  if (missing.length) {
    for (const p of missing) iconsPending.add(p)
    void extractIcons(missing).then((found) => {
      for (const p of missing) {
        iconsPending.delete(p)
        // Sin icono también se apunta (cadena vacía) para no reintentarlo cada vez.
        icons.set(p, found.get(p) ?? '')
      }
    })
  }
  return apps.map(({ path, ...app }) => {
    const icon = path ? icons.get(path) : undefined
    return icon ? { ...app, icon } : app
  })
}

export function stopPanel(): void {
  stopPcControls()
}
