param([switch]$Check)
$ErrorActionPreference = 'Stop'
# Compatibility launcher for source checkouts and systems that cannot run the locally compiled executable.
Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, System.Web.Extensions
Add-Type -Path (Join-Path $PSScriptRoot 'PanelHost.cs') -ReferencedAssemblies @(
    'System','System.Core','WindowsBase','PresentationCore','PresentationFramework','System.Xaml','System.Web.Extensions','System.Xml'
)
$panel = [JimiPanel.PanelView]::new($PSScriptRoot)
if ($Check) {
    $panel.Check()
    $rageMode = $panel.RageMode
    function Set-PanelRole([string]$role) { $panel.SetRole($role) }
    return
}
$panel.Run()
