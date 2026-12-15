using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Text;

// WScript.Shell can lose non-ANSI characters in a .lnk name. Use the Unicode
// shell interface for both the localized filename and the user's profile path.
namespace JimiSetup {
    [ComImport, Guid("00021401-0000-0000-C000-000000000046")]
    class ShellLink {}

    [ComImport, Guid("000214F9-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IShellLinkW {
        // Keep the vtable order from shobjidl_core.h, including unused methods.
        void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path, int count, IntPtr data, uint flags);
        void GetIDList(out IntPtr list);
        void SetIDList(IntPtr list);
        void GetDescription([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder description, int count);
        void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string description);
        void GetWorkingDirectory([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder directory, int count);
        void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string directory);
        void GetArguments([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder args, int count);
        void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string args);
        void GetHotkey(out short hotkey);
        void SetHotkey(short hotkey);
        void GetShowCmd(out int command);
        void SetShowCmd(int command);
        void GetIconLocation([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path, int count, out int index);
        void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string path, int index);
        void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string path, uint reserved);
        void Resolve(IntPtr window, uint flags);
        void SetPath([MarshalAs(UnmanagedType.LPWStr)] string path);
    }

    public static class Shortcut {
        public static int Update(string file, string action, string node, string launcher, string host, string description) {
            string prefix = "\"" + launcher + "\" ";
            bool exists = File.Exists(file);
            var link = (IShellLinkW)new ShellLink();
            var storage = (IPersistFile)link;
            try {
                if (exists) {
                    storage.Load(file, 0);
                    var args = new StringBuilder(32768);
                    link.GetArguments(args, args.Capacity);
                    string command = args.ToString();
                    if (!command.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) {
                        if (action == "install") return 3;
                        return action == "--doctor" ? 4 : 0;
                    }
                    if (action == "--doctor") {
                        var target = new StringBuilder(32768);
                        link.GetPath(target, target.Capacity, IntPtr.Zero, 4); // SLGP_RAWPATH
                        if (!String.Equals(target.ToString(), node, StringComparison.OrdinalIgnoreCase)) return 5;
                        string suffix = command.Substring(prefix.Length);
                        return suffix == "--launch codex" || suffix == "--launch claude" ? 0 : 5;
                    }
                    if (action == "--uninstall") File.Delete(file);
                } else if (action == "--doctor") return 4;
                if (action == "install") {
                    Directory.CreateDirectory(Path.GetDirectoryName(file));
                    link.SetPath(node);
                    link.SetArguments(prefix + "--launch " + host);
                    link.SetWorkingDirectory(Path.GetDirectoryName(launcher));
                    link.SetDescription(description);
                    link.SetShowCmd(7); // SW_SHOWMINNOACTIVE
                    storage.Save(file, true);
                }
                return 0;
            } finally {
                Marshal.FinalReleaseComObject(link);
            }
        }
    }
}
