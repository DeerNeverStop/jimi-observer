using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Markup;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Media.Imaging;
using System.Windows.Threading;
using Microsoft.Win32;

namespace JimiPanel {
    internal static class Native {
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

        [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr window,IntPtr after,int x,int y,int width,int height,uint flags);
        [DllImport("psapi.dll")] static extern bool EmptyWorkingSet(IntPtr process);
        public static void ReleaseStandbyPages() {
            using (var process = Process.GetCurrentProcess()) EmptyWorkingSet(process.Handle);
        }
        static Point anchor;
        public static void EnableDpi() { SetThreadDpiAwarenessContext(new IntPtr(-4)); }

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

    // Typed messages contain only the projection from providers.cjs. Do not send conversation data to the view.
    public sealed class Limit {
        public string label { get; set; }
        public double remaining { get; set; }
        public string reset { get; set; }
    }
    public sealed class Snapshot {
        public string host { get; set; }
        public string model { get; set; }
        public string activity { get; set; }
        public string updated { get; set; }
        public double? context { get; set; }
        public long? used { get; set; }
        public long? capacity { get; set; }
        public long? total { get; set; }
        public Limit[] limits { get; set; }
    }
    public sealed class Message {
        public string kind { get; set; }
        public string host { get; set; }
        public int id { get; set; }
        public int seq { get; set; }
        public Snapshot info { get; set; }
    }

    public sealed class PanelView {
        readonly string directory, preferences;
        readonly Window view;
        readonly DispatcherTimer refresh = new DispatcherTimer();
        readonly DispatcherTimer mouse = new DispatcherTimer();
        readonly DispatcherTimer standby = new DispatcherTimer();
        readonly StackPanel limits;
        readonly TextBlock empty = new TextBlock {TextWrapping=TextWrapping.Wrap, Margin=new Thickness(0,7,0,1)};
        readonly List<LimitRow> rows = new List<LimitRow>();
        readonly Dictionary<string, BitmapImage> avatars = new Dictionary<string, BitmapImage>();
        readonly JavaScriptSerializer json = new JavaScriptSerializer {MaxJsonLength = 65536, RecursionLimit = 10};
        readonly StreamWriter output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) {AutoFlush=true};
        string role, theme;
        int id, seq;
        DateTime shown;
        IntPtr handle;
        bool busy, closing;
        public CheckBox RageMode { get; private set; }
        public Window View { get { return view; } }

        public PanelView(string dir) {
            directory = dir;
            string home = Environment.GetEnvironmentVariable("JIMI_OBSERVER_HOME");
            if (String.IsNullOrEmpty(home)) home = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "JimiObserver");
            preferences = Path.Combine(home, "preferences");
            Native.EnableDpi();
            // This small, mostly static, transparent popup does not need a private GPU rendering context.
            RenderOptions.ProcessRenderMode = RenderMode.SoftwareOnly;
            view = (Window)XamlReader.Parse(File.ReadAllText(Path.Combine(dir, "panel.xaml")));
            limits = Find<StackPanel>("Limits");
            empty.SetResourceReference(TextBlock.StyleProperty, "Caption");
            RageMode = Find<CheckBox>("RageMode");
            RageMode.Click += SaveRage;
            Find<Button>("Dismiss").Click += delegate { Hide(); };
            Find<Button>("Refresh").Click += delegate { Read(); };
            view.PreviewKeyDown += (s, e) => {
                if (e.Key == Key.Escape) { e.Handled = true; Hide(); }
                if (e.Key == Key.F5) { e.Handled = true; Read(); }
            };
            view.Deactivated += delegate { Hide(); };
            view.Closed += delegate { closing = true; view.Dispatcher.BeginInvokeShutdown(DispatcherPriority.Normal); };
            refresh.Interval = TimeSpan.FromSeconds(5);
            refresh.Tick += delegate { Read(); };
            // Even a click on a non-activating companion should dismiss the panel.
            // Return idle pages only after the rapid-toggle window. Avoid forcing a GC on every click.
            standby.Interval = TimeSpan.FromMilliseconds(450);
            standby.Tick += delegate { standby.Stop(); if (!view.IsVisible) Native.ReleaseStandbyPages(); };
            mouse.Interval = TimeSpan.FromMilliseconds(90);
            mouse.Tick += delegate {
                if ((DateTime.UtcNow-shown).TotalMilliseconds > 200 && Native.ClickOutside(handle)) Hide();
            };
        }

        T Find<T>(string name) where T : FrameworkElement { return (T)view.FindName(name); }
        TextBlock Text(string name) { return Find<TextBlock>(name); }
        Brush ColorOf(string key) { return (Brush)view.Resources[key]; }

        public void Theme(bool dark, bool contrast) {
            string next = role + (contrast ? "contrast" : dark ? "dark" : "light");
            if (theme == next) return;
            theme = next;
            bool claude = role == "claude", gemini = role == "gemini";
            string[] keys = {"Surface","Outline","Ink","Muted","Rule","Inset","Track","Accent","Tint","Low","Empty"};
            string[] palette = dark
                ? new [] {"#191B24","#444854","#F3F4FA","#B1B6C9","#343745","#252834","#3C4051",
                    claude ? "#FFB08C" : gemini ? "#93C7FF" : "#BDAAFF",
                    claude ? "#462F2B" : gemini ? "#203B58" : "#383052","#FFC275","#FF9098"}
                : new [] {"#FFFFFF","#D5D9E4","#1C2236","#5B637A","#E5E7F0","#F5F6FA","#E2E5EE",
                    claude ? "#A24327" : gemini ? "#235DA8" : "#6850BB",
                    claude ? "#FCECE4" : gemini ? "#E5F2FF" : "#F0EBFF","#995000","#BA3240"};
            for (int i = 0; i < keys.Length; i++) {
                if (contrast) {
                    bool background = i == 0 || i == 5 || i == 8;
                    view.Resources[keys[i]] = background ? SystemColors.WindowBrush : i == 6 ? SystemColors.GrayTextBrush : SystemColors.WindowTextBrush;
                } else {
                    var brush = new SolidColorBrush((Color)ColorConverter.ConvertFromString(palette[i]));
                    brush.Freeze();
                    view.Resources[keys[i]] = brush;
                }
            }
        }

        void UseSystemTheme() {
            bool dark = false;
            try {
                dark = Object.Equals(0, Registry.GetValue(@"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize", "AppsUseLightTheme", 1));
            } catch (Exception) { }
            Theme(dark, SystemParameters.HighContrast);
        }
        string RageFile { get { return Path.Combine(preferences, role + "-rage.enabled"); } }
        void SaveRage(object sender, RoutedEventArgs e) {
            if (role != "codex" && role != "claude") return;
            try {
                if (RageMode.IsChecked == true) { Directory.CreateDirectory(preferences); File.WriteAllText(RageFile, ""); }
                else if (File.Exists(RageFile)) File.Delete(RageFile);
            } catch (Exception error) {
                RageMode.IsChecked = File.Exists(RageFile);
                MessageBox.Show(view, error.Message, "未能保存暴躁模式");
            }
        }

        public void SetRole(string name) { SetRole(name, null); }
        void SetRole(string name, Snapshot initial) {
            if (name != "claude" && name != "codex" && name != "gemini") throw new ArgumentException("未知宿主");
            role = name;
            UseSystemTheme();
            string title = role == "codex" ? "Codex" : role == "claude" ? "Claude" : "Gemini";
            view.Title = Text("RoleTitle").Text = title + " 用量";
            BitmapImage avatar;
            if (!avatars.TryGetValue(name, out avatar)) {
                string file = Path.Combine(directory, "icons", name + ".png");
                if (!File.Exists(file)) file = Path.Combine(directory, "..", "vscode-observer", "widget", name + ".png");
                if (File.Exists(file)) {
                    using (var stream = File.OpenRead(file)) {
                        avatar = new BitmapImage();
                        avatar.BeginInit();
                        avatar.CacheOption = BitmapCacheOption.OnLoad;
                        avatar.StreamSource = stream;
                        avatar.EndInit();
                        avatar.Freeze();
                    }
                }
                avatars[name] = avatar;
            }
            Find<Image>("Avatar").Source = avatar;
            Text("Monogram").Text = avatar == null ? title.Substring(0,1) : "";
            bool gemini = role == "gemini";
            RageMode.Visibility = Find<Border>("SessionCard").Visibility = gemini ? Visibility.Collapsed : Visibility.Visible;
            RageMode.IsChecked = !gemini && File.Exists(RageFile);
            Text("LimitTitle").Text = gemini ? "模型额度" : "剩余额度";
            Find<ScrollViewer>("LimitScroll").ScrollToTop();
            Paint(initial, initial == null ? "读取中…" : "尚无有效额度样本");
        }

        static string Percent(double? v) {
            if (!v.HasValue) return "—";
            if (v > 0 && v < .1) return "<0.1%";
            if (v > 99.9 && v < 100) return ">99.9%";
            return v.Value.ToString("0.#", CultureInfo.InvariantCulture) + "%";
        }
        static string Count(long v) { return v.ToString("N0", CultureInfo.InvariantCulture); }
        static string DateLabel(string date) {
            DateTimeOffset when;
            return DateTimeOffset.TryParse(date,CultureInfo.InvariantCulture,DateTimeStyles.None,out when)
                ? when.ToLocalTime().ToString("MM-dd HH:mm",CultureInfo.InvariantCulture) : "";
        }

        sealed class LimitRow {
            public readonly StackPanel Root = new StackPanel {Margin = new Thickness(0,7,0,2)};
            readonly TextBlock label = new TextBlock {FontWeight = FontWeights.SemiBold};
            readonly TextBlock reset = new TextBlock {Margin = new Thickness(10,1,5,0)};
            readonly TextBlock percent = new TextBlock {FontWeight = FontWeights.SemiBold, FontSize=15};
            readonly ProgressBar meter = new ProgressBar {Margin = new Thickness(0,5,0,0)};
            public LimitRow() {
                var line = new DockPanel();
                reset.SetResourceReference(TextBlock.StyleProperty, "Caption");
                meter.SetResourceReference(ProgressBar.StyleProperty, "Meter");
                DockPanel.SetDock(percent, Dock.Right);
                line.Children.Add(percent);
                line.Children.Add(label);
                line.Children.Add(reset);
                Root.Children.Add(line);
                Root.Children.Add(meter);
            }
            public void Update(Limit limit, Brush color) {
                string date = DateLabel(limit.reset);
                label.Text = limit.label;
                reset.Text = String.IsNullOrEmpty(date) ? "" : date + " 重置";
                percent.Text = limit.remaining == 0 ? "已用尽  0%" :
                    (limit.remaining < 20 ? "偏低  " : "") + Percent(limit.remaining);
                meter.Value = limit.remaining;
                meter.Foreground = percent.Foreground = color;
                AutomationProperties.SetName(meter, limit.label + "剩余额度");
                Root.ToolTip = limit.label + "  剩余 " + Percent(limit.remaining) + "  " + reset.Text;
            }
        }

        public void Paint(Snapshot info, string fallback) {
            bool gemini = role == "gemini";
            var s = info ?? new Snapshot();
            var model = Text("Model");
            model.Text = gemini ? "Antigravity" : s.model ?? (info == null ? fallback : "暂无模型记录");
            model.ToolTip = model.Text;
            string state = s.activity == "working" ? "工作中" : s.activity == "waiting" ? "待确认" : s.activity == "idle" ? "空闲" : "";
            Find<Border>("ActivityPill").Visibility = state.Length > 0 ? Visibility.Visible : Visibility.Collapsed;
            Text("Activity").Text = state;
            var meter = Find<ProgressBar>("ContextMeter");
            Text("Context").Text = Percent(s.context);
            meter.Foreground = Text("Context").Foreground = ColorOf(s.context >= 95 ? "Empty" : s.context >= 80 ? "Low" : "Accent");
            meter.Value = s.context ?? 0;
            meter.Visibility = s.context.HasValue ? Visibility.Visible : Visibility.Hidden;
            string size = s.used.HasValue && s.capacity.HasValue ? Count(s.used.Value) + " / " + Count(s.capacity.Value) : "";
            Text("ContextSize").Text = size;
            Text("ContextSize").ToolTip = size == "" ? null : size + " tokens";
            Text("Tokens").Text = s.total.HasValue ? Count(s.total.Value) + " tokens" : "—";
            int count = s.limits == null ? 0 : s.limits.Length;
            if (count == 0) {
                empty.Text = gemini && info != null ? "请在 Antigravity 的「设置 → 模型」中查看当前额度。" : fallback;
                if (empty.Parent == null) { limits.Children.Clear(); limits.Children.Add(empty); }
            } else {
                if (empty.Parent != null) limits.Children.Clear();
                while (limits.Children.Count > count) limits.Children.RemoveAt(limits.Children.Count-1);
                for (int i=0; i<count; i++) {
                    if (rows.Count == i) rows.Add(new LimitRow());
                    if (limits.Children.Count == i) limits.Children.Add(rows[i].Root);
                    double value = s.limits[i].remaining;
                    rows[i].Update(s.limits[i], ColorOf(value == 0 ? "Empty" : value < 20 ? "Low" : "Accent"));
                }
            }
            Text("Stamp").Text = info == null ? (fallback == "读取中…" ? fallback : "读取失败") :
                gemini ? "由宿主管理" : "读取于 " + DateTime.Now.ToString("HH:mm:ss");
            Text("Stamp").ToolTip = String.IsNullOrEmpty(s.updated) ? null : "最近会话活动  " + DateLabel(s.updated);
        }

        void Send(object message) { output.WriteLine(json.Serialize(message)); }
        void Read() {
            if (!view.IsVisible || busy) return;
            busy = true;
            Text("Stamp").Text = "读取中…";
            Send(new { op="read", id, seq=++seq });
        }
        void Hide() {
            if (!view.IsVisible || closing) return;
            refresh.Stop();
            mouse.Stop();
            view.Hide();
            standby.Start();
            Send(new { op="hidden", id });
        }
        void Place() {
            view.UpdateLayout();
            if (view.ActualHeight > 0) Native.Place(handle, view.ActualWidth, view.ActualHeight);
        }
        void Show(Message msg) {
            standby.Stop();
            id = msg.id;
            seq = 0;
            Snapshot initial = msg.info != null && msg.info.host == msg.host ? msg.info : null;
            busy = initial == null;
            shown = DateTime.UtcNow;
            Native.Anchor();
            SetRole(msg.host, initial);
            // A slow provider can finish after the first layout without blocking the panel.
            if (busy) Send(new { op="read", id, seq });
            if (!view.IsVisible) {
                view.Show();
                if (SystemParameters.ClientAreaAnimation && !SystemParameters.HighContrast) {
                    // Keep text legible from the first frame.
                    var slide = new DoubleAnimation(3, 0, TimeSpan.FromMilliseconds(105)) {
                        EasingFunction=new QuadraticEase {EasingMode=EasingMode.EaseOut}, FillBehavior=FillBehavior.Stop
                    };
                    Find<Border>("Card").RenderTransform.BeginAnimation(TranslateTransform.YProperty,slide);
                }
            }
            Place();
            view.Activate();
            refresh.Stop();
            if (role != "gemini") refresh.Start();
            mouse.Start();
            Send(new { op="shown", id, populated = initial != null });
        }
        void Receive(string line) {
            if (closing) return;
            if (line == null) { view.Close(); return; }
            Message m = json.Deserialize<Message>(line);
            if (m.kind == "close") { view.Close(); return; }
            if (m.kind == "show") { Show(m); return; }
            if (m.id != id || m.seq != seq || !view.IsVisible) return;
            if (m.kind == "data" && m.info != null && m.info.host == role) Paint(m.info, "尚无有效额度样本");
            else Paint(null, "暂时无法读取，请点刷新重试");
            busy = false;
            Place();
        }
        public void Run() {
            handle = new WindowInteropHelper(view).EnsureHandle();
            Dispatcher dispatcher = view.Dispatcher;
            // No timer is needed for IPC. Only execute callbacks on the owning STA dispatcher.
            var reader = new Thread(() => {
                try {
                    using (var input = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8)) {
                        string line;
                        while ((line=input.ReadLine()) != null) {
                            if (line.Length > json.MaxJsonLength) break;
                            dispatcher.BeginInvoke(new Action<string>(Receive), line);
                        }
                    }
                } catch (IOException) { }
                finally { dispatcher.BeginInvoke(new Action(() => Receive(null))); }
            });
            reader.IsBackground = true;
            reader.Start();
            Send(new { op="ready" });
            Dispatcher.Run();
        }

        public void Check() {
            foreach (string name in new [] {"codex","claude","gemini"}) {
                SetRole(name);
                if ((RageMode.Visibility == Visibility.Visible) != (name != "gemini")) throw new Exception("role preference");
                if (view.Title != Text("RoleTitle").Text || view.FindName(name) != null) throw new Exception("role title");
            }
            SetRole("claude");
            var sample = new Snapshot { host="claude", model="Claude", context=0, used=0, capacity=200, total=0,
                limits=new [] {new Limit {label="5 小时", remaining=0},new Limit {label="每周", remaining=45.5}} };
            foreach (bool dark in new [] {false,true}) {
                Theme(dark,false);
                Paint(sample,"");
                if (Text("Model").Text != "Claude" || Text("Tokens").Text != "0 tokens" || Text("Context").Text != "0%" ||
                    limits.Children.Count != 2 || Find<ProgressBar>("ContextMeter").Value != 0) throw new Exception("snapshot view");
            }
            Paint(null,"—");
            if (Text("Model").Text != "—" || limits.Children.Count != 1 || Percent(.0001) != "<0.1%" || Percent(99.99) != ">99.9%")
                throw new Exception("missing values");
            Send(new {ok=true, native="WPF", roles=3, singleHost=true});
        }

        [STAThread]
        public static int Main(string[] args) {
            try {
                var panel = new PanelView(AppDomain.CurrentDomain.BaseDirectory);
                if (args.Length == 1 && args[0] == "-Check") panel.Check();
                else panel.Run();
                return 0;
            } catch (Exception error) {
                using (var text = new StreamWriter(Console.OpenStandardError(),new UTF8Encoding(false))) text.WriteLine(error);
                return 1;
            }
        }
    }
}
