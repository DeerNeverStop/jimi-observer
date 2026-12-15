#requires -Version 5.1
param([string]$OutputDirectory)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '../widget/observer.ps1') -Check | Out-Null
$fx.Motion='full'
Reset-Interaction
$ui.LastVisible = $true
$ui.Opened = $true
Set-ObservedStatus @{state='idle'; sessionId='motion-fixture'}
Update-AutomaticSpeech
$canvas = [Windows.Controls.Canvas]::new()
$canvas.Width = $canvas.Height = 160
$sourceOptions = [Windows.Interop.HwndSourceParameters]::new('Codex motion fixture')
$sourceOptions.PositionX = $sourceOptions.PositionY = -16000
$sourceOptions.Width = $sourceOptions.Height = 160
$sourceOptions.WindowStyle = -1879048192 # WS_POPUP | WS_VISIBLE
$sourceOptions.ExtendedWindowStyle = 0x08000080 # WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW
$source = [Windows.Interop.HwndSource]::new($sourceOptions)
$source.RootVisual = $canvas
$portrait.Children.Remove($sprite)
[void]$canvas.Children.Add($sprite)
[Windows.Controls.Canvas]::SetLeft($sprite, 22)
[Windows.Controls.Canvas]::SetTop($sprite, 22)
$canvas.Measure([Windows.Size]::new(160,160))
$canvas.Arrange([Windows.Rect]::new(0,0,160,160))
$canvas.UpdateLayout()
if ($OutputDirectory) { [void][IO.Directory]::CreateDirectory($OutputDirectory) }

function Pump([int]$ms) {
    $frame = [Windows.Threading.DispatcherFrame]::new()
    $wake = [Windows.Threading.DispatcherTimer]::new()
    $wake.Interval = [timespan]::FromMilliseconds($ms)
    $wake.add_Tick({ $wake.Stop(); $frame.Continue = $false })
    $wake.Start()
    [Windows.Threading.Dispatcher]::PushFrame($frame)
}
function Mouse([string]$eventName, [string]$button = 'Left') {
    $event = [Windows.Input.MouseButtonEventArgs]::new([Windows.Input.Mouse]::PrimaryDevice, 0, $button)
    $event.RoutedEvent = [Windows.UIElement]::${eventName}
    $portrait.RaiseEvent($event)
}
function Capture([string]$label) {
    $matrix = $sprite.RenderTransform.Value
    # Rendering a Fixed-DIP canvas at both monitor scales also verifies the native image source.
    foreach ($dpi in 96,144) {
        $px = [int](160 * $dpi / 96)
        $bitmap = [Windows.Media.Imaging.RenderTargetBitmap]::new($px,$px,$dpi,$dpi,[Windows.Media.PixelFormats]::Pbgra32)
        $bitmap.Render($canvas)
        if ($bitmap.PixelWidth -ne $px) { throw 'Wrong scaled render size' }
        if ($OutputDirectory -and $dpi -eq 96) {
            $png = [Windows.Media.Imaging.PngBitmapEncoder]::new()
            $png.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($bitmap))
            $file = [IO.File]::Create((Join-Path $OutputDirectory "$label.png"))
            try { $png.Save($file) } finally { $file.Dispose() }
        }
    }
    return $matrix
}

try {
    $idle = Capture 'idle'
    Mouse MouseDownEvent
    Pump 100
    # Keep the two off-screen DPI renders out of the input duration. The feedback
    # suite separately holds a real press for 760 ms and checks cancellation.
    $ui.PressClock.Stop()
    $pressed = Capture 'pressed'
    $ui.PressClock.Start()
    if ([math]::Abs($pressed.M11 - 1.06) -gt .001 -or [math]::Abs($pressed.M22 - .87) -gt .001) {
        throw "Missing held press: $pressed"
    }
    Mouse MouseUpEvent
    if ($particles.Children.Count -ne 3) { throw "Normal release expected 3 particles, got $($particles.Children.Count) after $($ui.PressClock.ElapsedMilliseconds) ms" }
    # A dispatcher tick can arrive either side of the 171 ms keyframe. Sample
    # the actual rebound instead of depending on a single timer callback.
    $release = [Diagnostics.Stopwatch]::StartNew()
    do {
        Pump 16
        $over = $sprite.RenderTransform.Value
        if ($over.M22 -gt 1.015 -and $over.M11 -lt 1 -and [math]::Abs($over.M12) -ge .01) {
            $over = Capture 'overshoot'
            break
        }
    } while ($release.ElapsedMilliseconds -lt 380)
    if ($over.M22 -le 1.015 -or $over.M11 -ge 1 -or [math]::Abs($over.M12) -lt .01) {
        throw "Missing release overshoot or tilt: $over"
    }
    Pump ([math]::Max(1,440-[int]$release.ElapsedMilliseconds))
    if (-not $sprite.RenderTransform.Value.IsIdentity) { throw 'Motion did not settle by 440 ms' }
    Pump 850
    Update-AutomaticSpeech
    $settled = Capture 'settled'
    if (-not $settled.IsIdentity -or $sprite.Source -ne $frames.idle) { throw 'Sprite did not return to its base pose' }
    Reset-Interaction
    Mouse MouseDownEvent
    Pump 35
    Cancel-Press
    Mouse MouseUpEvent
    if ($ui.Pressed -or $ui.Topic -or -not $sprite.RenderTransform.Value.IsIdentity) { throw 'A cancelled press spoke or kept its transform' }
    foreach ($i in 1..3) { Mouse MouseDownEvent; Pump 24; Mouse MouseUpEvent; Pump 30 }
    if ($particles.Children.Count -ne 12) { throw 'A 3-tap burst must emit 3+3+6 particles' }
    Pump 170
    if ($ui.Topic -ne 'playful' -or $sprite.RenderTransform.Children[2].ScaleY -le 1.008) { throw 'Triple-click did not strengthen the motion' }
    Mouse MouseDownEvent
    Pump 30
    Mouse MouseDownEvent Middle
    if ($ui.Pressed -or -not $sprite.RenderTransform.Value.IsIdentity -or $tab.Visibility -ne 'Visible') { throw 'Folding preserved a partial animation' }
    if ($particles.Children.Count) { throw 'Folding preserved particles' }
    $tab.Visibility='Collapsed'; $portrait.Visibility='Visible'
    $fx.Motion='system'
    if (![Windows.SystemParameters]::ClientAreaAnimation) {
        Mouse MouseDownEvent; Pump 80
        if (!$sprite.RenderTransform.Value.IsIdentity) { throw 'Reduced mode moved the sprite' }
        Mouse MouseUpEvent
        if (!$speechText.Text -or $particles.Children.Count -or !$sprite.RenderTransform.Value.IsIdentity) { throw 'Reduced mode lost dialogue or added geometry' }
    }
    $canvas.Children.Remove($sprite)
    $portrait.Children.Insert(0,$sprite)
    $rootVisual=$view.Content
    $view.Content=$null
    $source.RootVisual=$rootVisual
    $oneLine=(Invoke-Dialogue pool quotaEmpty)[0][0]
    $twoLines=(Invoke-Dialogue pool working)[1][1]
    $samples=@($oneLine,$twoLines,($oneLine+[char]10+$twoLines))
    foreach ($direction in 'normal','left','top','flipped') {
        $flipX=$direction -in 'left','flipped'
        $flipY=$direction -in 'top','flipped'
        Set-BubbleDirection $flipX $flipY
        foreach ($lineCount in 1..3) {
            Show-Speech $samples[$lineCount-1] 'shy'
            $rootVisual.Measure([Windows.Size]::new(254,286))
            $rootVisual.Arrange([Windows.Rect]::new(0,0,254,286))
            $rootVisual.UpdateLayout()
            Pump 250
            $center=$speechText.TranslatePoint([Windows.Point]::new($speechText.ActualWidth/2,$speechText.ActualHeight/2),$bubble)
            $expectedY=if ($flipY) {95} else {57}
            if ($bubble.ActualWidth -ne 222 -or $bubble.ActualHeight -ne 152 -or
                [math]::Abs($speechText.ActualHeight-$lineCount*17.55) -gt 1.5 -or
                $speechText.TextAlignment -ne 'Center' -or [math]::Abs($center.X-111) -gt .5 -or
                [math]::Abs($center.Y-$expectedY) -gt .5) { throw "Wrong $direction/$lineCount text layout: $center, $($speechText.RenderSize)" }
            if ($OutputDirectory -and $lineCount -eq 2 -and $direction -in 'normal','flipped') {
                $bitmap=[Windows.Media.Imaging.RenderTargetBitmap]::new(254,286,96,96,[Windows.Media.PixelFormats]::Pbgra32)
                $bitmap.Render($rootVisual)
                $png=[Windows.Media.Imaging.PngBitmapEncoder]::new()
                $png.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($bitmap))
                $name=if ($flipY) {'codex-bubble-flipped.png'} else {'codex-bubble.png'}
                $file=[IO.File]::Create((Join-Path $OutputDirectory $name))
                try { $png.Save($file) } finally { $file.Dispose() }
            }
        }
        $p=[CodexObserver.DesktopWindow+Point]::new()
        $p.X=$(if ($flipX) {44} else {800})
        $p.Y=$(if ($flipY) {44} else {800})
        $a=[CodexObserver.DesktopWindow]::Fit($p,1.5,254,286,0,0,1200,900)
        if ($a.FlipX -ne $flipX -or $a.FlipY -ne $flipY -or $a.X -lt 0 -or $a.Y -lt 0 -or
            $a.X+$a.Width -gt 1200 -or $a.Y+$a.Height -gt 900) { throw "Wrong placement for $direction" }
    }
    [pscustomobject]@{idle=$idle.ToString();pressed=$pressed.ToString();overshoot=$over.ToString();settled=$settled.ToString();centeredLayouts=12} | ConvertTo-Json -Compress
} finally { $source.Dispose(); Stop-DialogueWorker }
