/**
 * Historial del portapapeles para la isla grande: lo último que has copiado
 * (solo texto), para volver a copiarlo con un clic.
 *
 * Solo en memoria: nunca se escribe en disco y se pierde al cerrar Mascota.
 * Solo con el portapapeles inteligente activado (Ajustes). No guarda lo que
 * las apps marcan como privado (gestores de contraseñas) ni lo que parece una
 * clave, una contraseña, un código o un IBAN.
 */
import { safeForHistory } from './services/clipboardFilter'
import { clipboardWatcher } from './services/clipboardWatcher'
import { newId } from './services/jsonFile'
import { getConfig } from './store'

export interface Clip {
  id: string
  text: string
  /** Cuándo se copió (ms). */
  at: number
}

const MAX_CLIPS = 12
/** Lo que se guarda de cada texto (lo copiado de vuelta es el texto entero hasta aquí). */
const MAX_CLIP_LENGTH = 20_000

let clips: Clip[] = []

/** Añade un texto arriba del todo (si ya estaba, lo sube). */
export function remember(text: string, now = Date.now()): void {
  if (!getConfig().clipboardEnabled || !safeForHistory(text)) return
  const value = text.length > MAX_CLIP_LENGTH ? text.slice(0, MAX_CLIP_LENGTH) : text
  clips = [{ id: newId(), text: value, at: now }, ...clips.filter((c) => c.text !== value)].slice(0, MAX_CLIPS)
}

export function listClips(): Clip[] {
  return getConfig().clipboardEnabled ? clips : []
}

/** Vuelve a copiar uno (sin que la mascota lo ofrezca) y lo sube arriba. */
export function copyClip(id: string): boolean {
  const clip = clips.find((c) => c.id === id)
  if (!clip) return false
  clipboardWatcher.copy(clip.text)
  clips = [{ ...clip, at: Date.now() }, ...clips.filter((c) => c.id !== id)]
  return true
}

export function clearClips(): void {
  clips = []
}

export function startClipHistory(): void {
  clipboardWatcher.onCopy(remember)
}
