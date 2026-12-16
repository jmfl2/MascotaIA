import { describe, expect, it } from 'vitest'
import { parseBtDevices, parseOutputs, parseState, pcCommand } from './pcControls'

describe('pcControls', () => {
  it('entiende el estado del PC', () => {
    expect(parseState('{"b":75,"bt":true,"btDev":"AirPods Pro","wifi":true,"ssid":"Casa","out":"Altavoces (Realtek(R) Audio)"}')).toEqual({
      brightness: 75,
      bluetooth: { on: true, device: 'AirPods Pro' },
      wifi: { on: true, network: 'Casa' },
      output: 'Altavoces (Realtek(R) Audio)'
    })
  })

  it('sin brillo ni radios (PC de sobremesa)', () => {
    expect(parseState('{"b":-1,"bt":null,"btDev":null,"wifi":null,"ssid":null,"out":null}')).toEqual({
      brightness: null,
      bluetooth: null,
      wifi: null,
      output: null
    })
  })

  it('radio apagada: sin aparato ni red', () => {
    expect(parseState('{"b":50,"bt":false,"btDev":"X","wifi":false,"ssid":"Casa","out":""}')).toMatchObject({
      bluetooth: { on: false, device: null },
      wifi: { on: false, network: null },
      output: null
    })
  })

  it('rechaza respuestas raras', () => {
    expect(parseState('error')).toBeNull()
    expect(parseState('[1,2]')).toBeNull()
    expect(parseOutputs('error')).toEqual([])
    expect(parseBtDevices('{}')).toEqual([])
  })

  it('lista de salidas: solo ids válidos', () => {
    const line = JSON.stringify([
      { id: '{0.0.0.00000000}.{9a0c93ff-168c-4c63-ae64-700e4b893a8d}', name: 'Altavoces', active: true },
      { id: 'mal; rm -rf', name: 'Malo', active: false }
    ])
    expect(parseOutputs(line)).toEqual([{ id: '{0.0.0.00000000}.{9a0c93ff-168c-4c63-ae64-700e4b893a8d}', name: 'Altavoces', active: true }])
  })

  it('dispositivos Bluetooth: conectados primero', () => {
    expect(parseBtDevices('[{"name":"Teclado","connected":false},{"name":"AirPods","connected":true},{"name":"","connected":true}]')).toEqual([
      { name: 'AirPods', connected: true },
      { name: 'Teclado', connected: false }
    ])
  })

  it('órdenes fijas y validadas', () => {
    expect(pcCommand({ kind: 'brightness', level: 140 })).toBe('bright 100')
    expect(pcCommand({ kind: 'brightness', level: Number.NaN })).toBeNull()
    expect(pcCommand({ kind: 'radio', radio: 'wifi', on: false })).toBe('radio wifi off')
    expect(pcCommand({ kind: 'radio', radio: 'x' as 'bt', on: true })).toBeNull()
    expect(pcCommand({ kind: 'output', id: '{0.0.0.00000000}.{9a0c93ff-168c-4c63-ae64-700e4b893a8d}' })).toBe(
      'output {0.0.0.00000000}.{9a0c93ff-168c-4c63-ae64-700e4b893a8d}'
    )
    expect(pcCommand({ kind: 'output', id: '{0}.{x}\nbright 0' })).toBeNull()
  })
})
