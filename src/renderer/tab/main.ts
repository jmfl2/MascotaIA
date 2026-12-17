import { t } from '../../shared/i18n'
import type { BatteryReport, BubbleView, MediaAction, TabMediaView, TabStatusView, TabVolumeView } from '../../shared/ipc'
import { localizeDocument } from '../shared/i18nDom'
import { closePanel, drawerDropped, initPanel, isDraggingOut, isPanelOpen, openPanel, panelMediaChanged, panelProgress, panelVolume, prefetchPanel } from './panel'
import './tab.css'

localizeDocument()

const POMODORO_COLORS = { focus: '#ff6b5a', break: '#34c759' }

const api = window.mascota.tab
const pill = document.getElementById('pill')!
const nameEl = document.getElementById('name')!
const shortcutEl = document.getElementById('shortcut')!
const art = document.getElementById('art') as HTMLImageElement
const trackTitle = document.getElementById('track-title')!
const trackArtist = document.getElementById('track-artist')!
const root = document.documentElement
let robotName = 'Mascota'
let media: TabMediaView = null
let lastTrack = ''

/** Cuánto se ha acercado el ratón (0-1): con la isla abierta, la barra de la canción va a 60 fps. */
let nearNow = 0
api.onNear((near) => {
  nearNow = Math.min(1, Math.max(0, near))
  root.style.setProperty('--near', String(nearNow))
  updateLively()
  // Ratón acercándose: que la isla grande tenga ya sus datos al hacer clic.
  if (nearNow >= 0.3) prefetchPanel()
  // Al abrirse, que la barra pase a ir fluida al momento.
  if (nearNow > OPEN_NEAR) kickProgress()
})

function updateLabel(): void {
  pill.setAttribute(
    'aria-label',
    media ? `${media.title}${media.artist ? ` · ${media.artist}` : ''}` : t(`Abrir ${robotName}`, `Open ${robotName}`)
  )
}

api.onInfo(({ name, shortcut, emoji }) => {
  robotName = name
  nameEl.textContent = emoji ? `${emoji} ${name}` : name
  shortcutEl.textContent = shortcut
  updateLabel()
})

api.onPomodoro((view) => {
  pill.classList.toggle('has-pomo', !!view)
  if (!view) return
  root.style.setProperty('--pomo', String(Math.min(1, Math.max(0, view.progress))))
  root.style.setProperty('--pomo-color', POMODORO_COLORS[view.phase])
})

function setPlaying(playing: boolean): void {
  // Al empezar a sonar (o reanudar), las barritas bailan un rato.
  if (playing && !pill.classList.contains('is-playing')) liven()
  pill.classList.toggle('is-playing', playing)
}

// --- Barritas que bailan -----------------------------------------------------------------------
// Una animación sin fin obliga a la tarjeta gráfica a pintar 60 veces por segundo
// mientras suena música (medido: un 13 % de un núcleo contra un 2 % quietas).
// Por eso bailan solo con el ratón cerca y un rato al empezar una canción; el
// resto del tiempo se quedan quietas a distintas alturas.
const LIVELY_MS = 6000
let livelyUntil = 0
let livelyTimer: number | undefined

function updateLively(): void {
  pill.classList.toggle('is-lively', nearNow > 0 || Date.now() < livelyUntil)
}

function liven(ms = LIVELY_MS): void {
  livelyUntil = Date.now() + ms
  updateLively()
  window.clearTimeout(livelyTimer)
  livelyTimer = window.setTimeout(updateLively, ms + 20)
}

// --- Batería (al lado de la isla) ----------------------------------------------------------
const statusEl = document.getElementById('status')!
const statusLabel = document.getElementById('status-label')!
const batteryEl = document.getElementById('st-battery')!
let statusView: TabStatusView = { enabled: false }
let battery: BatteryReport | null = null
/** Por debajo de esto se enseña la batería aunque no se esté cargando. */
const LOW_BATTERY = 0.2

function renderStatus(): void {
  // Un PC sin batería dice "cargando al 100 %": solo se enseña cargando por debajo del 100 % o baja.
  const showBattery = statusView.enabled && !!battery && (battery.charging ? battery.level < 1 : battery.level <= LOW_BATTERY)
  statusEl.classList.toggle('has-battery', showBattery)
  statusEl.classList.toggle('is-charging', !!battery?.charging)
  statusEl.classList.toggle('is-shown', showBattery)
  if (battery) batteryEl.style.setProperty('--level', String(battery.level))
  statusLabel.textContent = showBattery && battery ? `${battery.charging ? '⚡' : ''}${Math.round(battery.level * 100)} %` : ''
  placeStatus()
}

/** Mínimo alto de la cápsula (la isla en reposo es una rayita de 6 px). */
const STATUS_MIN_HEIGHT = 18

/**
 * Pegada a la derecha de la isla y cuadrada con ella: la misma altura y las
 * mismas esquinas en cada momento (la isla crece al acercar el ratón).
 */
function placeStatus(): void {
  const height = Math.max(pill.offsetHeight, STATUS_MIN_HEIGHT)
  const radius = Math.min(parseFloat(getComputedStyle(pill).borderBottomLeftRadius) || 0, height / 2)
  statusEl.style.left = `${pill.offsetLeft + pill.offsetWidth + 6}px`
  statusEl.style.height = `${height}px`
  statusEl.style.minWidth = `${height}px`
  statusEl.style.borderRadius = `0 0 ${Math.max(radius, 7)}px ${Math.max(radius, 7)}px`
}
new ResizeObserver(placeStatus).observe(pill)

api.onStatus((view) => {
  statusView = view
  renderStatus()
})

// La batería se mide aquí (la página) y se manda al proceso principal para los avisos.
type BatteryManager = EventTarget & { level: number; charging: boolean }
const getBattery = (navigator as Navigator & { getBattery?: () => Promise<BatteryManager> }).getBattery
void getBattery?.call(navigator).then((manager) => {
  const report = () => {
    battery = { level: manager.level, charging: manager.charging }
    api.battery(battery)
    renderStatus()
  }
  manager.addEventListener('levelchange', report)
  manager.addEventListener('chargingchange', report)
  report()
}).catch(() => {})

// --- Barra de volumen (la isla se convierte en un deslizador) ------------------------------
const volumeEl = document.getElementById('volume')!
const volTrack = document.getElementById('vol-track')!
const volPct = document.getElementById('vol-pct')!
const volMute = document.getElementById('vol-mute')!
/** Se esconde sola tras este rato sin tocarla. */
const VOLUME_HIDE_MS = 3000
/** Cada cuánto se manda el volumen mientras se arrastra. */
const VOLUME_SEND_MS = 40
let volume: TabVolumeView = { level: 0, muted: false }
let volDragging = false
let volHover = false
let volHideTimer: number | undefined
let volSendTimer: number | undefined
let volLastSent = -1

function paintVolume(): void {
  root.style.setProperty('--vol', String(volume.level / 100))
  pill.classList.toggle('is-muted', volume.muted)
  pill.classList.toggle('vol-low', volume.level < 50)
  volPct.textContent = volume.muted ? t('Silencio', 'Muted') : `${volume.level} %`
  volTrack.setAttribute('aria-valuenow', String(volume.level))
}

function scheduleVolumeHide(): void {
  window.clearTimeout(volHideTimer)
  if (volDragging || volHover) return
  volHideTimer = window.setTimeout(hideVolume, VOLUME_HIDE_MS)
}

function showVolume(view: TabVolumeView): void {
  // Mientras se arrastra manda el dedo: lo que llega de vuelta va con retraso.
  if (!volDragging) volume = view
  paintVolume()
  if (!pill.classList.contains('has-volume')) {
    volumeEl.hidden = false
    pill.classList.add('has-volume')
    api.volumeOpen(true)
  }
  scheduleVolumeHide()
}

function hideVolume(): void {
  pill.classList.remove('has-volume')
  api.volumeOpen(false)
  window.setTimeout(() => {
    if (!pill.classList.contains('has-volume')) volumeEl.hidden = true
  }, 200)
}

/** Manda el volumen como mucho cada VOLUME_SEND_MS (y siempre el último). */
function sendVolume(): void {
  if (volSendTimer !== undefined) return
  volSendTimer = window.setTimeout(() => {
    volSendTimer = undefined
    if (volume.level !== volLastSent) {
      volLastSent = volume.level
      api.volumeSet(volume.level)
    }
  }, VOLUME_SEND_MS)
}

function setVolumeFrom(clientX: number): void {
  const rect = volTrack.getBoundingClientRect()
  const level = Math.round(Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)) * 100)
  volume = { level, muted: false }
  paintVolume()
  sendVolume()
}

// Con la isla grande abierta, el volumen se ve en su barra (no en la pequeña).
api.onVolume((view) => (isPanelOpen() ? panelVolume(view) : showVolume(view)))
// Tocar la barra no abre la barra de comandos.
volumeEl.addEventListener('click', (e) => e.stopPropagation())
volumeEl.addEventListener('pointerenter', () => {
  volHover = true
  window.clearTimeout(volHideTimer)
})
volumeEl.addEventListener('pointerleave', () => {
  volHover = false
  scheduleVolumeHide()
})
volTrack.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return
  e.stopPropagation()
  volDragging = true
  pill.classList.add('is-dragging')
  volTrack.setPointerCapture(e.pointerId)
  window.clearTimeout(volHideTimer)
  setVolumeFrom(e.clientX)
})
volTrack.addEventListener('pointermove', (e) => {
  if (volDragging) setVolumeFrom(e.clientX)
})
const endVolumeDrag = () => {
  if (!volDragging) return
  volDragging = false
  pill.classList.remove('is-dragging')
  sendVolume()
  scheduleVolumeHide()
}
volTrack.addEventListener('pointerup', endVolumeDrag)
volTrack.addEventListener('lostpointercapture', endVolumeDrag)
// La rueda del ratón sube o baja de 2 en 2.
volumeEl.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault()
    volume = { level: Math.min(100, Math.max(0, volume.level + (e.deltaY < 0 ? 2 : -2))), muted: false }
    paintVolume()
    sendVolume()
    scheduleVolumeHide()
  },
  { passive: false }
)
volMute.addEventListener('click', (e) => {
  e.stopPropagation()
  volume = { ...volume, muted: !volume.muted }
  paintVolume()
  api.volumeMute()
  scheduleVolumeHide()
})

// --- Barra de la canción -----------------------------------------------------------------
const bar = document.getElementById('bar')!
const barFill = bar.querySelector<HTMLElement>('.bar-fill')!
const timeNow = document.getElementById('time-now')!
const timeTotal = document.getElementById('time-total')!
/** A partir de aquí la isla se considera abierta (se ven los tiempos). */
const OPEN_NEAR = 0.3
/**
 * En reposo (una rayita fina de 2 px que avanza menos de un píxel por segundo)
 * basta con una vez por segundo: cada repintado despierta a la tarjeta gráfica.
 */
const PROGRESS_REST_MS = 1000
let progressTimer: number | undefined
let progressFrame: number | undefined
let shownSecond = -1

/** 75 -> "1:15", 3725 -> "1:02:05". */
function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = String(s % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

/** Posición ahora: la última medida más lo que ha pasado si está sonando. */
function currentPosition(): number {
  const tl = media?.timeline
  if (!tl) return 0
  const elapsed = media?.playing ? (Date.now() - tl.at) / 1000 : 0
  return Math.min(tl.duration, tl.position + elapsed)
}

/**
 * Pinta la barra en su sitio exacto (sin transición: con una, iba medio segundo
 * por detrás). Solo cambia el transform de la barra, que mueve la GPU, y los
 * tiempos cuando cambia el segundo.
 */
function paintProgress(): void {
  const tl = media?.timeline
  if (!tl) return
  const pos = currentPosition()
  if (isPanelOpen()) panelProgress(pos / tl.duration, clock(pos), clock(tl.duration))
  barFill.style.transform = `scaleX(${(pos / tl.duration).toFixed(4)})`
  const second = Math.floor(pos)
  if (second === shownSecond) return
  shownSecond = second
  timeNow.textContent = clock(pos)
  timeTotal.textContent = clock(tl.duration)
  bar.setAttribute('aria-valuemax', String(Math.round(tl.duration)))
  bar.setAttribute('aria-valuenow', String(second))
}

function stopProgressLoop(): void {
  window.clearTimeout(progressTimer)
  if (progressFrame !== undefined) cancelAnimationFrame(progressFrame)
  progressTimer = undefined
  progressFrame = undefined
}

/** Abierta: en cada fotograma. En reposo: 4 veces por segundo. En pausa: nada. */
function tickProgress(): void {
  progressTimer = undefined
  progressFrame = undefined
  paintProgress()
  if (!media?.timeline || !media.playing) return
  if (nearNow > OPEN_NEAR || isPanelOpen()) progressFrame = requestAnimationFrame(tickProgress)
  else progressTimer = window.setTimeout(tickProgress, PROGRESS_REST_MS)
}

function kickProgress(): void {
  stopProgressLoop()
  tickProgress()
}

function syncProgress(): void {
  pill.classList.toggle('has-timeline', !!media?.timeline)
  pill.classList.toggle('can-seek', !!media?.timeline?.canSeek)
  shownSecond = -1
  kickProgress()
}

bar.addEventListener('click', (e) => {
  // No abre la barra de comandos: solo salta.
  e.stopPropagation()
  const rect = bar.getBoundingClientRect()
  seekTo(Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)))
})

/** Salta a esa fracción de la canción (0-1). */
function seekTo(fraction: number): void {
  const tl = media?.timeline
  if (!tl?.canSeek) return
  const seconds = fraction * tl.duration
  // Respuesta inmediata; la posición real llega en un momento.
  media = { ...media!, timeline: { ...tl, position: seconds, at: Date.now() } }
  shownSecond = -1
  kickProgress()
  api.mediaSeek(seconds)
}

api.onMedia((view) => {
  media = view
  pill.classList.toggle('has-music', !!view)
  if (view) {
    trackTitle.textContent = view.title
    trackArtist.textContent = view.artist || view.app
    pill.title = view.app
    pill.classList.toggle('has-art', !!view.art)
    // La misma carátula llega con cada cambio de posición: no se vuelve a cargar.
    if (view.art) {
      if (art.getAttribute('src') !== view.art) art.src = view.art
    } else art.removeAttribute('src')
    const track = `${view.app}|${view.title}|${view.artist}`
    if (track !== lastTrack && view.playing) liven()
    lastTrack = track
    setPlaying(view.playing)
  } else {
    pill.removeAttribute('title')
  }
  syncProgress()
  updateLabel()
  panelMediaChanged()
})

// Controles de la música: no abren la barra.
for (const button of document.querySelectorAll<HTMLButtonElement>('.ctl')) {
  button.addEventListener('click', (e) => {
    e.stopPropagation()
    if (e.button !== 0) return
    mediaButton(button.dataset.action as MediaAction)
  })
}

function mediaButton(action: MediaAction): void {
  // Respuesta inmediata; el estado real llega en menos de un segundo.
  if (action === 'toggle' && media) {
    const playing = !pill.classList.contains('is-playing')
    setPlaying(playing)
    // La barra se para (o sigue) justo donde está, sin esperar a Windows.
    const tl = media.timeline
    media = { ...media, playing, ...(tl ? { timeline: { ...tl, position: currentPosition(), at: Date.now() } } : {}) }
    kickProgress()
  }
  api.mediaAction(action)
}

// Arrastrar archivos: al pasar por encima la isla se abre en un hueco para soltarlos en el
// cajón (y el robot baja: en él sale el menú de "¿Qué hago con…?").
const hasFiles = (e: DragEvent) => !!e.dataTransfer?.types.includes('Files')
let lastDragPing = 0
let dragHideTimer: number | undefined
let savedTimer: number | undefined
const endDrag = () => {
  window.clearTimeout(dragHideTimer)
  pill.classList.remove('is-drop')
}
window.addEventListener('dragover', (e) => {
  if (!hasFiles(e) || isDraggingOut()) return
  e.preventDefault()
  e.dataTransfer!.dropEffect = 'copy'
  pill.classList.remove('is-saved')
  pill.classList.add('is-drop')
  // Por si Windows no avisa de que el archivo se fue (dragover llega varias veces por segundo).
  window.clearTimeout(dragHideTimer)
  dragHideTimer = window.setTimeout(endDrag, 900)
  // Mientras llegan avisos, el proceso principal deja soltar en todo el hueco y el robot espera.
  if (performance.now() - lastDragPing > 250) {
    lastDragPing = performance.now()
    api.dragOver()
  }
})
window.addEventListener('dragleave', (e) => {
  if (e.relatedTarget === null) endDrag()
})
window.addEventListener('drop', async (e) => {
  e.preventDefault()
  endDrag()
  if (isDraggingOut()) return
  const files = Array.from(e.dataTransfer?.files ?? [])
  if (!files.length) return
  const count = await api.dropFiles(files)
  if (!count) return
  if (isPanelOpen()) {
    drawerDropped()
    return
  }
  document.getElementById('drop-count')!.textContent = count === 1 ? t('1 archivo', '1 file') : t(`${count} archivos`, `${count} files`)
  pill.classList.add('is-saved')
  window.clearTimeout(savedTimer)
  savedTimer = window.setTimeout(() => pill.classList.remove('is-saved'), 1800)
})

// --- Avisos dentro de la isla (como la Dynamic Island del iPhone) -----------------------
const ALERT_WIDTH = 380
const alertEl = document.getElementById('alert')!
const alertInner = document.getElementById('alert-inner')!
const alertTitle = document.getElementById('alert-title')!
const alertText = document.getElementById('alert-text')!
const alertActions = document.getElementById('alert-actions')!
const alertTimer = document.getElementById('alert-timer')!
let alert: BubbleView | null = null
let remaining = 0
let deadline = 0
let countdown: number | undefined
let hoveringAlert = false
let hideTimer: number | undefined

/** Ancho mínimo de la isla con un aviso corto ("Nota guardada"). */
const ALERT_MIN_WIDTH = 220

/**
 * Mide el aviso y agranda la isla hasta ese tamaño (el proceso principal lo usa
 * para los clics). Los avisos cortos, sin texto ni botones, se quedan estrechos.
 */
function fitAlert(): void {
  let width = ALERT_WIDTH
  if (alertEl.classList.contains('is-quiet')) {
    alertEl.style.width = 'max-content'
    width = Math.min(ALERT_WIDTH, Math.max(ALERT_MIN_WIDTH, Math.ceil(alertEl.offsetWidth)))
    alertEl.style.width = ''
  }
  root.style.setProperty('--alert-w', `${width}px`)
  const height = Math.ceil(alertInner.offsetHeight + (alert?.timeoutMs === null ? 0 : 4))
  root.style.setProperty('--alert-h', `${height}px`)
  api.alertSize(width, height)
}

function startCountdown(): void {
  if (!alert || alert.timeoutMs === null || hoveringAlert || remaining <= 0) return
  const id = alert.id
  deadline = performance.now() + remaining
  countdown = window.setTimeout(() => api.alertDismiss(id), remaining)
  alertTimer.style.transition = `transform ${remaining}ms linear`
  alertTimer.style.transform = 'scaleX(0)'
}

function pauseCountdown(): void {
  if (countdown === undefined) return
  window.clearTimeout(countdown)
  countdown = undefined
  remaining = Math.max(0, deadline - performance.now())
  // Congela la barrita donde está.
  const progress = alert?.timeoutMs ? remaining / alert.timeoutMs : 0
  alertTimer.style.transition = 'none'
  alertTimer.style.transform = `scaleX(${progress})`
}

alertEl.addEventListener('mouseenter', () => {
  hoveringAlert = true
  pauseCountdown()
})
alertEl.addEventListener('mouseleave', () => {
  hoveringAlert = false
  startCountdown()
})
// Hacer clic en el aviso no abre la barra (solo sus botones hacen algo).
alertEl.addEventListener('click', (e) => e.stopPropagation())
document.getElementById('alert-close')!.addEventListener('click', () => {
  if (alert) api.alertDismiss(alert.id)
})

/** Dos notas suaves generadas (sin archivos de audio), como el bocadillo. */
function chime(): void {
  try {
    const ctx = new AudioContext()
    const t0 = ctx.currentTime
    for (const [i, freq] of [880, 1318.5].entries()) {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = 'sine'
      osc.frequency.value = freq
      gain.gain.setValueAtTime(0, t0 + i * 0.12)
      gain.gain.linearRampToValueAtTime(0.08, t0 + i * 0.12 + 0.02)
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + i * 0.12 + 0.6)
      osc.connect(gain).connect(ctx.destination)
      osc.start(t0 + i * 0.12)
      osc.stop(t0 + i * 0.12 + 0.65)
    }
    window.setTimeout(() => void ctx.close(), 1200)
  } catch {
    /* sin audio: no pasa nada */
  }
}

api.onAlert((view) => {
  pauseCountdown()
  window.clearTimeout(hideTimer)
  // Un aviso nuevo cierra la isla grande (se enseña en su sitio de siempre).
  if (view && isPanelOpen()) closePanel()
  alert = view
  if (!view) {
    // Primero se desvanece el contenido y luego la isla vuelve a su tamaño.
    alertEl.classList.remove('is-shown')
    hideTimer = window.setTimeout(() => {
      pill.classList.remove('has-alert')
      alertEl.hidden = true
    }, 160)
    return
  }
  alertTitle.textContent = view.title
  alertText.textContent = view.text ?? ''
  alertText.hidden = !view.text
  alertActions.replaceChildren(
    ...view.actions.map((a) => {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = a.primary ? 'alert-action primary' : 'alert-action'
      button.textContent = a.label
      button.addEventListener('click', () => api.alertAction(view.id, a.id))
      return button
    })
  )
  alertActions.hidden = view.actions.length === 0
  alertEl.classList.toggle('is-quiet', view.actions.length === 0 && !view.text)
  alertTimer.hidden = view.timeoutMs === null
  alertTimer.style.transition = 'none'
  alertTimer.style.transform = 'scaleX(1)'
  remaining = view.timeoutMs ?? 0

  alertEl.hidden = false
  fitAlert()
  pill.classList.add('has-alert')
  requestAnimationFrame(() => alertEl.classList.add('is-shown'))
  if (view.chime) chime()
  // La barrita empieza a contar en el siguiente fotograma (para que se anime).
  requestAnimationFrame(() => requestAnimationFrame(startCountdown))
})

api.onAlertUpdate((patch) => {
  if (!alert || alert.id !== patch.id) return
  if (patch.title !== undefined) alertTitle.textContent = patch.title
  if (patch.text !== undefined) {
    alertText.textContent = patch.text
    alertText.hidden = !patch.text
  }
  fitAlert()
})

// --- Isla grande ---------------------------------------------------------------------------
initPanel({
  pill,
  robotName: () => robotName,
  shortcut: () => shortcutEl.textContent ?? '',
  battery: () => battery,
  media: () => media,
  mediaButton,
  mediaSeek: seekTo,
  beforeOpen: () => {
    if (pill.classList.contains('has-volume')) {
      window.clearTimeout(volHideTimer)
      hideVolume()
    }
  }
})

// Clic (solo el botón principal; el derecho abre el menú): se despliega la isla grande.
// La barra de comandos se abre con su atajo o con "Buscar…" dentro de la isla grande.
pill.addEventListener('click', (e) => {
  if (e.button !== 0 || pill.classList.contains('has-alert') || isPanelOpen()) return
  openPanel()
  kickProgress()
})
window.addEventListener('contextmenu', (e) => {
  e.preventDefault()
  api.contextMenu()
})
