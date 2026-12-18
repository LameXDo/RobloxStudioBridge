'use strict';
// Screenshot of an app window (Roblox Studio) on Windows, even when other windows cover it.
// Uses PrintWindow with PW_RENDERFULLCONTENT, which also captures GPU-drawn content like Studio's 3D view.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const PS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
if (-not ('CbCapture' -as [type])) {
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;
public static class CbCapture {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr ctx);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out RECT r, int size);

  public static string Capture(string processName, string titleHint, string outPath, int maxWidth) {
    try { SetThreadDpiAwarenessContext(new IntPtr(-4)); } catch {}
    var pids = new HashSet<uint>();
    foreach (var p in Process.GetProcessesByName(processName)) pids.Add((uint)p.Id);
    if (pids.Count == 0) return "ERR:not_running";
    IntPtr best = IntPtr.Zero; long bestScore = -1; bool sawMinimized = false; string bestTitle = "";
    EnumWindows((h, l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (!pids.Contains(pid) || !IsWindowVisible(h) || GetWindow(h, 4) != IntPtr.Zero) return true;
      var sb = new StringBuilder(512); GetWindowText(h, sb, 512);
      string title = sb.ToString();
      if (title.Length == 0) return true;
      if (IsIconic(h)) { sawMinimized = true; return true; }
      RECT r; GetWindowRect(h, out r);
      long area = (long)(r.R - r.L) * (r.B - r.T);
      if (area < 200 * 200) return true;
      long score = area;
      if (titleHint.Length > 0 && title.IndexOf(titleHint, StringComparison.OrdinalIgnoreCase) >= 0) score += 1L << 40;
      if (score > bestScore) { bestScore = score; best = h; bestTitle = title; }
      return true;
    }, IntPtr.Zero);
    if (best == IntPtr.Zero) return sawMinimized ? "ERR:minimized" : "ERR:no_window";
    RECT wr; GetWindowRect(best, out wr);
    int w = wr.R - wr.L, hgt = wr.B - wr.T;
    using (var bmp = new Bitmap(w, hgt, PixelFormat.Format32bppArgb)) {
      using (var g = Graphics.FromImage(bmp)) {
        IntPtr hdc = g.GetHdc();
        bool ok = PrintWindow(best, hdc, 2);
        g.ReleaseHdc(hdc);
        if (!ok) return "ERR:printwindow_failed";
      }
      RECT fr; Rectangle crop = new Rectangle(0, 0, w, hgt);
      if (DwmGetWindowAttribute(best, 9, out fr, Marshal.SizeOf(typeof(RECT))) == 0) {
        var c = new Rectangle(fr.L - wr.L, fr.T - wr.T, fr.R - fr.L, fr.B - fr.T);
        c.Intersect(crop);
        if (c.Width > 50 && c.Height > 50) crop = c;
      }
      double scale = crop.Width > maxWidth ? (double)maxWidth / crop.Width : 1.0;
      int ow = Math.Max(1, (int)Math.Round(crop.Width * scale)), oh = Math.Max(1, (int)Math.Round(crop.Height * scale));
      using (var outBmp = new Bitmap(ow, oh, PixelFormat.Format24bppRgb)) {
        using (var g2 = Graphics.FromImage(outBmp)) {
          g2.InterpolationMode = InterpolationMode.HighQualityBicubic;
          g2.DrawImage(bmp, new Rectangle(0, 0, ow, oh), crop, GraphicsUnit.Pixel);
        }
        long sum = 0; int samples = 0;
        for (int y = 0; y < oh; y += Math.Max(1, oh / 24)) for (int x = 0; x < ow; x += Math.Max(1, ow / 24)) { var px = outBmp.GetPixel(x, y); sum += px.R + px.G + px.B; samples++; }
        outBmp.Save(outPath, ImageFormat.Png);
        return "OK:" + ow + "x" + oh + ":" + (samples > 0 && sum == 0 ? "black" : "ok") + ":" + bestTitle;
      }
    }
  }
}
'@
}
[CbCapture]::Capture($env:CB_PROCESS, $env:CB_TITLE, $env:CB_OUT, [int]$env:CB_MAXW)
`;

const ENCODED = Buffer.from(PS_SCRIPT, 'utf16le').toString('base64');

const PROBLEMS = {
  not_running: 'is not running',
  minimized: 'is minimized. Restore its window (it can stay behind other windows) and try again',
  no_window: 'has no window that can be captured',
  printwindow_failed: 'could not be captured',
};

// options: { process: 'RobloxStudioBeta', title: 'MyPlace', maxWidth: 1600, label: 'Roblox Studio' }
function captureWindow(options) {
  if (process.platform !== 'win32') return Promise.reject(new Error('Window screenshots are only available on Windows.'));
  const out = path.join(os.tmpdir(), `robloxstudio-bridge-shot-${crypto.randomUUID()}.png`);
  const label = options.label || options.process;
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', ENCODED],
      {
        windowsHide: true,
        timeout: 30000,
        env: { ...process.env, CB_PROCESS: options.process, CB_TITLE: options.title || '', CB_OUT: out, CB_MAXW: String(options.maxWidth || 1600) },
      },
      (err, stdout, stderr) => {
        const line = String(stdout || '').trim().split(/\r?\n/).pop() || '';
        if (line.startsWith('ERR:')) return reject(new Error(`${label} ${PROBLEMS[line.slice(4)] || line.slice(4)}.`));
        if (err || !line.startsWith('OK:')) return reject(new Error(`Could not capture ${label}: ${(stderr || (err && err.message) || line).toString().trim().slice(0, 300)}`));
        const [, size, shade, ...title] = line.split(':');
        const [width, height] = size.split('x').map(Number);
        try {
          const png = fs.readFileSync(out);
          resolve({ png_b64: png.toString('base64'), width, height, title: title.join(':'), black: shade === 'black' });
        } catch (e) {
          reject(e);
        } finally {
          fs.rm(out, { force: true }, () => {});
        }
      }
    );
  });
}

module.exports = { captureWindow };
