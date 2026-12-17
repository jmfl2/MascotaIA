/**
 * Isla grande: al hacer clic en la isla se despliega (con un muelle) con lo que
 * suena, el volumen, el brillo, Bluetooth, Wi‑Fi, los sonidos de la mascota,
 * No molestar y unos accesos rápidos. Dentro hay páginas (dispositivos
 * Bluetooth, salida de sonido) que entran de lado.
 *
 * Se cierra con un clic fuera (la ventana pierde el foco), con Esc o al usar
 * un acceso. Los cambios se ven al momento y luego se confirman con lo que
 * dice el PC; si algo falla, el botón vuelve como estaba y tiembla.
 */
import { t } from '../../shared/i18n'
import type { BatteryReport, MediaAction, PanelAction, PanelBtDevice, PanelClip, PanelDrawerFile, PanelMixerApp, PanelOutput, PanelState, TabMediaView, TabVolumeView } from '../../shared/ipc'

export interface PanelDeps {
  pill: HTMLElement
  /** Nombre de la mascota, atajo de la barra y batería (los lleva tab/main.ts). */
  robotName(): string
  shortcut(): string
  battery(): BatteryReport | null
  media(): TabMediaView
  /** Los botones de la música hacen lo mismo que los de la isla pequeña. */
  mediaButton(action: MediaAction): void
  mediaSeek(fraction: number): void
  /** Al abrirse: quitar la barra de volumen pequeña si estaba. */
  beforeOpen(): void
}

const api = window.mascota.tab
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const root = document.documentElement

const PANEL_WIDTH = 440
/** Margen de arriba y de abajo del contenido (tab.css, .panel). */
const PAD_Y = 14 + 18
/** Cada cuánto se mandan los deslizadores mientras se arrastran. */
const SEND_MS = { volume: 40, brightness: 120 }

const panelEl = $('panel')
const pages = Array.from(panelEl.querySelectorAll<HTMLElement>('.p-page'))
const ORDER = ['main', 'bt', 'mix', 'out', 'clip']

let deps: PanelDeps
let open = false
let page = 'main'
let state: PanelState | null = null
let closeTimer: number | undefined
let clockTimer: number | undefined

export function isPanelOpen(): boolean {
  return open
}

// --- Tamaño --------------------------------------------------------------------------------

function activePage(): HTMLElement {
  return pages.find((p) => p.dataset.page === page) ?? pages[0]
}

/** Numera las filas que se ven (para que entren una tras otra). */
function numberRows(): void {
  for (const p of pages) {
    let i = 0
    for (const row of p.querySelectorAll<HTMLElement>(':scope > .prow')) {
      if (!row.hidden) row.style.setProperty('--i', String(i++))
    }
  }
}

/** Ajusta la isla al alto de la página que se ve y se lo dice al proceso principal. */
function fit(): void {
  if (!open) return
  const height = Math.ceil(activePage().offsetHeight + PAD_Y)
  root.style.setProperty('--panel-w', `${PANEL_WIDTH}px`)
  root.style.setProperty('--panel-h', `${height}px`)
  api.panelOpen(true, PANEL_WIDTH, height)
}

// --- Abrir y cerrar ------------------------------------------------------------------------

export function openPanel(): void {
  if (open) return
  window.clearTimeout(closeTimer)
  deps.beforeOpen()
  open = true
  goTo('main', true)
  render()
  panelEl.hidden = false
  numberRows()
  deps.pill.classList.remove('is-closing')
  deps.pill.classList.add('has-panel')
  fit()
  requestAnimationFrame(() => requestAnimationFrame(() => panelEl.classList.add('is-shown')))
  tickClock()
  clockTimer = window.setInterval(tickClock, 10_000)
  void api.panelDrawer().then(paintBadge)
  void api.panelState().then((s) => {
    if (s && open) applyState(s)
  })
}

export function closePanel(): void {
  if (!open) return
  open = false
  window.clearInterval(clockTimer)
  stopMixer()
  panelEl.classList.remove('is-shown')
  api.panelOpen(false)
  // Primero se van las filas y luego la isla se encoge con el muelle.
  deps.pill.classList.add('is-closing')
  closeTimer = window.setTimeout(() => {
    deps.pill.classList.remove('has-panel')
    closeTimer = window.setTimeout(() => {
      deps.pill.classList.remove('is-closing')
      panelEl.hidden = true
    }, 440)
  }, 90)
}

api.onPanelClose(closePanel)
window.addEventListener('keydown', (e) => {
  if (!open || e.key !== 'Escape') return
  if (page !== 'main') goTo('main')
  else closePanel()
})
// Nada de dentro abre la barra de comandos.
panelEl.addEventListener('click', (e) => e.stopPropagation())

// --- Páginas -------------------------------------------------------------------------------

function goTo(name: string, instant = false): void {
  if (name === page && !instant) return
  const to = ORDER.indexOf(name)
  for (const p of pages) {
    const at = ORDER.indexOf(p.dataset.page ?? '')
    p.classList.toggle('is-active', at === to)
    p.classList.toggle('is-left', at < to)
    p.classList.toggle('is-right', at > to)
    if (instant) {
      p.style.transition = 'none'
      void p.offsetWidth
      p.style.transition = ''
    }
  }
  // "Atrás" en la salida de sonido vuelve a donde se vino (principal o mezclador).
  if (name === 'out') panelEl.querySelector<HTMLElement>('[data-page=out] .p-back')!.dataset.go = page === 'mix' ? 'mix' : 'main'
  if (page === 'mix' && name !== 'out') stopMixer()
  page = name
  if (name === 'mix') startMixer()
  if (name === 'clip') void loadDrawer()
  if (name === 'bt') void loadBtDevices()
  if (name === 'out') void loadOutputs()
  numberRows()
  requestAnimationFrame(fit)
}

for (const el of panelEl.querySelectorAll<HTMLElement>('[data-go]')) {
  el.addEventListener('click', (e) => {
    e.stopPropagation()
    goTo(el.dataset.go!)
  })
}

// --- Pintar el estado ----------------------------------------------------------------------

/** "Altavoces (Realtek(R) Audio)" -> "Altavoces". */
export function shortDeviceName(name: string): string {
  const short = name.replace(/\s*\(.*\)\s*$/, '').trim()
  return short || name
}

function setSlider(track: HTMLElement, level: number, label?: string): void {
  track.style.setProperty('--v', String(level / 100))
  track.querySelector('.p-pct')!.textContent = label ?? `${level} %`
  track.setAttribute('aria-valuenow', String(level))
}

function setTile(tile: HTMLElement, on: boolean, sub: string): void {
  tile.classList.toggle('is-on', on)
  tile.querySelector('small')!.textContent = sub
  tile.setAttribute('aria-pressed', String(on))
}

let volume: TabVolumeView = { level: 0, muted: false }
let volDragging = false
let briDragging = false

function paintVolume(): void {
  panelEl.classList.toggle('is-muted', volume.muted)
  panelEl.classList.toggle('vol-low', volume.level < 50)
  setSlider(volTrack, volume.level, volume.muted ? t('Silencio', 'Muted') : undefined)
  setSlider(masterTrack, volume.level, volume.muted ? t('Silencio', 'Muted') : undefined)
}

/** Lo que dice el PC (al abrir o tras un cambio). */
function applyState(s: PanelState): void {
  state = s
  render()
}

function render(): void {
  $('p-name').textContent = deps.robotName()
  $('p-kbd').textContent = deps.shortcut()
  paintBattery()
  paintMedia()

  const s = state
  if (s?.volume && !volDragging) volume = s.volume
  paintVolume()
  for (const chip of [$('p-out-chip'), $('p-mix-out')]) {
    chip.hidden = !s?.output
    if (s?.output) {
      chip.textContent = `${shortDeviceName(s.output)} ›`
      chip.title = s.output
    }
  }

  const briRow = $('p-bri-row')
  briRow.hidden = s?.brightness == null
  if (s?.brightness != null && !briDragging) setSlider(briTrack, s.brightness)

  const bt = $('t-bt')
  bt.hidden = !s?.bluetooth
  if (s?.bluetooth) {
    setTile(bt, s.bluetooth.on, s.bluetooth.on ? (s.bluetooth.device ?? t('Encendido', 'On')) : t('Apagado', 'Off'))
    $('p-bt-switch').classList.toggle('is-on', s.bluetooth.on)
  }
  const wifi = $('t-wifi')
  wifi.hidden = !s?.wifi
  if (s?.wifi) setTile(wifi, s.wifi.on, s.wifi.on ? (s.wifi.network ?? t('Sin conectar', 'Not connected')) : t('Apagado', 'Off'))

  const sounds = s?.sounds ?? true
  setTile($('t-sounds'), sounds, sounds ? t('De la mascota', 'Mascot sounds') : t('Silenciados', 'Muted'))
  const dnd = s?.doNotDisturb ?? false
  setTile($('t-dnd'), dnd, dnd ? t('Activado', 'On') : t('Apagado', 'Off'))

  if (open) {
    numberRows()
    fit()
  }
}

function tickClock(): void {
  const now = new Date()
  $('p-clock').textContent = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

function paintBattery(): void {
  const b = deps.battery()
  const el = $('p-batt')
  // Un PC sin batería dice "cargando al 100 %": entonces no se enseña.
  el.hidden = !b || (b.charging && b.level >= 1)
  if (!b) return
  el.style.setProperty('--level', String(b.level))
  el.classList.toggle('is-charging', b.charging)
  el.classList.toggle('is-low', !b.charging && b.level <= 0.2)
  $('p-batt-pct').textContent = `${Math.round(b.level * 100)} %`
}

// --- Música --------------------------------------------------------------------------------

function paintMedia(): void {
  const m = deps.media()
  const card = $('p-music')
  const wasHidden = card.hidden
  card.hidden = !m
  if (!m) {
    if (!wasHidden && open) render()
    return
  }
  $('p-track-title').textContent = m.title
  $('p-track-artist').textContent = [m.artist, m.app].filter(Boolean).join(' · ')
  const art = $<HTMLImageElement>('p-art')
  if (m.art) {
    if (art.getAttribute('src') !== m.art) art.src = m.art
  } else art.removeAttribute('src')
  $('p-progress').hidden = !m.timeline
  if (wasHidden && open) {
    numberRows()
    fit()
  }
}

/** Lo llama tab/main.ts cuando cambia la canción. */
export function panelMediaChanged(): void {
  if (open) paintMedia()
}

/** Lo llama tab/main.ts en cada fotograma con la posición de la canción. */
export function panelProgress(fraction: number, now: string, total: string): void {
  if (!open) return
  $('p-bar-fill').style.transform = `scaleX(${fraction.toFixed(4)})`
  $('p-time-now').textContent = now
  $('p-time-total').textContent = total
}

for (const button of panelEl.querySelectorAll<HTMLButtonElement>('.p-ctl')) {
  button.addEventListener('click', () => deps.mediaButton(button.dataset.action as MediaAction))
}
$('p-bar').addEventListener('click', (e) => {
  const rect = $('p-bar').getBoundingClientRect()
  deps.mediaSeek(Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)))
})

// --- Deslizadores --------------------------------------------------------------------------

const volTrack = $('p-vol')
const masterTrack = $('p-mix-master')
const briTrack = $('p-bri')

/** Manda como mucho cada `ms` (y siempre el último valor). */
function throttled(ms: number, send: (v: number) => void): (v: number) => void {
  let timer: number | undefined
  let last = -1
  let pending = -1
  return (v) => {
    pending = v
    if (timer !== undefined) return
    timer = window.setTimeout(function flush() {
      timer = undefined
      if (pending !== last) {
        last = pending
        send(pending)
      }
    }, ms)
  }
}

const sendVolume = throttled(SEND_MS.volume, (v) => api.volumeSet(v))
const sendBrightness = throttled(SEND_MS.brightness, (v) => void api.panelAction({ kind: 'brightness', level: v }))

function dragSlider(track: HTMLElement, onLevel: (level: number) => void, onDragging: (on: boolean) => void): void {
  const levelAt = (x: number) => {
    const r = track.getBoundingClientRect()
    return Math.round(Math.min(1, Math.max(0, (x - r.left) / r.width)) * 100)
  }
  track.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return
    track.setPointerCapture(e.pointerId)
    track.classList.add('is-dragging')
    onDragging(true)
    onLevel(levelAt(e.clientX))
  })
  track.addEventListener('pointermove', (e) => {
    if (track.hasPointerCapture(e.pointerId)) onLevel(levelAt(e.clientX))
  })
  const end = () => {
    track.classList.remove('is-dragging')
    onDragging(false)
  }
  track.addEventListener('pointerup', end)
  track.addEventListener('lostpointercapture', end)
  track.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault()
      const now = Number(track.getAttribute('aria-valuenow')) || 0
      onLevel(Math.min(100, Math.max(0, now + (e.deltaY < 0 ? 2 : -2))))
    },
    { passive: false }
  )
}

dragSlider(
  volTrack,
  (level) => {
    volume = { level, muted: false }
    paintVolume()
    sendVolume(level)
  },
  (on) => (volDragging = on)
)
// La barra "Todo el PC" del mezclador es el mismo volumen.
dragSlider(
  masterTrack,
  (level) => {
    volume = { level, muted: false }
    paintVolume()
    sendVolume(level)
  },
  (on) => (volDragging = on)
)
dragSlider(
  briTrack,
  (level) => {
    setSlider(briTrack, level)
    if (state) state = { ...state, brightness: level }
    sendBrightness(level)
  },
  (on) => (briDragging = on)
)

$('p-mute').addEventListener('click', () => {
  volume = { ...volume, muted: !volume.muted }
  paintVolume()
  api.volumeMute()
})

/** El volumen cambió por fuera (teclas del teclado, la barra): se refleja aquí. */
export function panelVolume(view: TabVolumeView): void {
  if (volDragging) return
  volume = view
  if (state) state = { ...state, volume: view }
  paintVolume()
}

// --- Botones grandes -----------------------------------------------------------------------

/**
 * Cambia al momento y luego manda el cambio. Si el PC dice que no, vuelve
 * como estaba y el botón tiembla.
 */
async function toggle(tile: HTMLElement, action: PanelAction, optimistic: (s: PanelState) => PanelState): Promise<void> {
  if (!state) return
  const before = state
  applyState(optimistic(state))
  tile.classList.add('is-busy')
  const after = await api.panelAction(action)
  tile.classList.remove('is-busy')
  if (after) {
    applyState(after)
    return
  }
  applyState(before)
  tile.classList.remove('is-error')
  void tile.offsetWidth
  tile.classList.add('is-error')
}

function toggleBluetooth(): void {
  const on = !state?.bluetooth?.on
  void toggle($('t-bt'), { kind: 'bluetooth', on }, (s) => ({ ...s, bluetooth: { on, device: null } })).then(() => {
    if (page === 'bt') void loadBtDevices()
  })
}

$('t-bt').addEventListener('click', toggleBluetooth)
$('p-bt-switch').addEventListener('click', toggleBluetooth)
$('t-wifi').addEventListener('click', () => {
  const on = !state?.wifi?.on
  void toggle($('t-wifi'), { kind: 'wifi', on }, (s) => ({ ...s, wifi: { on, network: null } })).then(() => {
    // La red tarda unos segundos en conectarse: se vuelve a mirar.
    if (on) window.setTimeout(() => void api.panelState().then((s) => s && open && applyState(s)), 4000)
  })
})
$('t-sounds').addEventListener('click', () => {
  const on = !(state?.sounds ?? true)
  void toggle($('t-sounds'), { kind: 'sounds', on }, (s) => ({ ...s, sounds: on }))
})
$('t-dnd').addEventListener('click', () => {
  const on = !(state?.doNotDisturb ?? false)
  void toggle($('t-dnd'), { kind: 'dnd', on }, (s) => ({ ...s, doNotDisturb: on }))
})

// Accesos rápidos: cierran la isla y hacen lo suyo.
for (const button of panelEl.querySelectorAll<HTMLElement>('[data-act]')) {
  button.addEventListener('click', () => {
    void api.panelAction({ kind: button.dataset.act as 'search' })
  })
}

// --- Listas ----------------------------------------------------------------------------------

const ICONS = {
  headphones: '<path d="M3 14v-2a9 9 0 0 1 18 0v2"/><rect x="3" y="14" width="4" height="7" rx="1.5"/><rect x="17" y="14" width="4" height="7" rx="1.5"/>',
  speaker: '<rect x="5" y="3" width="14" height="18" rx="2"/><circle cx="12" cy="14" r="3.5"/><path d="M12 7h.01"/>',
  screen: '<rect x="2" y="4" width="20" height="13" rx="2"/><path d="M8 21h8M12 17v4"/>',
  keyboard: '<rect x="2" y="6" width="20" height="12" rx="2"/><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10"/>',
  mouse: '<rect x="6" y="3" width="12" height="18" rx="6"/><path d="M12 7v3"/>',
  gamepad: '<path d="M6 11h4M8 9v4M15 12h.01M18 10h.01"/><path d="M17.3 5H6.7a4 4 0 0 0-4 3.6l-.6 6.1A3 3 0 0 0 5.1 18c1 0 1.9-.5 2.5-1.3L9 15h6l1.4 1.7c.6.8 1.5 1.3 2.5 1.3a3 3 0 0 0 3-3.3l-.6-6.1A4 4 0 0 0 17.3 5z"/>',
  phone: '<rect x="7" y="2" width="10" height="20" rx="2"/><path d="M11 18h2"/>',
  bluetooth: '<path d="M7 7l10 10-5 5V2l5 5L7 17"/>'
} as const

/** Icono según el nombre del aparato (es solo una pista visual). */
export function deviceIcon(name: string): keyof typeof ICONS {
  const n = name.toLowerCase()
  if (/pods|buds|auric|headphone|headset|cascos|th-|wh-|wf-|jbl|beats/.test(n)) return 'headphones'
  if (/hdmi|monitor|display|nvidia|tv\b|televis/.test(n)) return 'screen'
  if (/altavo|speaker|realtek|sound|audio/.test(n)) return 'speaker'
  if (/keyboard|teclado/.test(n)) return 'keyboard'
  if (/mouse|ratón|raton/.test(n)) return 'mouse'
  if (/controller|mando|gamepad|dualsense|xbox/.test(n)) return 'gamepad'
  if (/phone|móvil|movil|galaxy|pixel/.test(n)) return 'phone'
  return 'bluetooth'
}

function item(name: string, sub: string, active: boolean, iconName: string, onClick: () => void): HTMLButtonElement {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = active ? 'p-item is-active' : 'p-item'
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  // Iconos fijos de este archivo: nada de lo que llega del PC entra como HTML.
  svg.innerHTML = ICONS[deviceIcon(iconName)]
  const label = document.createElement('span')
  label.textContent = name
  const small = document.createElement('small')
  small.textContent = sub
  button.append(svg, label, small)
  button.addEventListener('click', onClick)
  return button
}

function note(text: string): HTMLElement {
  const p = document.createElement('div')
  p.className = 'p-empty'
  p.textContent = text
  return p
}

function fillList(list: HTMLElement, children: HTMLElement[]): void {
  list.replaceChildren(...children)
  if (open) requestAnimationFrame(fit)
}

async function loadBtDevices(): Promise<void> {
  const list = $('p-bt-list')
  if (!list.childElementCount) fillList(list, [note(t('Buscando…', 'Looking…'))])
  const devices: PanelBtDevice[] = state?.bluetooth?.on === false ? [] : await api.panelBtDevices()
  if (page !== 'bt') return
  if (state?.bluetooth?.on === false) {
    fillList(list, [note(t('El Bluetooth está apagado.', 'Bluetooth is off.'))])
    return
  }
  if (!devices.length) {
    fillList(list, [note(t('No hay dispositivos emparejados.', 'No paired devices.'))])
    return
  }
  // Conectar uno se hace en los ajustes de Windows (Windows no deja hacerlo desde fuera).
  fillList(
    list,
    devices.map((d) =>
      item(d.name, d.connected ? t('Conectado', 'Connected') : t('No conectado', 'Not connected'), d.connected, d.name, () =>
        void api.panelAction({ kind: 'bt-settings' })
      )
    )
  )
}

async function loadOutputs(): Promise<void> {
  const list = $('p-out-list')
  if (!list.childElementCount) fillList(list, [note(t('Buscando…', 'Looking…'))])
  const outputs: PanelOutput[] = await api.panelOutputs()
  if (page !== 'out') return
  if (!outputs.length) {
    fillList(list, [note(t('No se encontraron salidas de sonido.', 'No sound outputs found.'))])
    return
  }
  fillList(
    list,
    outputs.map((o) =>
      item(shortDeviceName(o.name), o.active ? t('En uso', 'In use') : (o.name.match(/\((.*)\)\s*$/)?.[1] ?? ''), o.active, o.name, async () => {
        if (o.active) {
          goTo('main')
          return
        }
        // Se marca al momento; si sale bien, se vuelve a la página principal.
        for (const el of list.querySelectorAll('.p-item')) el.classList.remove('is-active')
        const after = await api.panelAction({ kind: 'output', id: o.id })
        if (after) applyState(after)
        void loadOutputs()
        if (after) window.setTimeout(() => goTo('main'), 220)
      })
    )
  )
}

/** Cuándo se pidieron los datos por última vez (al acercar el ratón). */
let prefetchedAt = 0
const PREFETCH_EVERY_MS = 4000

/**
 * Al acercar el ratón se piden los datos del PC: así, al hacer clic, la isla
 * grande se abre ya completa (sin crecer de golpe cuando llegan).
 */
export function prefetchPanel(): void {
  if (open || Date.now() - prefetchedAt < PREFETCH_EVERY_MS) return
  prefetchedAt = Date.now()
  void api.panelState().then((s) => {
    if (s && !open) state = s
  })
}

// --- Mezclador -----------------------------------------------------------------------------
// Con la página abierta: la lista de apps cada 2 s (por si se abre o cierra alguna)
// y lo que suena en cada una unas 7 veces por segundo (las franjas de color).

const mixList = $('p-mix-list')
const MIX_LIST_MS = 2000
const MIX_PEAKS_MS = 140
let mixing = false
let mixListTimer: number | undefined
let mixPeaksTimer: number | undefined
const mixRows = new Map<string, { row: HTMLElement; track: HTMLElement; app: PanelMixerApp; dragging: boolean; send: (v: number) => void }>()

/** Color fijo para la inicial de una app sin icono. */
function appColor(name: string): string {
  let h = 0
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) % 360
  return `hsl(${h} 55% 42%)`
}

function paintApp(entry: { row: HTMLElement; track: HTMLElement; app: PanelMixerApp; dragging: boolean }): void {
  const { row, track, app } = entry
  row.classList.toggle('is-muted', app.muted)
  if (!entry.dragging) setSlider(track, app.volume)
  const ico = row.querySelector<HTMLElement>('.p-appico')!
  if (app.icon && !ico.querySelector('img')) {
    const img = document.createElement('img')
    img.alt = ''
    img.draggable = false
    img.src = app.icon
    ico.replaceChildren(img, Object.assign(document.createElement('span'), { className: 'p-mutex' }))
    ico.classList.add('has-icon')
    ico.style.removeProperty('--c')
  }
}

function mixRow(app: PanelMixerApp): HTMLElement {
  const name = app.name ?? t('Sonidos del sistema', 'System sounds')
  const row = document.createElement('div')
  row.className = 'p-mixrow'
  const ico = document.createElement('button')
  ico.type = 'button'
  ico.className = app.key === 'sys' ? 'p-appico is-sys' : 'p-appico'
  ico.title = t('Silenciar o quitar el silencio', 'Mute or unmute')
  if (app.key === 'sys') {
    // Icono fijo de este archivo (nada de lo que llega del PC entra como HTML).
    ico.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 17h5l-1.4-1.4A2 2 0 0 1 18 14.2V11a6 6 0 0 0-4-5.7V5a2 2 0 1 0-4 0v.3A6 6 0 0 0 6 11v3.2a2 2 0 0 1-.6 1.4L4 17h5m6 0v1a3 3 0 1 1-6 0v-1m6 0H9"/></svg>'
  } else {
    ico.textContent = (name.trim()[0] ?? '?').toUpperCase()
    ico.style.setProperty('--c', appColor(name))
  }
  ico.append(Object.assign(document.createElement('span'), { className: 'p-mutex' }))
  const col = document.createElement('div')
  col.className = 'p-mixcol'
  const title = document.createElement('b')
  title.append(Object.assign(document.createElement('span'), { textContent: name }), Object.assign(document.createElement('small'), { className: 'p-live', textContent: t('sonando', 'playing') }))
  const track = document.createElement('div')
  track.className = 'p-track p-thin'
  track.setAttribute('role', 'slider')
  track.setAttribute('aria-label', t(`Volumen de ${name}`, `${name} volume`))
  track.append(...['p-meter', 'p-fill', 'p-pct'].map((c) => Object.assign(document.createElement('span'), { className: c })))
  col.append(title, track)
  row.append(ico, col)

  const entry = { row, track, app, dragging: false, send: throttled(60, (v: number) => void api.panelAction({ kind: 'app-volume', key: entry.app.key, level: v })) }
  dragSlider(
    track,
    (level) => {
      entry.app = { ...entry.app, volume: level, muted: false }
      paintApp(entry)
      entry.send(level)
    },
    (on) => (entry.dragging = on)
  )
  ico.addEventListener('click', async () => {
    const muted = !entry.app.muted
    entry.app = { ...entry.app, muted }
    paintApp(entry)
    if (!(await api.panelAction({ kind: 'app-mute', key: entry.app.key, on: muted }))) {
      entry.app = { ...entry.app, muted: !muted }
      paintApp(entry)
    }
  })
  mixRows.set(app.key, entry)
  paintApp(entry)
  return row
}

async function loadMixer(): Promise<void> {
  const apps = await api.panelMixer()
  if (!mixing) return
  const keys = new Set(apps.map((a) => a.key))
  for (const [key, entry] of mixRows) {
    if (!keys.has(key)) {
      entry.row.remove()
      mixRows.delete(key)
    }
  }
  if (!apps.length) {
    if (!mixList.querySelector('.p-empty')) mixList.replaceChildren(note(t('Ahora no hay apps con sonido.', 'No apps with sound right now.')))
  } else {
    mixList.querySelector('.p-empty')?.remove()
    // En el orden que llega (las que suenan, primero), sin rehacer las que ya estaban.
    apps.forEach((app, i) => {
      let entry = mixRows.get(app.key)
      if (!entry) mixRow(app)
      entry = mixRows.get(app.key)!
      if (!entry.dragging) entry.app = { ...app, icon: app.icon ?? entry.app.icon }
      paintApp(entry)
      if (mixList.children[i] !== entry.row) mixList.insertBefore(entry.row, mixList.children[i] ?? null)
    })
  }
  numberRows()
  requestAnimationFrame(fit)
}

async function tickPeaks(): Promise<void> {
  const peaks = await api.panelPeaks()
  if (!mixing) return
  for (const entry of mixRows.values()) {
    const peak = Math.max(0, ...entry.app.key.split(',').map((k) => peaks[k] ?? 0))
    // La raíz hace que lo flojo también se vea moverse.
    entry.track.style.setProperty('--m', Math.sqrt(peak / 100).toFixed(2))
    entry.row.classList.toggle('is-live', peak > 1)
  }
  mixPeaksTimer = window.setTimeout(() => void tickPeaks(), MIX_PEAKS_MS)
}

function startMixer(): void {
  if (mixing) return
  mixing = true
  if (!mixRows.size) mixList.replaceChildren(note(t('Buscando…', 'Looking…')))
  const loop = async () => {
    await loadMixer()
    if (mixing) mixListTimer = window.setTimeout(() => void loop(), MIX_LIST_MS)
  }
  void loop()
  void tickPeaks()
}

function stopMixer(): void {
  mixing = false
  window.clearTimeout(mixListTimer)
  window.clearTimeout(mixPeaksTimer)
  for (const entry of mixRows.values()) entry.track.style.setProperty('--m', '0')
}

// --- Portapapeles --------------------------------------------------------------------------

/** "ahora", "hace 5 min", "hace 2 h". */
export function ago(at: number, now = Date.now()): string {
  const min = Math.floor((now - at) / 60_000)
  if (min < 1) return t('ahora', 'now')
  if (min < 60) return t(`hace ${min} min`, `${min} min ago`)
  const h = Math.floor(min / 60)
  return t(`hace ${h} h`, `${h} h ago`)
}

// --- Cajón: archivos soltados en la isla y textos copiados ---------------------------------

/** Arrastrando un archivo del cajón hacia fuera (para no tomarlo por uno que llega). */
let draggingOut = false
export function isDraggingOut(): boolean {
  return draggingOut
}

function paintBadge(files: PanelDrawerFile[]): void {
  const badge = $('p-drawer-badge')
  badge.textContent = String(files.length)
  badge.hidden = !files.length
}

/** Se acaba de soltar algo: con la isla grande abierta se enseña el cajón con lo nuevo arriba. */
export function drawerDropped(): void {
  if (!open) return
  if (page === 'clip') void loadDrawer(true)
  else {
    goTo('clip')
    newOnTop = true
  }
}
let newOnTop = false

async function loadDrawer(fresh = newOnTop): Promise<void> {
  newOnTop = false
  const [files, { enabled, clips }] = await Promise.all([api.panelDrawer(), api.panelClips()])
  if (page !== 'clip') return
  paintBadge(files)
  $('p-clip-clear').hidden = !files.length && !clips.length
  const box = $('p-drawer-files')
  if (!files.length) fillList(box, [note(t('Arrastra cualquier archivo hasta la isla para tenerlo aquí a mano.', 'Drag any file onto the island to keep it handy here.'))])
  else fillList(box, files.map((f, i) => fileItem(f, fresh && i === 0)))
  const list = $('p-clip-list')
  if (!enabled) fillList(list, [note(t('Activa el portapapeles inteligente en Ajustes para ver aquí lo que copias.', 'Turn on the smart clipboard in Settings to see what you copy here.'))])
  else if (!clips.length) fillList(list, [note(t('Todavía no has copiado nada.', "You haven't copied anything yet."))])
  else fillList(list, clips.map(clipItem))
}

function shake(el: HTMLElement): void {
  el.classList.remove('is-error')
  void el.offsetWidth
  el.classList.add('is-error')
}

const EXT_COLORS: Record<string, string> = {
  pdf: '#e5484d', doc: '#2b6cd4', docx: '#2b6cd4', xls: '#1f8a4c', xlsx: '#1f8a4c', csv: '#1f8a4c', ppt: '#e8743c', pptx: '#e8743c',
  zip: '#a3792c', rar: '#a3792c', '7z': '#a3792c', mp3: '#c2489b', wav: '#c2489b', mp4: '#7c4dff', mov: '#7c4dff', png: '#2f9e6e', jpg: '#2f9e6e', jpeg: '#2f9e6e'
}

function fileItem(file: PanelDrawerFile, fresh: boolean): HTMLButtonElement {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'p-file' + (fresh ? ' is-new' : '') + (file.missing ? ' is-missing' : '')
  button.title = file.missing
    ? t(`${file.name}: ya no está donde estaba`, `${file.name}: it's no longer where it was`)
    : t(`${file.name}: tócalo para abrirlo o arrástralo a otro sitio`, `${file.name}: click to open it or drag it somewhere`)
  const ico = document.createElement('span')
  ico.className = 'p-fico'
  const ext = /\.([a-z0-9]{1,5})$/i.exec(file.name)?.[1].toLowerCase() ?? ''
  if (file.icon) {
    ico.classList.add(/^data:image\/(png|jpeg)/.test(file.icon) && ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'heic'].includes(ext) ? 'is-thumb' : 'is-icon')
    ico.style.backgroundImage = `url("${file.icon}")`
  } else if (file.folder) {
    ico.classList.add('is-folder')
    ico.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7.5A1.5 1.5 0 0 1 4.5 6h4.2l2 2h8.8A1.5 1.5 0 0 1 21 9.5v8a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z" /></svg>'
  } else {
    ico.style.setProperty('--c', EXT_COLORS[ext] ?? '#3a3d46')
    ico.textContent = (ext || '?').toUpperCase().slice(0, 4)
  }
  const name = document.createElement('small')
  name.textContent = file.name
  const x = document.createElement('span')
  x.className = 'p-fx'
  x.textContent = '×'
  x.title = t('Quitar del cajón (el archivo no se borra)', 'Remove from the drawer (the file is not deleted)')
  x.addEventListener('click', async (e) => {
    e.stopPropagation()
    await api.panelAction({ kind: 'drawer-remove', id: file.id })
    void loadDrawer()
  })
  button.append(ico, name, x)
  if (file.missing) return button
  button.draggable = true
  button.addEventListener('dragstart', (e) => {
    // Lo arrastra Windows (como desde el Explorador), no la página.
    e.preventDefault()
    draggingOut = true
    void api.drawerDrag(file.id).finally(() => {
      draggingOut = false
    })
  })
  button.addEventListener('click', () => {
    void api.panelAction({ kind: 'drawer-open', id: file.id }).then((r) => {
      if (r === null && open) shake(button)
    })
  })
  return button
}

function clipItem(clip: PanelClip): HTMLButtonElement {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'p-item p-clip'
  button.title = t('Copiar otra vez', 'Copy again')
  const text = document.createElement('span')
  text.textContent = clip.text.replace(/\s+/g, ' ').trim().slice(0, 300)
  const when = document.createElement('small')
  when.textContent = ago(clip.at)
  button.append(text, when)
  button.addEventListener('click', () => {
    button.classList.add('is-copied')
    when.textContent = t('Copiado', 'Copied')
    void api.panelAction({ kind: 'clip-copy', id: clip.id })
  })
  return button
}

$('p-clip-clear').addEventListener('click', async () => {
  await api.panelAction({ kind: 'drawer-clear' })
  void loadDrawer()
})

export function initPanel(d: PanelDeps): void {
  deps = d
}
