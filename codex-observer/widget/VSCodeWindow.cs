using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows;
using System.Windows.Automation;

namespace CodexObserver
{
    // UI Automation locates an extension-owned, per-window marker once. Ordinary
    // frame positioning only compares the authenticated HWND to the foreground HWND.
    public sealed class VSCodeWindow : IDisposable
    {
        [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] private static extern uint GetDpiForWindow(IntPtr window);
        [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
        [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
        [DllImport("kernel32.dll", SetLastError = true)] private static extern bool CloseHandle(IntPtr handle);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool QueryFullProcessImageName(IntPtr process, int flags, StringBuilder exeName, ref int size);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr hwnd, StringBuilder name, int size);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern bool SetProp(IntPtr hwnd, string name, IntPtr value);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr GetProp(IntPtr hwnd, string name);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr RemoveProp(IntPtr hwnd, string name);
        private readonly string executable;
        private readonly string property = "JimiObserver.VSCode." + Guid.NewGuid().ToString("N");
        private readonly object sync = new object();
        private bool probing, disposed;
        private IntPtr evidence, bound;
        private AutomationElement evidenceWorkbench, candidateWorkbench;
        private EditorNotifications notifications;
        private long evidenceGeneration;
        public double StatusInsetDip { get; private set; }
        public VSCodeWindow(string executablePath) { executable = executablePath; StatusInsetDip = 22; }

        private static string TryGetProcessPath(uint pid)
        {
            var handle = OpenProcess(0x1000, false, pid);
            if (handle != IntPtr.Zero) {
                try {
                    var buf = new StringBuilder(1024);
                    int len = buf.Capacity;
                    if (QueryFullProcessImageName(handle, 0, buf, ref len) && len > 0) return buf.ToString(0, len);
                } finally { CloseHandle(handle); }
            }
            try {
                using (var process = Process.GetProcessById((int)pid))
                    return process.MainModule.FileName;
            } catch { return null; }
        }

        private static bool SameEditorFamily(string candidate, string reference)
        {
            if (string.IsNullOrEmpty(candidate) || string.IsNullOrEmpty(reference)) return false;
            if (string.Equals(candidate, reference, StringComparison.OrdinalIgnoreCase)) return true;
            try {
                var aName = System.IO.Path.GetFileName(candidate);
                var bName = System.IO.Path.GetFileName(reference);
                if (!string.Equals(aName, bName, StringComparison.OrdinalIgnoreCase)) return false;
                var aDir = System.IO.Path.GetDirectoryName(candidate) ?? "";
                var bDir = System.IO.Path.GetDirectoryName(reference) ?? "";
                return aDir.StartsWith(bDir, StringComparison.OrdinalIgnoreCase) ||
                       bDir.StartsWith(aDir, StringComparison.OrdinalIgnoreCase);
            } catch { return false; }
        }

        private bool IsEditor(IntPtr hwnd)
        {
            if (hwnd == IntPtr.Zero) return false;
            var name = new StringBuilder(64);
            GetClassName(hwnd, name, name.Capacity);
            if (name.ToString() != "Chrome_WidgetWin_1") return false;
            uint pid;
            GetWindowThreadProcessId(hwnd, out pid);
            return SameEditorFamily(TryGetProcessPath(pid), executable);
        }

        public void Probe(string marker, long generation)
        {
            var window = GetForegroundWindow();
            lock (sync) {
                if (disposed || probing || !IsEditor(window)) return;
                probing = true;
            }
            // UIA can wait for a busy renderer. Never block the UI thread, and allow
            // only one outstanding lookup per window even when the user switches focus.
            var thread = new Thread(delegate() {
                bool found = false;
                double statusInset = 22;
                AutomationElement workbench = null;
                try {
                    var root = AutomationElement.FromHandle(window);
                    var match = new PropertyCondition(AutomationElement.AutomationIdProperty, marker);
                    var element = root == null ? null : root.FindFirst(TreeScope.Descendants, match);
                    found = element != null;
                    for (int i = 0; element != null && i < 28; ++i) {
                        if (element.Current.AutomationId == "workbench.parts.statusbar" || element.Current.ControlType == ControlType.StatusBar) {
                            double height = element.Current.BoundingRectangle.Height * 96 / Math.Max(96u, GetDpiForWindow(window));
                            if (height > 6 && height < 100) statusInset = height;
                        }
                        if (EditorNotifications.HasClass(element.Current.ClassName, "monaco-workbench")) {
                            workbench = element;
                            break;
                        }
                        element = TreeWalker.RawViewWalker.GetParent(element);
                    }
                } catch (ElementNotAvailableException) {}
                  catch (InvalidOperationException) {}
                  catch (UnauthorizedAccessException) {}
                  catch (COMException) {}
                  catch (TimeoutException) {}
                  catch (ArgumentException) {}
                finally {
                    lock (sync) {
                        probing = false;
                        if (!disposed && found && GetForegroundWindow() == window) {
                            evidence = window; evidenceGeneration = generation;
                            evidenceWorkbench = workbench;
                            StatusInsetDip = statusInset;
                        }
                    }
                }
            });
            thread.IsBackground = true;
            thread.SetApartmentState(ApartmentState.MTA);
            thread.Start();
        }

        public IntPtr TakeCandidate(long generation)
        {
            lock (sync) {
                var result = evidence;
                evidence = IntPtr.Zero;
                if (evidenceGeneration != generation || result != GetForegroundWindow()) return IntPtr.Zero;
                candidateWorkbench = evidenceWorkbench;
                return result;
            }
        }

        public bool Bind(IntPtr candidate)
        {
            if (candidate != GetForegroundWindow() || !IsEditor(candidate)) return false;
            // The property disappears with this native window. A recycled numeric HWND
            // can never inherit the binding, even in the same Electron browser process.
            if (!SetProp(candidate, property, new IntPtr(1))) return false;
            bound = candidate;
            if (notifications != null) notifications.Dispose();
            notifications = candidateWorkbench == null ? null : new EditorNotifications(candidateWorkbench);
            return true;
        }

        public IntPtr Bound {
            get { return bound != IntPtr.Zero && GetProp(bound, property) == new IntPtr(1) ? bound : IntPtr.Zero; }
        }
        public bool IsForeground { get { return Bound != IntPtr.Zero && GetForegroundWindow() == bound; } }
        public bool ShouldYieldToNotification(int x, int y, int width, int height)
        {
            return notifications != null && notifications.Overlaps(new Rect(x, y, width, height));
        }
        public void PauseNotificationObservation()
        {
            if (notifications != null) notifications.Pause();
        }

        public void Dispose()
        {
            lock (sync) { disposed = true; }
            if (notifications != null) notifications.Dispose();
            if (Bound != IntPtr.Zero) RemoveProp(bound, property);
            bound = IntPtr.Zero;
        }
    }

    // Chromium exposes toast stacks and even an empty notification center as
    // direct children of this proven window's workbench. No labels, message
    // contents, lists, editor text or unrelated windows are inspected here.
    internal sealed class EditorNotifications : IDisposable
    {
        private readonly AutomationElement workbench;
        private readonly object gate = new object();
        private readonly AutoResetEvent wake = new AutoResetEvent(false);
        private Rect[] surfaces = new Rect[0];
        private bool stop, pending, active, awaitingSample;
        private int epoch, queuedEpoch;
        private volatile bool changed = true;
        private DateTime nextAllowed, nextRefresh, sampleDeadline;
        private Rect lastPlacement;

        internal EditorNotifications(AutomationElement workbench)
        {
            this.workbench = workbench;
            var thread = new Thread(Run);
            thread.IsBackground = true;
            thread.SetApartmentState(ApartmentState.MTA);
            thread.Start();
        }

        internal static bool HasClass(string classes, string name)
        {
            return !string.IsNullOrEmpty(classes) &&
                (" " + classes + " ").IndexOf(" " + name + " ", StringComparison.Ordinal) >= 0;
        }

        internal static bool IsNotificationSurface(string classes, Rect bounds)
        {
            return !bounds.IsEmpty && bounds.Width > 0 && bounds.Height > 0 && HasClass(classes, "visible") &&
                (HasClass(classes, "notifications-toasts") || HasClass(classes, "notifications-center"));
        }

        internal static bool Intersects(Rect[] surfaces, Rect target)
        {
            foreach (var rect in surfaces)
                if (rect.Left < target.Right && target.Left < rect.Right && rect.Top < target.Bottom && target.Top < rect.Bottom) return true;
            return false;
        }

        internal void Pause()
        {
            lock (gate) {
                if (!active) return;
                active = false;
                epoch++;
                surfaces = new Rect[0];
            }
        }

        internal bool Overlaps(Rect placement)
        {
            lock (gate) {
                var now = DateTime.UtcNow;
                if (stop) return false;
                // A toast may already cover the returning editor. Wait for this
                // focus generation's first snapshot, bounded if the provider stalls.
                if (!active) {
                    active = true;
                    awaitingSample = true;
                    sampleDeadline = now.AddMilliseconds(800);
                    nextAllowed = now;
                    changed = true;
                }
                if (lastPlacement != placement) { lastPlacement = placement; changed = true; }
                if (!pending && now >= nextAllowed && (changed || now >= nextRefresh)) {
                    changed = false;
                    pending = true;
                    queuedEpoch = epoch;
                    nextAllowed = now.AddMilliseconds(120);
                    nextRefresh = now.AddMilliseconds(650);
                    wake.Set();
                }
                return (awaitingSample && now < sampleDeadline) || Intersects(surfaces, placement);
            }
        }

        private Rect[] ReadSurfaces()
        {
            var request = new CacheRequest();
            request.TreeFilter = Automation.RawViewCondition;
            request.Add(AutomationElement.ClassNameProperty);
            request.Add(AutomationElement.BoundingRectangleProperty);
            var result = new List<Rect>(2);
            using (request.Activate()) {
                // One batched query, limited to the workbench's immediate
                // children (ordinarily two, plus any active notifications).
                var children = workbench.FindAll(TreeScope.Children, Condition.TrueCondition);
                foreach (AutomationElement child in children) {
                    var item = child.Cached;
                    var rect = item.BoundingRectangle;
                    if (IsNotificationSurface(item.ClassName, rect)) result.Add(rect);
                }
            }
            return result.ToArray();
        }

        private void OnStructureChanged(object sender, StructureChangedEventArgs args) { changed = true; }

        private void Run()
        {
            bool subscribed = false;
            try {
                try {
                    Automation.AddStructureChangedEventHandler(workbench, TreeScope.Element | TreeScope.Children, OnStructureChanged);
                    subscribed = true;
                } catch (SystemException) { /* The bounded foreground refresh also handles providers without events. */ }
                while (true) {
                    wake.WaitOne();
                    int reading;
                    lock (gate) {
                        if (stop) break;
                        if (!active || queuedEpoch != epoch) { pending = false; continue; }
                        reading = queuedEpoch;
                    }
                    Rect[] next;
                    try { next = ReadSurfaces(); }
                    catch (SystemException) { next = new Rect[0]; } // An inaccessible or retired provider must not strand a hidden pet.
                    lock (gate) {
                        pending = false;
                        if (stop) break;
                        if (reading == epoch) { surfaces = next; awaitingSample = false; }
                    }
                }
            } finally {
                if (subscribed) {
                    try { Automation.RemoveStructureChangedEventHandler(workbench, OnStructureChanged); }
                    catch (SystemException) { /* The window may already have closed. */ }
                }
                wake.Dispose();
            }
        }

        public void Dispose()
        {
            lock (gate) {
                if (stop) return;
                stop = true;
                wake.Set();
            }
        }
    }
}
