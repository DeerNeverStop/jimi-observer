using System;
using System.IO;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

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
        private delegate bool EnumCallback(IntPtr window, IntPtr unused);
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

        private static IntPtr cachedWindow;
        private static uint cachedPid;
        private static bool cachedHost;
        private static IntPtr currentHost;
        private static DateTime nextSearch;

        public static void EnablePerMonitorDpi()
        {
            SetThreadDpiAwarenessContext(new IntPtr(-4));
        }

        private static bool IsCodexWindow(IntPtr window, uint pid)
        {
            var name = new StringBuilder(128);
            GetClassName(window, name, name.Capacity);
            if (!name.ToString().StartsWith("Chrome_WidgetWin_", StringComparison.Ordinal)) return false;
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
                currentHost = foreground;
                return true;
            }
            if (TryGetWindowCorner(currentHost, out corner, out scale) && CornerExposed(currentHost, overlay, corner, scale))
                return true;
            if (DateTime.UtcNow < nextSearch) return false;
            nextSearch = DateTime.UtcNow.AddSeconds(1);
            IntPtr found = IntPtr.Zero;
            EnumWindows(delegate(IntPtr window, IntPtr unused) {
                Point point;
                double dpi;
                if (!TryGetWindowCorner(window, out point, out dpi) || !CornerExposed(window, overlay, point, dpi)) return true;
                found = window;
                return false;
            }, IntPtr.Zero);
            currentHost = found;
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
            if (window != cachedWindow || pid != cachedPid)
            {
                cachedWindow = window;
                cachedPid = pid;
                cachedHost = IsCodexWindow(window, pid);
            }
            if (!cachedHost) return false;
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
    }

    public sealed class ParentStream
    {
        private readonly object sync = new object();
        private string latest;
        public volatile bool Closed;

        public void Start()
        {
            var reader = new Thread(ReadUntilClosed);
            reader.IsBackground = true;
            reader.Start();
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
                        lock (sync) { latest = line; }
                    }
                }
            }
            catch (IOException) { /* The MCP parent disconnected. */ }
            finally { Closed = true; }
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
    }
}
