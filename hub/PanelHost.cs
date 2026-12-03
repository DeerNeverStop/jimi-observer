using System;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

namespace JimiPanel {
    public class Input {
        public readonly ConcurrentQueue<string> Messages = new ConcurrentQueue<string>();
        public Action Wake;
        public volatile bool Closed;
        private void Notify() {
            var cb = Wake;
            if (cb != null) { try { cb(); } catch {} }
        }
        public void Start() {
            var thread = new Thread(() => {
                try {
                    string line;
                    while ((line = Console.ReadLine()) != null) {
                        Messages.Enqueue(line);
                        Notify();
                    }
                } catch (System.IO.IOException) {} finally { Closed = true; Notify(); }
            });
            thread.IsBackground = true;
            thread.Start();
        }
        public string Next() { string line; return Messages.TryDequeue(out line) ? line : null; }
    }
    public static class Native {
        [StructLayout(LayoutKind.Sequential)] struct Point { public int X,Y; }
        [StructLayout(LayoutKind.Sequential)] struct Rect { public int Left,Top,Right,Bottom; }
        [StructLayout(LayoutKind.Sequential)] struct MonitorInfo { public int Size; public Rect Monitor,Work; public int Flags; }
        [DllImport("user32.dll")] static extern bool GetCursorPos(out Point point);
        [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window,out Rect r);
        [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
        [DllImport("user32.dll")] static extern IntPtr MonitorFromPoint(Point point,uint flags);
        [DllImport("user32.dll")] static extern bool GetMonitorInfo(IntPtr monitor,ref MonitorInfo info);
        [DllImport("shcore.dll")] static extern int GetDpiForMonitor(IntPtr monitor,int type,out uint x,out uint y);
        [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr awareness);
        [DllImport("psapi.dll")] static extern bool EmptyWorkingSet(IntPtr hProcess);
        [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr window,IntPtr after,int x,int y,int width,int height,uint flags);
        static Point anchor;
        public static void EnableDpi() { SetThreadDpiAwarenessContext(new IntPtr(-4)); }
        public static void TrimMemory() { try { GC.Collect(2, GCCollectionMode.Optimized, false); EmptyWorkingSet(Process.GetCurrentProcess().Handle); } catch {} }
        public static void Anchor() { GetCursorPos(out anchor); }
        public static void Place(IntPtr window,double width,double height) {
            var monitor = MonitorFromPoint(anchor,2);
            var info = new MonitorInfo { Size = Marshal.SizeOf(typeof(MonitorInfo)) };
            if (!GetMonitorInfo(monitor,ref info)) return;
            uint dpi,other;
            if (GetDpiForMonitor(monitor,0,out dpi,out other) != 0 || dpi == 0) dpi = 96;
            var r = info.Work;
            int w = (int)Math.Ceiling(width*dpi/96), h = (int)Math.Ceiling(height*dpi/96);
            int gap = (int)Math.Ceiling(6*dpi/96.0);
            int x = anchor.X+gap+w <= r.Right ? anchor.X+gap : anchor.X-gap-w;
            int y = anchor.Y+gap+h <= r.Bottom ? anchor.Y+gap : anchor.Y-gap-h;
            SetWindowPos(window,IntPtr.Zero,Math.Max(r.Left,Math.Min(x,r.Right-w)),Math.Max(r.Top,Math.Min(y,r.Bottom-h)),0,0,0x0015);
        }
        public static bool ClickOutside(IntPtr window) {
            if (GetAsyncKeyState(1) >= 0 && GetAsyncKeyState(2) >= 0 && GetAsyncKeyState(4) >= 0) return false;
            Point p; Rect r;
            return GetCursorPos(out p) && GetWindowRect(window,out r) && (p.X<r.Left || p.X>=r.Right || p.Y<r.Top || p.Y>=r.Bottom);
        }
    }
}
