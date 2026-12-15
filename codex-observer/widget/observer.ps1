#requires -Version 5.1
param([switch]$Check,
      [string]$NodePath = (Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source,
      [string]$OverviewScript,
      [switch]$VSCode,
      [string]$ExtensionRoot,
      [string]$EditorPath,
      [string]$CheckCaptureDirectory,
      [int]$HostPid = 0)

$ErrorActionPreference = 'Stop'
# Exit 23: another companion already owns this desktop session.
# Exit 24: the MCP host is a CLI or IDE client, not the Codex desktop app.
$mutex = $null
$dialogueWorker = @{ Process = $null; Engine = $null; Directory = $PSScriptRoot }
function Stop-DialogueWorker {
    $dialogueWorker.Engine = $null
    $dialogueWorker.Process = $null
}

function Start-DialogueWorker {
    if ($null -eq $dialogueWorker.Engine) {
        $scriptFile = Join-Path $dialogueWorker.Directory 'dialogue.js'
        # The self-check reports a malformed catalog; a running companion falls back to built-in lines.
        $dialogueWorker.Engine = if ($Check) { [CodexObserver.DialogueEngine]::FromFile($scriptFile) }
            else { [CodexObserver.DialogueEngine]::FromFileOrDefault($scriptFile) }
        $dialogueWorker.Process = $dialogueWorker.Engine
    }
}

function Invoke-Dialogue([string]$op, [string]$topic) {
    Start-DialogueWorker
    $eng = $dialogueWorker.Engine
    $res = $null
    switch ($op) {
        'registerTap' { $res = $eng.RegisterTap() }
        'resetTaps'   { $res = $eng.ResetTaps() }
        'clearReply'  { $res = $eng.ClearReply() }
        'replyState'  { $res = $eng.ReplyState() }
        'takeReply'   { $res = $eng.TakeReply() }
        'first'       { $res = $eng.First($topic) }
        'next'        { $res = $eng.Next($topic) }
        'pool'        { $res = $eng.Pool($topic) }
        default       { throw ("Unknown operation: " + $op) }
    }
    return ,$res
}
if (-not $Check -and -not $VSCode) {
    $created = $false
    $mutex = New-Object Threading.Mutex($false, 'Local\CodexObserverCompanion.v1', [ref]$created)
    if (-not $created) {
        $mutex.Dispose()
        exit 23
    }
}

try {
    function Import-CachedCSharp([string]$prefix, [string[]]$sources, [string[]]$refs) {
        $cacheBase = if ($env:JIMI_OBSERVER_HOME) { $env:JIMI_OBSERVER_HOME } elseif ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'JimiObserver' } else { [IO.Path]::GetTempPath() }
        $cacheDir = Join-Path $cacheBase 'native-cache'
        $sha = [Security.Cryptography.SHA256]::Create()
        try {
            $buf = New-Object System.Collections.Generic.List[byte]
            foreach ($s in $sources) {
                $buf.AddRange([Text.Encoding]::UTF8.GetBytes([IO.Path]::GetFileName($s) + "`0"))
                $buf.AddRange([IO.File]::ReadAllBytes($s))
            }
            $hash = [BitConverter]::ToString($sha.ComputeHash($buf.ToArray())).Replace('-','').Substring(0,16).ToLowerInvariant()
        } finally { $sha.Dispose() }
        $dll = Join-Path $cacheDir ("$prefix-$($PSVersionTable.CLRVersion.Major)-$hash.dll")
        if (![IO.File]::Exists($dll)) {
            try {
                [void][IO.Directory]::CreateDirectory($cacheDir)
                $tmp = "$dll.$PID.$([Guid]::NewGuid().ToString('N')).tmp.dll"
                Add-Type -Path $sources -ReferencedAssemblies $refs -OutputAssembly $tmp
                try { [IO.File]::Move($tmp, $dll) } catch { [IO.File]::Delete($tmp) }
            } catch {}
        }
        if ([IO.File]::Exists($dll)) { Add-Type -Path $dll } else { Add-Type -Path $sources -ReferencedAssemblies $refs }
    }

    Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, System.Windows.Forms
    if (-not ('CodexObserver.DesktopWindow' -as [type])) {
        Import-CachedCSharp 'WidgetCore' @(
            (Join-Path $PSScriptRoot 'DesktopWindow.cs'),
            (Join-Path $PSScriptRoot 'SpriteMotion.cs'),
            (Join-Path $PSScriptRoot 'FeedbackAudio.cs')
        ) @('System','System.Core','System.Windows.Forms','WindowsBase','PresentationCore','PresentationFramework','System.Xaml')
    }
    if (!$Check -and !$VSCode -and $HostPid -gt 0 -and [CodexObserver.DesktopWindow]::DesktopHostState($HostPid) -eq 0) {
        # CLI and IDE sessions keep the text tools; the desktop app starts its own companion.
        [Console]::Out.WriteLine('host-gone')
        [Console]::Out.Flush()
        if ($mutex) { $mutex.Dispose(); $mutex = $null }
        exit 24
    }
    if ($VSCode) {
        if (!$ExtensionRoot -or (!$Check -and !$EditorPath)) { throw 'Missing VS Code extension or executable path' }
        Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
        if (-not ('CodexObserver.VSCodeWindow' -as [type])) {
            Import-CachedCSharp 'VSCodeWindow' @((Join-Path $PSScriptRoot 'VSCodeWindow.cs')) @('UIAutomationClient','UIAutomationTypes','WindowsBase','System')
        }
        . (Join-Path $PSScriptRoot 'VSCodeHost.ps1')
    }
    . (Join-Path $PSScriptRoot 'feedback.ps1')
    Read-FeedbackPreferences
    if (!$VSCode) {
        $prefsHome = if ($env:JIMI_OBSERVER_HOME) { $env:JIMI_OBSERVER_HOME } else { Join-Path $env:LOCALAPPDATA 'JimiObserver' }
        $rageFile = Join-Path $prefsHome 'preferences/codex-rage.enabled'
    }
    [CodexObserver.DesktopWindow]::EnablePerMonitorDpi()

    # Use a software surface for the small transparent companion. Do not reserve a GPU context when hidden.
    [Windows.Media.RenderOptions]::ProcessRenderMode = [Windows.Interop.RenderMode]::SoftwareOnly
    $viewFile = Join-Path $PSScriptRoot 'observer.xaml'
    $view = [Windows.Markup.XamlReader]::Parse([IO.File]::ReadAllText($viewFile))
    $sprite = $view.FindName('Sprite')
    $portrait = $view.FindName('Portrait')
    $motion = [CodexObserver.SpriteMotion]::new($sprite,$portrait)
    $tab = $view.FindName('Tab')
    $bubble = $view.FindName('Bubble')
    $bubbleHit = $view.FindName('BubbleHit')
    $bubbleArt = $view.FindName('BubbleArt')
    $bubbleBody = $view.FindName('BubbleBody')
    $particles = $view.FindName('Particles')
    $stateText = $view.FindName('StateText')
    $lamp = $view.FindName('Lamp')
    $speechText = $view.FindName('SpeechText')
    $modelText = $view.FindName('ModelText')
    $contextText = $view.FindName('ContextText')
    $frames = @{}
    function Read-PortraitImage([string]$imagePath) {
        $stream = [IO.File]::OpenRead($imagePath)
        try {
            $image = New-Object Windows.Media.Imaging.BitmapImage
            $image.BeginInit()
            $image.CacheOption = 'OnLoad'
            $image.StreamSource = $stream
            $image.EndInit()
            $image.Freeze()
            return $image
        } finally {
            $stream.Dispose()
        }
    }
    function Get-Portrait([string]$pose) {
        if (!$VSCode -and !$frames.ContainsKey($pose)) {
            $frames[$pose] = Read-PortraitImage (Join-Path $PSScriptRoot "../assets/frames/$pose.png")
        }
        return $frames[$pose]
    }
    if (!$VSCode) {
        [void](Get-Portrait 'idle')
        if ($Check) {
            foreach ($pose in 'think','proud','shy','focus','playful','dizzy','dead','revived') { [void](Get-Portrait $pose) }
        }
    }

    $ui = @{
        State = 'unknown'; Voice = 'unknown'; Pose = 'idle'
        BubbleUntil = [datetime]::MinValue; FaceUntil = [datetime]::MinValue
        SessionId = ''; ManualSpeech = $false; Pressed = $false; Combo = $false; PressPosition = $null
        Topic = ''; BubbleReply = ''; HoverBubble = $false; MotionUntil=[datetime]::MinValue
        PrefsNext=[datetime]::MinValue; DisplayScale=0.0; FullMotion=$null
        Opened = $false; Quota = ''; AnnouncedQuota = ''; QuotaFresh = $false
        ExhaustedSeen = $false; PendingRevivalUntil = [datetime]::MinValue; FastTrackUntil = [datetime]::MinValue
        HostCheckNext = [datetime]::UtcNow.AddSeconds(25); HostMissingCount = 0
        X = $null; Y = $null; Scale = $null; LastVisible = $null
        RageEnabled = $false; RageDue = $null; RageChecked = $null; RageSampleUntil = [datetime]::MinValue; TurnId = ''
    }
    $styles = @{
        unknown = @('idle',  '待采样', '#9BAAA7')
        idle    = @('idle',  '待机',   '#98DBBE')
        working = @('think', '工作中', '#F0C97E')
        done    = @('proud', '已完成', '#93D8FA')
        interrupted = @('idle', '已中断', '#E4A59D')
    }

    function Reset-Topic {
        if ($ui.Topic -and $dialogueWorker.Process) { [void](Invoke-Dialogue clearReply) }
        $ui.Topic = ''
        $ui.BubbleReply = ''
    }

    function Start-Topic([string]$topic, [bool]$manual = $true) {
        $pair = Invoke-Dialogue next $topic
        $ui.Topic = $topic
        if ($topic -in 'quotaLow','quotaEmpty') { $ui.AnnouncedQuota = $topic }
        $pose = switch ($topic) { 'poke' { 'shy' }; 'playful' { 'playful' }; 'quotaRevived' { 'revived' }; default { '' } }
        Show-Speech $pair[0] $pose $manual
        if ($pair.Count -gt 1) { $ui.BubbleReply = $pair[1] }
        if ($topic -eq 'quotaRevived') { $ui.FaceUntil = $ui.BubbleUntil }
    }

    function Respond-ToTap {
        if ($ui.Topic) {
            $reply = Invoke-Dialogue takeReply
            if ($null -ne $reply) {
                $pose = switch ($ui.Topic) { 'playful' { 'playful' }; 'poke' { 'shy' }; 'quotaRevived' { 'revived' }; default { '' } }
                Show-Speech $reply $pose
                if ($ui.Topic -eq 'quotaRevived') { $ui.FaceUntil = $ui.BubbleUntil }
                return
            }
            if (-not (Invoke-Dialogue replyState).active) { $ui.Topic = '' }
        }
        $topic = if ($ui.Topic -eq $ui.Voice) { 'poke' } else { $ui.Voice }
        Start-Topic $topic
    }

    function Show-Speech([string]$line, [string]$pose, [bool]$manual = $true) {
        $now = [datetime]::UtcNow
        $opening = $bubble.Visibility -ne 'Visible'
        $ui.BubbleReply = ''
        $modelText.Visibility = $contextText.Visibility = 'Collapsed'
        $speechText.Text = $line
        $bubble.Visibility = 'Visible'
        $ui.ManualSpeech = $manual
        $ui.BubbleUntil = if ($ui.HoverBubble -or $fx.BubbleSeconds -le 0) { [datetime]::MaxValue } else { $now.AddSeconds($fx.BubbleSeconds) }
        [CodexObserver.SpriteMotion]::Bubble($bubble,$speechText,$opening,(Test-FullMotion))
        if ($pose -and (!$ui.Quota -or $pose -eq 'revived')) {
            $sprite.Source = Get-Portrait $pose
            $ui.FaceUntil = $now.AddSeconds(1.8)
        } else {
            $ui.FaceUntil = [datetime]::MinValue
            $sprite.Source = Get-Portrait $ui.Pose
        }
    }

    function Clear-Speech {
        Reset-Topic
        $bubble.Visibility = 'Collapsed'
        $ui.HoverBubble = $false
        $ui.BubbleUntil = [datetime]::MinValue
        $ui.FaceUntil = [datetime]::MinValue
        $ui.ManualSpeech = $false
        $sprite.Source = Get-Portrait $ui.Pose
    }

    function Set-BubbleDirection([bool]$flipX,[bool]$flipY) {
        if ($null -ne $ui.FlipX -and $ui.FlipX -eq $flipX -and $ui.FlipY -eq $flipY) { return }
        $ui.FlipX=$flipX; $ui.FlipY=$flipY
        $motion.Orient($flipX)
        $horizontal=if ($flipX) {'Left'} else {'Right'}
        $vertical=if ($flipY) {'Top'} else {'Bottom'}
        $portrait.HorizontalAlignment=$tab.HorizontalAlignment=$bubble.HorizontalAlignment=$horizontal
        $portrait.VerticalAlignment=$tab.VerticalAlignment=$bubble.VerticalAlignment=$vertical
        $bubble.Margin=[Windows.Thickness]::new($(if ($flipX) {12} else {0}),$(if ($flipY) {112} else {0}),
            $(if ($flipX) {0} else {12}),$(if ($flipY) {0} else {112}))
        $tab.Margin=[Windows.Thickness]::new(0,8,0,8)
        $mx=if ($flipX) {-1} else {1}
        $my=if ($flipY) {-1} else {1}
        $bubbleArt.RenderTransform=[Windows.Media.ScaleTransform]::new($mx,$my)
        $bubble.RenderTransformOrigin=[Windows.Point]::new($(if ($flipX) {.24} else {.76}),$(if ($flipY) {.04} else {.96}))
        $bubbleHit.Margin=[Windows.Thickness]::new(17.76,$(if ($flipY) {45.6} else {7.6}),0,0)
        $bubbleBody.VerticalAlignment=if ($flipY) {'Bottom'} else {'Top'}
    }

    function Cancel-Press {
        $ui.Pressed = $false
        $ui.Combo = $false
        $fx.PressStart = $null
        $ui.MotionUntil = [datetime]::MinValue
        $motion.Reset()
        if ($portrait.IsMouseCaptured) { $portrait.ReleaseMouseCapture() }
        if ($dialogueWorker.Process) { [void](Invoke-Dialogue resetTaps) }
    }
    function Reset-Interaction {
        Cancel-Press
        $ui.RageDue = $ui.RageChecked = $null
        $particles.Children.Clear()
        $ui.PendingRevivalUntil = [datetime]::MinValue
        Clear-Speech
    }

    function Update-DisplayPreferences([datetime]$now) {
        if ($now -ge $ui.PrefsNext) {
            Read-FeedbackPreferences
            if (!$VSCode) { $ui.RageEnabled = [IO.File]::Exists($rageFile) }
            $ui.PrefsNext = $now.AddMilliseconds(500)
            if ($ui.DisplayScale -ne $fx.BubbleScale) {
                $ui.DisplayScale=$fx.BubbleScale
                $bubble.LayoutTransform=[Windows.Media.ScaleTransform]::new($fx.BubbleScale,$fx.BubbleScale)
                $view.Width=[math]::Ceiling(222*$fx.BubbleScale+32)
                $view.Height=[math]::Ceiling(152*$fx.BubbleScale+134)
                $ui.X=$null
            }
            $full=Test-FullMotion
            if ($ui.FullMotion -ne $full -and !$full) {
                $motion.Reset(); $particles.Children.Clear()
                [CodexObserver.SpriteMotion]::Bubble($bubble,$speechText,$false,$false)
            }
            $ui.FullMotion=$full
        }
    }

    function Reset-RageWatch {
        $ui.RageDue = $ui.RageChecked = $null
        if ($ui.Topic -eq 'rage') { Clear-Speech }
    }

    function Update-RageWatch([datetime]$now, [bool]$hostActive, [bool]$canSpeak) {
        if (!$ui.RageEnabled -or !$hostActive -or $ui.State -ne 'working' -or !$ui.SessionId -or !$ui.TurnId -or
            $now -ge $ui.RageSampleUntil -or $ui.Quota -eq 'quotaEmpty') {
            Reset-RageWatch
            return
        }
        # The tick normally runs at least every 1.2s. A sleep or long stall breaks a continuous visit.
        if (!$ui.RageChecked -or $now -lt $ui.RageChecked -or ($now - $ui.RageChecked).TotalSeconds -gt 5) {
            $ui.RageDue = $now.AddSeconds(20)
        }
        $ui.RageChecked = $now
        if ($canSpeak -and $now -ge $ui.RageDue) {
            Start-Topic 'rage' $false
            $ui.RageDue = $now.AddSeconds(60)
        }
    }

    function Update-AutomaticSpeech {
        if ($ui.LastVisible -ne $true -or $portrait.Visibility -ne 'Visible') {
            if (!$VSCode) { Reset-RageWatch }
            return
        }
        $now = [datetime]::UtcNow
        if (!$VSCode) { Update-DisplayPreferences $now }
        if ($now -ge $ui.BubbleUntil -and !$ui.HoverBubble) { $bubble.Visibility = 'Collapsed' }
        if ($now -ge $ui.FaceUntil) { $sprite.Source = Get-Portrait $ui.Pose }
        $hostActive = $Check -or $(if ($VSCode) { $anchor.IsForeground } else { [CodexObserver.DesktopWindow]::IsHostForeground })
        $ambient = if ($view.IsVisible -and $hostActive -and $ui.FullMotion -and !$ui.Quota -and !$ui.Pressed -and
                $now -ge $ui.MotionUntil -and $now -ge $ui.FaceUntil -and $ui.State -in 'idle','working') { $ui.State } else { '' }
        $motion.Ambient($ambient)
        $reading = $bubble.Visibility -eq 'Visible' -and $now -lt $ui.BubbleUntil
        if (!$VSCode) {
            $quotaPending = $ui.Quota -and $ui.Quota -ne $ui.AnnouncedQuota
            $canSpeak = $ui.Opened -and $ui.QuotaFresh -and !$quotaPending -and $now -ge $ui.PendingRevivalUntil -and
                !$ui.Pressed -and (!$reading -or ($ui.Topic -eq 'rage' -and !$ui.HoverBubble))
            Update-RageWatch $now $hostActive $canSpeak
        }
        if (-not $ui.Opened) {
            $ui.Opened = $true
            Start-Topic 'opening' $false
            return
        }
        if (-not $ui.QuotaFresh) { return }
        if ($reading -and ($ui.Topic -in 'opening','quotaRevived' -or $ui.ManualSpeech)) { return }
        if ($now -lt $ui.PendingRevivalUntil) {
            $ui.PendingRevivalUntil = [datetime]::MinValue
            Start-Topic 'quotaRevived' $false
            return
        }
        if (-not $ui.Quota -or $ui.AnnouncedQuota -eq $ui.Quota) { return }
        Start-Topic $ui.Quota $false
    }

    function Set-ObservedStatus($message) {
        $state = [string]$message.state
        if (-not $styles.ContainsKey($state)) { $state = 'unknown' }
        $turn = [string]$message.turnId
        if ($state -ne 'working' -or !$turn -or $turn -ne $ui.TurnId) { Reset-RageWatch }
        $ui.TurnId = $turn
        $ui.RageSampleUntil = [datetime]::UtcNow.AddSeconds(10)
        $previousState = $ui.State
        $previousVoice = $ui.Voice
        $previousQuota = $ui.Quota
        $ui.State = $state
        $ui.Voice = $state
        $style = $styles[$state]
        $ui.Pose = $style[0]
        $stateText.Text = $style[1]
        $lamp.Fill = $style[2]
        $model = [string]$message.model
        $modelText.Text = if ($model) { $model } else { '等待模型记录' }
        $value = $message.contextPercent
        $hasPercent = ($value -is [ValueType]) -and ($value -isnot [bool]) -and [double]$value -ge 0
        $contextText.Text = if ($hasPercent) {
            '上下文约 {0:0.#}%' -f [double]$value
        } else { '上下文暂无采样' }
        if ($state -in 'working','idle' -and $hasPercent -and [double]$value -ge 85) {
            $ui.Pose = $ui.Voice = 'focus'
        }
        $remaining = $message.quotaRemainingPercent
        $hasQuota = ($remaining -is [ValueType]) -and ($remaining -isnot [bool]) -and
                    [double]$remaining -ge 0 -and [double]$remaining -le 100
        $ui.Quota = ''
        $ui.QuotaFresh = $ui.LastVisible -eq $true
        if ($hasQuota) {
            if ($remaining -eq 0) { $ui.Quota = 'quotaEmpty' }
            elseif ($remaining -lt 20) { $ui.Quota = 'quotaLow' }
            else { $ui.AnnouncedQuota = '' }
        }
        if ($ui.Quota) {
            $ui.Voice = $ui.Quota
            $ui.Pose = if ($ui.Quota -eq 'quotaEmpty') { 'dead' } else { 'dizzy' }
            # Keep small positive balances visibly distinct from an empty limit.
            $display = if ($remaining -gt 0 -and $remaining -lt 1) { '<1%' }
                elseif ($remaining -gt 19.99) { '<20%' }
                else { '{0:0.##}%' -f $remaining }
            $contextText.Text += ' · 额度余 ' + $display
        }
        $positive = $hasQuota -and $remaining -gt 0
        $readingRevival = $ui.Topic -eq 'quotaRevived' -and $positive -and [datetime]::UtcNow -lt $ui.FaceUntil
        if ($previousQuota -ne $ui.Quota -and -not $readingRevival) {
            $ui.FaceUntil = [datetime]::MinValue
            $sprite.Source = Get-Portrait $ui.Pose
        }
        $sessionId = [string]$message.sessionId
        $sessionChanged = $sessionId -ne $ui.SessionId
        $firstBinding = $sessionChanged -and -not $ui.SessionId -and $ui.Topic -eq 'opening'
        if ($sessionChanged) {
            $ui.SessionId = $sessionId
            if (-not $firstBinding) { Reset-Interaction }
        } elseif ($ui.Topic -eq 'quotaRevived' -and -not $positive) {
            Clear-Speech
        } elseif ($ui.Topic -in 'quotaLow','quotaEmpty' -and $ui.Topic -ne $ui.Quota) {
            # A recovered or exhausted balance invalidates both halves of the old warning.
            Clear-Speech
        } elseif ($ui.Topic -and $ui.Topic -notin 'opening','poke','playful','quotaRevived','rage' -and $previousVoice -ne $ui.Voice) {
            # A completion reaction may return to idle while the user reads its first line.
            if (-not ($ui.Topic -eq 'done' -and $state -eq 'idle')) { Reset-Topic }
        }
        $now = [datetime]::UtcNow
        $watching = $ui.LastVisible -eq $true -and $portrait.Visibility -eq 'Visible'
        if (-not $positive) {
            $ui.PendingRevivalUntil = [datetime]::MinValue
            # Quota is account-wide: an exhaustion seen in one chat can revive in another.
            if ($watching -and $ui.Quota -eq 'quotaEmpty') { $ui.ExhaustedSeen = $true }
        } elseif ($message.announceRevival -eq $true -and $sessionId -and $ui.ExhaustedSeen -and $watching) {
            $ui.ExhaustedSeen = $false
            $ui.PendingRevivalUntil = $now.AddSeconds(8)
        }
        $manualActive = $ui.ManualSpeech -and $now -lt $ui.BubbleUntil
        $readingGreeting = $ui.Topic -eq 'opening' -and $now -lt $ui.BubbleUntil
        if (-not $ui.Quota -and -not $readingGreeting -and -not $readingRevival -and $now -ge $ui.PendingRevivalUntil -and
            $state -eq 'done' -and $previousState -ne 'done' -and $message.announceCompletion -eq $true -and
            -not $sessionChanged -and -not $manualActive -and
            $ui.LastVisible -eq $true -and $portrait.Visibility -eq 'Visible') {
            Start-Topic 'done' $false
            Read-FeedbackPreferences
            if ($fx.Completion) { Play-Cue (Join-Path $soundDir 'combo_chime.wav') }
        }
    }

    function Open-Dashboard {
        if ($OverviewScript) {
            if (-not [IO.File]::Exists($OverviewScript)) { Show-Speech '暂时无法打开本机面板。' ''; return }
            $nodeExe = if ($NodePath) { $NodePath } else { (Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source }
            $onFail = [Action]{ Show-Speech '暂时无法打开本机面板。' '' }
            [CodexObserver.DesktopWindow]::OpenPanelAsync($OverviewScript, $nodeExe, 'codex', $ui.SessionId, $onFail)
            return
        }
        Show-Speech ('当前状态 · ' + $stateText.Text) ''
        $modelText.Visibility = $contextText.Visibility = 'Visible'
    }

    function Switch-StandaloneRage {
        try {
            if ([IO.File]::Exists($rageFile)) {
                [IO.File]::Delete($rageFile)
                $ui.RageEnabled = $false
            } else {
                [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($rageFile))
                [IO.File]::WriteAllText($rageFile, '')
                $ui.RageEnabled = $true
            }
            Reset-RageWatch
            Show-Speech $(if ($ui.RageEnabled) { '暴躁模式已开启。' } else { '暴躁模式已关闭。' }) ''
        } catch {
            Show-Speech '未能保存暴躁模式设置。' ''
        }
    }

    if ($VSCode) {
        $view.Title = '基米 · VS Code 角色'
        $yieldTip = '鼠标放在这里按 Shift 可临时让开，松开 4 秒后回来。'
        $portrait.ToolTip = "单击听对白，三连戳看反应。右键查看模型和额度，也可提问、切换模型或隐藏。中键收起。`n$yieldTip"
        $bubbleHit.ToolTip = $yieldTip
        $tab.ToolTip = "展开基米角色。`n$yieldTip"
        $stateText.Parent.Parent.Visibility = 'Collapsed'
        Initialize-EditorHost
    } else {
        Set-ObservedStatus @{}
        $sprite.Source = $frames.idle
        $portrait.ToolTip = '单击听白龙娘说话，8 秒内再点可接话。三连戳听她回嘴，右键看用量，中键收起。'
        if (!$OverviewScript) { $portrait.ToolTip += ' Shift + 右键切换暴躁模式。' }
    }
    $portrait.add_MouseDown({
        param($sender, $event)
        if ($VSCode -and !$Check -and (!$anchor.IsForeground -or !$editor.Focused)) { return }
        switch ($event.ChangedButton.ToString()) {
            'Left' {
                if (-not $ui.Pressed) {
                    $ui.Pressed = $true
                    $ui.PressPosition = $event.GetPosition($portrait)
                    $ui.PressClock = [Diagnostics.Stopwatch]::StartNew()
                    Press-Cue
                    if (Test-FullMotion) { $motion.Press() }
                    if ($view.IsVisible) { [void]$portrait.CaptureMouse() }
                    $ui.Combo = Invoke-Dialogue registerTap
                }
            }
            'Right' {
                Reset-Interaction
                if ($VSCode) { Open-EditorMenu ($event.GetPosition($view.Content)) }
                elseif (!$OverviewScript -and [CodexObserver.DesktopWindow]::IsShiftDown) { Switch-StandaloneRage }
                else { Open-Dashboard }
            }
            'Middle' {
                Reset-Interaction
                $portrait.Visibility = 'Collapsed'
                $tab.Visibility = 'Visible'
            }
        }
        $event.Handled = $true
    })
    $portrait.add_MouseUp({
        param($sender, $event)
        if ($event.ChangedButton -ne 'Left' -or -not $ui.Pressed) { return }
        if ($ui.PressClock.ElapsedMilliseconds -ge 750 -or
            [Windows.Point]::Subtract($event.GetPosition($portrait),$ui.PressPosition).Length -ge 9) { Cancel-Press; return }
        $ui.Pressed = $false
        if ($portrait.IsMouseCaptured) { $portrait.ReleaseMouseCapture() }
        Release-Cue $ui.Combo
        if (Test-FullMotion) {
            $motion.Release($ui.Combo)
            [CodexObserver.SpriteMotion]::Burst($particles,$event.GetPosition($particles),$ui.Combo)
            $ui.MotionUntil = [datetime]::UtcNow.AddMilliseconds($(if ($ui.Combo) {2200} else {380}))
        }
        $protected = $ui.Quota -or ($ui.Topic -eq 'quotaRevived' -and [datetime]::UtcNow -lt $ui.FaceUntil)
        if ($ui.Combo -and !$protected) { Start-Topic 'playful'; $ui.FaceUntil = [datetime]::UtcNow.AddSeconds(2.2) }
        elseif ($protected -and $ui.Topic -eq 'quotaRevived') { $sprite.Source=Get-Portrait 'revived' }
        else {
            Respond-ToTap
            if (-not $ui.Quota -and $ui.Topic -notin 'focus','done','quotaRevived','playful') {
                $sprite.Source = Get-Portrait 'shy'
                $ui.FaceUntil = [datetime]::UtcNow.AddSeconds(1.15)
            }
        }
        $event.Handled = $true
    })
    $portrait.add_MouseMove({
        param($sender, $event)
        if ($ui.Pressed -and [Windows.Point]::Subtract($event.GetPosition($portrait), $ui.PressPosition).Length -ge 9) {
            Cancel-Press
        }
    })
    $portrait.add_LostMouseCapture({ if ($ui.Pressed) { Cancel-Press } })
    $portrait.add_MouseEnter({ $motion.Hover($true,(Test-FullMotion)) })
    $portrait.add_MouseLeave({ $motion.Hover($false,(Test-FullMotion)) })
    $bubbleHit.add_MouseEnter({
        $ui.HoverBubble=$true
        $ui.BubbleUntil=[datetime]::MaxValue
    })
    $bubbleHit.add_MouseLeave({
        $ui.HoverBubble=$false
        if ($bubble.Visibility -eq 'Visible' -and $fx.BubbleSeconds -gt 0) {
            $ui.BubbleUntil=[datetime]::UtcNow.AddSeconds($fx.BubbleSeconds)
        }
    })
    $bubbleHit.add_MouseLeftButtonUp({
        param($sender,$event)
        if ($bubble.Visibility -ne 'Visible') { return }
        if ($ui.BubbleReply) {
            $reply = $ui.BubbleReply
            [void](Invoke-Dialogue takeReply)
            $pose=switch ($ui.Topic) { 'poke' {'shy'}; 'playful' {'playful'}; default {''} }
            Show-Speech $reply $pose
        } elseif (($VSCode -or $OverviewScript) -and $ui.Topic) { Start-Topic $(if ($ui.Quota) {$ui.Quota} else {'poke'}) }
        else { Clear-Speech }
        $event.Handled=$true
    })
    $tab.add_MouseLeftButtonDown({
        $tab.Visibility = 'Collapsed'
        $portrait.Visibility = 'Visible'
    })

    if ($Check) {
        if ($VSCode) { Test-EditorHost; return }
        # Exercise telemetry binding without opening any windows.
        if ($stateText.Text -ne '待采样') { throw 'Widget missing-sample label failed' }
        Set-ObservedStatus @{state='working'; model='test'; contextPercent=0}
        if ($ui.Pose -ne 'think' -or $contextText.Text -notmatch '0%') {
            throw 'Widget state binding failed'
        }
        Set-ObservedStatus @{state='working'; contextPercent=85}
        if ($ui.Pose -ne 'focus' -or $stateText.Text -ne '工作中') { throw 'Widget high context failed' }
        Set-ObservedStatus @{state='interrupted'; contextPercent=93}
        if ($ui.Voice -ne 'interrupted' -or $stateText.Text -ne '已中断' -or $ui.Pose -eq 'proud') {
            throw 'Widget interrupted state failed'
        }
        $ui.LastVisible = $true
        Set-ObservedStatus @{state='working'; sessionId='A'; model='test'}
        function Invoke-CheckPoke {
            $poke = [Windows.Input.MouseButtonEventArgs]::new([Windows.Input.Mouse]::PrimaryDevice, 0, 'Left')
            $poke.RoutedEvent = [Windows.UIElement]::MouseDownEvent
            $portrait.RaiseEvent($poke)
            $up = [Windows.Input.MouseButtonEventArgs]::new([Windows.Input.Mouse]::PrimaryDevice, 0, 'Left')
            $up.RoutedEvent = [Windows.UIElement]::MouseUpEvent
            $portrait.RaiseEvent($up)
        }
        # A real WPF input event must display each beat before the next press.
        Invoke-CheckPoke
        $firstPair = (Invoke-Dialogue pool working)[0]
        if ($bubble.Visibility -ne 'Visible' -or $ui.Topic -ne 'working' -or $speechText.Text -cne $firstPair[0] -or (Invoke-Dialogue replyState).reply -cne $firstPair[1]) {
            throw 'Single click did not immediately open the first topic'
        }
        if ($firstPair.Count -gt 1) {
            Invoke-CheckPoke
            if ($speechText.Text -cne $firstPair[1] -or (Invoke-Dialogue replyState).reply) { throw 'Second tap did not follow its opening line' }
        }
        [void](Invoke-Dialogue resetTaps)
        Invoke-CheckPoke
        if ($ui.Topic -ne 'poke') { throw 'Touch topic unreachable' }
        # Simulate the shared engine reporting an expired conversation while WPF still has its last pose.
        [void](Invoke-Dialogue clearReply)
        Invoke-CheckPoke
        if ($ui.Topic -ne 'working') { throw 'Old conversation did not expire' }
        $before = $speechText.Text
        Set-ObservedStatus @{state='done';sessionId='A';model='new';contextPercent=91;announceCompletion=$true}
        if ($speechText.Text -ne $before -or $contextText.Text -notmatch '91%' -or (Invoke-Dialogue replyState).active) {
            throw 'Completion preempted the user or left a stale reply'
        }
        Set-ObservedStatus @{state='working';sessionId='B'}
        if ($bubble.Visibility -eq 'Visible' -or (Invoke-Dialogue replyState).active) { throw 'Old bubble survived a chat change' }
        Set-ObservedStatus @{state='done';sessionId='B';announceCompletion=$false}
        if ($bubble.Visibility -eq 'Visible') { throw 'Unannounced snapshot spoke automatically' }
        Set-ObservedStatus @{state='working';sessionId='B'}
        Set-ObservedStatus @{state='done';sessionId='B';announceCompletion=$true}
        if ($ui.Pose -ne 'proud' -or $ui.ManualSpeech -or $ui.Topic -ne 'done') {
            throw 'Observed completion failed'
        }
        $completionDeadline = $ui.BubbleUntil
        $doneReply = (Invoke-Dialogue replyState).reply
        Set-ObservedStatus @{state='done';sessionId='B';announceCompletion=$false}
        if ($ui.BubbleUntil -ne $completionDeadline) { throw 'Repeated completion announced' }
        Set-ObservedStatus @{state='idle';sessionId='B'}
        Invoke-CheckPoke
        if ($doneReply -and $speechText.Text -cne $doneReply) { throw 'Tap did not answer the completion remark' }
        if (-not $doneReply -and $ui.Topic -ne 'idle') { throw 'Single-line completion retained an old reply' }
        Reset-Interaction
        Stop-DialogueWorker
        Invoke-CheckPoke
        Invoke-CheckPoke
        $twoSingles = $speechText.Text
        $twoSinglesTopic = $ui.Topic
        Reset-Interaction
        Stop-DialogueWorker
        Invoke-CheckPoke
        Invoke-CheckPoke
        if ($speechText.Text -cne $twoSingles -or $ui.Topic -cne $twoSinglesTopic) {
            throw 'Double click did not deliver the same dialogue as two single taps'
        }
        Reset-Interaction
        Invoke-CheckPoke
        Invoke-CheckPoke
        Invoke-CheckPoke
        if ($sprite.Source -ne $frames.playful -or $ui.Topic -ne 'playful') { throw 'Triple-click failed' }
        $tripleTapReply = (Invoke-Dialogue replyState).reply
        Invoke-CheckPoke
        if ($tripleTapReply -and $speechText.Text -cne $tripleTapReply) { throw 'Triple tap did not retain its response' }
        if (-not $tripleTapReply -and $ui.Topic -ne 'idle') { throw 'Single-line triple tap retained an old reply' }
        Reset-Interaction
        foreach ($testCase in @(@(0.1, 'quotaLow', 'dizzy'), @(0, 'quotaEmpty', 'dead'))) {
            $balance, $topic, $expectedPose = $testCase
            Set-ObservedStatus @{state='working';quotaRemainingPercent=$balance}
            Start-Topic $topic $false
            if ($ui.Pose -ne $expectedPose -or $sprite.Source -ne $frames[$expectedPose]) {
                throw "Wrong first expression for $topic"
            }
            $quotaPair = (Invoke-Dialogue pool $topic)[0]
            if ((Invoke-Dialogue replyState).reply -cne $quotaPair[1]) { throw "Wrong queued reply for $topic" }
            if ($quotaPair.Count -gt 1) {
                Invoke-CheckPoke
                if ($sprite.Source -ne $frames[$expectedPose]) { throw "Press replaced the $topic expression" }
                if ($speechText.Text -cne $quotaPair[1] -or $sprite.Source -ne $frames[$expectedPose]) {
                    throw "Wrong reply or expression for $topic"
                }
            }
        }
        Set-ObservedStatus @{state='idle';quotaRemainingPercent=20}
        Reset-Interaction
        # The model line can ellipsize; the dialogue, including wrapped Mandarin, must fit.
        $modelText.Text = 'a' * 100
        foreach ($topic in 'idle','working','focus','done','interrupted','unknown','poke','playful','opening','quotaLow','quotaEmpty','quotaRevived','rage') {
            $pairs = Invoke-Dialogue pool $topic
            if ($pairs.Count -lt 1) { throw "Widget dialogue missing: $topic" }
            foreach ($pair in $pairs) {
                if ($pair.Count -notin 1,2 -or $pair -is [string]) { throw "Widget dialogue malformed: $topic" }
                foreach ($saying in $pair) {
                    if (-not ($saying -is [string]) -or [string]::IsNullOrWhiteSpace($saying)) { throw "Empty dialogue: $topic" }
                    $speechText.Text = $saying
                    $speechText.Measure([Windows.Size]::new(158, [double]::PositiveInfinity))
                    if ($speechText.DesiredSize.Height -gt 55) { throw "Widget bubble clipped: $saying" }
                }
            }
        }
        $collapse = [Windows.Input.MouseButtonEventArgs]::new([Windows.Input.Mouse]::PrimaryDevice, 0, 'Middle')
        $collapse.RoutedEvent = [Windows.UIElement]::MouseDownEvent
        $portrait.RaiseEvent($collapse)
        if ($tab.Visibility -ne 'Visible' -or $portrait.Visibility -ne 'Collapsed' -or $ui.Topic) { throw 'Widget collapse failed' }
        $expand = [Windows.Input.MouseButtonEventArgs]::new([Windows.Input.Mouse]::PrimaryDevice, 0, 'Left')
        $expand.RoutedEvent = [Windows.UIElement]::MouseLeftButtonDownEvent
        $tab.RaiseEvent($expand)
        if ($portrait.Visibility -ne 'Visible') { throw 'Widget expand failed' }
        $matching = 0
        $corner = New-Object CodexObserver.DesktopWindow+Point
        $dpiScale = 1.0
        foreach ($candidate in (Get-Process -Name 'Codex','ChatGPT' -ErrorAction SilentlyContinue)) {
            if ($candidate.MainWindowHandle -ne 0 -and [CodexObserver.DesktopWindow]::TryGetWindowCorner(
                $candidate.MainWindowHandle, [ref]$corner, [ref]$dpiScale)) { $matching++ }
        }
        [pscustomobject]@{ok=$true; frames=$frames.Count; visibleHostWindows=$matching} | ConvertTo-Json -Compress
        return
    }

    $bridge = [CodexObserver.ParentStream]::new([bool]$VSCode)
    $dispatcher = [Windows.Threading.Dispatcher]::CurrentDispatcher
    $hwnd = (New-Object Windows.Interop.WindowInteropHelper($view)).EnsureHandle()
    [CodexObserver.DesktopWindow]::PreventActivation($hwnd)
    try { [Environment]::CurrentDirectory = [IO.Path]::GetTempPath() } catch {}
    if ($VSCode) { Send-EditorEvent @{type='ready'} }
    $timer = New-Object Windows.Threading.DispatcherTimer
    $timer.Interval = [timespan]::FromMilliseconds($(if ($VSCode) {75} else {150}))
    $hooksActive = $false

    function Sync-CompanionTick {
        if ($bridge.Closed) {
            $timer.Stop()
            [CodexObserver.DesktopWindow]::StopWinEventHooks()
            $view.Close()
            $dispatcher.BeginInvokeShutdown([Windows.Threading.DispatcherPriority]::Normal)
            return
        }
        if ($VSCode) {
            while ($null -ne ($line = $bridge.TakeNext())) {
                try { Receive-EditorMessage (ConvertFrom-Json -InputObject $line) } catch { [Console]::Error.WriteLine($_.Exception.Message) }
            }
        } else {
            $line = $bridge.TakeLatest()
            if ($line) {
                try { Set-ObservedStatus (ConvertFrom-Json -InputObject $line) } catch { }
            }
        }
        $corner = New-Object CodexObserver.DesktopWindow+Point
        $dpiScale = 1.0
        if ($VSCode) {
            if ($editor.Focused) { Update-EditorBinding }
            $show = $editor.Focused -and $editor.Role -and [CodexObserver.DesktopWindow]::TryGetBoundCorner($anchor.Bound, [ref]$corner, [ref]$dpiScale)
            if ($show) {
                Update-DisplayPreferences ([datetime]::UtcNow)
                $corner.Y-=[int][math]::Ceiling($anchor.StatusInsetDip*$dpiScale)
                $corner.X-=[int][math]::Ceiling(14*$dpiScale)
                $layout=[CodexObserver.DesktopWindow]::Locate($corner,$dpiScale,$view.Width,$view.Height)
                $notification=$anchor.ShouldYieldToNotification($layout.X,$layout.Y,$layout.Width,$layout.Height)
                $now=[datetime]::UtcNow
                $manual=if ($editor.YieldHeld) {
                    Update-EditorShiftYield ([CodexObserver.DesktopWindow]::IsShiftDown) $false $now
                } else { $now -lt $editor.YieldUntil }
                $show=!($notification -or $manual)
            } else {
                $anchor.PauseNotificationObservation()
                $editor.YieldHeld=$false
                $editor.YieldUntil=[datetime]::MinValue
            }
        } else {
            $show = [CodexObserver.DesktopWindow]::TryGetCorner($hwnd, [ref]$corner, [ref]$dpiScale)
        }
        if ($show -ne $ui.LastVisible) {
            if (!$VSCode) {
                [Console]::Out.WriteLine($(if ($show) { 'visible' } else { 'hidden' }))
                [Console]::Out.Flush()
            }
            $ui.LastVisible = $show
        }
        if (-not $show) {
            $ui.QuotaFresh = $false
            $motion.Ambient('')
            if ($VSCode) { Close-EditorMenu }
            if ($view.IsVisible) {
                $view.Hide()
                Reset-Interaction
                if (!$VSCode) {
                    $sprite.Source = $frames.idle
                    foreach ($pose in @($frames.Keys)) { if ($pose -ne 'idle') { $frames.Remove($pose) } }
                }
                [CodexObserver.DesktopWindow]::TrimMemory()
            }
            if ($VSCode) { Send-EditorVisibility $false }
            elseif ([datetime]::UtcNow -ge $ui.HostCheckNext) {
                $ui.HostCheckNext = [datetime]::UtcNow.AddSeconds(20)
                if ([CodexObserver.DesktopWindow]::HasCodexHostProcess()) {
                    $ui.HostMissingCount = 0
                } else {
                    $ui.HostMissingCount++
                    if ($ui.HostMissingCount -ge 2) {
                        [Console]::Out.WriteLine('host-gone')
                        [Console]::Out.Flush()
                        $timer.Stop()
                        [CodexObserver.DesktopWindow]::StopWinEventHooks()
                        $view.Close()
                        $dispatcher.BeginInvokeShutdown([Windows.Threading.DispatcherPriority]::Normal)
                        return
                    }
                }
            }
            # Focus changes wake the dispatcher through stdin. No UI Automation scans while in the background.
            $idleMs = if ($VSCode -and !$editor.Focused) { 2500 }
                elseif ($VSCode -and $editor.Marker) { 90 }
                elseif ($hooksActive) { 3200 }
                else { 420 }
            if ($timer.Interval.TotalMilliseconds -ne $idleMs) { $timer.Interval = [timespan]::FromMilliseconds($idleMs) }
            return
        }
        $ui.HostMissingCount = 0
        $ui.HostCheckNext = [datetime]::UtcNow.AddSeconds(25)
        Update-AutomaticSpeech
        if (!$VSCode) { $layout=[CodexObserver.DesktopWindow]::Locate($corner,$dpiScale,$view.Width,$view.Height) }
        Set-BubbleDirection $layout.FlipX $layout.FlipY
        $moved = -not $view.IsVisible -or $layout.X -ne $ui.X -or $layout.Y -ne $ui.Y -or $ui.Scale -ne $dpiScale
        if (-not $view.IsVisible) {
            if ($VSCode) { $view.Opacity=0 }
            $view.Show()
        }
        [CodexObserver.DesktopWindow]::Place($hwnd,$layout,$moved)
        if ($VSCode -and $view.Opacity -eq 0) { $view.Opacity=1 }
        if ($VSCode) { Send-EditorVisibility $view.IsVisible }
        $ui.X = $layout.X
        $ui.Y = $layout.Y
        $ui.Scale = $dpiScale
        $nowTick = [datetime]::UtcNow
        if ($moved -and -not $hooksActive) { $ui.FastTrackUntil = $nowTick.AddMilliseconds(900) }
        $hasSpeechTimer = ($nowTick -lt $ui.BubbleUntil -and $ui.BubbleUntil -lt [datetime]::MaxValue) -or
                          ($nowTick -lt $ui.FaceUntil) -or ($nowTick -lt $ui.PendingRevivalUntil)
        $activeMs = if ($nowTick -lt $ui.FastTrackUntil) { 45 }
            elseif ($VSCode) { 140 }
            elseif ($hooksActive) { $(if ($hasSpeechTimer) { 240 } else { 1200 }) }
            elseif ([CodexObserver.DesktopWindow]::IsHostForeground) { 220 }
            else { 480 }
        if ($timer.Interval.TotalMilliseconds -ne $activeMs) { $timer.Interval = [timespan]::FromMilliseconds($activeMs) }
    }

    $bridge.WakeCallback = [Action]{ Sync-CompanionTick }
    $bridge.Start()
    if (-not $VSCode) {
        $hooksActive = [CodexObserver.DesktopWindow]::StartWinEventHooks($bridge.WakeAction)
    }
    $timer.add_Tick({ Sync-CompanionTick })
    Sync-CompanionTick
    [CodexObserver.DesktopWindow]::TrimMemory()
    $timer.Start()
    [Windows.Threading.Dispatcher]::Run()
} finally {
    if ('CodexObserver.DesktopWindow' -as [type]) { [CodexObserver.DesktopWindow]::StopWinEventHooks() }
    if ($VSCode -and $editor -and $editor.MenuTimer) { Close-EditorMenu }
    if ($VSCode -and $editor -and $editor.HoverTimer) { $editor.HoverTimer.Stop() }
    if ($VSCode -and $anchor) { $anchor.Dispose() }
    Stop-DialogueWorker
    if ($audio) { $audio.Dispose() }
    if ($mutex) { $mutex.Dispose() }
}
