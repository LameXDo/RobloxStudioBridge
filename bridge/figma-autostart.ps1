# Starts the Roblox Studio Bridge plugin inside the Figma desktop app with no clicks from you.
# Opens Figma's window if needed (starting Figma if it is closed), keeps it invisible and click-through while it
# works, opens the wanted file, then presses Actions > Roblox Studio Bridge through Windows UI Automation: no mouse
# movement and no typing. If Figma takes the focus, it goes back to the window you were using, and a Figma window
# that was not on your screen is hidden again once the plugin runs: no window, no taskbar button (the plugin keeps
# running in the hidden window).
# Started by the hub (bridge/figma-launcher.js) when an AI tool needs Figma and the plugin is not running.
param(
  [string]$Url = '',                        # Figma link or figma:// link of the file to use ('' = the open file)
  [string]$LastUrl = '',                    # file to use when Figma was not on screen (the file the bridge used last)
  [string]$LastName = '',                   # that file's name (picked from Figma's open tabs when it is there)
  [string]$Plugin = 'Roblox Studio Bridge',  # name of the development plugin to start
  [int]$Port = 38741,
  [int]$TimeoutSec = 115,
  [string]$FigmaExe = '',
  [switch]$CloseIfIdle,                     # instead: close the Figma window the bridge brought up, if it is still off screen
  [int]$FigmaPid = 0,
  [switch]$Hold,                            # instead: keep Figma drawing (invisible, click-through) while -HoldFile exists
  [string]$HoldFile = '',                   #   (a minimized Figma draws nothing, so rendering a frame would never finish;
                                            #   a hidden one renders and is left alone)
  [int]$MaxHoldSec = 150
)
$ErrorActionPreference = 'Stop'
$deadline = (Get-Date).AddSeconds($TimeoutSec)

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type @'
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Text;
public static class FigWin {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  public static uint Pid(IntPtr h) { uint p; GetWindowThreadProcessId(h, out p); return p; }
  public static string Title(IntPtr h) { var sb = new StringBuilder(512); GetWindowText(h, sb, 512); return sb.ToString(); }
  // Figma's top-level windows ("<file> - Figma"), also hidden ones: Figma keeps running and only hides a window you close.
  public static List<IntPtr> Windows(int[] pids, bool hiddenToo) {
    var set = new HashSet<uint>(); foreach (var p in pids) set.Add((uint)p);
    var found = new List<IntPtr>();
    EnumWindows((h, l) => {
      if (!set.Contains(Pid(h)) || GetWindow(h, 4) != IntPtr.Zero) return true; // other apps, owned popups
      if (!hiddenToo && !IsWindowVisible(h)) return true;
      var cls = new StringBuilder(128); GetClassName(h, cls, 128);
      if (cls.ToString() == "Chrome_WidgetWin_1" && Title(h).EndsWith("Figma")) found.Add(h);
      return true;
    }, IntPtr.Zero);
    return found;
  }
  // Give the focus back to a window. Windows only lets the foreground thread do that, so borrow its input queue.
  public static bool Restore(IntPtr target) {
    if (target == IntPtr.Zero || !IsWindow(target)) return false;
    IntPtr fg = GetForegroundWindow();
    if (fg == target) return true;
    uint dummy;
    uint fgThread = GetWindowThreadProcessId(fg, out dummy);
    uint me = GetCurrentThreadId();
    bool attached = fgThread != 0 && fgThread != me && AttachThreadInput(me, fgThread, true);
    BringWindowToTop(target);
    bool ok = SetForegroundWindow(target);
    if (attached) AttachThreadInput(me, fgThread, false);
    return GetForegroundWindow() == target;
  }
  // Figma only draws (and only loads a file's toolbar) while its window is shown: not hidden, minimized or covered.
  // "Ghost" = fully transparent and click-through (WS_EX_LAYERED|WS_EX_TRANSPARENT, alpha 1 of 255), no taskbar
  // button (WS_EX_TOOLWINDOW), on top, without taking the focus: Figma draws, you see nothing (not on the taskbar
  // either) and your clicks go to the windows under it. The style is set while the window is hidden, so it is never
  // on screen or on the taskbar as a normal window.
  // In between jobs the bridge keeps Figma's window hidden (SW_HIDE: no taskbar button), marked with a window
  // property so the helper can find it again (Figma's other hidden window, "Feed", is not one to use).
  [DllImport("user32.dll", EntryPoint="GetWindowLongPtrW")] public static extern IntPtr GetLong(IntPtr h, int i);
  [DllImport("user32.dll", EntryPoint="SetWindowLongPtrW")] public static extern IntPtr SetLong(IntPtr h, int i, IntPtr v);
  [DllImport("user32.dll")] public static extern bool SetLayeredWindowAttributes(IntPtr h, uint key, byte alpha, uint flags);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern bool SetProp(IntPtr h, string name, IntPtr v);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr GetProp(IntPtr h, string name);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr RemoveProp(IntPtr h, string name);
  private const long GhostBits = 0x80000 | 0x20;   // layered + transparent
  private const long ToolBit = 0x80;               // tool window: no taskbar button
  private const string HiddenProp = "RobloxStudioBridge.FigmaHidden";
  public static bool BridgeHidden(IntPtr h) { return GetProp(h, HiddenProp) != IntPtr.Zero; }
  public static long Ghost(IntPtr h) {
    long ex = GetLong(h, -20).ToInt64();
    if (IsWindowVisible(h)) ShowWindow(h, 0);       // off the screen and the taskbar first
    SetLong(h, -20, new IntPtr(ex | GhostBits | ToolBit));
    SetLayeredWindowAttributes(h, 0, 1, 2);
    ShowWindow(h, 4);                               // shown (restored if minimized), not activated
    SetWindowPos(h, IntPtr.Zero, 0, 0, 0, 0, 0x13); // top, no move/size/activate
    return ex & ~(GhostBits | ToolBit);
  }
  // Back to the background: hidden (no taskbar button), its own style again, marked as the bridge's.
  public static void HideForBridge(IntPtr h, long ex) {
    ShowWindow(h, 0);
    SetLong(h, -20, new IntPtr(ex));
    SetProp(h, HiddenProp, new IntPtr(1));
  }
  // Back on screen as it was (it was on screen, under your windows, before the bridge used it).
  public static void BackOnScreen(IntPtr h, long ex, IntPtr under) {
    ShowWindow(h, 0);
    SetLong(h, -20, new IntPtr(ex));
    RemoveProp(h, HiddenProp);
    ShowWindow(h, 4);
    if (under != IntPtr.Zero && IsWindow(under)) SetWindowPos(h, under, 0, 0, 0, 0, 0x13);
  }
  // A window left as a ghost (a helper that was stopped half-way) goes back to the background. Figma never uses
  // these styles itself.
  public static bool Heal(IntPtr h) {
    long ex = GetLong(h, -20).ToInt64();
    if ((ex & GhostBits) != GhostBits) return false;
    HideForBridge(h, ex & ~(GhostBits | ToolBit));
    return true;
  }
  // Figma (Chromium) builds the accessibility tree that shows its buttons only while an accessibility client asks for
  // it, and switches it off again after a while. Asking for the window's MSAA object (what screen readers do) wakes it.
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr p, EnumProc cb, IntPtr l);
  [DllImport("oleacc.dll")] public static extern int AccessibleObjectFromWindow(IntPtr h, uint id, ref Guid iid, [MarshalAs(UnmanagedType.IUnknown)] out object o);
  public static void Wake(IntPtr top) {
    var targets = new List<IntPtr>(); targets.Add(top);
    EnumChildWindows(top, (h, l) => { var c = new StringBuilder(128); GetClassName(h, c, 128); if (c.ToString() == "Chrome_RenderWidgetHostHWND") targets.Add(h); return true; }, IntPtr.Zero);
    Guid iid = new Guid("618736E0-3C3D-11CF-810C-00AA00389B71");
    foreach (var h in targets) {
      try { object o; if (AccessibleObjectFromWindow(h, 0xFFFFFFFC, ref iid, out o) == 0 && o != null) Marshal.ReleaseComObject(o); } catch {}
    }
  }
}
'@
$AE = [System.Windows.Automation.AutomationElement]
$TS = [System.Windows.Automation.TreeScope]
$CT = [System.Windows.Automation.ControlType]
function Cond($prop, $val) { New-Object System.Windows.Automation.PropertyCondition($prop, $val) }
# Figma (Chromium) shows its buttons to UI Automation only while some program listens for UI Automation events
# (what screen readers do). Listen while this helper runs; it does nothing with the events.
$script:uiaListener = [System.Windows.Automation.AutomationFocusChangedEventHandler] { param($src, $evt) }
try { [System.Windows.Automation.Automation]::AddAutomationFocusChangedEventHandler($script:uiaListener) } catch {}

$userFg = [FigWin]::GetForegroundWindow()
$userInFigma = $false
try { $userInFigma = (Get-Process -Id ([FigWin]::Pid($userFg)) -ErrorAction Stop).ProcessName -eq 'Figma' } catch {}
$broughtUp = $false   # Figma's window was not on screen (hidden, minimized or closed): it is hidden again afterwards
$launched = $false    # the bridge started the Figma app
$hwnd = [IntPtr]::Zero
$script:ghostEx = $null   # the window's own style while it is a ghost (see FigWin.Ghost)

$script:clock = [Diagnostics.Stopwatch]::StartNew()
function Say($m) { Write-Output ("figma-autostart: [{0:0.0} s] {1}" -f $script:clock.Elapsed.TotalSeconds, $m) }
function Give-Back([switch]$Final) {
  if ($userInFigma) { return }
  $fg = [FigWin]::GetForegroundWindow()
  if ($fg -eq $userFg) { return }
  $fgIsFigma = $false
  try { $fgIsFigma = (Get-Process -Id ([FigWin]::Pid($fg)) -ErrorAction Stop).ProcessName -eq 'Figma' } catch {}
  if (-not $fgIsFigma) { return }   # you moved on to another window yourself
  [void][FigWin]::Restore($userFg)
}
function Ghost-On {
  if ($hwnd -eq [IntPtr]::Zero -or $userInFigma -or $null -ne $script:ghostEx) { return }
  $script:ghostEx = [FigWin]::Ghost($hwnd)
  Give-Back
}
function Done($ok, $msg) {
  if ($hwnd -ne [IntPtr]::Zero -and [FigWin]::IsWindow($hwnd)) {
    if ($broughtUp) {
      # back to the background: hidden, off the taskbar
      $ex = if ($null -ne $script:ghostEx) { $script:ghostEx } else { [FigWin]::GetLong($hwnd, -20).ToInt64() }
      [FigWin]::HideForBridge($hwnd, $ex)
    } elseif ($null -ne $script:ghostEx) {
      [FigWin]::BackOnScreen($hwnd, $script:ghostEx, $userFg)   # it was on screen under your windows: back there
    }
  }
  Give-Back -Final
  $pidOut = 0
  if ($hwnd -ne [IntPtr]::Zero) { $pidOut = [int][FigWin]::Pid($hwnd) }
  $o = @{ ok = $ok; message = $msg; launched = $broughtUp; pid = $pidOut }
  Write-Output ('RESULT ' + ($o | ConvertTo-Json -Compress))
  if ($ok) { exit 0 } else { exit 2 }
}

# Any unexpected error still hides the window the bridge brought up and gives the focus back.
trap { Done $false ('the Figma helper failed: ' + $_.Exception.Message) }

function Figma-Pids { @(Get-Process Figma -ErrorAction SilentlyContinue | ForEach-Object { $_.Id }) }
function Find-Exe {
  if ($FigmaExe -and (Test-Path $FigmaExe)) { return $FigmaExe }
  try {
    $cmd = (Get-ItemProperty 'Registry::HKEY_CURRENT_USER\Software\Classes\figma\shell\open\command' -ErrorAction Stop).'(default)'
    if ($cmd -match '^"([^"]+)"') { if (Test-Path $Matches[1]) { return $Matches[1] } }
  } catch {}
  $root = Join-Path $env:LOCALAPPDATA 'Figma'
  $apps = Get-ChildItem $root -Directory -Filter 'app-*' -ErrorAction SilentlyContinue | Sort-Object { [version]($_.Name.Substring(4)) } -Descending
  foreach ($a in $apps) { $e = Join-Path $a.FullName 'Figma.exe'; if (Test-Path $e) { return $e } }
  $stub = Join-Path $root 'Figma.exe'
  if (Test-Path $stub) { return $stub }
  return $null
}
# https://www.figma.com/design/KEY/Name?node-id=1-2  ->  figma://file/KEY/Name?node-id=1-2 (the desktop app's own link form)
function To-DesktopLink($u) {
  if (-not $u) { return '' }
  if ($u -match '^figma://') { return $u }
  if ($u -match 'figma\.com/(?:design|file|board|proto)/([A-Za-z0-9]+)(/[^?#]*)?(\?[^#]*)?') {
    $name = if ($Matches[2] -and $Matches[2] -ne '/') { $Matches[2] } else { '/Untitled' }
    return "figma://file/$($Matches[1])$name$($Matches[3])"
  }
  return ''
}
$script:lastWake = [DateTime]::MinValue
function Wake-Tree {
  if ($hwnd -ne [IntPtr]::Zero -and ((Get-Date) - $script:lastWake).TotalMilliseconds -gt 1500) {
    [FigWin]::Wake($hwnd); $script:lastWake = Get-Date
  }
}
function Find-Button($win, $namePattern) {
  Wake-Tree
  try {
    $btns = $win.FindAll($TS::Descendants, (Cond $AE::ControlTypeProperty $CT::Button))
    foreach ($b in $btns) { try { if ($b.Current.Name -match $namePattern) { return $b } } catch {} }
  } catch {}
  return $null
}
function Press($el) {
  try {
    $p = $null
    if ($el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$p)) { $p.Invoke(); return $true }
    if ($el.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$p)) { $p.Toggle(); return $true }
    if ($el.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$p)) { $p.Select(); return $true }
    if ($el.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$p)) { $p.Expand(); return $true }
  } catch {}
  return $false
}
function Wait-For([scriptblock]$check, [int]$ms) {
  $end = (Get-Date).AddMilliseconds($ms)
  while ((Get-Date) -lt $end -and (Get-Date) -lt $deadline) {
    $r = & $check
    if ($r) { return $r }
    if ($null -ne $script:ghostEx) { Give-Back }   # an invisible Figma must never keep your keyboard
    Start-Sleep -Milliseconds 150
  }
  return $null
}
# Figma's top-level windows the bridge can use: on screen or minimized, then one the bridge hid earlier.
function Editor-Windows([int[]]$procIds) {
  $list = New-Object System.Collections.Generic.List[IntPtr]
  foreach ($h in [FigWin]::Windows($procIds, $false)) { if ([FigWin]::Title($h) -notmatch '^Feed\b') { $list.Add($h) } }
  $hidden = [FigWin]::Windows($procIds, $true) | Where-Object { -not [FigWin]::IsWindowVisible($_) }
  foreach ($h in $hidden) { if ([FigWin]::BridgeHidden($h)) { $list.Add($h) } }
  # a hidden editor window without the bridge's mark (hidden some other way); Figma's own "Feed" window is never one
  foreach ($h in $hidden) { if (-not $list.Contains($h) -and [FigWin]::Title($h) -notmatch '^Feed\b') { $list.Add($h) } }
  return ,$list
}
function Off-Screen($h) { return ([FigWin]::IsIconic($h) -or -not [FigWin]::IsWindowVisible($h)) }
function Figma-Online {
  try {
    $s = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/status" -TimeoutSec 3 -UseBasicParsing
    return [bool]$s.clients.figma.online
  } catch { return $false }
}
function Window-Title { if ($hwnd -ne [IntPtr]::Zero) { return [FigWin]::Title($hwnd) } else { return '' } }
function Tab-Items($w) {
  try { return @($w.FindAll($TS::Descendants, (Cond $AE::ControlTypeProperty $CT::TabItem))) } catch { return @() }
}
# Figma's editor window: the one with your file tabs. When you close Figma's window, Figma destroys it and keeps
# running with only a hidden "Feed" window, which is not a window to use (links and plugins do not open in it).
function Pick-Main([int[]]$procIds) {
  $wins = Editor-Windows $procIds
  foreach ($h in $wins) {
    if ((Tab-Items ($AE::FromHandle($h))).Count -gt 0) { return $h }
  }
  if ($wins.Count) {
    # no tabs seen: the accessibility tree may be asleep; wake it and look once more
    foreach ($h in $wins) { [FigWin]::Wake($h) }
    Start-Sleep -Milliseconds 1500
    foreach ($h in $wins) {
      if ((Tab-Items ($AE::FromHandle($h))).Count -gt 0) { return $h }
    }
  }
  # Still no tabs (Figma busy, or its tree asleep while hidden): that window is the editor all the same.
  # Never start Figma.exe again while that window exists: Figma answers by putting the window on screen.
  return (Any-Editor $procIds)
}
function Any-Editor([int[]]$procIds) {
  $wins = Editor-Windows $procIds
  if ($wins.Count) { return $wins[0] }
  return [IntPtr]::Zero
}
function Select-Tab($w, $name) {
  foreach ($t in (Tab-Items $w)) {
    try { if ($t.Current.Name -eq $name) { return (Press $t) } } catch {}
  }
  return $false
}

# A Figma window left see-through by a helper that was stopped half-way (the bridge shutting down) is made normal.
foreach ($w in [FigWin]::Windows((Figma-Pids), $false)) { if ([FigWin]::Heal($w)) { Say 'made a Figma window that an earlier run left see-through normal again' } }

if ($CloseIfIdle) {
  # Only a Figma window the bridge brought up, and only while it is still off screen (you never opened it to use it).
  $userInFigma = $true   # nothing to hand back
  $p = Get-Process -Id $FigmaPid -ErrorAction SilentlyContinue
  if (-not $p -or $p.ProcessName -ne 'Figma') { Write-Output ('RESULT ' + (@{ ok = $true; message = 'Figma is no longer running'; gone = $true } | ConvertTo-Json -Compress)); exit 0 }
  $h = Any-Editor @($FigmaPid)
  if ($h -eq [IntPtr]::Zero) { Write-Output ('RESULT ' + (@{ ok = $true; message = 'Figma has no window open'; gone = $true } | ConvertTo-Json -Compress)); exit 0 }
  if (-not (Off-Screen $h)) { Write-Output ('RESULT ' + (@{ ok = $true; message = 'left Figma open: its window is on screen, so you are using it'; in_use = $true } | ConvertTo-Json -Compress)); exit 0 }
  [void][FigWin]::PostMessage($h, 0x10, [IntPtr]::Zero, [IntPtr]::Zero)   # WM_CLOSE, like its X button
  $gone = Wait-For { -not [FigWin]::IsWindow($h) } 15000
  if ($gone) { Write-Output ('RESULT ' + (@{ ok = $true; message = 'closed the Figma window the bridge opened'; closed = $true } | ConvertTo-Json -Compress)); exit 0 }
  Write-Output ('RESULT ' + (@{ ok = $false; message = 'Figma did not close its window' } | ConvertTo-Json -Compress)); exit 2
}

if ($Hold) {
  # Render jobs (frame screenshots, image exports): a minimized (or covered) Figma never finishes them; a hidden one
  # does. A minimized or covered window becomes an invisible, click-through ghost (off the taskbar) for as long as
  # the bridge keeps -HoldFile, then goes back to the background, hidden.
  $pids = Figma-Pids
  if ($pids.Count) { $hwnd = Any-Editor $pids }
  if ($hwnd -eq [IntPtr]::Zero) { Done $false 'Figma has no window open' }
  if ($userInFigma -or [FigWin]::GetForegroundWindow() -eq $hwnd) {
    Say 'HOLDING: you are in Figma, so it is drawing already'
  } elseif (-not [FigWin]::IsWindowVisible($hwnd)) {
    Say 'HOLDING: Figma renders while hidden; its window is left alone'   # only a minimized Figma cannot render
  } else {
    $broughtUp = Off-Screen $hwnd
    Ghost-On
    Say 'HOLDING: Figma draws invisibly for this job'
  }
  $until = (Get-Date).AddSeconds($MaxHoldSec)
  while ($HoldFile -and (Test-Path -LiteralPath $HoldFile) -and (Get-Date) -lt $until -and [FigWin]::IsWindow($hwnd)) {
    if ($null -ne $script:ghostEx) { Give-Back }   # an invisible Figma must never keep your keyboard
    Start-Sleep -Milliseconds 100
  }
  Done $true 'released'
}

$link = To-DesktopLink $Url
if ($Url -and -not $link) { Done $false "not a Figma link: $Url" }

# 1. Figma's editor window: on screen, hidden by the bridge or minimized (made a ghost: such a window draws nothing
#    and has no toolbar to press), or gone (Figma closed, or still running with only its "Feed" window): start Figma,
#    which opens its editor window again with your tabs. Figma puts that window on screen; within a few hundredths
#    of a second it becomes a ghost (off the taskbar too) and the focus goes back to you.
$pids = Figma-Pids
if ($pids.Count) { $hwnd = Pick-Main $pids }
if ($hwnd -ne [IntPtr]::Zero -and (Off-Screen $hwnd)) {
  Say 'working in Figma''s window while it stays invisible'
  $broughtUp = $true
  Ghost-On
} elseif ($hwnd -eq [IntPtr]::Zero) {
  $exe = Find-Exe
  if (-not $exe) { Done $false 'the Figma desktop app is not installed (get it from figma.com/downloads)' }
  Say $(if ($pids.Count) { 'opening Figma''s window (Figma was running without one)' } else { "starting Figma ($exe)" })
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $exe
  $psi.UseShellExecute = $true
  $psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Minimized
  [void][System.Diagnostics.Process]::Start($psi)
  $launched = $true
  $broughtUp = $true
  # Figma puts its window on screen: make it invisible the moment it appears (checked every 30 ms)
  $until = (Get-Date).AddSeconds(60)
  while ($hwnd -eq [IntPtr]::Zero -and (Get-Date) -lt $until) {
    $q = Figma-Pids
    if ($q.Count) { $hwnd = Any-Editor $q }
    if ($hwnd -eq [IntPtr]::Zero) { Start-Sleep -Milliseconds 30 }
  }
  if ($hwnd -eq [IntPtr]::Zero) { Done $false 'Figma did not open its window in time' }
  Ghost-On
  $tabsWin = $AE::FromHandle($hwnd)
  [void](Wait-For { (Tab-Items $tabsWin).Count -gt 0 } 20000)
}
$win = $AE::FromHandle($hwnd)

# 2. The wanted file: the link you gave; else, when Figma was not on screen, the file the bridge used last (its tab
#    if it is open, else its link); else the file you have open in Figma.
if (-not $link -and $broughtUp) {
  if ($LastName -and (Select-Tab $win $LastName)) { Say "switched to the '$LastName' tab" }
  elseif ($LastUrl) { $link = To-DesktopLink $LastUrl }
}
if ($link) {
  Say "opening $link"
  Start-Process $link
  [void](Wait-For { [FigWin]::GetForegroundWindow() -eq $hwnd } 1500)   # Figma comes to the front with the file
  Give-Back
}

# 3. The open design file's toolbar (its Actions button). A file that was just opened takes a few seconds to load.
#    Figma on screen but covered by your windows draws nothing either: it becomes a ghost too.
#    No new files are made: with no design file open, the AI is told to give a link.
#    (With the Actions panel already open, Figma hides the Actions button: the plugin's row in the panel counts too.)
$pluginPattern = '^plugins-menu-item.*' + [regex]::Escape($Plugin) + '|^' + [regex]::Escape($Plugin) + '( Development)?$'
$readyCheck = { $b = Find-Button $win $pluginPattern; if ($b) { $b } else { Find-Button $win '^Actions$' } }
$ready = Wait-For $readyCheck 4000
if (-not $ready -and -not $userInFigma -and $null -eq $script:ghostEx) { Say 'Figma is covered by other windows: working in it invisibly'; Ghost-On }
if (-not $ready) { $ready = Wait-For $readyCheck 26000 }
if (-not $ready) { Done $false "no Figma design file is open (Figma shows '$(Window-Title)'); give a Figma link (url), or open a file in Figma" }
Say "the file's toolbar is ready in '$(Window-Title)'"

# 4. Actions > the plugin. The Actions panel fills in a few seconds after it opens (longer right after Figma starts).
function Panel-Tab($name) {
  try { return $win.FindFirst($TS::Descendants, (New-Object System.Windows.Automation.AndCondition((Cond $AE::ControlTypeProperty $CT::TabItem), (Cond $AE::NameProperty $name)))) } catch { return $null }
}
$btn = $null
try { if ($ready.Current.Name -match $pluginPattern) { $btn = $ready } } catch {}
if (-not $btn) { $btn = Find-Button $win $pluginPattern }
for ($try = 1; -not $btn -and $try -le 3 -and (Get-Date) -lt $deadline; $try++) {
  if (-not (Panel-Tab 'Plugins & widgets')) {
    $actions = Find-Button $win '^Actions$'
    if ($actions) { [void](Press $actions); Say 'opened the Actions panel' }
    [void](Wait-For { Panel-Tab 'Plugins & widgets' } 5000)
  }
  $btn = Wait-For { Find-Button $win $pluginPattern } 6000
  if (-not $btn -and -not $userInFigma -and $null -eq $script:ghostEx) { Ghost-On; $btn = Wait-For { Find-Button $win $pluginPattern } 4000 }
  if (-not $btn) {
    # not among the recent plugins: the panel's plugin tab, then the panel's own search box (and no other field)
    $tab = Panel-Tab 'Plugins & widgets'
    if ($tab) { [void](Press $tab); $btn = Wait-For { Find-Button $win $pluginPattern } 4000 }
  }
  if (-not $btn) {
    try {
      foreach ($e in $win.FindAll($TS::Descendants, (Cond $AE::ControlTypeProperty $CT::Edit))) {
        if ($e.Current.Name -match '^Search or ask agent$|^Search plugins|^Search actions') {
          $vp = $null
          if ($e.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) { $vp.SetValue($Plugin) }
          break
        }
      }
    } catch {}
    $btn = Wait-For { Find-Button $win $pluginPattern } 5000
  }
}
if (-not $btn) { Done $false "the '$Plugin' plugin did not show up in Figma's Actions list (if it was removed from Figma, run: RobloxStudioBridge figma-plugin restart  - it adds the plugin and reopens Figma)" }
Say "starting the $Plugin plugin in '$(Window-Title)'"
[void](Press $btn)

$ok = Wait-For { Figma-Online } 20000
if ($ok) { Say 'the plugin connected to the bridge'; Done $true 'the plugin is running and connected' }
Done $false 'the plugin started but did not connect to the bridge'
