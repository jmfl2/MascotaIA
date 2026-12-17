/**
 * Cajón de la isla grande: archivos que sueltas en la isla para tenerlos a mano.
 *
 * Solo se guarda la ruta (en drawer.json): los archivos no se mueven ni se
 * copian. Desde el cajón se abren con un clic o se arrastran a otro sitio (una
 * carpeta, un correo, un chat).
 */
import { app, nativeImage, shell, type NativeImage, type WebContents } from 'electron'
import { existsSync, statSync } from 'node:fs'
import { basename, extname, isAbsolute } from 'node:path'
import type { PanelDrawerFile } from '../shared/ipc'
import { arrayOf, isNum, isStr, newId, readJson, writeJson } from './services/jsonFile'

export interface DrawerEntry {
  id: string
  path: string
  /** Cuándo se metió (ms). */
  at: number
}

const FILE = 'drawer.json'
export const MAX_DRAWER = 12
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.bmp', '.webp', '.heic'])

export const validPath = (p: unknown): p is string => typeof p === 'string' && p.length > 2 && p.length < 1000 && isAbsolute(p) && !p.includes('\0')

export function validateDrawer(raw: unknown): DrawerEntry[] {
  return arrayOf(raw, (r) => (isStr(r.id, 64) && validPath(r.path) && isNum(r.at) ? { id: r.id, path: r.path, at: r.at } : null)).slice(0, MAX_DRAWER)
}

/** Mete rutas arriba del todo (si ya estaban, las sube) y deja como mucho MAX_DRAWER. */
export function addEntries(list: DrawerEntry[], paths: string[], now = Date.now()): DrawerEntry[] {
  const fresh = [...new Set(paths)].map((path) => ({ id: newId(), path, at: now }))
  const key = (p: string) => p.toLowerCase()
  const added = new Set(fresh.map((e) => key(e.path)))
  return [...fresh, ...list.filter((e) => !added.has(key(e.path)))].slice(0, MAX_DRAWER)
}

let entries: DrawerEntry[] | null = null
const load = () => (entries ??= readJson(FILE, validateDrawer, () => []))
function save(list: DrawerEntry[]): void {
  entries = list
  writeJson(FILE, list)
}

/** Mete lo que se ha soltado en la isla. Devuelve cuántos archivos hay ahora (o 0 si no se pudo meter nada). */
export function addToDrawer(raw: unknown): number {
  if (!Array.isArray(raw)) return 0
  const paths = raw.filter(validPath).filter((p) => existsSync(p)).slice(0, MAX_DRAWER)
  if (!paths.length) return 0
  save(addEntries(load(), paths))
  return load().length
}

export function drawerCount(): number {
  return load().length
}

export function removeFromDrawer(id: string): void {
  save(load().filter((e) => e.id !== id))
}

export function clearDrawer(): void {
  save([])
}

/** Icono de cada ruta (data URL); las fotos, en miniatura. Se guardan para no sacarlos cada vez. */
const icons = new Map<string, { mtime: number; url: string; image: NativeImage }>()

async function iconFor(path: string, mtime: number): Promise<{ url: string; image: NativeImage } | null> {
  const cached = icons.get(path)
  if (cached && cached.mtime === mtime) return cached
  let image: NativeImage | null = null
  if (IMAGE_EXT.has(extname(path).toLowerCase())) {
    image = await nativeImage.createThumbnailFromPath(path, { width: 96, height: 96 }).catch(() => null)
  }
  if (!image || image.isEmpty()) image = await app.getFileIcon(path, { size: 'large' }).catch(() => null)
  if (!image || image.isEmpty()) return null
  const found = { mtime, url: image.toDataURL(), image }
  icons.set(path, found)
  return found
}

function stat(path: string): { mtime: number; folder: boolean } | null {
  try {
    const s = statSync(path)
    return { mtime: s.mtimeMs, folder: s.isDirectory() }
  } catch {
    return null
  }
}

export async function listDrawer(): Promise<PanelDrawerFile[]> {
  return Promise.all(
    load().map(async (e) => {
      const s = stat(e.path)
      const name = basename(e.path) || e.path
      if (!s) return { id: e.id, name, missing: true, folder: false }
      // Las carpetas las pinta la página: Windows da el icono de un disco.
      const icon = s.folder ? null : await iconFor(e.path, s.mtime)
      return { id: e.id, name, missing: false, folder: s.folder, ...(icon ? { icon: icon.url } : {}) }
    })
  )
}

/** Abre un archivo del cajón con su programa. */
export async function openFromDrawer(id: string): Promise<boolean> {
  const entry = load().find((e) => e.id === id)
  if (!entry || !existsSync(entry.path)) return false
  return (await shell.openPath(entry.path)) === ''
}

/** Empieza a arrastrar un archivo del cajón hacia otra app (como desde el Explorador). */
export async function dragFromDrawer(id: string, sender: WebContents): Promise<boolean> {
  const entry = load().find((e) => e.id === id)
  const s = entry && stat(entry.path)
  if (!entry || !s) return false
  const icon = (await iconFor(entry.path, s.mtime))?.image ?? nativeImage.createEmpty()
  // Windows necesita un icono que no esté vacío para arrastrar.
  const dragIcon = icon.isEmpty() ? nativeImage.createFromDataURL('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==') : icon.resize({ width: 48 })
  sender.startDrag({ file: entry.path, icon: dragIcon })
  return true
}
