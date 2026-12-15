#requires -Version 5.1
param([switch]$CheckAudioDevice)
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot '../widget/observer.ps1') -Check | Out-Null
$fixture=[IO.Directory]::CreateDirectory((Join-Path ([IO.Path]::GetTempPath()) ('codex-feedback-'+[guid]::NewGuid().ToString('N'))))
$audio=[CodexObserver.FeedbackAudio]::new($soundDir)
$events=[Collections.Generic.List[object]]::new()
function Play-Cue([string]$file,[double]$delayMs=0) {
    if ($fx.Enabled -and $fx.Volume -gt .001) {
        $events.Add([pscustomobject]@{file=[IO.Path]::GetFileName($file);delay=$delayMs;gain=$fx.Volume})
    }
}
function Mouse($target,[string]$eventName,[string]$button='Left') {
    $event=[Windows.Input.MouseButtonEventArgs]::new([Windows.Input.Mouse]::PrimaryDevice,0,$button)
    $event.RoutedEvent=[Windows.UIElement]::${eventName}
    $target.RaiseEvent($event)
}
function Tap { Mouse $portrait MouseDownEvent; Mouse $portrait MouseUpEvent }
function Sounds([string]$expected) {
    $actual=($events | ForEach-Object file) -join ','
    if ($actual -ne $expected) { throw "Cue mismatch. Expected $expected, got $actual" }
    $events.Clear()
}
function Prefs($values) {
    [IO.File]::WriteAllText($soundPrefsFile,($values | ConvertTo-Json -Compress))
    $fx.Stamp=$null
    Read-FeedbackPreferences
}
try {
    $OverviewScript='fixture'
    $petDir=$fixture.FullName
    $sidecarPrefsFile=Join-Path $petDir 'hud_prefs.json'
    $legacyPrefsFile=Join-Path $petDir 'legacy-prefs.json'
    $soundPrefsFile=$sidecarPrefsFile
    $fx.Stamp=$null
    $OverviewScript=''
    Read-FeedbackPreferences
    if (!(Test-FullMotion)) { throw 'Missing shared settings should enable full motion' }
    [IO.File]::WriteAllText($legacyPrefsFile,'{"volume":0.25,"soundSet":"duck"}')
    Read-FeedbackPreferences
    if ($fx.Volume -ne .25 -or $fx.Set -ne 'duck') { throw 'Legacy preferences did not load' }
    Prefs @{motionMode='system'}
    if ($fx.Volume -ne .78 -or $fx.Set -ne 'boing') { throw 'Sidecar preferences did not take priority' }
    if ((Test-FullMotion) -ne [Windows.SystemParameters]::ClientAreaAnimation) { throw 'Explicit system preference was ignored' }
    $OverviewScript='fixture'
    $ui.LastVisible=$true; $ui.Opened=$true
    Reset-Interaction
    Set-ObservedStatus @{state='idle';sessionId='test'}
    $originals=Join-Path $PSScriptRoot '../../gemini-observer/assets/sounds'
    foreach ($sourceWav in [IO.Directory]::GetFiles($originals,'*.wav')) {
        $asset=Join-Path $soundDir ([IO.Path]::GetFileName($sourceWav))
        if ((Get-FileHash -LiteralPath $asset).Hash -ne (Get-FileHash -LiteralPath $sourceWav).Hash) { throw "WAV differs: $asset" }
        $raw=[IO.File]::ReadAllBytes($sourceWav)
        $pcm=$audio.Render($asset,.78,20)
        $rate=[BitConverter]::ToInt32($raw,24); $align=[BitConverter]::ToUInt16($raw,32)
        $lead=[int]([math]::Round(.02*$rate)*$align)
        if ($pcm.Length -ne $lead+$raw.Length-44) { throw "Wrong scheduled WAV length: $asset" }
        for ($i=0;$i -lt $lead;$i++) { if ($pcm[$i]) { throw "Non-silent lead: $asset" } }
        for ($i=44;$i -lt $raw.Length;$i+=2) {
            $expected=[math]::Round(.78*[BitConverter]::ToInt16($raw,$i))
            if ([BitConverter]::ToInt16($pcm,$lead+$i-44) -ne $expected) { throw "Wrong gain: $asset" }
        }
    }
    foreach ($set in 'boing','nya','duck') {
        Prefs @{soundSet=$set;volume=.65}
        Reset-Interaction
        Tap; Tap; Tap
        if ($events.Count -ne 6 -or $events[5].delay -ne 20 -or $events[1].delay -lt 0 -or
            $events[1].delay -gt ($fx.PressDuration-27) -or $events[1].gain -ne .65) { throw "Wrong timing/gain for $set" }
        Sounds ("${set}_press.wav,${set}_release.wav,${set}_press.wav,${set}_release.wav,${set}_press.wav,combo_chime.wav")
    }
    Prefs @{soundSet='custom';customAudioPath=(Join-Path $soundDir 'duck_release.wav')}
    Reset-Interaction; Tap
    Sounds 'boing_press.wav,boing_release.wav'
    Prefs @{soundEnabled=$false}; Tap; Sounds ''
    Prefs @{volume=0}; Tap; Sounds ''
    Prefs @{}
    Reset-Interaction
    Mouse $portrait MouseDownEvent
    $ui.PressPosition=[Windows.Point]::new(-100000,-100000)
    Mouse $portrait MouseUpEvent
    Sounds 'boing_press.wav'
    Mouse $portrait MouseDownEvent
    Start-Sleep -Milliseconds 760
    Mouse $portrait MouseUpEvent
    Sounds 'boing_press.wav'
    Mouse $portrait MouseDownEvent Middle
    Mouse $tab MouseLeftButtonDownEvent
    $OverviewScript='' # exercise the standalone menu without opening an external program
    Mouse $portrait MouseDownEvent Right
    if ($modelText.Visibility -ne 'Visible') { throw 'Standalone native summary lost its model' }
    Start-Topic working
    $reply=$ui.BubbleReply
    $hover=[Windows.Input.MouseEventArgs]::new([Windows.Input.Mouse]::PrimaryDevice,0)
    $hover.RoutedEvent=[Windows.UIElement]::MouseEnterEvent
    $bubbleHit.RaiseEvent($hover)
    Update-AutomaticSpeech
    if (!$ui.HoverBubble -or $ui.BubbleUntil -ne [datetime]::MaxValue) { throw 'Hover did not preserve the bubble' }
    $hover.RoutedEvent=[Windows.UIElement]::MouseLeaveEvent
    $bubbleHit.RaiseEvent($hover)
    $left=($ui.BubbleUntil-[datetime]::UtcNow).TotalSeconds
    if ($ui.HoverBubble -or $left -lt 7.5 -or $left -gt 8) { throw "Unexpected hover-exit timeout $left" }
    Mouse $bubbleHit MouseLeftButtonUpEvent
    if (!$reply -or $speechText.Text -ne $reply -or $modelText.Visibility -ne 'Collapsed') { throw 'Bubble click failed to advance' }
    Sounds ''
    foreach ($limit in 12,0) {
        Reset-Interaction
        Set-ObservedStatus @{state='working';sessionId='test';quotaRemainingPercent=$limit}
        Start-Topic $ui.Quota
        Tap; Tap; Tap
        if ($sprite.Source -ne $frames[$ui.Pose]) { throw 'Triple-click displaced quota expression' }
    }
    Reset-Interaction
    $events.Clear()
    $OverviewScript='fixture'
    Prefs @{completionSound=$true}
    Set-ObservedStatus @{state='working';sessionId='test'}
    Set-ObservedStatus @{state='done';sessionId='test';announceCompletion=$true}
    Set-ObservedStatus @{state='done';sessionId='test';announceCompletion=$true}
    Sounds 'combo_chime.wav'
    Prefs @{}
    Reset-Interaction
    Set-ObservedStatus @{state='working';sessionId='test'}
    Set-ObservedStatus @{state='done';sessionId='test';announceCompletion=$true}
    Sounds ''
    if ($CheckAudioDevice) {
        # Submit real PCM silence to the default Windows mixer and await WOM_DONE.
        $silence=[IO.File]::ReadAllBytes((Join-Path $soundDir 'boing_press.wav'))
        [array]::Clear($silence,44,$silence.Length-44)
        $probe=Join-Path $petDir 'silence.wav'
        [IO.File]::WriteAllBytes($probe,$silence)
        $deviceProbe=[CodexObserver.FeedbackAudio]::new($petDir)
        try {
            if (!$deviceProbe.Play($probe,1,0).GetAwaiter().GetResult()) { throw 'Windows default audio device did not finish PCM output' }
        } finally { $deviceProbe.Dispose() }
    }
    [pscustomobject]@{sounds=8;sharedPresets=3;verifiedGain=.78;device=[bool]$CheckAudioDevice;ok=$true} | ConvertTo-Json -Compress
} finally {
    $audio.Dispose(); Stop-DialogueWorker
    if ($fixture.Parent.FullName -eq [IO.Path]::GetTempPath().TrimEnd('\') -and $fixture.Name -match '^codex-feedback-[a-f0-9]{32}$') {
        Remove-Item -LiteralPath $fixture.FullName -Recurse -Force
    }
}
