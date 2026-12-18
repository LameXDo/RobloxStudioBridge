'use strict';
// Works with Roblox Studio's window in the background, without taking the user's mouse or keyboard: finds the game
// view and Studio's device bar (the phone / desktop / console / VR picker above the game view), captures them,
// sends clicks, keys and mouse-wheel turns to them as window messages, and reads Studio's popup lists with Windows'
// built-in text recognition. One small PowerShell helper runs while this is in use and quits after a minute idle.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { decodePng } = require('./png');

const HELPER = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Drawing
if (-not ('RsbView' -as [type])) {
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
public static class RsbView {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr p, EnumProc f, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] static extern IntPtr GetParent(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint f);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint type);
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr c);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int a, out RECT r, int s);

  static void Dpi() { try { SetThreadDpiAwarenessContext(new IntPtr(-4)); } catch {} }
  static string Esc(string s) {
    var sb = new StringBuilder("\"");
    foreach (char c in s) { if (c == '"' || c == '\\') sb.Append('\\').Append(c); else if (c < 32) sb.AppendFormat("\\u{0:x4}", (int)c); else sb.Append(c); }
    return sb.Append('"').ToString();
  }
  static string Box(RECT r) { return "[" + r.L + "," + r.T + "," + (r.R - r.L) + "," + (r.B - r.T) + "]"; }
  static string Cls(IntPtr h) { var c = new StringBuilder(256); GetClassName(h, c, 256); return c.ToString(); }
  static int Depth(IntPtr h, IntPtr top) { int d = 0; while (h != IntPtr.Zero && h != top && d < 80) { h = GetParent(h); d++; } return d; }
  static IntPtr Pos(int x, int y) { return (IntPtr)(((y & 0xFFFF) << 16) | (x & 0xFFFF)); }

  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int ht, uint flags);

  // A minimized Studio draws nothing. Un-minimize its windows (of pid, or all Studios) without focusing them and put
  // them behind every other window, so they draw again but do not come up in front of the user.
  public static string Restore(int pid, string hint) {
    var pids = new HashSet<uint>();
    if (pid > 0) pids.Add((uint)pid); else foreach (var p in Process.GetProcessesByName("RobloxStudioBeta")) pids.Add((uint)p.Id);
    int n = 0;
    EnumWindows((h, l) => {
      uint wp; GetWindowThreadProcessId(h, out wp);
      if (!pids.Contains(wp) || !IsWindowVisible(h) || !IsIconic(h) || GetWindow(h, 4) != IntPtr.Zero) return true;
      var sb = new StringBuilder(512); GetWindowText(h, sb, 512);
      if (sb.Length == 0) return true;
      if (hint.Length > 0 && pid == 0 && sb.ToString().IndexOf(hint, StringComparison.OrdinalIgnoreCase) < 0) return true;
      ShowWindow(h, 4); // SW_SHOWNOACTIVATE
      SetWindowPos(h, new IntPtr(1), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010); // HWND_BOTTOM, no size/move/activate
      n++;
      return true;
    }, IntPtr.Zero);
    return "{\"restored\":" + n + "}";
  }

  // Running Studio processes (a multiplayer playtest opens one window per player and one for the server).
  public static string Procs() {
    var sb = new StringBuilder("[");
    foreach (var p in Process.GetProcessesByName("RobloxStudioBeta")) {
      if (sb.Length > 1) sb.Append(",");
      string t = ""; try { t = p.MainWindowTitle ?? ""; } catch {}
      sb.Append("{\"pid\":" + p.Id + ",\"title\":" + Esc(t) + "}");
    }
    return sb.Append("]").ToString();
  }

  // Studio's main window, its game view (the deepest large child window), the device bar just above the view, and
  // any open popup list.
  public static string Find(int pid, string hint) {
    Dpi();
    var pids = new HashSet<uint>();
    if (pid > 0) pids.Add((uint)pid); else foreach (var p in Process.GetProcessesByName("RobloxStudioBeta")) pids.Add((uint)p.Id);
    if (pids.Count == 0) return "{\"error\":\"not_running\"}";
    IntPtr main = IntPtr.Zero; long best = -1; string title = ""; bool sawMin = false; uint mainPid = 0;
    EnumWindows((h, l) => {
      uint wp; GetWindowThreadProcessId(h, out wp);
      if (!pids.Contains(wp) || !IsWindowVisible(h) || GetWindow(h, 4) != IntPtr.Zero) return true;
      var sb = new StringBuilder(512); GetWindowText(h, sb, 512);
      string t = sb.ToString();
      if (t.Length == 0) return true;
      if (IsIconic(h)) { sawMin = true; return true; }
      RECT r; GetWindowRect(h, out r);
      long area = (long)(r.R - r.L) * (r.B - r.T);
      if (area < 200 * 200) return true;
      long score = area;
      if (hint.Length > 0 && t.IndexOf(hint, StringComparison.OrdinalIgnoreCase) >= 0) score += 1L << 40;
      if (score > best) { best = score; main = h; title = t; mainPid = wp; }
      return true;
    }, IntPtr.Zero);
    if (main == IntPtr.Zero) return sawMin ? "{\"error\":\"minimized\"}" : "{\"error\":\"no_window\"}";
    RECT mr; GetWindowRect(main, out mr);
    var kids = new List<IntPtr>();
    EnumChildWindows(main, (h, l) => { kids.Add(h); return true; }, IntPtr.Zero);
    IntPtr view = IntPtr.Zero; int viewDepth = -1; long viewArea = 0; RECT vr = new RECT();
    foreach (var h in kids) {
      if (!IsWindowVisible(h)) continue;
      RECT r; GetWindowRect(h, out r);
      int w = r.R - r.L, ht = r.B - r.T;
      if (w < 200 || ht < 150) continue;
      int d = Depth(h, main); long a = (long)w * ht;
      if (d > viewDepth || (d == viewDepth && a > viewArea)) { view = h; viewDepth = d; viewArea = a; vr = r; }
    }
    // The part of the view that is on screen: a device bigger than the panel (e.g. a 1920x1080 console) makes the view
    // window larger than its panel, which scrolls it.
    RECT vis = vr;
    for (IntPtr p = view == IntPtr.Zero ? IntPtr.Zero : GetParent(view); p != IntPtr.Zero; p = GetParent(p)) {
      RECT pr; GetWindowRect(p, out pr);
      vis.L = Math.Max(vis.L, pr.L); vis.T = Math.Max(vis.T, pr.T); vis.R = Math.Min(vis.R, pr.R); vis.B = Math.Min(vis.B, pr.B);
      if (p == main) break;
    }
    // The device bar sits just above the game panel. The view may be the whole panel (desktop) or a smaller emulated
    // device screen inside it (a phone), so look above the view, then above each window that contains it.
    IntPtr bar = IntPtr.Zero; int barDepth = -1; RECT br = new RECT();
    RECT zone = vis;
    for (IntPtr a = view; a != IntPtr.Zero && bar == IntPtr.Zero; a = GetParent(a)) {
      if (a != view) {
        RECT ar; GetWindowRect(a, out ar);
        zone.L = Math.Max(ar.L, mr.L); zone.T = Math.Max(ar.T, mr.T); zone.R = Math.Min(ar.R, mr.R); zone.B = Math.Min(ar.B, mr.B);
      }
      int vw = zone.R - zone.L;
      foreach (var h in kids) {
        if (!IsWindowVisible(h)) continue;
        RECT r; GetWindowRect(h, out r);
        int w = r.R - r.L, ht = r.B - r.T;
        if (ht < 26 || ht > 60 || w < vw * 0.8) continue;
        if (r.B > zone.T + 2 || r.B < zone.T - 70 || r.R < zone.L || r.L > zone.R) continue;
        int d = Depth(h, main);
        if (bar == IntPtr.Zero || r.B > br.B || (r.B == br.B && d > barDepth)) { bar = h; barDepth = d; br = r; }
      }
      if (a == main) break;
    }
    var pops = new StringBuilder();
    EnumWindows((h, l) => {
      uint wp; GetWindowThreadProcessId(h, out wp);
      if (wp != mainPid || h == main || !IsWindowVisible(h)) return true;
      string c = Cls(h);
      if (c.IndexOf("Popup", StringComparison.OrdinalIgnoreCase) < 0 && c.IndexOf("ToolTip", StringComparison.OrdinalIgnoreCase) < 0) return true;
      RECT r; GetWindowRect(h, out r);
      if (r.R - r.L < 60 || r.B - r.T < 40) return true;
      if (pops.Length > 0) pops.Append(",");
      pops.Append("{\"hwnd\":" + h.ToInt64() + ",\"rect\":" + Box(r) + ",\"class\":" + Esc(c) + "}");
      return true;
    }, IntPtr.Zero);
    return "{\"pid\":" + mainPid + ",\"main\":" + main.ToInt64() + ",\"title\":" + Esc(title) + ",\"rect\":" + Box(mr)
      + ",\"view\":" + (view == IntPtr.Zero ? "null" : "{\"hwnd\":" + view.ToInt64() + ",\"rect\":" + Box(vr) + ",\"visible\":" + Box(vis) + "}")
      + ",\"bar\":" + (bar == IntPtr.Zero ? "null" : "{\"hwnd\":" + bar.ToInt64() + ",\"rect\":" + Box(br) + "}")
      + ",\"popups\":[" + pops + "]}";
  }

  // A picture of window h (drawn by the window itself, so covered windows work); x,y,w,h = the part to keep in screen
  // pixels (w = 0: the whole window). maxW scales it down.
  public static string Capture(IntPtr h, int x, int y, int w, int ht, string outPath, int maxW) {
    Dpi();
    if (!IsWindow(h)) return "{\"error\":\"no_window\"}";
    RECT wr; GetWindowRect(h, out wr);
    int ww = wr.R - wr.L, wh = wr.B - wr.T;
    if (ww <= 0 || wh <= 0) return "{\"error\":\"no_window\"}";
    using (var bmp = new Bitmap(ww, wh, PixelFormat.Format32bppArgb)) {
      using (var g = Graphics.FromImage(bmp)) {
        IntPtr dc = g.GetHdc();
        bool ok = PrintWindow(h, dc, 2);
        g.ReleaseHdc(dc);
        if (!ok) return "{\"error\":\"printwindow_failed\"}";
      }
      var whole = new Rectangle(0, 0, ww, wh);
      Rectangle crop = whole;
      if (w > 0 && ht > 0) crop = new Rectangle(x - wr.L, y - wr.T, w, ht);
      else {
        RECT fr;
        if (DwmGetWindowAttribute(h, 9, out fr, Marshal.SizeOf(typeof(RECT))) == 0) {
          var c = new Rectangle(fr.L - wr.L, fr.T - wr.T, fr.R - fr.L, fr.B - fr.T);
          c.Intersect(whole);
          if (c.Width > 50 && c.Height > 30) crop = c;
        }
      }
      crop.Intersect(whole);
      if (crop.Width < 1 || crop.Height < 1) return "{\"error\":\"empty_area\"}";
      double scale = maxW > 0 && crop.Width > maxW ? (double)maxW / crop.Width : 1.0;
      int ow = Math.Max(1, (int)Math.Round(crop.Width * scale)), oh = Math.Max(1, (int)Math.Round(crop.Height * scale));
      using (var outBmp = new Bitmap(ow, oh, PixelFormat.Format24bppRgb)) {
        using (var g2 = Graphics.FromImage(outBmp)) {
          g2.InterpolationMode = scale == 1.0 ? InterpolationMode.NearestNeighbor : InterpolationMode.HighQualityBicubic;
          g2.PixelOffsetMode = PixelOffsetMode.Half;
          g2.DrawImage(bmp, new Rectangle(0, 0, ow, oh), crop, GraphicsUnit.Pixel);
        }
        outBmp.Save(outPath, ImageFormat.Png);
      }
      return "{\"w\":" + ow + ",\"h\":" + oh + ",\"rect\":[" + (crop.X + wr.L) + "," + (crop.Y + wr.T) + "," + crop.Width + "," + crop.Height + "],\"scale\":" + scale.ToString(CultureInfo.InvariantCulture) + "}";
    }
  }

  // Mouse click(s) at x,y in the window's own (client) pixels. button 1 = left, 2 = right, 0 = only move there.
  public static string Click(IntPtr h, int x, int y, int button, int count) {
    if (!IsWindow(h)) return "{\"error\":\"no_window\"}";
    IntPtr at = Pos(x, y);
    PostMessage(h, 0x0200, IntPtr.Zero, at);
    Thread.Sleep(40);
    if (button == 0) return "{\"ok\":true}";
    uint down = button == 2 ? 0x0204u : 0x0201u, up = button == 2 ? 0x0205u : 0x0202u;
    IntPtr held = (IntPtr)(button == 2 ? 2 : 1);
    for (int i = 0; i < Math.Max(1, count); i++) {
      PostMessage(h, down, held, at);
      Thread.Sleep(50);
      PostMessage(h, up, IntPtr.Zero, at);
      Thread.Sleep(50);
    }
    return "{\"ok\":true}";
  }

  // Mouse drag from (x1,y1) to (x2,y2) in client pixels, in steps.
  public static string Drag(IntPtr h, int x1, int y1, int x2, int y2, int steps) {
    if (!IsWindow(h)) return "{\"error\":\"no_window\"}";
    PostMessage(h, 0x0200, IntPtr.Zero, Pos(x1, y1));
    Thread.Sleep(30);
    PostMessage(h, 0x0201, (IntPtr)1, Pos(x1, y1));
    steps = Math.Max(1, Math.Min(60, steps));
    for (int i = 1; i <= steps; i++) {
      Thread.Sleep(16);
      PostMessage(h, 0x0200, (IntPtr)1, Pos(x1 + (x2 - x1) * i / steps, y1 + (y2 - y1) * i / steps));
    }
    Thread.Sleep(30);
    PostMessage(h, 0x0202, IntPtr.Zero, Pos(x2, y2));
    return "{\"ok\":true}";
  }

  // Mouse wheel at screen pixels sx,sy (delta 120 = one notch up, -120 down).
  public static string Wheel(IntPtr h, int sx, int sy, int delta) {
    if (!IsWindow(h)) return "{\"error\":\"no_window\"}";
    PostMessage(h, 0x020A, (IntPtr)((delta & 0xFFFF) << 16), Pos(sx, sy));
    return "{\"ok\":true}";
  }

  // A key press (virtual-key code), held for holdMs.
  public static string Key(IntPtr h, int vk, int holdMs) {
    if (!IsWindow(h)) return "{\"error\":\"no_window\"}";
    uint sc = MapVirtualKey((uint)vk, 0);
    PostMessage(h, 0x0100, (IntPtr)vk, (IntPtr)(int)(1 | (sc << 16)));
    Thread.Sleep(Math.Max(30, Math.Min(10000, holdMs)));
    PostMessage(h, 0x0101, (IntPtr)vk, (IntPtr)unchecked((int)(0xC0000001u | (sc << 16))));
    return "{\"ok\":true}";
  }
}
'@
}

$script:ocrReady = $false
function Wait-WinRt($op, [Type]$type) {
  $task = $script:asTask.MakeGenericMethod($type).Invoke($null, @($op))
  $task.Wait(-1) | Out-Null
  $task.Result
}
function Read-Text([string]$file) {
  if (-not $script:ocrReady) {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
    $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType = WindowsRuntime]
    $null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
    $script:asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation` + '`' + String.raw`1' } | Select-Object -First 1
    $script:engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
    if ($null -eq $script:engine) { throw 'Windows text recognition is not available (no OCR language installed)' }
    $script:ocrReady = $true
  }
  $f = Wait-WinRt ([Windows.Storage.StorageFile]::GetFileFromPathAsync($file)) ([Windows.Storage.StorageFile])
  $s = Wait-WinRt ($f.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  try {
    $d = Wait-WinRt ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($s)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $b = Wait-WinRt ($d.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
    $r = Wait-WinRt ($script:engine.RecognizeAsync($b)) ([Windows.Media.Ocr.OcrResult])
  } finally { $s.Dispose() }
  $lines = @(foreach ($l in $r.Lines) {
    $x1 = 1e9; $y1 = 1e9; $x2 = -1e9; $y2 = -1e9
    foreach ($w in $l.Words) {
      $q = $w.BoundingRect
      if ($q.X -lt $x1) { $x1 = $q.X }; if ($q.Y -lt $y1) { $y1 = $q.Y }
      if ($q.X + $q.Width -gt $x2) { $x2 = $q.X + $q.Width }; if ($q.Y + $q.Height -gt $y2) { $y2 = $q.Y + $q.Height }
    }
    [ordered]@{ text = $l.Text; x = [int]$x1; y = [int]$y1; w = [int]($x2 - $x1); h = [int]($y2 - $y1) }
  })
  return (ConvertTo-Json -Compress -Depth 3 -InputObject $lines)
}

[Console]::Out.WriteLine('{"ready":true}')
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line.Trim() -eq '') { continue }
  $id = 0
  try {
    $q = ConvertFrom-Json $line
    $id = [int]$q.id
    $res = switch ([string]$q.cmd) {
      'find' { [RsbView]::Find([int]$q.pid, [string]$q.title) }
      'restore' { [RsbView]::Restore([int]$q.pid, [string]$q.title) }
      'procs' { [RsbView]::Procs() }
      'capture' { [RsbView]::Capture([IntPtr][long]$q.hwnd, [int]$q.x, [int]$q.y, [int]$q.w, [int]$q.h, [string]$q.out, [int]$q.maxw) }
      'click' { [RsbView]::Click([IntPtr][long]$q.hwnd, [int]$q.x, [int]$q.y, [int]$q.button, [int]$q.count) }
      'drag' { [RsbView]::Drag([IntPtr][long]$q.hwnd, [int]$q.x1, [int]$q.y1, [int]$q.x2, [int]$q.y2, [int]$q.steps) }
      'wheel' { [RsbView]::Wheel([IntPtr][long]$q.hwnd, [int]$q.x, [int]$q.y, [int]$q.delta) }
      'key' { [RsbView]::Key([IntPtr][long]$q.hwnd, [int]$q.vk, [int]$q.hold) }
      'ocr' { Read-Text ([string]$q.file) }
      default { throw "unknown command $($q.cmd)" }
    }
    [Console]::Out.WriteLine('{"id":' + $id + ',"ok":true,"result":' + $res + '}')
  } catch {
    $msg = $_.Exception.Message -replace '\\', '\\' -replace '"', '\"' -replace '[\r\n\t]+', ' '
    [Console]::Out.WriteLine('{"id":' + $id + ',"ok":false,"error":"' + $msg + '"}')
  }
}
`;

const PROBLEMS = {
  not_running: 'Roblox Studio is not running',
  minimized: 'Roblox Studio is minimized. Restore its window (it can stay behind other windows) and try again',
  no_window: 'Roblox Studio has no window that can be used',
  printwindow_failed: 'Roblox Studio could not be captured',
  empty_area: 'that part of Studio is not on its window',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DEVICE_TYPES = ['phone', 'desktop', 'console', 'vr'];
const HEADINGS = new Set(['desktop computer', 'flagship', 'mid-range', 'midrange', 'low-end', 'lowend', 'budget', 'console', 'vr', 'manage devices', 'phone', 'tablet']);

// Runs of columns that differ from the background colour (buttons and icons on a bar), merged across small gaps.
function columnRuns(img, { threshold = 18, gap = 6, from = 0.15, to = 0.85 } = {}) {
  const { width: w, height: h, rgba } = img;
  const at = (x, y) => (y * w + x) * 4;
  const b = at(w >> 1, h >> 1);
  const bg = [rgba[b], rgba[b + 1], rgba[b + 2]];
  const busy = new Uint8Array(w);
  for (let x = 0; x < w; x++) {
    for (let y = Math.floor(h * from); y < Math.ceil(h * to); y++) {
      const i = at(x, y);
      if (Math.abs(rgba[i] - bg[0]) + Math.abs(rgba[i + 1] - bg[1]) + Math.abs(rgba[i + 2] - bg[2]) > threshold) {
        busy[x] = 1;
        break;
      }
    }
  }
  const runs = [];
  let start = -1;
  let last = -100;
  for (let x = 0; x < w; x++) {
    if (!busy[x]) continue;
    if (start < 0 || x - last > gap) {
      if (start >= 0) runs.push({ x1: start, x2: last });
      start = x;
    }
    last = x;
  }
  if (start >= 0) runs.push({ x1: start, x2: last });
  return runs.map((r) => ({ ...r, w: r.x2 - r.x1 + 1, cx: Math.round((r.x1 + r.x2) / 2) }));
}

// Bounding box of the pixels close to one colour.
function colorBox(img, [r, g, b], tolerance = 40) {
  const { width: w, height: h, rgba } = img;
  let x1 = w;
  let y1 = h;
  let x2 = -1;
  let y2 = -1;
  let count = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      if (Math.abs(rgba[i] - r) + Math.abs(rgba[i + 1] - g) + Math.abs(rgba[i + 2] - b) <= tolerance) {
        count++;
        if (x < x1) x1 = x;
        if (x > x2) x2 = x;
        if (y < y1) y1 = y;
        if (y > y2) y2 = y;
      }
    }
  }
  return count ? { x: x1, y: y1, w: x2 - x1 + 1, h: y2 - y1 + 1, count } : null;
}

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');

// OCR lines of a device list -> [{name, size:[w,h]|null, x, y}] (positions inside the list window).
function parseDeviceList(lines, listWidth) {
  const sizeRe = /(\d{3,4})\s*[x×*]?\s*(\d{3,4})\s*$/;
  const names = [];
  const sizes = [];
  for (const l of lines) {
    const text = String(l.text || '').trim();
    const m = text.match(sizeRe);
    if (l.x > listWidth * 0.55 && m) sizes.push({ size: [Number(m[1]), Number(m[2])], y: l.y + l.h / 2 });
    else if (m && m.index > 0) names.push({ name: text.slice(0, m.index).trim(), size: [Number(m[1]), Number(m[2])], x: l.x, y: l.y + l.h / 2 });
    else names.push({ name: text, size: null, x: l.x, y: l.y + l.h / 2 });
  }
  for (const n of names) {
    if (n.size) continue;
    const s = sizes.find((q) => Math.abs(q.y - n.y) <= 7);
    if (s) {
      n.size = s.size;
      s.used = true;
    }
  }
  const items = names
    .filter((n) => n.name && !HEADINGS.has(n.name.toLowerCase()) && n.y > 30)
    .map((n) => ({ name: n.name.replace(/[„.…]+$/, '').replace(/^IPhone/, 'iPhone').replace(/^IPad/, 'iPad').trim(), size: n.size, x: n.x, y: n.y }));
  // a row whose name could not be read, but whose size could
  for (const s of sizes) if (!s.used) items.push({ name: '', size: s.size, x: 30, y: s.y });
  return items.sort((a, b) => a.y - b.y);
}

function findDevice(items, want) {
  const wantSize = String(want).match(/^\s*(\d{3,4})\s*[x×*, ]\s*(\d{3,4})\s*$/);
  if (wantSize) {
    const a = Number(wantSize[1]);
    const b = Number(wantSize[2]);
    return items.find((i) => i.size && ((i.size[0] === a && i.size[1] === b) || (i.size[0] === b && i.size[1] === a))) || null;
  }
  const w = norm(want);
  if (!w) return null;
  return (
    items.find((i) => norm(i.name) === w) ||
    items.find((i) => norm(i.name).startsWith(w)) ||
    items.find((i) => w.startsWith(norm(i.name)) && norm(i.name).length >= 4) ||
    items.find((i) => norm(i.name).includes(w)) ||
    null
  );
}

function createStudioView({ log = () => {}, idleMs = 60000 } = {}) {
  let child = null;
  let starting = null;
  let buf = '';
  let nextId = 1;
  let idleTimer = null;
  const pending = new Map();
  let scriptFile = null;

  function helperFile() {
    if (scriptFile && fs.existsSync(scriptFile)) return scriptFile;
    const hash = crypto.createHash('sha1').update(HELPER).digest('hex').slice(0, 12);
    scriptFile = path.join(os.tmpdir(), `robloxstudio-bridge-view-${hash}.ps1`);
    // with a byte order mark, so Windows PowerShell reads the script as UTF-8
    if (!fs.existsSync(scriptFile)) fs.writeFileSync(scriptFile, String.fromCharCode(0xfeff) + HELPER, 'utf8');
    return scriptFile;
  }

  function start() {
    if (starting) return starting;
    starting = new Promise((resolve, reject) => {
      let started = false;
      let errText = '';
      const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helperFile()], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      child = p;
      const timer = setTimeout(() => {
        if (!started) {
          reject(new Error('the Studio window helper did not start'));
          try {
            p.kill();
          } catch {}
        }
      }, 60000);
      p.stdout.setEncoding('utf8');
      p.stdout.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line) continue;
          let msg;
          try {
            msg = JSON.parse(line.replace(/^﻿/, ''));
          } catch {
            log(`studio window helper: ${line.slice(0, 200)}`);
            continue;
          }
          if (msg.ready) {
            started = true;
            clearTimeout(timer);
            resolve();
            continue;
          }
          const pend = pending.get(msg.id);
          if (!pend) continue;
          pending.delete(msg.id);
          clearTimeout(pend.timer);
          if (msg.ok) pend.resolve(msg.result);
          else pend.reject(new Error(msg.error));
        }
      });
      p.stderr.setEncoding('utf8');
      p.stderr.on('data', (d) => {
        errText = (errText + d).slice(-3000);
      });
      p.on('error', (e) => {
        errText += e.message;
      });
      p.on('exit', () => {
        child = null;
        starting = null;
        buf = '';
        const why = errText.trim() ? `: ${errText.trim().slice(-300)}` : '';
        for (const [, pend] of pending) {
          clearTimeout(pend.timer);
          pend.reject(new Error(`the Studio window helper stopped${why}`));
        }
        pending.clear();
        if (!started) {
          clearTimeout(timer);
          reject(new Error(`the Studio window helper could not start${why}`));
        }
      });
    });
    return starting;
  }

  function stop() {
    clearTimeout(idleTimer);
    const c = child;
    if (!c) return;
    try {
      c.stdin.end();
    } catch {}
    setTimeout(() => {
      try {
        c.kill();
      } catch {}
    }, 3000).unref();
  }

  async function call(cmd, args = {}, timeoutMs = 30000) {
    if (process.platform !== 'win32') throw new Error("Working with Studio's window is only available on Windows.");
    await start();
    const id = nextId++;
    const result = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`the Studio window helper timed out (${cmd})`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
    });
    child.stdin.write(JSON.stringify({ id, cmd, ...args }) + '\n');
    clearTimeout(idleTimer);
    idleTimer = setTimeout(stop, idleMs);
    if (idleTimer.unref) idleTimer.unref();
    const r = await result;
    if (r && r.error) throw new Error(PROBLEMS[r.error] || r.error);
    return r;
  }

  const tmpPng = () => path.join(os.tmpdir(), `robloxstudio-bridge-view-${crypto.randomUUID()}.png`);

  // Studio's windows. hint = text in the window title (the place name) to pick the right Studio, or { pid }.
  const findArgs = (hint) => (hint && typeof hint === 'object' ? { pid: hint.pid || 0, title: hint.title || '' } : { pid: 0, title: hint || '' });
  const locate = async (hint) => {
    try {
      return await call('find', findArgs(hint));
    } catch (e) {
      if (e.message !== PROBLEMS.minimized) throw e;
      // minimized: bring it back behind the other windows (no focus) and look again once it has drawn
      await call('restore', findArgs(hint));
      log('Roblox Studio was minimized: restored it behind the other windows');
      await sleep(1200);
      return call('find', findArgs(hint));
    }
  };
  const processes = async () => {
    const r = await call('procs');
    return Array.isArray(r) ? r : r ? [r] : [];
  };

  // Picture of a window, or of a screen rectangle [x, y, w, h] of it -> { png (Buffer), w, h, rect, scale }.
  async function capture(hwnd, rect, maxWidth = 0) {
    const out = tmpPng();
    try {
      const r = await call('capture', { hwnd, x: rect ? rect[0] : 0, y: rect ? rect[1] : 0, w: rect ? rect[2] : 0, h: rect ? rect[3] : 0, out, maxw: maxWidth || 0 });
      return { ...r, png: fs.readFileSync(out) };
    } finally {
      fs.rm(out, { force: true }, () => {});
    }
  }

  // Text in a window (Studio's popup lists). rect = the window's own rect, so positions are window pixels.
  async function readText(hwnd, rect) {
    const out = tmpPng();
    try {
      const r = await call('capture', { hwnd, x: rect[0], y: rect[1], w: rect[2], h: rect[3], out, maxw: 0 });
      const lines = await call('ocr', { file: out }, 30000);
      return { lines: Array.isArray(lines) ? lines : lines ? [lines] : [], rect: r.rect };
    } finally {
      fs.rm(out, { force: true }, () => {});
    }
  }

  const click = (hwnd, x, y, button = 1, count = 1) => call('click', { hwnd, x: Math.round(x), y: Math.round(y), button, count });
  const drag = (hwnd, x1, y1, x2, y2, steps = 12) => call('drag', { hwnd, x1: Math.round(x1), y1: Math.round(y1), x2: Math.round(x2), y2: Math.round(y2), steps });
  const key = (hwnd, vk, hold = 60) => call('key', { hwnd, vk, hold });
  const wheel = (hwnd, sx, sy, delta) => call('wheel', { hwnd, x: Math.round(sx), y: Math.round(sy), delta });

  // ---- Studio's device bar --------------------------------------------------------------------------------------
  // Left side, in order: phone (also tablets), desktop, console, VR. The selected type is shown as a dropdown with
  // the device's name; the others are small icons.
  async function deviceBar(hint) {
    const win = await locate(hint);
    if (!win.view) throw new Error("Couldn't find Studio's game view.");
    if (!win.bar) throw new Error("Couldn't find Studio's device bar above the game view.");
    const shot = await capture(win.main, win.bar.rect, 0);
    const img = decodePng(shot.png);
    const runs = columnRuns(img);
    const left = runs.filter((r) => r.x2 < img.width * 0.5);
    const pillAt = left.findIndex((r) => r.w > 40);
    if (pillAt < 0 || left.length < 3 || left.length > 4) throw new Error(`Studio's device bar does not look as expected (${left.length} items on the left).`);
    const types = DEVICE_TYPES.slice(0, left.length);
    return { win, img, left, types, selected: types[pillAt], pill: left[pillAt], height: img.height };
  }

  async function waitPopup(hint, open = true) {
    for (let i = 0; i < 20; i++) {
      await sleep(120);
      const w = await locate(hint);
      if (open && w.popups.length) return w.popups[0];
      if (!open && !w.popups.length) return null;
    }
    if (open) throw new Error("Studio's device list did not open.");
    return null;
  }

  async function closePopup(hint, popup) {
    await key(popup.hwnd, 0x1b).catch(() => {});
    await waitPopup(hint, false).catch(() => {});
  }

  // Switch the device type (phone / desktop / console / vr) if needed.
  async function selectType(hint, type) {
    let bar = await deviceBar(hint);
    if (bar.selected === type) return bar;
    const at = bar.types.indexOf(type);
    if (at < 0) throw new Error(`Studio's device bar has no ${type} button.`);
    await click(bar.win.bar.hwnd, bar.left[at].cx, bar.height / 2);
    for (let i = 0; i < 12; i++) {
      await sleep(250);
      bar = await deviceBar(hint);
      if (bar.selected === type) return bar;
    }
    throw new Error(`Studio did not switch to ${type} devices.`);
  }

  // The devices Studio offers for the selected type (opens and closes its list).
  async function readDeviceList(hint, bar) {
    await click(bar.win.bar.hwnd, bar.pill.cx, bar.height / 2);
    const popup = await waitPopup(hint, true);
    const seen = new Map();
    let last = '';
    for (let page = 0; page < 6; page++) {
      const { lines } = await readText(popup.hwnd, popup.rect);
      const items = parseDeviceList(lines, popup.rect[2]);
      for (const it of items) {
        const k = `${norm(it.name)}|${it.size}`;
        if (!seen.has(k)) seen.set(k, { ...it, page });
      }
      const sig = items.map((i) => i.name).join('|');
      if (sig === last) break;
      last = sig;
      // a long list scrolls: look further down
      await wheel(popup.hwnd, popup.rect[0] + popup.rect[2] / 2, popup.rect[1] + popup.rect[3] / 2, -360);
      await sleep(200);
    }
    return { popup, items: [...seen.values()] };
  }

  // Pick a device: `type` = phone|desktop|console|vr, `name` = a device name or "WIDTHxHEIGHT" from that type's list
  // (null = keep the type's current device). Returns what was picked.
  async function setDevice(hint, { type, name }) {
    const bar = await selectType(hint, type);
    if (!name) return { type, device: null };
    await click(bar.win.bar.hwnd, bar.pill.cx, bar.height / 2);
    let popup = await waitPopup(hint, true);
    const all = [];
    let picked = null;
    let last = '';
    for (let page = 0; page < 6 && !picked; page++) {
      const { lines } = await readText(popup.hwnd, popup.rect);
      const items = parseDeviceList(lines, popup.rect[2]);
      all.push(...items);
      picked = findDevice(items, name);
      if (picked) break;
      const sig = items.map((i) => i.name).join('|');
      if (sig === last) break;
      last = sig;
      await wheel(popup.hwnd, popup.rect[0] + popup.rect[2] / 2, popup.rect[1] + popup.rect[3] / 2, -360);
      await sleep(200);
    }
    if (!picked) {
      await closePopup(hint, popup);
      const names = [...new Set(all.filter((i) => i.name).map((i) => (i.size ? `${i.name} (${i.size[0]}×${i.size[1]})` : i.name)))];
      const err = new Error(`Studio has no ${type} device matching "${name}". It offers: ${names.join(', ') || '(could not read the list)'}`);
      err.available = names;
      throw err;
    }
    await click(popup.hwnd, Math.max(picked.x + 20, 40), picked.y);
    popup = await waitPopup(hint, false).catch(() => null);
    if (popup) await closePopup(hint, popup);
    return { type, device: picked.name, size: picked.size };
  }

  return { call, stop, locate, processes, capture, readText, click, drag, key, wheel, deviceBar, selectType, readDeviceList, setDevice, colorBox, columnRuns };
}

module.exports = { createStudioView, parseDeviceList, findDevice, columnRuns, colorBox, DEVICE_TYPES };
