#requires -Version 5.1
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '../widget/observer.ps1') -Check | Out-Null

function Require([bool]$ok, [string]$why) { if (!$ok) { throw $why } }
$rageFile = Join-Path ([IO.Path]::GetTempPath()) ('codex-rage-' + [guid]::NewGuid().ToString('N') + '.enabled')
try {
    $start = [datetime]::UtcNow
    $ui.PrefsNext = [datetime]::MinValue
    Update-DisplayPreferences $start
    Require (!$ui.RageEnabled) 'New installation opted in'
    Switch-StandaloneRage
    Require ([IO.File]::Exists($rageFile)) 'Standalone toggle did not persist'
    $ui.RageEnabled = $false
    Update-DisplayPreferences $start.AddSeconds(1)
    Require $ui.RageEnabled 'Panel preference was not reloaded'

    Reset-Interaction
    $ui.LastVisible = $true
    Set-ObservedStatus @{state='working';sessionId='one';turnId='A'}
    # Advance both the UI clock and the periodic working sample deterministically.
    function Tick([int]$second, [bool]$focused = $true, [bool]$canSpeak = $true) {
        $now = $start.AddSeconds($second)
        $ui.RageSampleUntil = $now.AddSeconds(10)
        Update-RageWatch $now $focused $canSpeak
    }
    foreach ($second in 0..19) { Tick $second }
    Require (!$ui.Topic) 'Spoke before 20 seconds'
    Tick 20 $false
    foreach ($second in 21..40) { Tick $second }
    Require (!$ui.Topic) 'Focus changes did not restart the timer'
    Tick 41
    Require ($ui.Topic -eq 'rage' -and !$ui.ManualSpeech) 'First automatic rage line missing'
    $firstLine = $speechText.Text
    foreach ($second in 42..100) { Tick $second }
    Require ($speechText.Text -ceq $firstLine) 'Repeated before cooldown'
    Tick 101 $true $false
    Require ($speechText.Text -ceq $firstLine) 'Replaced a higher-priority bubble'
    Tick 102
    Require ($speechText.Text -cne $firstLine) 'Next rage line did not rotate'
    Set-ObservedStatus @{state='working';sessionId='one';turnId='B'}
    Require (!$ui.Topic -and !$ui.RageDue) 'Back-to-back turns shared a timer'
    foreach ($second in 103..123) { Tick $second }
    Require ($ui.Topic -eq 'rage') 'New turn did not arm'
    Set-ObservedStatus @{state='done';sessionId='one';announceCompletion=$true}
    Require ($ui.Topic -eq 'done' -and !$ui.RageDue) 'Rage obscured completion'
    Set-ObservedStatus @{state='working';sessionId='one';turnId='C'}
    Tick 124
    $ui.RageSampleUntil = $start.AddSeconds(125)
    Update-RageWatch $start.AddSeconds(125) $true $true
    Require (!$ui.RageDue) 'Lost telemetry kept counting'
    Reset-Interaction
    Set-ObservedStatus @{state='working';sessionId='one';turnId='D'}
    $ui.Opened = $true
    Update-AutomaticSpeech
    Require ($null -ne $ui.RageDue) 'The visible widget did not arm the timer'
    $ui.RageDue = [datetime]::UtcNow
    Start-Topic 'poke'
    Update-AutomaticSpeech
    Require ($ui.Topic -eq 'poke') 'Visible manual dialogue was replaced'
    Clear-Speech
    Update-AutomaticSpeech
    Require ($ui.Topic -eq 'rage') 'The widget timer did not show a rage bubble'
    $portrait.Visibility = 'Collapsed'
    Update-AutomaticSpeech
    Require (!$ui.Topic -and !$ui.RageDue) 'Fold retained a reminder'
    $portrait.Visibility = 'Visible'
    Switch-StandaloneRage
    Require (!$ui.RageEnabled -and ![IO.File]::Exists($rageFile)) 'Disabling did not persist'
    Tick 126
    Require (!$ui.RageDue) 'Disabled mode kept counting'
    Write-Output 'rage scenarios passed'
} finally {
    [IO.File]::Delete($rageFile)
    Stop-DialogueWorker
}
