# A real PowerShell delegate must run on its STA, even though the pipe reader is a worker.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName WindowsBase
Add-Type -Path (Join-Path $PSScriptRoot '../widget/DesktopWindow.cs') -ReferencedAssemblies 'WindowsBase','System','System.Core'
$bridge = [CodexObserver.ParentStream]::new($true)
$dispatcher = [Windows.Threading.Dispatcher]::CurrentDispatcher
$owner = [Threading.Thread]::CurrentThread.ManagedThreadId
$bridge.WakeCallback = [Action]{
    if ([Threading.Thread]::CurrentThread.ManagedThreadId -ne $owner) { throw 'Not on the UI thread' }
    while ($null -ne ($next = $bridge.TakeNext())) {
        [Console]::Out.WriteLine("received " + $next)
    }
    [Console]::Out.Flush()
    if ($bridge.Closed) { $dispatcher.BeginInvokeShutdown([Windows.Threading.DispatcherPriority]::Normal) }
}
$bridge.Start()
[Console]::Out.WriteLine('ready')
[Console]::Out.Flush()
[Windows.Threading.Dispatcher]::Run()
