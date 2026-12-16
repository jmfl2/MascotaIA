/**
 * Controles rápidos del PC para la isla grande: brillo, Bluetooth, Wi‑Fi y
 * por dónde sale el sonido.
 *
 * Igual que el volumen (services/volume.ts): un PowerShell con todo ya cargado
 * se queda abierto y recibe órdenes fijas por la entrada estándar, validadas
 * aquí y en el script con expresiones regulares (nada de lo que llega se
 * ejecuta como código). Contesta cada orden con una línea (JSON, "ok" o
 * "error"). Se cierra solo tras un rato sin usarse.
 *
 * - Brillo: WMI (solo pantallas de portátil; en un monitor externo no hay).
 * - Bluetooth y Wi‑Fi: la API de radios de Windows (como el centro de actividades).
 * - Salida de sonido: Core Audio para la lista y IPolicyConfig para cambiarla
 *   (la que usa el propio Windows; no está documentada pero no cambia desde Vista).
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

export interface PcState {
  /** 0-100, o null si la pantalla no deja cambiarlo. */
  brightness: number | null
  /** null: el PC no tiene esa radio. */
  bluetooth: { on: boolean; device: string | null } | null
  wifi: { on: boolean; network: string | null } | null
  /** Nombre de la salida de sonido en uso. */
  output: string | null
}

export interface AudioOutput {
  id: string
  name: string
  active: boolean
}

export interface BtDevice {
  name: string
  connected: boolean
}

export type PcChange =
  | { kind: 'brightness'; level: number }
  | { kind: 'radio'; radio: 'bt' | 'wifi'; on: boolean }
  | { kind: 'output'; id: string }

const IDLE_MS = 180_000
/** La primera orden compila el código de audio y carga las radios: tarda un poco. */
const REPLY_TIMEOUT_MS = 20_000

/** Id de una salida de sonido de Windows: "{0.0.0.00000000}.{guid}". */
export const OUTPUT_ID = /^\{[0-9.]{1,32}\}\.\{[0-9a-fA-F-]{36}\}$/

const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
[StructLayout(LayoutKind.Sequential)] public struct MPropKey { public Guid fmtid; public int pid; }
[StructLayout(LayoutKind.Explicit, Size = 24)] public struct MPropVariant { [FieldOffset(0)] public short vt; [FieldOffset(8)] public IntPtr p; }
[ComImport, Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMPropertyStore { int GetCount(out int c); int GetAt(int i, out MPropKey k); int GetValue(ref MPropKey k, out MPropVariant v); }
[ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMDevice { int Activate(ref Guid id, int ctx, IntPtr p, [MarshalAs(UnmanagedType.IUnknown)] out object o); int OpenPropertyStore(int access, out IMPropertyStore ps); int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id); int GetState(out int s); }
[ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMDeviceCollection { int GetCount(out int c); int Item(int i, out IMDevice d); }
[ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMDeviceEnumerator { int EnumAudioEndpoints(int flow, int mask, out IMDeviceCollection c); int GetDefaultAudioEndpoint(int flow, int role, out IMDevice d); }
[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MDeviceEnumerator { }
[ComImport, Guid("f8679f50-850a-41cf-9c72-430f290290c8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMPolicyConfig { int a(); int b(); int c(); int d(); int e(); int f(); int g(); int h(); int i(); int j(); int SetDefaultEndpoint([MarshalAs(UnmanagedType.LPWStr)] string id, int role); }
[ComImport, Guid("870af99c-171d-4f9e-af0d-e63df40c2bc9")] class MPolicyConfigClient { }
public class MascotaOutputs {
  [DllImport("ole32.dll")] static extern int PropVariantClear(ref MPropVariant v);
  static IMDeviceEnumerator Enum() { return (IMDeviceEnumerator)(new MDeviceEnumerator()); }
  static string Name(IMDevice d) {
    IMPropertyStore ps; Marshal.ThrowExceptionForHR(d.OpenPropertyStore(0, out ps));
    var key = new MPropKey { fmtid = new Guid("a45c254e-df1c-4efd-8020-67d146a850e0"), pid = 14 };
    MPropVariant v; Marshal.ThrowExceptionForHR(ps.GetValue(ref key, out v));
    string name = v.vt == 31 ? Marshal.PtrToStringUni(v.p) : "";
    PropVariantClear(ref v);
    return name;
  }
  public static string DefaultId() {
    IMDevice d; if (Enum().GetDefaultAudioEndpoint(0, 1, out d) != 0) return "";
    string id; d.GetId(out id); return id;
  }
  public static string DefaultName() {
    IMDevice d; if (Enum().GetDefaultAudioEndpoint(0, 1, out d) != 0) return "";
    return Name(d);
  }
  public static List<string[]> List() {
    var list = new List<string[]>();
    IMDeviceCollection c; Marshal.ThrowExceptionForHR(Enum().EnumAudioEndpoints(0, 1, out c));
    int n; c.GetCount(out n);
    for (int i = 0; i < n; i++) { IMDevice d; c.Item(i, out d); string id; d.GetId(out id); list.Add(new string[] { id, Name(d) }); }
    return list;
  }
  public static void SetDefault(string id) {
    var pc = (IMPolicyConfig)(new MPolicyConfigClient());
    for (int role = 0; role < 3; role++) Marshal.ThrowExceptionForHR(pc.SetDefaultEndpoint(id, role));
  }
}
'@
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation` + '`' + String.raw`1' })[0]
function Await($op, $type) { $t = $asTask.MakeGenericMethod($type).Invoke($null, @($op)); [void]$t.Wait(8000); $t.Result }
[Windows.Devices.Radios.Radio, Windows.System.Devices, ContentType = WindowsRuntime] | Out-Null
[Windows.Devices.Enumeration.DeviceInformation, Windows.Devices.Enumeration, ContentType = WindowsRuntime] | Out-Null
$script:radios = $null
function Radio($kind) {
  if ($null -eq $script:radios) {
    try {
      [void](Await ([Windows.Devices.Radios.Radio]::RequestAccessAsync()) ([Windows.Devices.Radios.RadioAccessStatus]))
      $script:radios = Await ([Windows.Devices.Radios.Radio]::GetRadiosAsync()) ([System.Collections.Generic.IReadOnlyList[Windows.Devices.Radios.Radio]])
    } catch { $script:radios = @() }
  }
  $script:radios | Where-Object { $_.Kind -eq $kind } | Select-Object -First 1
}
function BtDevices() {
  # Emparejados (clásicos y de baja energía) y si están conectados ahora.
  $aqs = '(System.Devices.Aep.ProtocolId:="{e0cbf06c-cd8b-4647-bb8a-263b43f0f974}" OR System.Devices.Aep.ProtocolId:="{bb7bb05e-5972-42b5-94fc-76eaa7084d49}") AND System.Devices.Aep.IsPaired:=System.StructuredQueryType.Boolean#True'
  $props = [System.Collections.Generic.List[string]]@('System.Devices.Aep.IsConnected')
  $kind = [Windows.Devices.Enumeration.DeviceInformationKind]::AssociationEndpoint
  $found = Await ([Windows.Devices.Enumeration.DeviceInformation]::FindAllAsync($aqs, $props, $kind)) ([Windows.Devices.Enumeration.DeviceInformationCollection])
  $seen = @{}
  foreach ($d in $found) {
    if (-not $d.Name -or $seen.ContainsKey($d.Name)) { continue }
    $seen[$d.Name] = $true
    [pscustomobject]@{ name = $d.Name; connected = ($d.Properties['System.Devices.Aep.IsConnected'] -eq $true) }
  }
}
function Ssid() {
  $line = netsh wlan show interfaces | Select-String '^\s*SSID\s*:\s*(.+)$' | Select-Object -First 1
  if ($line) { $line.Matches[0].Groups[1].Value.Trim() } else { $null }
}
function Json($o) { ConvertTo-Json -InputObject $o -Compress -Depth 4 }
[Console]::InputEncoding = [Text.Encoding]::UTF8
[Console]::OutputEncoding = [Text.Encoding]::UTF8
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  try {
    $c = $line.Trim()
    if ($c -eq 'state') {
      $b = -1
      try { $b = [int](Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightness | Select-Object -First 1).CurrentBrightness } catch { }
      $bt = Radio 'Bluetooth'; $wf = Radio 'WiFi'
      $btOn = $bt -and "$($bt.State)" -eq 'On'; $wfOn = $wf -and "$($wf.State)" -eq 'On'
      $dev = $null
      if ($btOn) { try { $dev = (BtDevices | Where-Object { $_.connected } | Select-Object -First 1).name } catch { } }
      $net = $null
      if ($wfOn) { try { $net = Ssid } catch { } }
      $out = $null
      try { $out = [MascotaOutputs]::DefaultName() } catch { }
      [Console]::Out.WriteLine((Json @{ b = $b; bt = $(if ($bt) { [bool]$btOn } else { $null }); btDev = $dev; wifi = $(if ($wf) { [bool]$wfOn } else { $null }); ssid = $net; out = $out }))
    } elseif ($c -eq 'outputs') {
      $def = [MascotaOutputs]::DefaultId()
      $list = @([MascotaOutputs]::List() | ForEach-Object { @{ id = $_[0]; name = $_[1]; active = ($_[0] -eq $def) } })
      [Console]::Out.WriteLine((Json $list))
    } elseif ($c -eq 'btdevices') {
      [Console]::Out.WriteLine((Json @(BtDevices)))
    } elseif ($c -match '^bright (\d{1,3})$') {
      $v = [byte][Math]::Min(100, [int]$Matches[1])
      Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightnessMethods | Invoke-CimMethod -MethodName WmiSetBrightness -Arguments @{ Timeout = [uint32]1; Brightness = $v } | Out-Null
      [Console]::Out.WriteLine('ok')
    } elseif ($c -match '^radio (bt|wifi) (on|off)$') {
      $r = Radio $(if ($Matches[1] -eq 'bt') { 'Bluetooth' } else { 'WiFi' })
      $state = if ($Matches[2] -eq 'on') { [Windows.Devices.Radios.RadioState]::On } else { [Windows.Devices.Radios.RadioState]::Off }
      $res = Await ($r.SetStateAsync($state)) ([Windows.Devices.Radios.RadioAccessStatus])
      [Console]::Out.WriteLine($(if ("$res" -eq 'Allowed') { 'ok' } else { 'error' }))
    } elseif ($c -match '^output (\{[0-9.]{1,32}\}\.\{[0-9a-fA-F-]{36}\})$') {
      [MascotaOutputs]::SetDefault($Matches[1])
      [Console]::Out.WriteLine('ok')
    } else {
      [Console]::Out.WriteLine('error')
    }
  } catch {
    [Console]::Out.WriteLine('error')
  }
  [Console]::Out.Flush()
}
`

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const shortText = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 80) : null)

function json(line: string): unknown {
  try {
    return JSON.parse(line)
  } catch {
    return undefined
  }
}

/** Respuesta de "state" -> PcState (o null si no se entiende). */
export function parseState(line: string): PcState | null {
  const r = json(line)
  if (!isObj(r)) return null
  const b = typeof r.b === 'number' && r.b >= 0 && r.b <= 100 ? Math.round(r.b) : null
  return {
    brightness: b,
    bluetooth: typeof r.bt === 'boolean' ? { on: r.bt, device: r.bt ? shortText(r.btDev) : null } : null,
    wifi: typeof r.wifi === 'boolean' ? { on: r.wifi, network: r.wifi ? shortText(r.ssid) : null } : null,
    output: shortText(r.out)
  }
}

/** Respuesta de "outputs" -> lista de salidas (vacía si no se entiende). */
export function parseOutputs(line: string): AudioOutput[] {
  const r = json(line)
  if (!Array.isArray(r)) return []
  return r
    .filter(isObj)
    .filter((o) => typeof o.id === 'string' && OUTPUT_ID.test(o.id))
    .map((o) => ({ id: o.id as string, name: shortText(o.name) ?? '?', active: o.active === true }))
    .slice(0, 20)
}

/** Respuesta de "btdevices" -> dispositivos emparejados (conectados primero). */
export function parseBtDevices(line: string): BtDevice[] {
  const r = json(line)
  if (!Array.isArray(r)) return []
  return r
    .filter(isObj)
    .map((d) => ({ name: shortText(d.name) ?? '', connected: d.connected === true }))
    .filter((d) => d.name)
    .sort((a, b) => Number(b.connected) - Number(a.connected))
    .slice(0, 12)
}

/** La orden fija para el script, o null si el cambio no es válido. */
export function pcCommand(change: PcChange): string | null {
  switch (change.kind) {
    case 'brightness':
      return Number.isFinite(change.level) ? `bright ${Math.round(Math.min(Math.max(change.level, 0), 100))}` : null
    case 'radio':
      return change.radio === 'bt' || change.radio === 'wifi' ? `radio ${change.radio} ${change.on ? 'on' : 'off'}` : null
    case 'output':
      return typeof change.id === 'string' && OUTPUT_ID.test(change.id) ? `output ${change.id}` : null
  }
}

let child: ChildProcess | null = null
let idleTimer: NodeJS.Timeout | null = null
const waiting: Array<(line: string | null) => void> = []

function stop(): void {
  const proc = child
  child = null
  proc?.stdin?.end()
  setTimeout(() => proc?.kill(), 2000)
  while (waiting.length) waiting.shift()!(null)
}

function ensure(): ChildProcess | null {
  if (child) return child
  if (process.platform !== 'win32') return null
  const ps = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const encoded = Buffer.from(SCRIPT, 'utf16le').toString('base64')
  const proc = spawn(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore']
  })
  child = proc
  proc.stdout!.setEncoding('utf8')
  createInterface({ input: proc.stdout! }).on('line', (line) => waiting.shift()?.(line.replace(/^\uFEFF/, '')))
  proc.stdin?.on('error', () => {})
  proc.on('error', (err) => console.warn('[controles] no se pudo arrancar PowerShell:', err.message))
  proc.on('exit', () => {
    if (child === proc) child = null
    while (waiting.length) waiting.shift()!(null)
  })
  return proc
}

/** Manda una orden y espera su línea de respuesta (null si falla o tarda demasiado). */
function send(command: string): Promise<string | null> {
  const proc = ensure()
  if (!proc?.stdin) return Promise.resolve(null)
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = setTimeout(stop, IDLE_MS)
  return new Promise((resolve) => {
    let done = false
    const finish = (line: string | null) => {
      if (done) return
      done = true
      resolve(line)
    }
    waiting.push(finish)
    setTimeout(() => {
      if (done) return
      finish(null)
      stop()
    }, REPLY_TIMEOUT_MS)
    proc.stdin!.write(`${command}\n`)
  })
}

export async function getPcState(): Promise<PcState | null> {
  const line = await send('state')
  return line ? parseState(line) : null
}

export async function listOutputs(): Promise<AudioOutput[]> {
  const line = await send('outputs')
  return line ? parseOutputs(line) : []
}

export async function listBtDevices(): Promise<BtDevice[]> {
  const line = await send('btdevices')
  return line ? parseBtDevices(line) : []
}

/** Cambia algo del PC. true si salió bien. */
export async function changePc(change: PcChange): Promise<boolean> {
  const command = pcCommand(change)
  if (!command) return false
  return (await send(command)) === 'ok'
}

/** Al salir de la app. */
export function stopPcControls(): void {
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = null
  if (child) stop()
}
