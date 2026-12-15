# Gemini's settings are the single preference source for an integrated installation.
$soundDir = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../assets/sounds'))
$configDir = if ($env:ANTIGRAVITY_CONFIG_DIR) { $env:ANTIGRAVITY_CONFIG_DIR } else { Join-Path ([Environment]::GetFolderPath('UserProfile')) '.gemini/config' }
$petDir = Join-Path $configDir 'plugins/jimi-observer-sidecar'
$sidecarPrefsFile = Join-Path $petDir 'hud_prefs.json'
$legacyPrefsFile = Join-Path $configDir 'plugins/gemini-neko-cockpit/hud_prefs.json'
$soundPrefsFile = $sidecarPrefsFile
$audio = [CodexObserver.FeedbackAudio]::new($soundDir)
$fx = @{ Enabled = $true; Volume = .78; Set = 'boing'; Completion = $false
    Motion='full'; BubbleSeconds=8; BubbleScale=1.0
    Stamp = $null; PressDuration = 0.0; PressStart = $null }
function Read-FeedbackPreferences {
    $soundPrefsFile = if ([IO.File]::Exists($sidecarPrefsFile)) { $sidecarPrefsFile } elseif ([IO.File]::Exists($legacyPrefsFile)) { $legacyPrefsFile } else { $sidecarPrefsFile }
    $s = [IO.FileInfo]::new($soundPrefsFile)
    $stamp = if ($s.Exists) { '{0}/{1}/{2}' -f $soundPrefsFile,$s.Length,$s.LastWriteTimeUtc.Ticks } else { 'missing' }
    if ($fx.Stamp -ceq $stamp) { return }
    try { $prefs = if ($s.Exists) { [IO.File]::ReadAllText($soundPrefsFile) | ConvertFrom-Json } else { $null } }
    catch { return }
    $fx.Stamp = $stamp
    $fx.Enabled = $null -eq $prefs.soundEnabled -or $prefs.soundEnabled -ne $false
    $fx.Volume = Read-Number $prefs.volume .78 0 1
    $fx.Motion = if ($prefs.motionMode -eq 'system') { 'system' } else { 'full' }
    $fx.BubbleSeconds = Read-Number $prefs.bubbleAutoHideSec 8 0 120
    $fx.BubbleScale = Read-Number $prefs.bubbleScale 1 .65 1.6
    $fx.Set = if ($prefs.soundSet -in 'boing','nya','duck') { $prefs.soundSet } else { 'boing' }
    $fx.Completion = $prefs.completionSound -eq $true
    if (!$fx.Enabled -or $fx.Volume -le .001) { $audio.Stop() }
}
function Read-Number($raw, [double]$default, [double]$min, [double]$max) {
    if ($null -eq $raw) { return $default }
    $value=0.0
    if (![double]::TryParse([string]$raw, [Globalization.NumberStyles]::Float,
        [Globalization.CultureInfo]::InvariantCulture, [ref]$value) -or [double]::IsNaN($value)) { return $default }
    return [math]::Max($min,[math]::Min($max,$value))
}
function Test-FullMotion { return $fx.Motion -eq 'full' -or [Windows.SystemParameters]::ClientAreaAnimation }
function Play-Cue([string]$file,[double]$delayMs=0) {
    if (!$Check -and $file -and $fx.Enabled -and $fx.Volume -gt .001) {
        [void]$audio.Play($file,$fx.Volume,$delayMs)
    }
}
function Press-Cue {
    Read-FeedbackPreferences
    $fx.PressStart=$null
    if (!$fx.Enabled -or $fx.Volume -le .001) { return }
    $file=Join-Path $soundDir ($fx.Set+'_press.wav')
    $fx.PressDuration=$audio.DurationMs($file)
    $fx.PressStart=[Diagnostics.Stopwatch]::StartNew()
    Play-Cue $file
}
function Release-Cue([bool]$combo) {
    Read-FeedbackPreferences
    $press=$fx.PressStart
    $fx.PressStart=$null
    if (!$fx.Enabled -or $fx.Volume -le .001) { return }
    if ($combo) { Play-Cue (Join-Path $soundDir 'combo_chime.wav') 20; return }
    $delay=if ($press) { [math]::Max(0,$fx.PressDuration-$press.Elapsed.TotalMilliseconds-28) } else { 0 }
    Play-Cue (Join-Path $soundDir ($fx.Set+'_release.wav')) $delay
}
