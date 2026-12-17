/**
 * Isla grande: al hacer clic en la isla se despliega con la música, el volumen,
 * el brillo, Bluetooth, Wi‑Fi, los sonidos de la mascota y No molestar.
 *
 * Aquí se contestan sus preguntas y se hacen sus cambios. Lo del PC va por
 * services/pcControls.ts; se pide al acercar el ratón para que al abrirla ya
 * esté todo listo.
 */
import { ipcMain, shell } from 'electron'
import { IPC, type PanelAction, type PanelState } from '../shared/ipc'
import { openBar } from './barWindow'
import { isFrom } from './security'
import { changePc, getPcState, listBtDevices, listOutputs, stopPcControls, type PcState } from './services/pcControls'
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

export function stopPanel(): void {
  stopPcControls()
}
