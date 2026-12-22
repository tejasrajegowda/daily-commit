<#
  Walks through an installer or an uninstaller on a Windows desktop of its own: nothing appears on the screen in use, and
  every window there is its own. -Steps is JSON: [{ "see": part of a text, "tick": a box's label, "click": a button's label }],
  one after the other; `tick` is optional. Ends when the last step is done and every window is gone, or after TimeoutSec.
  Prints one line of JSON: the texts and the ticked boxes met at each step, whether it ended, and the exit code of what
  was started (an uninstaller starts a copy of itself and ends at once, so there the code says nothing).
#>
param(
  [Parameter(Mandatory)][string]$Exe,
  [Parameter(Mandatory)][string]$Steps,
  [int]$TimeoutSec = 12
)
$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace DailyCommit {
public class Step { public string see, tick, click; }
public class Met { public string[] texts, ticked; }
public class Walked { public List<Met> met = new List<Met>(); public int presses; public bool ended; public long exitCode = -1; public string stuck = ""; }

public static class WalkInstaller {
  const uint GENERIC_ALL = 0x10000000, WM_GETTEXT = 0xD, WM_COMMAND = 0x111, BM_GETCHECK = 0xF0, BM_SETCHECK = 0xF1, ABORT_IF_HUNG = 2;
  [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateDesktopW(string name, IntPtr device, IntPtr mode, uint flags, uint access, IntPtr sec);
  [DllImport("user32.dll", SetLastError = true)] static extern bool SetThreadDesktop(IntPtr desk);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desk);
  [DllImport("user32.dll")] static extern bool EnumDesktopWindows(IntPtr desk, EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr w, EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr w);
  [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr w);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr w, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr w, StringBuilder name, int size);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessageTimeoutW(IntPtr w, uint msg, IntPtr wp, StringBuilder lp, uint flags, uint ms, out IntPtr r);
  [DllImport("user32.dll", EntryPoint = "SendMessageTimeoutW")] static extern IntPtr SendNumber(IntPtr w, uint msg, IntPtr wp, IntPtr lp, uint flags, uint ms, out IntPtr r);
  [DllImport("user32.dll")] static extern IntPtr GetParent(IntPtr w);
  [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr w);
  [DllImport("user32.dll")] static extern bool PostMessageW(IntPtr w, uint msg, IntPtr wp, IntPtr lp);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr h, out uint code);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CreateProcessW(string app, string cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string dir, ref SI si, out PI pi);
  delegate bool EnumProc(IntPtr w, IntPtr l);
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct SI { public int cb; public string reserved, desktop, title; public int x, y, w, h, cx, cy, fill, flags; public short show, cb2; public IntPtr r2, i, o, e; }
  [StructLayout(LayoutKind.Sequential)]
  struct PI { public IntPtr process, thread; public uint pid, tid; }

  static string Text(IntPtr w) { var b = new StringBuilder(4096); IntPtr r; SendMessageTimeoutW(w, WM_GETTEXT, (IntPtr)4096, b, ABORT_IF_HUNG, 1000, out r); return b.ToString().Replace("&", ""); }
  static string Class(IntPtr w) { var b = new StringBuilder(64); GetClassNameW(w, b, 64); return b.ToString(); }
  static bool Ticked(IntPtr w) { IntPtr r; SendNumber(w, BM_GETCHECK, IntPtr.Zero, IntPtr.Zero, ABORT_IF_HUNG, 1000, out r); return r == (IntPtr)1; }

  // The dialogs on that desktop, the newest first: a question stands in front of the page it came from.
  static List<IntPtr> Dialogs(IntPtr desk) {
    var all = new List<IntPtr>(); EnumDesktopWindows(desk, (w, l) => { if (IsWindowVisible(w) && Class(w) == "#32770") all.Add(w); return true; }, IntPtr.Zero); return all;
  }
  static List<IntPtr> Parts(IntPtr dialog) {
    var all = new List<IntPtr>(); EnumChildWindows(dialog, (w, l) => { if (IsWindowVisible(w)) all.Add(w); return true; }, IntPtr.Zero); return all;
  }

  // A step is done when its button is gone or can't be pressed any more; a press that came to nothing is tried again.
  static void Walk(IntPtr desk, IntPtr process, Step[] steps, int timeoutMs, Walked said) {
    var clock = Stopwatch.StartNew(); int at = 0; long quiet = 0, pressed = 0;
    while (clock.ElapsedMilliseconds < timeoutMs) {
      Thread.Sleep(30);
      var dialogs = Dialogs(desk);
      if (at == steps.Length) {
        if (dialogs.Count > 0 || WaitForSingleObject(process, 0) != 0) { quiet = 0; continue; }
        if (quiet == 0) quiet = clock.ElapsedMilliseconds;          // the uninstaller's copy may be on its way
        if (clock.ElapsedMilliseconds - quiet > 500) { said.ended = true; break; }
        continue;
      }
      var step = steps[at]; bool there = false, tick = !string.IsNullOrEmpty(step.tick);   // PowerShell hands over a missing text as an empty one
      foreach (var dialog in dialogs) {
        if (!IsWindowEnabled(dialog)) continue;                     // a question stands in front of it
        var texts = new List<string>(); var ticked = new List<string>(); IntPtr button = IntPtr.Zero, box = IntPtr.Zero;
        foreach (var p in Parts(dialog)) {
          string t = Text(p); if (t == "") continue; texts.Add(t);
          if (Class(p) != "Button") continue;
          if (Ticked(p)) ticked.Add(t);
          if (t == step.click && IsWindowEnabled(p)) button = p;
          if (tick && t == step.tick) box = p;
        }
        if (button == IntPtr.Zero || (tick && box == IntPtr.Zero) || !texts.Exists(t => t.Contains(step.see))) continue;
        there = true;
        if (pressed != 0 && clock.ElapsedMilliseconds - pressed < 500) break;
        if (pressed == 0) said.met.Add(new Met { texts = texts.ToArray(), ticked = ticked.ToArray() });
        if (box != IntPtr.Zero) { IntPtr r; SendNumber(box, BM_SETCHECK, (IntPtr)1, IntPtr.Zero, ABORT_IF_HUNG, 1000, out r); }
        PostMessageW(GetParent(button), WM_COMMAND, (IntPtr)GetDlgCtrlID(button), button);   // what a click tells the dialog; a click itself needs a desktop in use
        said.presses++; pressed = clock.ElapsedMilliseconds;
        break;
      }
      if (!there && pressed != 0) { at++; pressed = 0; }
    }
    if (!said.ended) {
      foreach (var dialog in Dialogs(desk)) {
        said.stuck += "[" + string.Join(" | ", Parts(dialog).ConvertAll(Text).FindAll(t => t != "").ToArray()) + "]";
        uint pid; GetWindowThreadProcessId(dialog, out pid);
        try { Process.GetProcessById((int)pid).Kill(); } catch (Exception) { }     // only a window of that desktop, so only what was started here
      }
      if (said.stuck == "") said.stuck = "no window, at step " + at;
    }
  }

  public static Walked Run(string exe, Step[] steps, int timeoutMs) {
    var said = new Walked(); string name = "dc-walk-" + Process.GetCurrentProcess().Id;
    IntPtr desk = CreateDesktopW(name, IntPtr.Zero, IntPtr.Zero, 0, GENERIC_ALL, IntPtr.Zero);
    if (desk == IntPtr.Zero) throw new Win32Exception();
    var si = new SI(); si.cb = Marshal.SizeOf(typeof(SI)); si.desktop = "WinSta0\\" + name; PI pi;
    if (!CreateProcessW(exe, "\"" + exe + "\"", IntPtr.Zero, IntPtr.Zero, false, 0, IntPtr.Zero, Path.GetTempPath(), ref si, out pi)) throw new Win32Exception();
    var t = new Thread(() => { if (SetThreadDesktop(desk)) Walk(desk, pi.process, steps, timeoutMs, said); });   // only a thread of that desktop may
    t.Start(); t.Join();
    uint code; if (WaitForSingleObject(pi.process, 0) == 0 && GetExitCodeProcess(pi.process, out code)) said.exitCode = code;
    CloseHandle(pi.thread); CloseHandle(pi.process); CloseDesktop(desk);
    return said;
  }
}
}
'@

$list = @($Steps | ConvertFrom-Json | ForEach-Object { $_ } | ForEach-Object { New-Object DailyCommit.Step -Property @{ see = $_.see; tick = $_.tick; click = $_.click } })
$said = [DailyCommit.WalkInstaller]::Run($Exe, [DailyCommit.Step[]]$list, $TimeoutSec * 1000)
[pscustomobject]@{ met = @($said.met); presses = $said.presses; ended = $said.ended; exitCode = $said.exitCode; stuck = $said.stuck } | ConvertTo-Json -Depth 4 -Compress
