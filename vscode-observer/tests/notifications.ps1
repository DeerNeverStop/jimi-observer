#requires -Version 5.1
param([string]$WidgetSource)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
$source = if ($WidgetSource) { $WidgetSource } else { Join-Path $PSScriptRoot '../../codex-observer/widget/VSCodeWindow.cs' }
$checks = @'
namespace CodexObserver {
    public static class NotificationChecks {
        public static void Run() {
            var hud = new System.Windows.Rect(-200, 450, 180, 135);
            var overlay = new System.Windows.Rect(-310, 470, 260, 80);
            var left = new System.Windows.Rect(-480, 480, 100, 70);
            var above = new System.Windows.Rect(-150, 410, 90, 40);
            Check(EditorNotifications.IsNotificationSurface("notifications-toasts bottom-right visible", overlay), "toast");
            Check(EditorNotifications.IsNotificationSurface("visible notifications-center bottom-left", left), "center");
            Check(!EditorNotifications.IsNotificationSurface("notifications-toasts invisible", overlay), "hidden");
            Check(!EditorNotifications.IsNotificationSurface("old-notifications-toasts visible", overlay), "class token");
            Check(!EditorNotifications.IsNotificationSurface("notifications-center visible", System.Windows.Rect.Empty), "no bounds");
            Check(!EditorNotifications.IsNotificationSurface("notifications-center visible", new System.Windows.Rect(5, 5, 0, 4)), "zero width");
            Check(!EditorNotifications.Intersects(new[] { left, above }, hud), "separate or touching edges");
            Check(EditorNotifications.Intersects(new[] { left, above, overlay }, hud), "stacked, partial overlap on secondary monitor");
            Check(!EditorNotifications.Intersects(new System.Windows.Rect[0], hud), "dismissed");
        }
        private static void Check(bool condition, string scenario) {
            if (!condition) throw new System.Exception("Notification check failed: " + scenario);
        }
    }
}
'@
Add-Type -TypeDefinition ([IO.File]::ReadAllText($source) + [Environment]::NewLine + $checks) -ReferencedAssemblies 'UIAutomationClient','UIAutomationTypes','WindowsBase','System'
[CodexObserver.NotificationChecks]::Run()
'Notification classes and geometry passed (9 checks).'
