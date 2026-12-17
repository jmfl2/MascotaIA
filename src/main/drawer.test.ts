import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ app: {}, nativeImage: {}, shell: {} }))

const { addEntries, MAX_DRAWER, validateDrawer, validPath } = await import('./drawer')

describe('cajón', () => {
  it('solo acepta rutas absolutas razonables', () => {
    expect(validPath('C:\\Users\\Ana\\factura.pdf')).toBe(true)
    expect(validPath('factura.pdf')).toBe(false)
    expect(validPath('C:\\a\0b')).toBe(false)
    expect(validPath(42)).toBe(false)
    expect(validPath('C:\\' + 'x'.repeat(1200))).toBe(false)
  })

  it('valida lo leído del disco', () => {
    const ok = { id: 'a', path: 'C:\\f.txt', at: 1 }
    expect(validateDrawer([ok, { id: 'b', path: 'rel.txt', at: 2 }, { id: 'c' }, 'x'])).toEqual([ok])
    expect(validateDrawer({})).toEqual([])
  })

  it('mete lo nuevo arriba, sube lo repetido y no pasa del máximo', () => {
    let list = addEntries([], ['C:\\a.txt', 'C:\\b.txt'], 1)
    expect(list.map((e) => e.path)).toEqual(['C:\\a.txt', 'C:\\b.txt'])
    list = addEntries(list, ['c:\\B.TXT'], 2)
    expect(list.map((e) => e.path)).toEqual(['c:\\B.TXT', 'C:\\a.txt'])
    const many = Array.from({ length: 20 }, (_, i) => `C:\\f${i}.txt`)
    expect(addEntries(list, many, 3)).toHaveLength(MAX_DRAWER)
  })
})
