<#
  Starts the PC app on a Windows desktop of its own (nothing appears on the screen in use) and does there what a person or
  Windows would, one command a line from its input, one line of answer each. When its input ends, a copy still running is
  stopped. scripts/desktop/live-check.ts drives it.
    show N            minimises (6) or restores (9) the window        close        the window's own close button
    state             visible, minimised, hidden or "gone <code>"     pulse        seconds since the PC's last input
    second            starts the app once more and waits for that one to end
    key N CLASS       a key pressed and let go in the web engine's window of that class
    endsession WHICH  Windows' two messages at the end of a session, to the framework's helper window or the app's own first
    kill              ends it at once
#>
param([Parameter(Mandatory)][string]$Exe)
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
public static class LaunchHidden {
  const uint WM_SETFOCUS = 7, WM_CLOSE = 0x10, WM_QUERYENDSESSION = 0x11, WM_ENDSESSION = 0x16, WM_KEYDOWN = 0x100, WM_KEYUP = 0x101;
  static readonly IntPtr LOGOFF = (IntPtr)unchecked((int)0x80000000);
  [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateDesktopW(string name, IntPtr device, IntPtr mode, uint flags, uint access, IntPtr sec);
  [DllImport("user32.dll", SetLastError = true)] static extern bool SetThreadDesktop(IntPtr desk);
  [DllImport("user32.dll")] static extern bool EnumDesktopWindows(IntPtr desk, EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr w, EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr w, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr w);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr w);
  [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr w, int how);
  [DllImport("user32.dll")] static extern bool PostMessageW(IntPtr w, uint msg, IntPtr wp, IntPtr lp);
  [DllImport("user32.dll")] static extern IntPtr SendMessageTimeoutW(IntPtr w, uint msg, IntPtr wp, IntPtr lp, uint flags, uint ms, out IntPtr r);
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LastInput l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr w, StringBuilder name, int size);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CreateProcessW(string app, string cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string dir, ref SI si, out PI pi);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr h, out uint code);
  [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr h, uint code);
  delegate bool EnumProc(IntPtr w, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] struct LastInput { public uint size, tick; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct SI { public int cb; public string reserved, desktop, title; public int x, y, w, h, cx, cy, fill, flags; public short show, cb2; public IntPtr r2, i, o, e; }
  [StructLayout(LayoutKind.Sequential)] struct PI { public IntPtr process, thread; public uint pid, tid; }

  static string Class(IntPtr w) { var b = new StringBuilder(128); GetClassNameW(w, b, 128); return b.ToString(); }
  static PI Start(string exe, string desktop) {
    var si = new SI(); si.cb = Marshal.SizeOf(typeof(SI)); si.desktop = "WinSta0\\" + desktop; PI pi;
    if (!CreateProcessW(exe, "\"" + exe + "\"", IntPtr.Zero, IntPtr.Zero, false, 0, IntPtr.Zero, Path.GetDirectoryName(exe), ref si, out pi)) throw new Win32Exception();
    return pi;
  }
  static bool Ended(PI p, uint ms, out uint code) { bool gone = WaitForSingleObject(p.process, ms) == 0; GetExitCodeProcess(p.process, out code); return gone; }

  public static void Run(string exe) { var t = new Thread(() => Loop(exe)); t.Start(); t.Join(); }   // only a thread of that desktop reaches its windows
  static void Loop(string exe) {
    string name = "dc-live-" + Process.GetCurrentProcess().Id;
    IntPtr desk = CreateDesktopW(name, IntPtr.Zero, IntPtr.Zero, 0, 0x10000000, IntPtr.Zero);
    if (desk == IntPtr.Zero || !SetThreadDesktop(desk)) throw new Win32Exception();
    PI app = Start(exe, name); uint code; string line;
    Console.WriteLine("started"); Console.Out.Flush();
    while ((line = Console.In.ReadLine()) != null) {
      string answer; try { answer = Do(line.Split(' '), exe, name, desk, app); } catch (Exception e) { answer = "failed: " + e.GetType().Name; }
      Console.WriteLine(answer); Console.Out.Flush();
    }
    if (!Ended(app, 0, out code)) TerminateProcess(app.process, 99);
  }

  static List<IntPtr> Windows(IntPtr desk, uint of, Func<IntPtr, bool> like) {
    var all = new List<IntPtr>();
    EnumDesktopWindows(desk, (w, l) => { uint pid; GetWindowThreadProcessId(w, out pid); if (pid == of && like(w)) all.Add(w); return true; }, IntPtr.Zero);
    return all;
  }

  static string Do(string[] p, string exe, string name, IntPtr desk, PI app) {
    uint code; IntPtr r; var t = Stopwatch.StartNew();
    var own = Windows(desk, app.pid, w => Class(w) == "Tauri Window" && IsWindowVisible(w)); IntPtr window = own.Count > 0 ? own[0] : IntPtr.Zero;
    switch (p[0]) {
      case "show": return ShowWindowAsync(window, int.Parse(p[1])) ? "ok" : "failed";
      case "close": return PostMessageW(window, WM_CLOSE, IntPtr.Zero, IntPtr.Zero) ? "ok" : "failed";
      case "state": return Ended(app, 0, out code) ? "gone " + code : window == IntPtr.Zero ? "hidden" : IsIconic(window) ? "minimised" : "visible";
      case "pulse": { var last = new LastInput(); last.size = 8; GetLastInputInfo(ref last); return (unchecked((uint)Environment.TickCount - last.tick) / 1000).ToString(); }
      case "second": {
        PI two = Start(exe, name); bool gone = Ended(two, 40000, out code); if (!gone) TerminateProcess(two.process, 98);
        return gone ? "exit " + code + " after " + t.ElapsedMilliseconds : "still there";
      }
      case "key": {
        IntPtr to = IntPtr.Zero; EnumChildWindows(window, (w, l) => { if (Class(w) != p[2]) return true; to = w; return false; }, IntPtr.Zero);
        if (to == IntPtr.Zero) return "no such window";
        PostMessageW(to, WM_SETFOCUS, IntPtr.Zero, IntPtr.Zero); Thread.Sleep(100);
        PostMessageW(to, WM_KEYDOWN, (IntPtr)int.Parse(p[1]), (IntPtr)0x003F0001); Thread.Sleep(50);
        PostMessageW(to, WM_KEYUP, (IntPtr)int.Parse(p[1]), unchecked((IntPtr)(int)0xC03F0001)); return "ok";
      }
      case "endsession": {
        var both = Windows(desk, app.pid, w => Class(w) == "Tauri Window" || Class(w) == "Tao Thread Event Target");
        both.Sort((a, b) => Class(a).CompareTo(Class(b))); if (p[1] == "window") both.Reverse();       // the helper's class comes first by name
        bool agreed = true; foreach (var w in both) { SendMessageTimeoutW(w, WM_QUERYENDSESSION, IntPtr.Zero, LOGOFF, 0, 5000, out r); agreed &= r != IntPtr.Zero; }
        t.Restart(); foreach (var w in both) SendMessageTimeoutW(w, WM_ENDSESSION, (IntPtr)1, LOGOFF, 0, 9000, out r);
        bool gone = Ended(app, 9000, out code); if (!gone) TerminateProcess(app.process, 97);
        return both.Count + " windows, " + (agreed ? "agreed" : "refused") + ", " + (gone ? "gone" : "still there") + " after " + t.ElapsedMilliseconds;
      }
      case "kill": TerminateProcess(app.process, 99); return "ok";
      default: return "failed: no such command";
    }
  }
}
}
'@
[DailyCommit.LaunchHidden]::Run($Exe)
