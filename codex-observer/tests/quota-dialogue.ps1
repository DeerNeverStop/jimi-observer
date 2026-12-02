#requires -Version 5.1
# Run via quota-dialogue.test.cjs. Input contains synthetic Codex rollout samples.
$ErrorActionPreference = 'Stop'
$samples = [Console]::In.ReadToEnd() | ConvertFrom-Json
$observer = Join-Path $PSScriptRoot '../widget/observer.ps1'
$checkResult = . $observer -Check

function Require([bool]$ok, [string]$why) {
    if (-not $ok) { throw $why }
}
function Feed($sample) {
    Set-ObservedStatus $sample
    Update-AutomaticSpeech
}
function Expect-Line([string]$topic, [int]$beat) {
    Require ($bubble.Visibility -eq 'Visible') "Expected visible $topic speech"
    Require ($ui.Topic -ceq $topic) "Wrong active topic for $topic"
    $pool = Invoke-Dialogue pool $topic
    $expected = foreach ($pair in $pool) { $pair[$beat] }
    Require ($speechText.Text -cin $expected) "Wrong $topic dialogue beat $beat"
    if ($beat -eq 0) {
        $matchesPair = $false
        $state = Invoke-Dialogue replyState
        Require $state.active "Expected an active $topic dialogue"
        foreach ($pair in $pool) {
            if ($speechText.Text -ceq $pair[0] -and $state.reply -ceq $pair[1]) { $matchesPair = $true }
        }
        Require $matchesPair "Wrong follow-up for $topic"
    }
}
function Expect-Pose([string]$pose) {
    Require ($ui.Pose -eq $pose -and $sprite.Source -eq $frames[$pose]) "Expected visible portrait: $pose"
}
function Pixel-Digest($image) {
    $bitmap = [Windows.Media.Imaging.FormatConvertedBitmap]::new($image, [Windows.Media.PixelFormats]::Bgra32, $null, 0)
    $stride = $bitmap.PixelWidth * 4
    $pixels = [byte[]]::new($stride * $bitmap.PixelHeight)
    $bitmap.CopyPixels($pixels, $stride, 0)
    $hash = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($hash.ComputeHash($pixels)) }
    finally { $hash.Dispose() }
}
function Finish-Reading {
    # Advance the display deadline deterministically; no sleep or global clock changes.
    $ui.BubbleUntil = [datetime]::MinValue
    $bubble.Visibility = 'Collapsed'
}
function Tap([string]$pressedPose) {
    $event = [Windows.Input.MouseButtonEventArgs]::new([Windows.Input.Mouse]::PrimaryDevice, 0, 'Left')
    $event.RoutedEvent = [Windows.UIElement]::MouseDownEvent
    $portrait.RaiseEvent($event)
    if ($pressedPose) { Expect-Pose $pressedPose }
    $up = [Windows.Input.MouseButtonEventArgs]::new([Windows.Input.Mouse]::PrimaryDevice, 0, 'Left')
    $up.RoutedEvent = [Windows.UIElement]::MouseUpEvent
    $portrait.RaiseEvent($up)
}

Reset-Interaction
Require ((Pixel-Digest $frames.dead) -ne (Pixel-Digest $frames.dizzy)) 'Empty and low quota use the same pixels'
$ui.Opened = $false
$ui.AnnouncedQuota = ''
$ui.LastVisible = $false
Feed $samples.unknown
Require ($bubble.Visibility -ne 'Visible') 'Hidden desktop played opening'
$ui.LastVisible = $true
Feed $samples.unknown
Expect-Line 'opening' 0
$firstDeadline = $ui.BubbleUntil
Feed $samples.unknown
Require ($ui.BubbleUntil -eq $firstDeadline) 'Refreshing extended the opening'
if ((Invoke-Dialogue replyState).reply) { Tap; Expect-Line 'opening' 1 }
Tap
Expect-Line 'working' 0

Reset-Interaction
$ui.LastVisible = $false
Feed $samples.edge
$ui.LastVisible = $true
Feed $samples.edge
Require ($bubble.Visibility -ne 'Visible') 'Restoring the host or exactly 20% repeated a notice'
foreach ($sample in @($samples.unknown, $samples.expired, $samples.invalid, $samples.missingReset)) {
    Feed $sample
    Require ($bubble.Visibility -ne 'Visible') 'Unknown or invalid quota started a notice'
}

Feed $samples.fraction
Expect-Line 'quotaLow' 0
Expect-Pose 'dizzy'
if ((Invoke-Dialogue replyState).reply) { Tap 'dizzy'; Expect-Line 'quotaLow' 1 }
Expect-Pose 'dizzy'
Finish-Reading
Feed $samples.low
Require ($bubble.Visibility -ne 'Visible') 'Another low sample replayed its notice'
Feed $samples.otherLow
Require ($bubble.Visibility -ne 'Visible' -and -not (Invoke-Dialogue replyState).active) 'Changing chats replayed low quota or kept a stale response'
Feed $samples.expired
Feed $samples.low
Require ($bubble.Visibility -ne 'Visible') 'Unknown data reset the low quota latch'

# A confirmed recovery starts the next warning cycle. Exhaustion then supersedes
# an unread low warning, and the next tap must answer the new opening remark.
Feed $samples.edge
Feed $samples.low
Expect-Line 'quotaLow' 0
Feed $samples.empty
Expect-Line 'quotaEmpty' 0
Expect-Pose 'dead'
if ((Invoke-Dialogue replyState).reply) { Tap 'dead'; Expect-Line 'quotaEmpty' 1 }
Expect-Pose 'dead'
Finish-Reading
Feed $samples.empty
Require ($bubble.Visibility -ne 'Visible') 'Zero quota repeated while still empty'
Expect-Pose 'dead'
Feed $samples.low
Expect-Pose 'dizzy'
Feed $samples.afterReset
Expect-Pose 'think'
Feed $samples.empty
Expect-Line 'quotaEmpty' 0
Expect-Pose 'dead'

# If quota arrives during the initial greeting, discard the intermediate
# warning and announce the latest known state once the greeting can finish.
Reset-Interaction
$ui.Opened = $false
$ui.AnnouncedQuota = ''
Feed $samples.normal
Expect-Line 'opening' 0
Feed $samples.low
Feed $samples.empty
Expect-Line 'opening' 0
Finish-Reading
Feed $samples.empty
Expect-Line 'quotaEmpty' 0
Reset-Interaction
$ui.Opened = $true
$ui.AnnouncedQuota = ''
Feed $samples.spentCycle
Expect-Pose 'dead'
# The desktop was away when the old window reset. A fresh sample in the
# same chat should still revive it when visible again.
$ui.LastVisible = $false
Reset-Interaction
$ui.LastVisible = $true
Feed $samples.revivedLow
Expect-Line 'quotaRevived' 0
Require ($sprite.Source -eq $frames.revived) 'Revival expression missing'
Require ($ui.Pose -eq 'dizzy' -and $stateText.Text -eq $styles.working[1]) 'Revival obscured the underlying status'
$originalExpiry = $ui.FaceUntil
Feed $samples.repeatRevivedLow
Require ($ui.FaceUntil -eq $originalExpiry -and $sprite.Source -eq $frames.revived) 'Revival replayed or ended early'
Finish-Reading
$ui.FaceUntil = [datetime]::MinValue
Feed $samples.repeatRevivedLow
Expect-Pose 'dizzy'
Expect-Line 'quotaLow' 0
Write-Output 'quota scenarios passed'
Stop-DialogueWorker
