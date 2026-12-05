param([switch]$Check)
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase
$csPath = Join-Path $PSScriptRoot 'PanelHost.cs'
$cacheBase = if ($env:JIMI_OBSERVER_HOME) { $env:JIMI_OBSERVER_HOME } elseif ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'JimiObserver' } else { [IO.Path]::GetTempPath() }
$cacheDir = Join-Path $cacheBase 'native-cache'
$csHash = [BitConverter]::ToString(([Security.Cryptography.SHA256]::Create().ComputeHash([IO.File]::ReadAllBytes($csPath)))).Replace('-','').Substring(0,16).ToLowerInvariant()
$dllPath = Join-Path $cacheDir ("PanelHost-$($PSVersionTable.CLRVersion.Major)-$csHash.dll")
if (![IO.File]::Exists($dllPath)) {
    try {
        [void][IO.Directory]::CreateDirectory($cacheDir)
        $tmpDll = "$dllPath.$PID.$([Guid]::NewGuid().ToString('N')).tmp.dll"
        Add-Type -Path $csPath -OutputAssembly $tmpDll
        try { [IO.File]::Move($tmpDll, $dllPath) } catch { [IO.File]::Delete($tmpDll) }
    } catch {}
}
if ([IO.File]::Exists($dllPath)) { Add-Type -Path $dllPath } else { Add-Type -Path $csPath }
[JimiPanel.Native]::EnableDpi()
$window = [Windows.Markup.XamlReader]::Parse([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'panel.xaml')))
$model = $window.FindName('Model')
$context = $window.FindName('Context')
$tokens = $window.FindName('Tokens')
$limits = $window.FindName('Limits')
$state = @{Id=0; Role=''; Seq=0; NextRead=[datetime]::MaxValue; Shown=[datetime]::MinValue; Hidden=[datetime]::MinValue}
$roleNames = @{gemini='Gemini'; claude='Claude'; codex='Codex'}
$roleTitle = $window.FindName('RoleTitle')
$card = $window.FindName('Card')
function Set-CardTheme {
    $colors = if ([Windows.SystemParameters]::HighContrast) {
        @{Surface=[Windows.SystemColors]::WindowColor; Ink=[Windows.SystemColors]::WindowTextColor; Outline=[Windows.SystemColors]::WindowTextColor;
          Rule=[Windows.SystemColors]::GrayTextColor; Hover=[Windows.SystemColors]::ControlColor; Selected=[Windows.SystemColors]::HighlightColor; Accent=[Windows.SystemColors]::HighlightTextColor}
    } elseif ((Get-ItemPropertyValue 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize' 'AppsUseLightTheme' -ErrorAction SilentlyContinue) -eq 0) {
        @{Surface='#141724'; Ink='#F8FAFC'; Outline='#746294'; Rule='#343749'; Hover='#2B243D'; Selected='#3D3155'; Accent='#E9DDFF'}
    } else {
        @{Surface='#FAF9FE'; Ink='#23263D'; Outline='#A999CB'; Rule='#DCD9E8'; Hover='#EEE9F9'; Selected='#E2D9F6'; Accent='#544188'}
    }
    foreach ($key in $colors.Keys) {
        $brush = [Windows.Media.SolidColorBrush]::new([Windows.Media.Color]$colors[$key])
        $brush.Freeze()
        $window.Resources[$key] = $brush
    }
}
function Start-CardEntrance {
    $full = $true
    try {
        $configRoot = if ($env:ANTIGRAVITY_CONFIG_DIR) {$env:ANTIGRAVITY_CONFIG_DIR} else {Join-Path ([Environment]::GetFolderPath('UserProfile')) '.gemini\config'}
        $path = Join-Path $configRoot 'plugins\jimi-observer-sidecar\hud_prefs.json'
        $mode = (ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($path))).motionMode
        if ($mode -eq 'system') {$full = [Windows.SystemParameters]::ClientAreaAnimation}
    } catch {}
    $card.BeginAnimation([Windows.UIElement]::OpacityProperty,$null)
    $card.RenderTransform.BeginAnimation([Windows.Media.TranslateTransform]::YProperty,$null)
    if (!$full) {return}
    $duration = [Windows.Duration]::new([timespan]::FromMilliseconds(180))
    $fade = [Windows.Media.Animation.DoubleAnimation]::new(0,1,$duration)
    $slide = [Windows.Media.Animation.DoubleAnimation]::new(6,0,$duration)
    $ease = [Windows.Media.Animation.QuadraticEase]::new()
    $ease.EasingMode = 'EaseOut'
    $slide.EasingFunction = $ease
    $card.BeginAnimation([Windows.UIElement]::OpacityProperty,$fade)
    $card.RenderTransform.BeginAnimation([Windows.Media.TranslateTransform]::YProperty,$slide)
}
function Send-Panel($message) {
    [Console]::Out.WriteLine((ConvertTo-Json -InputObject $message -Compress -Depth 4))
    [Console]::Out.Flush()
}
function Format-Percent($value) {
    if ($null -eq $value) { return '—' }
    if ($value -gt 0 -and $value -lt .1) { return '<0.1%' }
    if ($value -gt 99.9 -and $value -lt 100) { return '>99.9%' }
    return ('{0:0.#}%' -f $value)
}
function Add-Text($parent,[string]$text) {
    $row = [Windows.Controls.TextBlock]::new()
    $row.Text = $text
    $row.Margin = [Windows.Thickness]::new(0,2,0,2)
    [void]$parent.Children.Add($row)
}
function Paint-Snapshot($info,[string]$empty) {
    $model.Text = if ($info.model) { $info.model } else { '—' }
    $model.ToolTip = $model.Text
    $context.Text = Format-Percent $info.context
    $context.ToolTip = if ($null -ne $info.used -and $null -ne $info.capacity) { '{0:N0} / {1:N0} tokens' -f $info.used,$info.capacity } else { $null }
    $tokens.Text = if ($null -ne $info.total) { '{0:N0} tokens' -f $info.total } else { '—' }
    $limits.Children.Clear()
    if (!$info.limits -or $info.limits.Count -eq 0) { Add-Text $limits $empty; return }
    foreach ($q in $info.limits) {
        $line = [Windows.Controls.DockPanel]::new()
        $number = [Windows.Controls.TextBlock]::new()
        $number.Text = Format-Percent $q.remaining
        $number.FontWeight = 'SemiBold'
        [Windows.Controls.DockPanel]::SetDock($number,'Right')
        [void]$line.Children.Add($number)
        Add-Text $line $q.label
        [void]$limits.Children.Add($line)
        if ($q.reset) {
            $reset = ([DateTimeOffset]::Parse($q.reset)).ToLocalTime().ToString('MM-dd HH:mm')
            $caption = [Windows.Controls.TextBlock]::new()
            $caption.Text = $reset + ' 重置'
            $caption.FontSize = 11
            $caption.Opacity = .76
            [void]$limits.Children.Add($caption)
        }
    }
}
function Read-Role {
    $state.Seq++
    $state.NextRead = [datetime]::UtcNow.AddSeconds(5)
    Send-Panel @{op='read';seq=$state.Seq;id=$state.Id}
}
function Set-PanelRole([string]$role) {
    $state.Role = $role
    $roleTitle.Text = $roleNames[$role] + ' 用量'
    $window.Title = $roleTitle.Text
    Paint-Snapshot $null '读取中…'
}
$timer = [Windows.Threading.DispatcherTimer]::new()
function Hide-Panel {
    if ($window.IsVisible) {
        $window.Hide()
        $state.Hidden = [datetime]::UtcNow
        $timer.Interval = [timespan]::FromMilliseconds(1000)
        [JimiPanel.Native]::TrimMemory()
    }
}
$window.FindName('Refresh').Add_Click({Read-Role})
$window.FindName('Dismiss').Add_Click({Hide-Panel})
$window.Add_PreviewKeyDown({param($sender,$e) if ($e.Key -eq 'Escape') { $e.Handled=$true; Hide-Panel }})
$window.Add_Deactivated({Hide-Panel})
if ($Check) {
    Set-CardTheme
    foreach ($role in $roleNames.Keys) {
        Set-PanelRole $role
        if ($roleTitle.Text -cne ($roleNames[$role] + ' 用量') -or $null -ne $window.FindName($role)) {throw 'panel host binding failed'}
    }
    Paint-Snapshot ([pscustomobject]@{model='Claude';context=0;used=0;capacity=200;total=0;limits=@(@{label='5h';remaining=0;reset=$null})}) ''
    if ($model.Text -ne 'Claude' -or $tokens.Text -notmatch '^0 ' -or $context.Text -ne '0%' -or $limits.Children.Count -ne 1) {throw 'panel binding failed'}
    Paint-Snapshot $null '—'
    if ($model.Text -ne '—' -or $limits.Children.Count -ne 1 -or (Format-Percent .0001) -ne '<0.1%') {throw 'panel empty state failed'}
    Send-Panel @{ok=$true;native='WPF';roles=$roleNames.Count;singleHost=$true}
    return
}
$handle = [Windows.Interop.WindowInteropHelper]::new($window).EnsureHandle()
function Place-Panel {
    $window.UpdateLayout()
    if ($window.ActualHeight -gt 0) { [JimiPanel.Native]::Place($handle,$window.ActualWidth,$window.ActualHeight) }
}
$inputPipe = [JimiPanel.Input]::new()
$timer.Interval = [timespan]::FromMilliseconds(55)
function Process-PanelTick {
    try {
        while ($null -ne ($line=$inputPipe.Next())) {
            $msg = ConvertFrom-Json -InputObject $line
            if ($msg.kind -eq 'close') { $timer.Stop(); $window.Close(); return }
            if ($msg.kind -eq 'show') {
                $state.Id = $msg.id
                $state.Shown = [datetime]::UtcNow
                $state.Hidden = [datetime]::MinValue
                if ($timer.Interval.TotalMilliseconds -ne 55) { $timer.Interval = [timespan]::FromMilliseconds(55) }
                [JimiPanel.Native]::Anchor()
                Set-PanelRole $msg.host
                Read-Role
                if (!$window.IsVisible) {Set-CardTheme; $window.Show(); Start-CardEntrance}
                Place-Panel
                [void]$window.Activate()
                Send-Panel @{op='shown';id=$msg.id}
            } elseif ($msg.id -eq $state.Id -and $msg.seq -eq $state.Seq -and $window.IsVisible) {
                if ($msg.kind -eq 'data') {$empty = if ($msg.info.host -eq 'gemini') {'请在 Antigravity 的 Settings（设置）→ Models（模型）查看额度'} else {'尚无有效额度样本'}; Paint-Snapshot $msg.info $empty}
                elseif ($msg.kind -eq 'failed') {Paint-Snapshot $null '暂时无法读取，点刷新重试'}
                Place-Panel
            }
        }
        if ($inputPipe.Closed -or (!$window.IsVisible -and $state.Hidden -gt [datetime]::MinValue -and ([datetime]::UtcNow-$state.Hidden).TotalSeconds -gt 300)) {
            $timer.Stop(); $window.Close(); return
        }
        if ($window.IsVisible) {
            if (([datetime]::UtcNow-$state.Shown).TotalMilliseconds -gt 200 -and [JimiPanel.Native]::ClickOutside($handle)) {Hide-Panel}
            elseif ([datetime]::UtcNow -gt $state.NextRead) {Read-Role}
        }
    } catch {
        [Console]::Error.WriteLine($_.Exception.Message)
        $timer.Stop(); $window.Close()
    }
}
$wakeQueued = @{ Pending = $false }
$inputPipe.Wake = [Action]{
    if (-not $wakeQueued.Pending) {
        $wakeQueued.Pending = $true
        [void]$window.Dispatcher.BeginInvoke([Action]{
            $wakeQueued.Pending = $false
            Process-PanelTick
        })
    }
}
$inputPipe.Start()
$timer.Add_Tick({ Process-PanelTick })
$window.Add_Closed({[Windows.Threading.Dispatcher]::CurrentDispatcher.BeginInvokeShutdown('Normal')})
[JimiPanel.Native]::TrimMemory()
$timer.Start()
[Windows.Threading.Dispatcher]::Run()
