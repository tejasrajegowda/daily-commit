<#
  Starts the PC app on a Windows desktop of its own (nothing appears on the screen in use) and watches it with every
  process it ever starts: each TCP connection to an address beyond this PC, and each UDP socket that is not on this PC's own
  loopback, "any address" included: a program that only sends has just that. Not seen: a name asked of Windows' own DNS
  service, which asks for everybody. No admin needed. The IP Helper tables and a process snapshot are read from C#, some 50 times a second; the app starts paused and
  runs only after the first look, so nothing is missed.

  -UntilExit: watches until the app ends by itself (the start-up probe), at most DurationSec.
  Otherwise watches DurationSec, then closes the window as a person would and goes on watching until the app has ended.
  Prints one line of JSON (scripts/desktop/outbound.ts reads and judges it). No page text, no command line: of that, only
  what kind of process it is, and for the web engine's own whether the shell's two network walls are in it.
#>
param(
  [Parameter(Mandatory)][string]$Exe,
  [int]$DurationSec = 60,
  [int]$IntervalMs = 20,
  [switch]$UntilExit
)
$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

namespace DailyCommit {
public static class WatchApp {
  const uint CREATE_SUSPENDED = 0x4, CREATE_NO_WINDOW = 0x08000000, GENERIC_ALL = 0x10000000, QUERY_LIMITED = 0x1000, PROCESS_TERMINATE = 0x1, WM_CLOSE = 0x10;
  const int CLOSE_WAIT_MS = 20000;

  [DllImport("iphlpapi.dll")] static extern uint GetExtendedTcpTable(IntPtr t, ref int size, bool order, int af, int cls, uint r);
  [DllImport("iphlpapi.dll")] static extern uint GetExtendedUdpTable(IntPtr t, ref int size, bool order, int af, int cls, uint r);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32FirstW(IntPtr h, ref PE e);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32NextW(IntPtr h, ref PE e);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr h, out long create, out long exit, out long kernel, out long user);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr h, out uint code);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll")] static extern uint ResumeThread(IntPtr h);
  [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr h, uint code);
  [DllImport("winmm.dll")] static extern uint timeBeginPeriod(uint ms);
  [DllImport("winmm.dll")] static extern uint timeEndPeriod(uint ms);
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int cls, IntPtr buf, int size, out int needed);
  [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateDesktopW(string name, IntPtr device, IntPtr mode, uint flags, uint access, IntPtr sec);
  [DllImport("user32.dll", SetLastError = true)] static extern bool SetThreadDesktop(IntPtr desk);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desk);
  [DllImport("user32.dll")] static extern bool EnumDesktopWindows(IntPtr desk, EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr w, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr w);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr w, StringBuilder name, int size);
  [DllImport("user32.dll", SetLastError = true)] static extern bool PostMessageW(IntPtr w, uint msg, IntPtr wp, IntPtr lp);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CreateProcessW(string app, string cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string dir, ref SI si, out PI pi);
  delegate bool EnumProc(IntPtr w, IntPtr l);

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct PE { public uint dwSize, cntUsage, pid; public IntPtr heap; public uint module, threads, ppid; public int pri; public uint flags;
              [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string exe; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct SI { public int cb; public string reserved, desktop, title; public int x, y, w, h, cx, cy, fill, flags; public short show, cb2; public IntPtr r2, i, o, e; }
  [StructLayout(LayoutKind.Sequential)]
  struct PI { public IntPtr process, thread; public uint pid, tid; }

  public class Proc { public string exe, type; public bool walls; }
  public class Finding { public string kind, process, type, remote, state; public int port; public long firstSeenMs; public int samples; }
  public class Report {
    public int wantedMs; public long watchedMs; public int samples; public long longestGapMs;
    public List<Proc> processes = new List<Proc>(); public List<Finding> findings = new List<Finding>();
    public bool shown, endedEarly; public long? closedMs; public long? exitCode;
  }

  static readonly string[] TcpStates = { "?", "CLOSED", "LISTEN", "SYN_SENT", "SYN_RCVD", "ESTABLISHED", "FIN_WAIT1", "FIN_WAIT2", "CLOSE_WAIT", "CLOSING", "LAST_ACK", "TIME_WAIT", "DELETE_TCB" };

  // A process's start time, or -1 if it can't be read. Windows keeps a dead parent's number, and a newer process can get
  // it: a child is a child only if it started after its parent.
  static long Started(uint pid) {
    long t = -1; IntPtr h = OpenProcess(QUERY_LIMITED, false, pid);
    if (h != IntPtr.Zero) { long c, e, k, u; if (GetProcessTimes(h, out c, out e, out k, out u)) t = c; CloseHandle(h); }
    return t;
  }
  static bool ChildOf(uint child, uint parent, Dictionary<uint, long> starts) {
    long c = Started(child), p; if (!starts.TryGetValue(parent, out p)) p = -1;
    if (c == -1 || p == -1 || c < p) return false;
    starts[child] = c; return true;
  }

  // What kind of web-engine process this is, from its command line's own two switches; nothing else of it is kept.
  static string TypeOf(uint pid, out bool walls) {
    walls = false;
    IntPtr h = OpenProcess(QUERY_LIMITED, false, pid); if (h == IntPtr.Zero) return "?";
    try {
      int need; NtQueryInformationProcess(h, 60, IntPtr.Zero, 0, out need); if (need <= 0) return "?";
      IntPtr buf = Marshal.AllocHGlobal(need);
      try {
        if (NtQueryInformationProcess(h, 60, buf, need, out need) != 0) return "?";
        int len = Marshal.ReadInt16(buf) & 0xFFFF; string line = Marshal.PtrToStringUni(Marshal.ReadIntPtr(buf, IntPtr.Size), len / 2);
        walls = line.Contains("--proxy-server=http://127.0.0.1:9") && line.Contains("--force-webrtc-ip-handling-policy=disable_non_proxied_udp");
        Match sub = Regex.Match(line, @"--utility-sub-type=([\w.]+)"); if (sub.Success) return sub.Groups[1].Value;
        Match type = Regex.Match(line, @"--type=([\w-]+)"); return type.Success ? type.Groups[1].Value : "";
      } finally { Marshal.FreeHGlobal(buf); }
    } finally { CloseHandle(h); }
  }

  static byte[] Table(bool tcp, int af) {
    int size = 0; int cls = tcp ? 5 /* OWNER_PID_ALL */ : 1 /* OWNER_PID */;
    for (int i = 0; i < 8; i++) {
      IntPtr buf = size > 0 ? Marshal.AllocHGlobal(size) : IntPtr.Zero;
      try {
        uint rc = tcp ? GetExtendedTcpTable(buf, ref size, false, af, cls, 0) : GetExtendedUdpTable(buf, ref size, false, af, cls, 0);
        if (rc == 0) { if (buf == IntPtr.Zero) return new byte[4]; var b = new byte[size]; Marshal.Copy(buf, b, 0, size); return b; }
        if (rc != 122 /* INSUFFICIENT_BUFFER */) throw new Win32Exception((int)rc, "the connection table can't be read");
        size += 4096;
      } finally { if (buf != IntPtr.Zero) Marshal.FreeHGlobal(buf); }
    }
    throw new Exception("the connection table grew faster than it could be read");
  }

  static Dictionary<uint, PE> Snapshot() {
    var d = new Dictionary<uint, PE>(); IntPtr h = CreateToolhelp32Snapshot(2, 0);
    var e = new PE(); e.dwSize = (uint)Marshal.SizeOf(typeof(PE));
    if (Process32FirstW(h, ref e)) do { d[e.pid] = e; } while (Process32NextW(h, ref e));
    CloseHandle(h); return d;
  }
  static int Port(byte[] b, int o) { return (b[o] << 8) | b[o + 1]; }
  static bool Any(IPAddress a) { return a.Equals(IPAddress.Any) || a.Equals(IPAddress.IPv6Any); }   // of a TCP connection: none yet

  // The app's own window, by its class: the framework keeps a helper window that nobody sees and Windows calls visible.
  const string APP_WINDOW = "Tauri Window";
  static bool IsAppWindow(IntPtr w) { var name = new StringBuilder(64); GetClassNameW(w, name, 64); return name.ToString() == APP_WINDOW && IsWindowVisible(w); }

  // Looks for the app's window on its own desktop, and closes it. Only a thread of that desktop may post to it.
  static void Windows(IntPtr desk, uint root, bool close, ref bool shown) {
    bool any = false;
    var t = new Thread(() => {
      if (!SetThreadDesktop(desk)) return;
      EnumDesktopWindows(desk, (w, l) => {
        uint pid; GetWindowThreadProcessId(w, out pid);
        if (pid == root && IsAppWindow(w)) { any = true; if (close) PostMessageW(w, WM_CLOSE, IntPtr.Zero, IntPtr.Zero); }
        return true;
      }, IntPtr.Zero);
    });
    t.Start(); t.Join(); if (any) shown = true;
  }

  public static Report Run(string exe, int durationMs, int intervalMs, bool untilExit) {
    var rep = new Report { wantedMs = durationMs };
    string name = "dc-watch-" + Process.GetCurrentProcess().Id;
    IntPtr desk = CreateDesktopW(name, IntPtr.Zero, IntPtr.Zero, 0, GENERIC_ALL, IntPtr.Zero);
    if (desk == IntPtr.Zero) throw new Win32Exception();
    var si = new SI(); si.cb = Marshal.SizeOf(typeof(SI)); si.desktop = "WinSta0\\" + name; PI pi;
    if (!CreateProcessW(exe, "\"" + exe + "\"", IntPtr.Zero, IntPtr.Zero, false, CREATE_SUSPENDED | CREATE_NO_WINDOW, IntPtr.Zero, Path.GetDirectoryName(exe), ref si, out pi)) throw new Win32Exception();
    uint root = pi.pid;
    var tree = new HashSet<uint> { root }; var starts = new Dictionary<uint, long>(); starts[root] = Started(root);
    var procs = new Dictionary<uint, Proc>(); var seen = new Dictionary<string, Finding>();
    var clock = Stopwatch.StartNew(); long last = 0, closing = -1, looked = -1000; bool resumed = false;
    timeBeginPeriod(1);                       // or a wait of 20 ms may take 31
    Process.GetCurrentProcess().PriorityClass = ProcessPriorityClass.High;   // a busy PC must not make it look away
    try {
      while (true) {
        long now = clock.ElapsedMilliseconds;
        if (now - last > rep.longestGapMs) rep.longestGapMs = now - last;
        last = now;
        bool ended = resumed && WaitForSingleObject(pi.process, 0) == 0;
        var all = Snapshot();
        for (bool grew = true; grew; ) { grew = false; foreach (var p in all.Values) if (p.pid != 0 && !tree.Contains(p.pid) && tree.Contains(p.ppid) && ChildOf(p.pid, p.ppid, starts)) { tree.Add(p.pid); grew = true; } }
        foreach (var pid in tree) {
          PE p; Proc known; if (!all.TryGetValue(pid, out p)) continue;
          if (!procs.TryGetValue(pid, out known)) procs[pid] = known = new Proc { exe = p.exe, type = "?" };
          if (known.type == "?") known.type = pid == root ? "" : TypeOf(pid, out known.walls);
        }
        Action<string, uint, IPAddress, int, string> hit = (kind, pid, addr, port, state) => {
          if (!tree.Contains(pid) || IPAddress.IsLoopback(addr) || (state != "bound" && Any(addr))) return;
          string key = kind + "|" + pid + "|" + addr + "|" + port; Finding f;
          if (!seen.TryGetValue(key, out f)) {
            Proc p; procs.TryGetValue(pid, out p);
            f = new Finding { kind = kind, process = p == null ? "?" : p.exe, type = p == null ? "?" : p.type, remote = addr.ToString(), port = port, state = state, firstSeenMs = now };
            seen[key] = f; rep.findings.Add(f);
          }
          f.samples++;
        };
        var t4 = Table(true, 2); int n = BitConverter.ToInt32(t4, 0);
        for (int i = 0; i < n; i++) { int o = 4 + i * 24; uint st = BitConverter.ToUInt32(t4, o); if (st == 2) continue;
          hit("tcp4", BitConverter.ToUInt32(t4, o + 20), new IPAddress(BitConverter.ToUInt32(t4, o + 12)), Port(t4, o + 16), TcpStates[Math.Min(st, 12)]); }
        var t6 = Table(true, 23); n = BitConverter.ToInt32(t6, 0);
        for (int i = 0; i < n; i++) { int o = 4 + i * 56; uint st = BitConverter.ToUInt32(t6, o + 48); if (st == 2) continue;
          var ra = new byte[16]; Array.Copy(t6, o + 24, ra, 0, 16);
          hit("tcp6", BitConverter.ToUInt32(t6, o + 52), new IPAddress(ra), Port(t6, o + 44), TcpStates[Math.Min(st, 12)]); }
        var u4 = Table(false, 2); n = BitConverter.ToInt32(u4, 0);
        for (int i = 0; i < n; i++) { int o = 4 + i * 12; hit("udp4-bound", BitConverter.ToUInt32(u4, o + 8), new IPAddress(BitConverter.ToUInt32(u4, o)), Port(u4, o + 4), "bound"); }
        var u6 = Table(false, 23); n = BitConverter.ToInt32(u6, 0);
        for (int i = 0; i < n; i++) { int o = 4 + i * 28; var la = new byte[16]; Array.Copy(u6, o, la, 0, 16);
          hit("udp6-bound", BitConverter.ToUInt32(u6, o + 24), new IPAddress(la), Port(u6, o + 20), "bound"); }
        if (closing < 0) rep.samples++;

        if (!resumed) { ResumeThread(pi.thread); resumed = true; }
        if (ended) {
          uint code; if (GetExitCodeProcess(pi.process, out code)) rep.exitCode = code;
          if (closing >= 0) rep.closedMs = now - closing; else { rep.watchedMs = now; rep.endedEarly = !untilExit; }
          break;
        }
        if (closing < 0 && !rep.shown && now - looked >= 250) { looked = now; Windows(desk, root, false, ref rep.shown); }
        if (closing < 0 && now >= durationMs) {
          rep.watchedMs = now; if (untilExit) break;
          closing = now; Windows(desk, root, true, ref rep.shown);
        }
        if (closing >= 0 && now - closing > CLOSE_WAIT_MS) break;
        int wait = intervalMs - (int)(clock.ElapsedMilliseconds - now); if (wait > 0) Thread.Sleep(wait);
      }
    } finally {
      timeEndPeriod(1);
      // only what this watch started, and only if it is still there
      if (WaitForSingleObject(pi.process, 0) != 0) {
        foreach (var pid in tree) {
          if (pid == root || Started(pid) != starts[pid]) continue;
          IntPtr h = OpenProcess(PROCESS_TERMINATE, false, pid); if (h != IntPtr.Zero) { TerminateProcess(h, 99); CloseHandle(h); }
        }
        TerminateProcess(pi.process, 99);
      }
      CloseHandle(pi.thread); CloseHandle(pi.process); CloseDesktop(desk);
    }
    rep.processes.AddRange(procs.Values);
    return rep;
  }
}
}
'@

$report = [DailyCommit.WatchApp]::Run($Exe, $DurationSec * 1000, $IntervalMs, [bool]$UntilExit)
$dns = @(Get-DnsClientServerAddress | ForEach-Object { $_.ServerAddresses } | Where-Object { $_ } | Sort-Object -Unique)
$doh = @(Get-DnsClientDohServerAddress | ForEach-Object { $_.ServerAddress } | Where-Object { $_ } | Sort-Object -Unique)
$proxy = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings'
[pscustomobject]@{
  proxy = $(if ($proxy.ProxyEnable -eq 1) { [string]$proxy.ProxyServer } else { '' })
  wantedMs = $report.wantedMs; watchedMs = $report.watchedMs; samples = $report.samples; longestGapMs = $report.longestGapMs
  processes = @($report.processes); findings = @($report.findings); dns = $dns; doh = $doh
  shown = $report.shown; endedEarly = $report.endedEarly; closedMs = $report.closedMs; exitCode = $report.exitCode
} | ConvertTo-Json -Depth 4 -Compress
