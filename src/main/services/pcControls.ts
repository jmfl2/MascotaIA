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

/** Una app en el mezclador (las sesiones de un mismo programa, juntas). */
export interface MixerApp {
  /** Procesos ("1234" o "1234,5678") o "sys" para los sonidos del sistema. */
  key: string
  /** Nombre del programa ("Spotify"); null para los sonidos del sistema. */
  name: string | null
  /** Ruta del .exe (para su icono). */
  path: string | null
  volume: number
  muted: boolean
  /** Lo que suena ahora mismo (0-100). */
  peak: number
  active: boolean
}

/** Claves de app: "sys" o hasta 8 procesos separados por comas. */
export const APP_KEY = /^(sys|\d{1,7}(,\d{1,7}){0,7})$/

export type PcChange =
  | { kind: 'app-volume'; key: string; level: number }
  | { kind: 'app-mute'; key: string; on: boolean }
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
[ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMSessionManager2 { int f1(); int f2(); int GetSessionEnumerator(out IMSessionEnumerator e); }
[ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMSessionEnumerator { int GetCount(out int n); int GetSession(int i, out IMSessionControl2 s); }
[ComImport, Guid("bfb7ff88-7239-4fc9-8fa2-07c950be9c6d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMSessionControl2 {
  int GetState(out int state);
  int GetDisplayName([MarshalAs(UnmanagedType.LPWStr)] out string n);
  int a1(); int a2(); int a3(); int a4(); int a5(); int a6(); int a7();
  int GetSessionIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string id);
  int GetSessionInstanceIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string id);
  int GetProcessId(out int pid);
  [PreserveSig] int IsSystemSoundsSession();
}
[ComImport, Guid("87CE5498-68D6-44E5-9215-6F7E1C5A0ED6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMSimpleVolume { int SetMasterVolume(float v, ref Guid ctx); int GetMasterVolume(out float v); int SetMute([MarshalAs(UnmanagedType.Bool)] bool m, ref Guid ctx); int GetMute([MarshalAs(UnmanagedType.Bool)] out bool m); }
[ComImport, Guid("C02216F6-8C67-4B5B-9D00-D008E73E0064"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMeter { int GetPeakValue(out float v); }
[ComImport, Guid("1C158861-B533-4B30-B1CF-E853E51C59B8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMChannelVolume { int GetChannelCount(out int n); int SetChannelVolume(int i, float v, ref Guid ctx); int GetChannelVolume(int i, out float v); }
// Volumen de cada app. Lo normal es ISimpleAudioVolume; algunas versiones de Windows
// no lo dan desde la lista de sesiones y entonces se usa el volumen por canales
// (silenciar = poner los canales a 0 y recordar el nivel que había).
public class MascotaMixer {
  static Dictionary<string, float> saved = new Dictionary<string, float>();
  static List<IMSessionControl2> Sessions() {
    var list = new List<IMSessionControl2>();
    var en = (IMDeviceEnumerator)(new MDeviceEnumerator());
    IMDevice d; if (en.GetDefaultAudioEndpoint(0, 1, out d) != 0) return list;
    var iid = typeof(IMSessionManager2).GUID; object o;
    Marshal.ThrowExceptionForHR(d.Activate(ref iid, 23, IntPtr.Zero, out o));
    IMSessionEnumerator e; Marshal.ThrowExceptionForHR(((IMSessionManager2)o).GetSessionEnumerator(out e));
    int n; e.GetCount(out n);
    for (int i = 0; i < n; i++) { IMSessionControl2 s; if (e.GetSession(i, out s) == 0 && s != null) list.Add(s); }
    return list;
  }
  static string Key(IMSessionControl2 s) {
    if (s.IsSystemSoundsSession() == 0) return "sys";
    int pid; s.GetProcessId(out pid); return pid.ToString();
  }
  static string Inst(IMSessionControl2 s) { string id; s.GetSessionInstanceIdentifier(out id); return id ?? ""; }
  static bool Matches(IMSessionControl2 s, string keys) { return Array.IndexOf(keys.Split(','), Key(s)) >= 0; }
  static float ChannelLevel(IMChannelVolume cv) {
    int n; cv.GetChannelCount(out n); float m = 0;
    for (int i = 0; i < n; i++) { float v; cv.GetChannelVolume(i, out v); m = Math.Max(m, v); }
    return m;
  }
  static void SetChannels(IMChannelVolume cv, float v) {
    var g = Guid.Empty; int n; cv.GetChannelCount(out n);
    for (int i = 0; i < n; i++) cv.SetChannelVolume(i, v, ref g);
  }
  static void Read(IMSessionControl2 s, out float vol, out bool mute) {
    var sv = s as IMSimpleVolume;
    if (sv != null) { sv.GetMasterVolume(out vol); sv.GetMute(out mute); return; }
    float keep;
    if (saved.TryGetValue(Inst(s), out keep)) { vol = keep; mute = true; return; }
    vol = ChannelLevel((IMChannelVolume)s); mute = false;
  }
  // Una fila por proceso: clave, volumen (0-100), silenciada (0/1), pico (0-100), activa (0/1).
  public static List<string[]> List(bool peaksOnly) {
    var rows = new Dictionary<string, float[]>();
    foreach (var s in Sessions()) {
      try {
        int state; s.GetState(out state);
        if (state == 2) continue;
        string k = Key(s);
        float vol = 1, peak = 0; bool mute = false;
        if (!peaksOnly) Read(s, out vol, out mute);
        ((IMMeter)s).GetPeakValue(out peak);
        float[] r;
        if (!rows.TryGetValue(k, out r)) { r = new float[] { 0, 1, 0, 0 }; rows[k] = r; }
        r[0] = Math.Max(r[0], vol); r[1] = (r[1] == 1 && mute) ? 1 : 0; r[2] = Math.Max(r[2], peak); r[3] = Math.Max(r[3], state == 1 ? 1 : 0);
      } catch { }
    }
    var list = new List<string[]>();
    foreach (var kv in rows) {
      var r = kv.Value;
      list.Add(new string[] { kv.Key, ((int)Math.Round(r[0] * 100)).ToString(), ((int)r[1]).ToString(), ((int)Math.Round(r[2] * 100)).ToString(), ((int)r[3]).ToString() });
    }
    return list;
  }
  public static void SetVolume(string keys, float v) {
    var g = Guid.Empty;
    foreach (var s in Sessions()) {
      if (!Matches(s, keys)) continue;
      var sv = s as IMSimpleVolume;
      if (sv != null) { sv.SetMasterVolume(v, ref g); if (v > 0) sv.SetMute(false, ref g); continue; }
      saved.Remove(Inst(s)); // mover la barra quita el silencio
      SetChannels((IMChannelVolume)s, v);
    }
  }
  public static void SetMute(string keys, bool m) {
    var g = Guid.Empty;
    foreach (var s in Sessions()) {
      if (!Matches(s, keys)) continue;
      var sv = s as IMSimpleVolume;
      if (sv != null) { sv.SetMute(m, ref g); continue; }
      var cv = (IMChannelVolume)s; string inst = Inst(s); float keep;
      if (m && !saved.ContainsKey(inst)) { saved[inst] = ChannelLevel(cv); SetChannels(cv, 0); }
      else if (!m && saved.TryGetValue(inst, out keep)) { saved.Remove(inst); SetChannels(cv, keep); }
    }
  }
}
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
$script:procs = @{}
function ProcInfo($id) {
  if ($script:procs.ContainsKey($id)) { return $script:procs[$id] }
  $info = $null
  try {
    $p = Get-Process -Id ([int]$id) -ErrorAction Stop
    $name = $p.Description; if (-not $name) { $name = $p.ProcessName }
    $info = @{ name = $name; path = $p.Path; exe = $p.ProcessName }
  } catch { }
  $script:procs[$id] = $info
  $info
}
function Mixer($peaksOnly) {
  $rows = @()
  foreach ($r in [MascotaMixer]::List($peaksOnly)) {
    if ($peaksOnly) { $rows += ,@($r[0], [int]$r[3]); continue }
    $o = @{ key = $r[0]; vol = [int]$r[1]; mute = ($r[2] -eq '1'); peak = [int]$r[3]; active = ($r[4] -eq '1') }
    if ($r[0] -ne 'sys') {
      $i = ProcInfo $r[0]
      if (-not $i) { continue } # el proceso ya no existe
      $o.name = $i.name; $o.path = $i.path; $o.exe = $i.exe
    }
    $rows += $o
  }
  ,$rows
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
    } elseif ($c -eq 'mixer') {
      [Console]::Out.WriteLine((Json (Mixer $false)))
    } elseif ($c -eq 'peaks') {
      [Console]::Out.WriteLine((Json (Mixer $true)))
    } elseif ($c -match '^appvol (sys|\d{1,7}(,\d{1,7}){0,7}) (\d{1,3})$') {
      [MascotaMixer]::SetVolume($Matches[1], [Math]::Min(100, [int]$Matches[3]) / 100)
      [Console]::Out.WriteLine('ok')
    } elseif ($c -match '^appmute (sys|\d{1,7}(,\d{1,7}){0,7}) (0|1)$') {
      [MascotaMixer]::SetMute($Matches[1], $Matches[3] -eq '1')
      [Console]::Out.WriteLine('ok')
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

/** Respuesta de "mixer" -> apps (las del mismo programa, juntas), por nombre. */
export function parseMixer(line: string): MixerApp[] {
  const r = json(line)
  if (!Array.isArray(r)) return []
  const pct = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(Math.min(Math.max(v, 0), 100)) : 0)
  const byName = new Map<string, MixerApp>()
  for (const o of r.filter(isObj)) {
    if (typeof o.key !== 'string' || !/^(sys|\d{1,7})$/.test(o.key)) continue
    const sys = o.key === 'sys'
    const name = sys ? null : (shortText(o.name) ?? shortText(o.exe) ?? '?')
    const path = !sys && typeof o.path === 'string' && /^[a-zA-Z]:\\/.test(o.path) && o.path.length < 400 ? o.path : null
    const app: MixerApp = { key: o.key, name, path, volume: pct(o.vol), muted: o.mute === true, peak: pct(o.peak), active: o.active === true }
    const id = sys ? 'sys' : `${name}|${path ?? ''}`.toLowerCase()
    const prev = byName.get(id)
    if (!prev) byName.set(id, app)
    else if (prev.key.split(',').length < 8) {
      byName.set(id, {
        ...prev,
        key: `${prev.key},${app.key}`,
        volume: Math.max(prev.volume, app.volume),
        muted: prev.muted && app.muted,
        peak: Math.max(prev.peak, app.peak),
        active: prev.active || app.active
      })
    }
  }
  // Por nombre (un orden fijo: si fuera por lo que suena, las filas saltarían de sitio);
  // los sonidos del sistema, al final.
  return [...byName.values()]
    .sort((a, b) => Number(a.key === 'sys') - Number(b.key === 'sys') || (a.name ?? '').localeCompare(b.name ?? ''))
    .slice(0, 16)
}

/** Respuesta de "peaks" -> pico por proceso ("1234" -> 0-100). */
export function parsePeaks(line: string): Map<string, number> {
  const r = json(line)
  const out = new Map<string, number>()
  if (!Array.isArray(r)) return out
  for (const row of r) {
    if (Array.isArray(row) && typeof row[0] === 'string' && /^(sys|\d{1,7})$/.test(row[0]) && typeof row[1] === 'number') {
      out.set(row[0], Math.round(Math.min(Math.max(row[1], 0), 100)))
    }
  }
  return out
}

/** La orden fija para el script, o null si el cambio no es válido. */
export function pcCommand(change: PcChange): string | null {
  switch (change.kind) {
    case 'app-volume':
      return APP_KEY.test(change.key) && Number.isFinite(change.level) ? `appvol ${change.key} ${Math.round(Math.min(Math.max(change.level, 0), 100))}` : null
    case 'app-mute':
      return APP_KEY.test(change.key) ? `appmute ${change.key} ${change.on ? 1 : 0}` : null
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
/**
 * Apps silenciadas desde el mezclador. Donde Windows solo deja el volumen por
 * canales, silenciar es ponerlos a 0 y el nivel anterior lo guarda el
 * PowerShell: mientras haya alguna, no se cierra por inactividad, y al cerrarse
 * se les devuelve el sonido (para que no se queden mudas sin saber por qué).
 */
const mutedApps = new Set<string>()

function stop(): void {
  const proc = child
  child = null
  // Las órdenes se atienden en orden antes de ver que la entrada se cerró.
  for (const key of mutedApps) proc?.stdin?.write(`appmute ${key} 0\n`)
  mutedApps.clear()
  proc?.stdin?.end()
  setTimeout(() => proc?.kill(), 2000)
  while (waiting.length) waiting.shift()!(null)
}

function ensure(): ChildProcess | null {
  if (child) return child
  if (process.platform !== 'win32') return null
  const ps = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  // El script no cabe en la línea de órdenes (máximo 32 767 caracteres): va en una
  // variable de entorno que solo ve este PowerShell, y un arranque corto lo ejecuta.
  const boot = '$s = $env:MASCOTA_PC_SCRIPT; Remove-Item Env:MASCOTA_PC_SCRIPT; Invoke-Expression $s'
  const encoded = Buffer.from(boot, 'utf16le').toString('base64')
  const proc = spawn(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...process.env, MASCOTA_PC_SCRIPT: SCRIPT }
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
  idleTimer = setTimeout(function idle() {
    if (mutedApps.size) idleTimer = setTimeout(idle, IDLE_MS)
    else stop()
  }, IDLE_MS)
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

export async function listMixer(): Promise<MixerApp[]> {
  const line = await send('mixer')
  return line ? parseMixer(line) : []
}

export async function mixerPeaks(): Promise<Map<string, number>> {
  const line = await send('peaks')
  return line ? parsePeaks(line) : new Map()
}

export async function listBtDevices(): Promise<BtDevice[]> {
  const line = await send('btdevices')
  return line ? parseBtDevices(line) : []
}

/** Cambia algo del PC. true si salió bien. */
export async function changePc(change: PcChange): Promise<boolean> {
  const command = pcCommand(change)
  if (!command) return false
  const ok = (await send(command)) === 'ok'
  if (ok && change.kind === 'app-mute') {
    if (change.on) mutedApps.add(change.key)
    else mutedApps.delete(change.key)
  }
  if (ok && change.kind === 'app-volume' && change.level > 0) mutedApps.delete(change.key)
  return ok
}

/** Al salir de la app. */
export function stopPcControls(): void {
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = null
  if (child) stop()
}
