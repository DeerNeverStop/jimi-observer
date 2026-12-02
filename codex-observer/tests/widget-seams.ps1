#requires -Version 5.1
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '../widget/observer.ps1') -Check | Out-Null
$sourceOptions = [Windows.Interop.HwndSourceParameters]::new('Codex clipped-edge fixture')
$sourceOptions.PositionX = $sourceOptions.PositionY = -16000
$sourceOptions.WindowStyle = -1879048192
$sourceOptions.ExtendedWindowStyle = 0x08000080
$source = [Windows.Interop.HwndSource]::new($sourceOptions)
$root = $view.Content
$view.Content = $null
$source.RootVisual = $root
$size = [Windows.Size]::new($view.Width,$view.Height)
$root.Measure($size)
$root.Arrange([Windows.Rect]::new($size))
$root.UpdateLayout()
$stats = @{frames=0; bitmaps=0; samples=0}

function Sample-Edges([string]$phase,[bool]$render) {
    $m = $sprite.RenderTransform.Value
    $w = $sprite.Width
    $h = $sprite.Height
    foreach ($t in 0,.25,.55,.65,.75,.9,1) {
        $right = $m.Transform([Windows.Point]::new($w,$t*$h))
        $bottom = $m.Transform([Windows.Point]::new($t*$w,$h))
        if (($ui.FlipX -and $right.X -gt .001) -or (!$ui.FlipX -and $right.X -lt $w-.001) -or $bottom.Y -lt $h-.001) {
            throw "$phase exposed a source cut line: right $right, bottom $bottom, at $t"
        }
    }
    $stats.frames++
    if (!$render) {return}
    # Render the actual WPF view (including portrait clip, mirroring and effect).
    # Probe opaque hair/clothing at the dock seam, not the outer bounding box.
    $at = $portrait.TranslatePoint([Windows.Point]::new(0,0),$root)
    foreach ($dpi in 96,144,192) {
        $scale = $dpi/96
        $bmp = [Windows.Media.Imaging.RenderTargetBitmap]::new([int]($size.Width*$scale),[int]($size.Height*$scale),$dpi,$dpi,[Windows.Media.PixelFormats]::Pbgra32)
        $bmp.Render($root)
        $x0 = [int]($at.X*$scale)
        $y0 = [int]($at.Y*$scale)
        $edge = [int]($w*$scale)
        $side = if ($ui.FlipX) {$x0} else {$x0+$edge-1}
        foreach ($f in .58,.625,.67) {
            $pixel = [byte[]]::new(4)
            $bmp.CopyPixels([Windows.Int32Rect]::new($side,$y0+[int]($edge*$f),1,1),$pixel,4,0)
            if ($pixel[3] -lt 90) {throw "$phase side lost coverage at $f, DPI $dpi, alpha $($pixel[3])"}
            $bmp.CopyPixels([Windows.Int32Rect]::new($x0+[int]($edge*$f),$y0+$edge-1,1,1),$pixel,4,0)
            if ($pixel[3] -lt 90) {throw "$phase bottom lost coverage at $f, DPI $dpi, alpha $($pixel[3])"}
            $stats.samples += 2
        }
        $stats.bitmaps++
    }
}

function Track([string]$label,[int]$ms) {
    $frame=[Windows.Threading.DispatcherFrame]::new()
    $watch=[Diagnostics.Stopwatch]::StartNew()
    $timer=[Windows.Threading.DispatcherTimer]::new()
    $timer.Interval=[TimeSpan]::FromMilliseconds(15)
    $run=@{nextPixels=0;error=$null}
    $timer.Add_Tick({
        try {
            $pixels=$watch.ElapsedMilliseconds -ge $run.nextPixels
            Sample-Edges $label $pixels
            if ($pixels) {$run.nextPixels=$watch.ElapsedMilliseconds+160}
        } catch { $run.error=$_ }
        if ($run.error -or $watch.ElapsedMilliseconds -ge $ms) {$timer.Stop(); $frame.Continue=$false}
    })
    $timer.Start()
    [Windows.Threading.Dispatcher]::PushFrame($frame)
    if ($run.error) {throw $run.error}
}
try {
    foreach ($direction in 'normal','left','top','flipped') {
        $motion.Reset()
        Set-BubbleDirection ($direction -in 'left','flipped') ($direction -in 'top','flipped')
        $root.UpdateLayout()
        $clip=$portrait.Clip.Bounds
        if ($clip.Bottom -ne $sprite.Height -or ($ui.FlipX -and $clip.Left -ne 0) -or
            (!$ui.FlipX -and $clip.Right -ne $sprite.Width)) {throw "$direction clip is not docked"}
        foreach ($pose in $frames.Keys) {
            $sprite.Source=$frames[$pose]
            Sample-Edges "$direction/$pose" $true
        }
        $sprite.Source=$frames.idle
        $motion.Ambient('idle')
        Track "$direction/idle" 4450
        $motion.Ambient('working')
        Track "$direction/working" 700
        $motion.Press()
        Track "$direction/press" 110
        $motion.Release($false)
        Track "$direction/rebound" 410
        $motion.Press()
        Track "$direction/second-press" 40
        $motion.Release($true)
        Track "$direction/triple" 2200
    }
    if ($stats.frames -lt 300 -or $stats.samples -lt 900) {throw 'Insufficient animation samples'}
    $stats | ConvertTo-Json -Compress
} finally { $source.Dispose(); Stop-DialogueWorker }
