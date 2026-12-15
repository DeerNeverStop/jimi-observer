using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Threading;

namespace CodexObserver
{
    public static class DesktopWindow
    {
        [StructLayout(LayoutKind.Sequential)]
        public struct Point { public int X, Y; }

        [StructLayout(LayoutKind.Sequential)]
        private struct Rect { public int Left, Top, Right, Bottom; }

        [StructLayout(LayoutKind.Sequential)]
        private struct MonitorInfo { public int Size; public Rect Monitor, Work; public uint Flags; }
        [DllImport("user32.dll")] private static extern IntPtr MonitorFromWindow(IntPtr window, uint nearest);
        [DllImport("user32.dll")] private static extern bool GetMonitorInfo(IntPtr monitor, ref MonitorInfo info);
        public struct Placement { public int X, Y, Width, Height; public bool FlipX, FlipY; }

        [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
        [DllImport("psapi.dll")] private static extern bool EmptyWorkingSet(IntPtr hProcess);
        [DllImport("user32.dll")] private static extern short GetAsyncKeyState(int key);
        public static bool IsHostForeground { get { return currentHost != IntPtr.Zero && GetForegroundWindow() == currentHost; } }
        public static void TrimMemory()
        {
            try
            {
                GC.Collect(2, GCCollectionMode.Optimized, false);
                EmptyWorkingSet(Process.GetCurrentProcess().Handle);
            }
            catch { }
        }
        public static bool IsShiftDown { get { return GetAsyncKeyState(0x10) < 0; } }
        // Poll only while the portrait menu is open. A short tap between ticks can
        // set the transition bit; the high bit also catches a held physical button.
        public static bool MenuEscapePressed { get { return (GetAsyncKeyState(0x1B) & 0x8001) != 0; } }
        public static int MenuMouseButtons {
            get {
                return (MenuButtonPressed(1) ? 1 : 0) | (MenuButtonPressed(2) ? 2 : 0) |
                       (MenuButtonPressed(4) ? 4 : 0) | (MenuButtonPressed(5) ? 8 : 0) |
                       (MenuButtonPressed(6) ? 16 : 0);
            }
        }
        private static bool MenuButtonPressed(int button) { return (GetAsyncKeyState(button) & 0x8001) != 0; }
        public static bool HasOtherModifierOrMouseButton {
            get {
                // Control, Alt, both Windows keys, then left/right/middle/X mouse buttons.
                return GetAsyncKeyState(0x11) < 0 || GetAsyncKeyState(0x12) < 0 ||
                    GetAsyncKeyState(0x5B) < 0 || GetAsyncKeyState(0x5C) < 0 ||
                    GetAsyncKeyState(1) < 0 || GetAsyncKeyState(2) < 0 ||
                    GetAsyncKeyState(4) < 0 || GetAsyncKeyState(5) < 0 || GetAsyncKeyState(6) < 0;
            }
        }
        private delegate bool EnumCallback(IntPtr window, IntPtr unused);
        private delegate void WinEventDelegate(IntPtr hWinEventHook, uint eventType, IntPtr hwnd, int idObject, int idChild, uint dwEventThread, uint dwmsEventTime);
        [DllImport("user32.dll")] private static extern bool EnumWindows(EnumCallback callback, IntPtr unused);
        [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr window, uint command);
        [DllImport("user32.dll")] private static extern IntPtr WindowFromPoint(Point location);
        [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr window, uint flag);
        [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr window, uint attribute, out int value, int size);
        [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr window);
        [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
        [DllImport("user32.dll")] private static extern bool GetClientRect(IntPtr window, out Rect rect);
        [DllImport("user32.dll")] private static extern bool ClientToScreen(IntPtr window, ref Point point);
        [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr window, StringBuilder name, int max);
        [DllImport("user32.dll")] private static extern uint GetDpiForWindow(IntPtr window);
        [DllImport("user32.dll")] private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
        [DllImport("user32.dll")] private static extern int GetWindowLong(IntPtr window, int index);
        [DllImport("user32.dll")] private static extern int SetWindowLong(IntPtr window, int index, int value);
        [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);
        [DllImport("user32.dll")] private static extern IntPtr SetWinEventHook(uint eventMin, uint eventMax, IntPtr hmodWinEventProc, WinEventDelegate lpfnWinEventProc, uint idProcess, uint idThread, uint dwFlags);
        [DllImport("user32.dll")] private static extern bool UnhookWinEvent(IntPtr hWinEventHook);
        [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] private static extern bool QueryFullProcessImageName(IntPtr process, int flags, StringBuilder exeName, ref int size);
        [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct ProcessEntry
        {
            public uint Size, Usage, ProcessId;
            public IntPtr DefaultHeapId;
            public uint ModuleId, Threads, ParentProcessId;
            public int PriorityBase;
            public uint Flags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string ExeFile;
        }
        [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "Process32FirstW")] private static extern bool Process32First(IntPtr snapshot, ref ProcessEntry entry);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "Process32NextW")] private static extern bool Process32Next(IntPtr snapshot, ref ProcessEntry entry);

        // Foreground, current host and the background scan ask about different
        // processes in one tick, so remember each answer for a while. Expiry
        // bounds the effect of a process ID being reused by another program.
        private static readonly Dictionary<uint, KeyValuePair<bool, DateTime>> processVerdicts = new Dictionary<uint, KeyValuePair<bool, DateTime>>();
        private static IntPtr currentHost;
        private static DateTime nextSearch;

        private static readonly WinEventDelegate winEventDelegate = OnWinEvent;
        private static readonly List<IntPtr> globalHooks = new List<IntPtr>();
        private static readonly List<IntPtr> hostHooks = new List<IntPtr>();
        private static uint hookedHostPid;
        private static Action hookCallback;
        private static bool inHookCallback;

        public static void EnablePerMonitorDpi()
        {
            SetThreadDpiAwarenessContext(new IntPtr(-4));
        }

        private static void SetCurrentHost(IntPtr next)
        {
            if (currentHost == next) return;
            currentHost = next;
            if (globalHooks.Count > 0)
            {
                uint pid = 0;
                if (next != IntPtr.Zero) GetWindowThreadProcessId(next, out pid);
                UpdateHostHooks(pid);
            }
        }

        private static void UpdateHostHooks(uint pid)
        {
            if (hookedHostPid == pid) return;
            for (int i = 0; i < hostHooks.Count; i++)
            {
                if (hostHooks[i] != IntPtr.Zero) UnhookWinEvent(hostHooks[i]);
            }
            hostHooks.Clear();
            hookedHostPid = pid;
            if (pid == 0) return;
            const uint flags = 0x0002; // WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS
            IntPtr h1 = SetWinEventHook(0x0008, 0x000B, IntPtr.Zero, winEventDelegate, pid, 0, flags);
            if (h1 != IntPtr.Zero) hostHooks.Add(h1);
            IntPtr h2 = SetWinEventHook(0x8001, 0x800B, IntPtr.Zero, winEventDelegate, pid, 0, flags);
            if (h2 != IntPtr.Zero) hostHooks.Add(h2);
        }

        public static bool StartWinEventHooks(Action onChanged)
        {
            StopWinEventHooks();
            hookCallback = onChanged;
            if (onChanged == null) return false;
            const uint flags = 0x0002; // WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS
            uint[][] ranges = new uint[][] {
                new uint[] { 0x0003, 0x0003 }, // EVENT_SYSTEM_FOREGROUND
                new uint[] { 0x000B, 0x000B }, // EVENT_SYSTEM_MOVESIZEEND
                new uint[] { 0x0016, 0x0017 }, // EVENT_SYSTEM_MINIMIZESTART..END
                new uint[] { 0x8017, 0x8018 }  // EVENT_OBJECT_CLOAKED..UNCLOAKED
            };
            for (int i = 0; i < ranges.Length; i++)
            {
                IntPtr h = SetWinEventHook(ranges[i][0], ranges[i][1], IntPtr.Zero, winEventDelegate, 0, 0, flags);
                if (h != IntPtr.Zero) globalHooks.Add(h);
            }
            if (currentHost != IntPtr.Zero)
            {
                uint pid = 0;
                GetWindowThreadProcessId(currentHost, out pid);
                UpdateHostHooks(pid);
            }
            return globalHooks.Count > 0;
        }

        public static void StopWinEventHooks()
        {
            hookCallback = null;
            UpdateHostHooks(0);
            for (int i = 0; i < globalHooks.Count; i++)
            {
                if (globalHooks[i] != IntPtr.Zero) UnhookWinEvent(globalHooks[i]);
            }
            globalHooks.Clear();
        }

        private static void OnWinEvent(IntPtr hWinEventHook, uint eventType, IntPtr hwnd, int idObject, int idChild, uint dwEventThread, uint dwmsEventTime)
        {
            if (hookCallback == null || inHookCallback) return;
            if (eventType >= 0x8000 && (idObject != 0 || idChild != 0)) return;
            if (eventType == 0x800B && hwnd != currentHost) return;
            if (eventType == 0x0003 && currentHost == IntPtr.Zero) nextSearch = DateTime.MinValue;
            try
            {
                inHookCallback = true;
                hookCallback();
            }
            catch { }
            finally
            {
                inHookCallback = false;
            }
        }

        private static string GetProcessImagePath(uint pid)
        {
            if (pid == 0) return null;
            IntPtr handle = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
            if (handle == IntPtr.Zero) return null;
            try
            {
                var sb = new StringBuilder(1024);
                int cap = sb.Capacity;
                return QueryFullProcessImageName(handle, 0, sb, ref cap) ? sb.ToString(0, cap) : null;
            }
            finally
            {
                CloseHandle(handle);
            }
        }

        private static bool IsCodexImagePath(string imagePath)
        {
            if (String.IsNullOrEmpty(imagePath)) return false;
            string name;
            try { name = Path.GetFileNameWithoutExtension(imagePath); }
            catch (ArgumentException) { return false; }
            if (String.Equals(name, "Codex", StringComparison.OrdinalIgnoreCase)) return true;
            if (!String.Equals(name, "ChatGPT", StringComparison.OrdinalIgnoreCase)) return false;
            return imagePath.IndexOf(@"\OpenAI.Codex_", StringComparison.OrdinalIgnoreCase) >= 0;
        }

        // The desktop app's own app-server: inside the Codex MSIX package, or
        // resources\codex.exe beside an Electron Codex.exe/ChatGPT.exe.
        public static bool IsDesktopHostImage(string imagePath)
        {
            if (String.IsNullOrEmpty(imagePath)) return false;
            if (imagePath.IndexOf(@"\OpenAI.Codex_", StringComparison.OrdinalIgnoreCase) >= 0) return true;
            try
            {
                string resources = Path.GetDirectoryName(imagePath);
                if (!String.Equals(Path.GetFileName(imagePath), "codex.exe", StringComparison.OrdinalIgnoreCase) ||
                    !String.Equals(Path.GetFileName(resources), "resources", StringComparison.OrdinalIgnoreCase)) return false;
                string app = Path.GetDirectoryName(resources);
                return File.Exists(Path.Combine(app, "Codex.exe")) || File.Exists(Path.Combine(app, "ChatGPT.exe"));
            }
            catch (ArgumentException) { return false; }
        }

        // 1: the Codex desktop app launched this process tree. 0: another client
        // (CLI, IDE extension). -1: the process is gone, so the window watcher decides.
        public static int DesktopHostState(int pid)
        {
            var parents = new Dictionary<uint, uint>();
            IntPtr snapshot = CreateToolhelp32Snapshot(0x2, 0); // TH32CS_SNAPPROCESS
            if (snapshot == IntPtr.Zero || snapshot == new IntPtr(-1)) return -1;
            try
            {
                var entry = new ProcessEntry { Size = (uint)Marshal.SizeOf(typeof(ProcessEntry)) };
                for (bool more = Process32First(snapshot, ref entry); more; more = Process32Next(snapshot, ref entry))
                    parents[entry.ProcessId] = entry.ParentProcessId;
            }
            finally { CloseHandle(snapshot); }
            uint current = (uint)pid;
            if (pid <= 0 || !parents.ContainsKey(current)) return -1;
            // A launcher shim or shell can sit between the app-server and Node.
            for (int depth = 0; depth < 16 && current != 0; depth++)
            {
                if (IsDesktopHostImage(GetProcessImagePath(current))) return 1;
                uint parent;
                if (!parents.TryGetValue(current, out parent) || parent == current) break;
                current = parent;
            }
            return 0;
        }

        public static bool HasCodexHostProcess()
        {
            Process[] codexProcs = null;
            try
            {
                codexProcs = Process.GetProcessesByName("Codex");
                if (codexProcs != null && codexProcs.Length > 0) return true;
            }
            catch { }
            finally
            {
                if (codexProcs != null) for (int i = 0; i < codexProcs.Length; i++) codexProcs[i].Dispose();
            }

            Process[] chatProcs = null;
            try
            {
                chatProcs = Process.GetProcessesByName("ChatGPT");
                if (chatProcs != null)
                {
                    for (int i = 0; i < chatProcs.Length; i++)
                    {
                        string imagePath = null;
                        try { imagePath = GetProcessImagePath((uint)chatProcs[i].Id); } catch { }
                        if (imagePath != null && imagePath.IndexOf(@"\OpenAI.Codex_", StringComparison.OrdinalIgnoreCase) >= 0) return true;
                    }
                }
            }
            catch { }
            finally
            {
                if (chatProcs != null) for (int i = 0; i < chatProcs.Length; i++) chatProcs[i].Dispose();
            }
            return false;
        }

        private static bool IsCodexWindow(IntPtr window, uint pid)
        {
            var name = new StringBuilder(128);
            GetClassName(window, name, name.Capacity);
            if (!name.ToString().StartsWith("Chrome_WidgetWin_", StringComparison.Ordinal)) return false;
            var now = DateTime.UtcNow;
            KeyValuePair<bool, DateTime> verdict;
            if (processVerdicts.TryGetValue(pid, out verdict) && now < verdict.Value) return verdict.Key;
            if (processVerdicts.Count >= 256) processVerdicts.Clear();
            bool codex = IsCodexProcess(pid);
            processVerdicts[pid] = new KeyValuePair<bool, DateTime>(codex, now.AddSeconds(30));
            return codex;
        }

        private static bool IsCodexProcess(uint pid)
        {
            string imagePath = GetProcessImagePath(pid);
            if (imagePath != null) return IsCodexImagePath(imagePath);
            try
            {
                using (var process = Process.GetProcessById((int)pid))
                {
                    if (String.Equals(process.ProcessName, "Codex", StringComparison.OrdinalIgnoreCase)) return true;
                    if (!String.Equals(process.ProcessName, "ChatGPT", StringComparison.OrdinalIgnoreCase)) return false;
                    // The Windows Codex package can present its work window through ChatGPT.exe.
                    var path = process.MainModule.FileName;
                    return path.IndexOf(@"\OpenAI.Codex_", StringComparison.OrdinalIgnoreCase) >= 0;
                }
            }
            catch (System.ComponentModel.Win32Exception) { return false; }
            catch (InvalidOperationException) { return false; }
            catch (ArgumentException) { return false; }
        }

        public static bool TryGetCorner(IntPtr overlay, out Point corner, out double scale)
        {
            IntPtr foreground = GetForegroundWindow();
            if (TryGetWindowCorner(foreground, out corner, out scale))
            {
                SetCurrentHost(foreground);
                return true;
            }
            if (currentHost != IntPtr.Zero)
            {
                if (TryGetWindowCorner(currentHost, out corner, out scale))
                {
                    if (CornerExposed(currentHost, overlay, corner, scale)) return true;
                }
                else
                {
                    SetCurrentHost(IntPtr.Zero);
                    nextSearch = DateTime.MinValue;
                }
            }
            if (DateTime.UtcNow < nextSearch)
            {
                corner = new Point();
                scale = 1;
                return false;
            }
            nextSearch = DateTime.UtcNow.AddMilliseconds(2500);
            IntPtr found = IntPtr.Zero;
            EnumWindows(delegate(IntPtr window, IntPtr unused) {
                Point point;
                double dpi;
                if (!TryGetWindowCorner(window, out point, out dpi) || !CornerExposed(window, overlay, point, dpi)) return true;
                found = window;
                return false;
            }, IntPtr.Zero);
            SetCurrentHost(found);
            return TryGetWindowCorner(found, out corner, out scale);
        }

        private static bool CornerExposed(IntPtr host, IntPtr overlay, Point corner, double scale)
        {
            // Sample the companion's 116-DIP footprint. Actual occlusion is handled
            // by the window manager using the host's normal Z order.
            for (int x = 8; x <= 112; x += 26)
                for (int y = 8; y <= 112; y += 26)
                {
                    var point = new Point { X = corner.X - (int)(x * scale), Y = corner.Y - (int)(y * scale) };
                    var hit = GetAncestor(WindowFromPoint(point), 2);
                    if (hit == host || (hit == overlay && host == currentHost)) return true;
                }
            return false;
        }

        // Also lets the doctor verify a live work window without activating it.
        public static bool TryGetWindowCorner(IntPtr window, out Point corner, out double scale)
        {
            corner = new Point();
            scale = 1;
            if (window == IntPtr.Zero || !IsWindowVisible(window) || IsIconic(window)) return false;
            uint pid;
            GetWindowThreadProcessId(window, out pid);
            if (!IsCodexWindow(window, pid)) return false;
            return ReadClientCorner(window, out corner, out scale);
        }

        // The VS Code adapter supplies only a previously authenticated, foreground HWND.
        public static bool TryGetBoundCorner(IntPtr window, out Point corner, out double scale)
        {
            corner = new Point();
            scale = 1;
            if (window == IntPtr.Zero || window != GetForegroundWindow() || !IsWindowVisible(window) || IsIconic(window)) return false;
            if (!ReadClientCorner(window, out corner, out scale)) return false;
            SetCurrentHost(window);
            return true;
        }

        private static bool ReadClientCorner(IntPtr window, out Point corner, out double scale)
        {
            corner = new Point();
            scale = 1;
            int cloaked;
            if (DwmGetWindowAttribute(window, 14, out cloaked, sizeof(int)) == 0 && cloaked != 0) return false;

            Rect rect;
            if (!GetClientRect(window, out rect) || rect.Right < 300 || rect.Bottom < 210) return false;
            corner.X = rect.Right;
            corner.Y = rect.Bottom;
            var dpi = GetDpiForWindow(window);
            if (dpi != 0) scale = dpi / 96.0;
            return ClientToScreen(window, ref corner);
        }

        public static void PreventActivation(IntPtr window)
        {
            const int extendedStyle = -20, noActivate = 0x08000000, toolWindow = 0x80;
            SetWindowLong(window, extendedStyle, GetWindowLong(window, extendedStyle) | noActivate | toolWindow);
        }

        public static Placement Fit(Point corner, double scale, int widthDip, int heightDip, int left, int top, int right, int bottom)
        {
            int width = (int)Math.Round(widthDip * scale);
            int height = (int)Math.Round(heightDip * scale);
            int pet = (int)Math.Round(116 * scale);
            int petX = Math.Max(left, Math.Min(corner.X-pet,right-pet));
            int petY = Math.Max(top, Math.Min(corner.Y-pet,bottom-pet));
            bool flipX = petX+pet-width < left && right-petX > petX+pet-left;
            bool flipY = petY+pet-height < top && bottom-petY > petY+pet-top;
            return new Placement {
                X=Math.Max(left,Math.Min(right-width, flipX ? petX : petX+pet-width)),
                Y=Math.Max(top,Math.Min(bottom-height, flipY ? petY : petY+pet-height)),
                Width=width,Height=height,FlipX=flipX,FlipY=flipY
            };
        }
        public static Placement Locate(Point corner, double scale, int widthDip, int heightDip)
        {
            var monitor=new MonitorInfo {Size=Marshal.SizeOf(typeof(MonitorInfo))};
            if (GetMonitorInfo(MonitorFromWindow(currentHost,2),ref monitor)) {
                var r=monitor.Work;
                return Fit(corner,scale,widthDip,heightDip,r.Left,r.Top,r.Right,r.Bottom);
            }
            return Fit(corner,scale,widthDip,heightDip,-1000000,-1000000,1000000,1000000);
        }
        public static void Place(IntPtr window, Placement layout, bool moved)
        {
            if (currentHost == IntPtr.Zero) return;
            const uint noActivate = 0x10, noOwnerZOrder = 0x200, noZOrder = 0x4;
            var flags = noActivate | noOwnerZOrder;
            var previous = GetWindow(currentHost, 3); // GW_HWNDPREV, immediately above Codex.
            if (!moved && previous == window) return;
            if (previous == window) flags |= noZOrder;
            else if (previous != IntPtr.Zero && (GetWindowLong(previous, -20) & 8) != 0)
                previous = IntPtr.Zero; // Top of the normal band, below every topmost window.
            SetWindowPos(window, previous, layout.X, layout.Y, layout.Width, layout.Height, flags);
        }

        // The panel server answers once the panel is shown, or gives up after 9.5 s.
        public static int PanelReplyTimeoutMs = 10000;

        private static bool TrySendPanelPipe(string homeDir, string host, string threadId)
        {
            try
            {
                string keyPath = Path.Combine(homeDir, "instance.key");
                if (!File.Exists(keyPath)) return false;
                string key = File.ReadAllText(keyPath, Encoding.UTF8).Trim();
                if (key.Length != 48) return false;
                for (int i = 0; i < 48; i++)
                {
                    char c = key[i];
                    if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
                }
                string validThread = (!String.IsNullOrEmpty(threadId) && Regex.IsMatch(threadId, @"^[\w.-]{1,128}$")) ? threadId : null;
                string json = validThread != null
                    ? "{\"op\":\"open\",\"host\":\"" + host + "\",\"thread\":\"" + validThread + "\"}\n"
                    : "{\"op\":\"open\",\"host\":\"" + host + "\",\"thread\":null}\n";

                using (var pipe = new NamedPipeClientStream(".", "jimi-panel-" + key, PipeDirection.InOut, PipeOptions.Asynchronous))
                {
                    pipe.Connect(16);
                    byte[] outBytes = Encoding.UTF8.GetBytes(json);
                    pipe.Write(outBytes, 0, outBytes.Length);
                    pipe.Flush();
                    byte[] buf = new byte[512];
                    // A stalled panel must not hold this worker; fall back to launching it.
                    Task<int> read = pipe.ReadAsync(buf, 0, buf.Length);
                    if (!read.Wait(PanelReplyTimeoutMs))
                    {
                        read.ContinueWith(t => { var ignored = t.Exception; }, TaskContinuationOptions.OnlyOnFaulted);
                        return false;
                    }
                    int n = read.Result;
                    if (n <= 0) return false;
                    string reply = Encoding.UTF8.GetString(buf, 0, n);
                    return reply.IndexOf("\"ok\":true", StringComparison.Ordinal) >= 0;
                }
            }
            catch
            {
                return false;
            }
        }

        public static void OpenPanelAsync(string overviewScript, string nodePath, string host, string threadId, Action onFailed)
        {
            var dispatcher = Dispatcher.CurrentDispatcher;
            ThreadPool.QueueUserWorkItem(delegate {
                try
                {
                    string homeDir = Path.GetDirectoryName(overviewScript);
                    if (TrySendPanelPipe(homeDir, host, threadId)) return;

                    string validThread = (!String.IsNullOrEmpty(threadId) && Regex.IsMatch(threadId, @"^[\w.-]{1,128}$")) ? threadId : null;
                    var info = new ProcessStartInfo();
                    info.FileName = nodePath;
                    info.WorkingDirectory = homeDir;
                    info.Arguments = validThread != null
                        ? "overview.cjs --open " + host + " --thread " + validThread
                        : "overview.cjs --open " + host;
                    info.UseShellExecute = false;
                    info.CreateNoWindow = true;
                    using (var proc = Process.Start(info)) { }
                }
                catch
                {
                    if (onFailed != null && !dispatcher.HasShutdownStarted) dispatcher.BeginInvoke(onFailed);
                }
            });
        }
    }

    public sealed class ParentStream
    {
        private readonly object sync = new object();
        private string latest;
        private readonly Queue<string> events;
        readonly Dispatcher dispatcher = Dispatcher.CurrentDispatcher;
        int queued;
        public Action WakeCallback;
        public Action WakeAction { get { return NotifyWake; } }
        public ParentStream() {}
        public ParentStream(bool ordered) { if (ordered) events = new Queue<string>(); }
        public volatile bool Closed;

        public void Start()
        {
            var reader = new Thread(ReadUntilClosed);
            reader.IsBackground = true;
            reader.Start();
        }

        private void NotifyWake()
        {
            // A PowerShell delegate has no runspace on the input thread. Dispatch the delegate itself,
            // coalescing a burst of messages and window events into one pass on the owner thread.
            if (WakeCallback == null || dispatcher.HasShutdownStarted || Interlocked.Exchange(ref queued, 1) != 0) return;
            dispatcher.BeginInvoke(DispatcherPriority.Input, new Action(delegate {
                Interlocked.Exchange(ref queued, 0);
                var cb = WakeCallback;
                if (cb != null && !dispatcher.HasShutdownStarted) cb();
            }));
        }

        private void ReadUntilClosed()
        {
            try
            {
                using (var input = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8))
                {
                    string line;
                    while ((line = input.ReadLine()) != null)
                    {
                        if (line.Length == 0 || line.Length > 16384) continue;
                        lock (sync) {
                            if (events == null) latest = line;
                            else {
                                if (events.Count == 64) events.Dequeue();
                                events.Enqueue(line);
                            }
                        }
                        NotifyWake();
                    }
                }
            }
            catch (IOException) { /* The MCP parent disconnected. */ }
            finally
            {
                Closed = true;
                NotifyWake();
            }
        }

        public string TakeLatest()
        {
            lock (sync)
            {
                string value = latest;
                latest = null;
                return value;
            }
        }

        public string TakeNext()
        {
            lock (sync) { return events != null && events.Count > 0 ? events.Dequeue() : null; }
        }
    }

    public sealed class DialogueEngine
    {
        public sealed class ReplyInfo
        {
            public bool active;
            public string reply;
        }

        private struct CursorEntry
        {
            public int Index;
            public string[] Group;
        }

        private readonly Dictionary<string, string[][]> catalog;
        private readonly Dictionary<string, CursorEntry> cursors = new Dictionary<string, CursorEntry>(StringComparer.Ordinal);
        private readonly List<string> pending = new List<string>();
        private readonly List<long> taps = new List<long>();
        private long expires = long.MinValue;

        private DialogueEngine(Dictionary<string, string[][]> parsed)
        {
            catalog = WithoutUnfilled(parsed);
        }

        // This engine has no live values for {quota_5h}-style placeholders (the VS Code WPF fallback
        // shows Gemini's lines too), so groups that need them are left out while others remain.
        private static readonly System.Text.RegularExpressions.Regex Unfilled =
            new System.Text.RegularExpressions.Regex(@"\{[A-Za-z_][A-Za-z0-9_]*\}");

        private static Dictionary<string, string[][]> WithoutUnfilled(Dictionary<string, string[][]> parsed)
        {
            var result = new Dictionary<string, string[][]>(StringComparer.Ordinal);
            foreach (var pair in parsed)
            {
                var kept = new List<string[]>();
                foreach (var group in pair.Value)
                {
                    bool unfilled = false;
                    foreach (var line in group)
                        if (line != null && Unfilled.IsMatch(line)) { unfilled = true; break; }
                    if (!unfilled) kept.Add(group);
                }
                result[pair.Key] = kept.Count > 0 ? kept.ToArray() : pair.Value;
            }
            return result;
        }

        private static long NowMs()
        {
            return DateTime.UtcNow.Ticks / TimeSpan.TicksPerMillisecond;
        }

        public object ResetTaps()
        {
            taps.Clear();
            return null;
        }

        public bool RegisterTap()
        {
            long now = NowMs();
            for (int i = taps.Count - 1; i >= 0; i--)
            {
                long t = taps[i];
                if (!(t <= now && now - t <= 1500)) taps.RemoveAt(i);
            }
            taps.Add(now);
            if (taps.Count < 3) return false;
            taps.Clear();
            return true;
        }

        public object ClearReply()
        {
            expires = long.MinValue;
            pending.Clear();
            return null;
        }

        public ReplyInfo ReplyState()
        {
            if (NowMs() >= expires) ClearReply();
            return new ReplyInfo
            {
                active = expires != long.MinValue,
                reply = pending.Count > 0 ? pending[0] : null
            };
        }

        public string TakeReply()
        {
            ReplyInfo state = ReplyState();
            if (state.reply != null)
            {
                pending.RemoveAt(0);
                expires = NowMs() + 8000;
            }
            return state.reply;
        }

        public string[][] Pool(string ev)
        {
            string[][] groups;
            if (ev == null || !catalog.TryGetValue(ev, out groups))
                throw new InvalidOperationException("Unknown dialogue event: " + ev);
            var copy = new string[groups.Length][];
            for (int i = 0; i < groups.Length; i++)
                copy[i] = (string[])groups[i].Clone();
            return copy;
        }

        public string First(string ev)
        {
            return Pool(ev)[0][0];
        }

        private static bool GroupsEqual(string[] a, string[] b)
        {
            if (a == null || b == null || a.Length != b.Length) return false;
            for (int i = 0; i < a.Length; i++)
                if (!String.Equals(a[i], b[i], StringComparison.Ordinal)) return false;
            return true;
        }

        public string[] Next(string ev)
        {
            string[][] choices = Pool(ev);
            CursorEntry prev;
            bool hasPrev = cursors.TryGetValue(ev, out prev);
            int index = hasPrev ? (prev.Index + 1) % choices.Length : 0;
            if (hasPrev && GroupsEqual(choices[index], prev.Group))
            {
                for (int offset = 1; offset < choices.Length; offset++)
                {
                    int other = (index + offset) % choices.Length;
                    if (!GroupsEqual(choices[other], prev.Group))
                    {
                        index = other;
                        break;
                    }
                }
            }
            string[] chosen = choices[index];
            cursors[ev] = new CursorEntry { Index = index, Group = chosen };
            pending.Clear();
            for (int i = 1; i < chosen.Length; i++) pending.Add(chosen[i]);
            expires = NowMs() + 8000;
            return (string[])chosen.Clone();
        }

        // Short lines for every event the desktop companion asks for. Used only
        // when dialogue.js is missing an event or cannot be read at all.
        private static readonly string[][] Fallback = {
            new[] { "rage", "\u8fd8\u76ef\u4e2a\u5c41\uff01\u6eda\u53bb\u5e72\u70b9\u522b\u7684\uff01" },
            new[] { "opening", "\u6211\u5728\u8fd9\u513f\u770b\u7740\u3002" }, new[] { "idle", "\u5f85\u673a\u4e2d\u3002" },
            new[] { "working", "\u6b63\u5728\u5e72\u6d3b\u3002" }, new[] { "focus", "\u4e0a\u4e0b\u6587\u5feb\u6ee1\u4e86\u3002" },
            new[] { "done", "\u8fd9\u4e00\u8f6e\u505a\u5b8c\u4e86\u3002" }, new[] { "interrupted", "\u8fd9\u4e00\u8f6e\u4e2d\u65ad\u4e86\u3002" },
            new[] { "unknown", "\u8fd8\u6ca1\u8bfb\u5230\u7528\u91cf\u3002" }, new[] { "poke", "\u522b\u6233\u5566\u3002" },
            new[] { "playful", "\u563f\u563f\u3002" }, new[] { "quotaLow", "\u989d\u5ea6\u4e0d\u591a\u4e86\u3002" },
            new[] { "quotaEmpty", "\u989d\u5ea6\u7528\u5b8c\u4e86\u3002" }, new[] { "quotaRevived", "\u989d\u5ea6\u56de\u6765\u4e86\u3002" }
        };

        public static DialogueEngine FromFile(string scriptPath)
        {
            return new DialogueEngine(ParseFile(scriptPath));
        }

        public static DialogueEngine FromFileOrDefault(string scriptPath)
        {
            Dictionary<string, string[][]> parsed;
            try { parsed = ParseFile(scriptPath); }
            catch (Exception error)
            {
                try { Console.Error.WriteLine("Dialogue catalog unavailable: " + error.Message); } catch { }
                parsed = new Dictionary<string, string[][]>(StringComparer.Ordinal);
            }
            foreach (var line in Fallback)
                if (!parsed.ContainsKey(line[0])) parsed[line[0]] = new[] { new[] { line[1] } };
            return new DialogueEngine(parsed);
        }

        private static Dictionary<string, string[][]> ParseFile(string scriptPath)
        {
            string src = File.ReadAllText(scriptPath, Encoding.UTF8);
            int marker = src.IndexOf("const catalog =", StringComparison.Ordinal);
            if (marker < 0) throw new InvalidOperationException("Missing dialogue catalog in " + scriptPath);
            int start = src.IndexOf('{', marker);
            if (start < 0) throw new InvalidOperationException("Malformed dialogue catalog in " + scriptPath);
            int pos = start;
            return ParseCatalogObject(src, ref pos);
        }

        // Also accepts what a hand edit commonly leaves behind: comments,
        // trailing commas, single quotes and unquoted keys.
        private static void SkipWs(string s, ref int i)
        {
            while (i < s.Length)
            {
                if (Char.IsWhiteSpace(s[i])) i++;
                else if (s[i] == '/' && i + 1 < s.Length && s[i + 1] == '/')
                {
                    while (i < s.Length && s[i] != '\n') i++;
                }
                else if (s[i] == '/' && i + 1 < s.Length && s[i + 1] == '*')
                {
                    int close = s.IndexOf("*/", i + 2, StringComparison.Ordinal);
                    if (close < 0) throw new InvalidOperationException("Unterminated comment at " + i);
                    i = close + 2;
                }
                else break;
            }
        }

        private static void Expect(string s, ref int i, char ch)
        {
            SkipWs(s, ref i);
            if (i >= s.Length || s[i] != ch)
                throw new InvalidOperationException("Expected '" + ch + "' at " + i);
            i++;
        }

        private static bool Peek(string s, ref int i, char ch)
        {
            SkipWs(s, ref i);
            return i < s.Length && s[i] == ch;
        }

        private static string ReadJsonString(string s, ref int i)
        {
            SkipWs(s, ref i);
            if (i >= s.Length || (s[i] != '"' && s[i] != '\''))
                throw new InvalidOperationException("Expected string at " + i);
            char quote = s[i++];
            var sb = new StringBuilder();
            while (i < s.Length)
            {
                char c = s[i++];
                if (c == quote) return sb.ToString();
                if (c != '\\') { sb.Append(c); continue; }
                if (i >= s.Length) break;
                char esc = s[i++];
                switch (esc)
                {
                    case 'b': sb.Append('\b'); break;
                    case 'f': sb.Append('\f'); break;
                    case 'n': sb.Append('\n'); break;
                    case 'r': sb.Append('\r'); break;
                    case 't': sb.Append('\t'); break;
                    case 'u':
                        if (i + 4 > s.Length) throw new InvalidOperationException("Short unicode escape");
                        ushort code = UInt16.Parse(s.Substring(i, 4), NumberStyles.HexNumber, CultureInfo.InvariantCulture);
                        sb.Append((char)code);
                        i += 4;
                        break;
                    default: sb.Append(esc); break;
                }
            }
            throw new InvalidOperationException("Unterminated string");
        }

        private static string ReadKey(string s, ref int i)
        {
            SkipWs(s, ref i);
            if (i < s.Length && (s[i] == '"' || s[i] == '\'')) return ReadJsonString(s, ref i);
            int start = i;
            while (i < s.Length && (Char.IsLetterOrDigit(s[i]) || s[i] == '_' || s[i] == '$')) i++;
            if (i == start) throw new InvalidOperationException("Expected key at " + i);
            return s.Substring(start, i - start);
        }

        private static Dictionary<string, string[][]> ParseCatalogObject(string s, ref int i)
        {
            var dict = new Dictionary<string, string[][]>(StringComparer.Ordinal);
            Expect(s, ref i, '{');
            while (!Peek(s, ref i, '}'))
            {
                string key = ReadKey(s, ref i);
                Expect(s, ref i, ':');
                var groups = new List<string[]>();
                Expect(s, ref i, '[');
                while (!Peek(s, ref i, ']'))
                {
                    var lines = new List<string>();
                    Expect(s, ref i, '[');
                    while (!Peek(s, ref i, ']'))
                    {
                        lines.Add(ReadJsonString(s, ref i));
                        if (!Peek(s, ref i, ',')) break;
                        i++;
                    }
                    Expect(s, ref i, ']');
                    if (lines.Count > 0) groups.Add(lines.ToArray());
                    if (!Peek(s, ref i, ',')) break;
                    i++;
                }
                Expect(s, ref i, ']');
                if (groups.Count > 0) dict[key] = groups.ToArray();
                if (!Peek(s, ref i, ',')) break;
                i++;
            }
            Expect(s, ref i, '}');
            return dict;
        }
    }
}
