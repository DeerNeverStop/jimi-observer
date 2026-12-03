function Initialize-EditorHost {
    $script:anchor = [CodexObserver.VSCodeWindow]::new($EditorPath)
    $script:editor = @{
        Role=''; Focused=$false; Generation=-1; Marker=''; Token=''; Candidate=[IntPtr]::Zero
        Deadline=[datetime]::MinValue; NextProbe=[datetime]::MinValue; WasBound=$false
        ShiftWasDown=$false; YieldHeld=$false; YieldUntil=[datetime]::MinValue
        Menu=$view.FindName('EditorMenu'); MenuGeneration=-1; MenuButtons=0
        ModelText=$view.FindName('MenuModel'); QuotaText=$view.FindName('MenuQuota')
        QuotaPrompt=$view.FindName('MenuQuotaPrompt'); QuotaLink=$view.FindName('QuotaDetails')
        QuotaCaption=$view.FindName('MenuQuotaCaption'); QuotaActionText=$view.FindName('QuotaActionText')
        Images=@{}; CheckEvents=[Collections.Generic.List[string]]::new(); SentVisible=$null; SentGeneration=-1
    }
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    # The overlay never receives keyboard focus. Sample physical Shift only while
    # a real hit target is hovered, with the regular host tick following a held key.
    $editor.HoverTimer=[Windows.Threading.DispatcherTimer]::new()
    $editor.HoverTimer.Interval=[timespan]::FromMilliseconds(20)
    $editor.HoverTimer.add_Tick({
        if (!$view.IsVisible -or !($portrait.IsMouseOver -or $bubbleHit.IsMouseOver -or $tab.IsMouseOver)) {
            $editor.HoverTimer.Stop()
            return
        }
        $down=[CodexObserver.DesktopWindow]::IsShiftDown
        if ($down -eq $editor.ShiftWasDown) { return }
        $begin=$down -and $editor.Focused -and $anchor.IsForeground -and
               ![CodexObserver.DesktopWindow]::HasOtherModifierOrMouseButton
        [void](Update-EditorShiftYield $down $begin ([datetime]::UtcNow))
    })
    foreach ($target in $portrait,$bubbleHit,$tab) {
        $target.add_MouseEnter({
            if (!$editor.HoverTimer.IsEnabled) {
                $editor.ShiftWasDown=[CodexObserver.DesktopWindow]::IsShiftDown
                $editor.HoverTimer.Start()
            }
        })
        $target.add_MouseLeave({ $editor.HoverTimer.Stop() })
    }
    $view.FindName('AskSelection').add_Click({ Invoke-EditorMenuChoice 'askSelection' })
    $view.FindName('PickModel').add_Click({ Invoke-EditorMenuChoice 'pickModel' })
    $view.FindName('HideCompanion').add_Click({ Invoke-EditorMenuChoice 'hide' })
    $editor.QuotaLink.add_Click({ Invoke-EditorMenuChoice 'quotaDetails' })
    foreach ($target in $editor.QuotaCaption,$editor.QuotaPrompt) {
        $target.add_MouseLeftButtonUp({
            param($sender,$event)
            if ($editor.QuotaLink.IsEnabled) {
                Invoke-EditorMenuChoice 'quotaDetails'
                $event.Handled=$true
            }
        })
    }
    Set-EditorMenuDetails $null $null $false
    $view.add_PreviewMouseDown({
        param($sender,$event)
        if ($editor.Menu.Visibility -eq 'Visible' -and
            ![Windows.Rect]::new($editor.Menu.RenderSize).Contains($event.GetPosition($editor.Menu))) {
            Close-EditorMenu
        }
    })
    $editor.MenuTimer=[Windows.Threading.DispatcherTimer]::new()
    $editor.MenuTimer.Interval=[timespan]::FromMilliseconds(15)
    $editor.MenuTimer.add_Tick({
        $buttons=[CodexObserver.DesktopWindow]::MenuMouseButtons
        $newPress=$buttons -band (-bnot $editor.MenuButtons)
        $editor.MenuButtons=$buttons
        $outside=$false
        if ($newPress -and $view.IsVisible) {
            $cursor=[Windows.Forms.Cursor]::Position
            $point=$editor.Menu.PointFromScreen([Windows.Point]::new($cursor.X,$cursor.Y))
            $outside=![Windows.Rect]::new($editor.Menu.RenderSize).Contains($point)
        }
        Update-EditorMenuDismissal ($editor.Focused -and $anchor.IsForeground) ([CodexObserver.DesktopWindow]::MenuEscapePressed) $outside
    })
}

function Set-EditorMenuDetails($model,$quota,$quotaAction) {
    $active=$quotaAction -is [bool] -and $quotaAction
    if ($model -isnot [string] -or [string]::IsNullOrWhiteSpace($model)) { $model='由 VS Code 决定' }
    if ($quota -isnot [string] -or [string]::IsNullOrWhiteSpace($quota)) {
        $quota=if ($active) { '点击授权查看额度' } else { '暂无可用额度数据' }
    }
    $editor.ModelText.Text=$editor.ModelText.ToolTip=$model.Trim()
    $editor.QuotaText.Text=$editor.QuotaText.ToolTip=$quota.Trim()
    $editor.QuotaLink.IsEnabled=$active
    if ($active) {
        $editor.QuotaActionText.Text=$editor.QuotaPrompt.ToolTip=$editor.QuotaText.Text
        [Windows.Automation.AutomationProperties]::SetName($editor.QuotaLink,$editor.QuotaText.Text)
        $editor.QuotaCaption.Cursor=[Windows.Input.Cursors]::Hand
        $editor.QuotaText.Visibility='Collapsed'; $editor.QuotaPrompt.Visibility='Visible'
    } else {
        $editor.QuotaCaption.Cursor=$null
        $editor.QuotaPrompt.Visibility='Collapsed'; $editor.QuotaText.Visibility='Visible'
    }
}

function Update-EditorMenuDismissal([bool]$foreground,[bool]$escape,[bool]$outsideClick) {
    if (!$foreground -or $escape -or $outsideClick) { Close-EditorMenu }
}

function Close-EditorMenu {
    if ($editor.Menu.Visibility -ne 'Visible') { return }
    $editor.MenuTimer.Stop()
    $editor.Menu.Visibility='Collapsed'
    $editor.MenuGeneration=-1
}

function Open-EditorMenu([Windows.Point]$point) {
    if (!$Check -and (!$editor.Focused -or !$anchor.IsForeground)) { return }
    $menu=$editor.Menu
    $wasOpen=$menu.Visibility -eq 'Visible'
    $menu.Width=[math]::Min(244,$view.Width)
    # Keep the menu inside the current HWND even at the smallest bubble scale.
    $x=if ($point.X -ge $menu.Width+4) { $point.X-$menu.Width-4 } else { $point.X+4 }
    $y=if ($point.Y+$menu.Height -le $view.Height) { $point.Y } else { $point.Y-$menu.Height }
    [Windows.Controls.Canvas]::SetLeft($menu,[math]::Max(0,[math]::Min($x,$view.Width-$menu.Width)))
    [Windows.Controls.Canvas]::SetTop($menu,[math]::Max(0,[math]::Min($y,$view.Height-$menu.Height)))
    $editor.MenuGeneration=$editor.Generation
    $editor.MenuButtons=[CodexObserver.DesktopWindow]::MenuMouseButtons
    [void][CodexObserver.DesktopWindow]::MenuEscapePressed
    $menu.Visibility='Visible'
    $editor.MenuTimer.Start()
    if (!$wasOpen) { Send-EditorEvent @{type='menuOpened';generation=$editor.MenuGeneration} }
}

function Invoke-EditorMenuChoice([string]$action) {
    if ($editor.Menu.Visibility -ne 'Visible') { return }
    if ($action -ceq 'quotaDetails' -and !$editor.QuotaLink.IsEnabled) { return }
    $generation=$editor.MenuGeneration
    Close-EditorMenu
    if ($generation -ne $editor.Generation -or (!$Check -and (!$editor.Focused -or !$anchor.IsForeground))) { return }
    Send-EditorEvent @{type=$action;generation=$generation}
}

function Update-EditorShiftYield([bool]$down,[bool]$canBegin,[datetime]$now) {
    if ($editor.YieldHeld -and !$down) {
        $editor.YieldHeld=$false
        $editor.YieldUntil=$now.AddSeconds(4)
    } elseif ($down -and !$editor.ShiftWasDown -and $canBegin) {
        $editor.YieldHeld=$true
    }
    $editor.ShiftWasDown=$down
    return $editor.YieldHeld -or $now -lt $editor.YieldUntil
}

function Send-EditorEvent([hashtable]$message) {
    if ($Check) { $editor.CheckEvents.Add($message.type); return }
    [Console]::Out.WriteLine(($message | ConvertTo-Json -Compress))
    [Console]::Out.Flush()
}

function Send-EditorVisibility([bool]$visible) {
    if ($editor.Generation -lt 0 -or ($editor.SentGeneration -eq $editor.Generation -and $editor.SentVisible -eq $visible)) { return }
    $editor.SentVisible=$visible; $editor.SentGeneration=$editor.Generation
    Send-EditorEvent @{type='visibility';visible=$visible;generation=$editor.Generation}
}

function Set-EditorRole([string]$role) {
    if ($role -notin 'codex','claude','gemini') { $role='' }
    if ($role -ceq $editor.Role) { return }
    Close-EditorMenu
    if ($editor.Role) { Reset-Interaction; Stop-DialogueWorker }
    $editor.Role=''
    if (!$role) { return }
    $dir=Join-Path $ExtensionRoot ('characters/' + $role)
    if (!$editor.Images.ContainsKey($role)) {
        $poses=switch ($role) {
            'codex' { 'idle','shy','playful' }
            'claude' { 'idle','shy','tsundere' }
            'gemini' { 'idle','xd','grin' }
        }
        $images=@{}
        $names='idle','shy','playful'
        for ($i=0;$i -lt $poses.Count;$i++) {
            $images[$names[$i]]=Read-PortraitImage (Join-Path $dir ('frames/'+$poses[$i]+'.png'))
        }
        $editor.Images[$role]=$images
    }
    $frames.Clear()
    foreach ($item in $editor.Images[$role].GetEnumerator()) { $frames[$item.Key]=$item.Value }
    $dialogueWorker.Directory=$dir
    $ui.Pose='idle'; $ui.State='idle'; $ui.Voice='poke'
    # In the editor, the portrait stays quiet until the user interacts.
    $ui.Opened=$true
    $sprite.Source=$frames.idle
    $editor.Role=$role
}

function Receive-EditorMessage($message) {
    $generation=$message.generation
    if ($generation -isnot [int] -and $generation -isnot [long]) { return }
    if ($message.type -ceq 'state') {
        if ($generation -lt $editor.Generation -or $message.focused -isnot [bool]) { return }
        $marker=[string]$message.anchorId
        if ($marker -and $marker -cnotmatch '^jimi-observer\.jimi-companion\.jimi-anchor-[0-9a-f]{16,64}$') { return }
        if ($generation -ne $editor.Generation -or !$message.focused) {
            Close-EditorMenu
            $editor.Token=''; $editor.Candidate=[IntPtr]::Zero
            $editor.NextProbe=[datetime]::MinValue
        }
        $editor.Generation=$generation; $editor.Focused=$message.focused
        $editor.Marker=$marker
        Set-EditorRole ([string]$message.role)
        Set-EditorMenuDetails $message.model $message.quota $message.quotaAction
    } elseif ($message.type -ceq 'confirm' -and $generation -eq $editor.Generation -and
              $editor.Focused -and $editor.Token -and $message.token -ceq $editor.Token -and
              [datetime]::UtcNow -lt $editor.Deadline) {
        $editor.Token=''
        if ($anchor.Bind($editor.Candidate)) {
            $editor.WasBound=$true
            Send-EditorEvent @{type='bound';generation=$editor.Generation}
        }
        $editor.Candidate=[IntPtr]::Zero
    }
}

function Update-EditorBinding {
    if ($anchor.Bound -ne [IntPtr]::Zero) { return }
    if ($editor.WasBound) {
        $editor.WasBound=$false; $editor.Token=''
        Send-EditorEvent @{type='anchor';generation=$editor.Generation}
    }
    if (!$editor.Focused -or !$editor.Marker -or !$editor.Role) { return }
    $now=[datetime]::UtcNow
    if ($editor.Token -and $now -lt $editor.Deadline) { return }
    $candidate=$anchor.TakeCandidate($editor.Generation)
    if ($candidate -ne [IntPtr]::Zero) {
        $editor.Candidate=$candidate; $editor.Token=[guid]::NewGuid().ToString('N')
        $editor.Deadline=$now.AddSeconds(2)
        Send-EditorEvent @{type='challenge';generation=$editor.Generation;token=$editor.Token}
    } elseif ($now -ge $editor.NextProbe) {
        $editor.NextProbe=$now.AddMilliseconds(700)
        $anchor.Probe($editor.Marker,$editor.Generation)
    }
}

function Test-EditorHost {
    function Click-CheckButton($element,[string]$button,[bool]$up) {
        $press=[Windows.Input.MouseButtonEventArgs]::new([Windows.Input.Mouse]::PrimaryDevice,0,$button)
        $press.RoutedEvent=[Windows.UIElement]::MouseDownEvent
        $element.RaiseEvent($press)
        if ($up) {
            $release=[Windows.Input.MouseButtonEventArgs]::new([Windows.Input.Mouse]::PrimaryDevice,0,$button)
            $release.RoutedEvent=[Windows.UIElement]::MouseUpEvent
            $element.RaiseEvent($release)
        }
    }
    if ($CheckCaptureDirectory) { [void][IO.Directory]::CreateDirectory($CheckCaptureDirectory) }
    foreach ($target in $portrait,$bubbleHit,$tab) {
        if ($target.ToolTip -notmatch 'Shift') { throw 'Missing Shift affordance on a hit target' }
    }
    $now=[datetime]::UtcNow
    if (Update-EditorShiftYield $true $false $now) { throw 'Shift outside a hit target or combined with another input must do nothing' }
    if (Update-EditorShiftYield $true $true $now) { throw 'Entering a hit target with Shift already held must do nothing' }
    [void](Update-EditorShiftYield $false $false $now)
    if (!(Update-EditorShiftYield $true $true $now)) { throw 'Shift on a hit target must yield' }
    $release=$now.AddSeconds(12)
    if (!(Update-EditorShiftYield $true $false $release)) { throw 'Keep yielding while Shift stays down' }
    if (!(Update-EditorShiftYield $false $false $release)) { throw 'Releasing Shift must start the grace period' }
    if (!(Update-EditorShiftYield $false $false $release.AddMilliseconds(3999))) { throw 'Restore too early' }
    if (Update-EditorShiftYield $false $false $release.AddSeconds(4)) { throw 'Restore after four seconds' }
    foreach ($role in 'codex','claude','gemini') {
        $generation=$editor.Generation+1
        Receive-EditorMessage @{type='state';generation=$generation;focused=$true;role=$role}
        if ($editor.ModelText.Text -cne '由 VS Code 决定' -or $editor.QuotaText.Text -cne '暂无可用额度数据') { throw "Missing menu defaults: $role" }
        if ($sprite.Source -ne $frames.idle -or $sprite.Width -ne 116) { throw "Idle portrait failed: $role" }
        $ui.LastVisible=$true
        Click-CheckButton $portrait 'Left' $true
        $first=(Invoke-Dialogue pool poke)[0][0]
        if ($speechText.Text -cne $first -or $ui.Pose -ne 'idle') { throw "Click failed: $role" }
        # Exercise the actual handler while keeping the snapshot deterministic.
        if ($CheckCaptureDirectory) {
            $motion.Reset()
            [CodexObserver.SpriteMotion]::Bubble($bubble,$speechText,$false,$false)
            $root=$view.Content
            $size=[Windows.Size]::new($view.Width,$view.Height)
            $root.Measure($size); $root.Arrange([Windows.Rect]::new($size)); $root.UpdateLayout()
            $bitmap=[Windows.Media.Imaging.RenderTargetBitmap]::new([int]$size.Width,[int]$size.Height,96,96,[Windows.Media.PixelFormats]::Pbgra32)
            $bitmap.Render($root)
            $encoder=[Windows.Media.Imaging.PngBitmapEncoder]::new()
            $encoder.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($bitmap))
            $out=[IO.File]::Create((Join-Path $CheckCaptureDirectory ($role+'.png')))
            try { $encoder.Save($out) } finally { $out.Dispose() }
        }
        [void](Invoke-Dialogue resetTaps)
        foreach ($i in 1..3) { Click-CheckButton $portrait 'Left' $true }
        if ($ui.Topic -cne 'playful') { throw "Triple tap failed: $role" }
        Click-CheckButton $portrait 'Right' $false
        Open-EditorMenu ([Windows.Point]::new(40,40))
        $model="$role-"+('long-name-'*8)
        $quota="5 小时剩余 70% · 15:00 重置`n每周剩余 40% · 星期五重置"
        Receive-EditorMessage @{type='state';generation=$generation;focused=$true;role=$role;model=$model;quota=$quota}
        Receive-EditorMessage @{type='state';generation=$generation-1;focused=$true;role=$role;model='old';quota='old'}
        if ($editor.Menu.Visibility -ne 'Visible' -or $editor.CheckEvents.Count -ne 1 -or
            $editor.CheckEvents[0] -cne 'menuOpened') { throw "Menu metadata refresh must preserve the menu and emit only once per opening: $role" }
        if ($editor.ModelText.Text -cne $model -or $editor.ModelText.ToolTip -cne $model -or
            $editor.QuotaText.Text -cne $quota -or $editor.QuotaText.ToolTip -cne $quota -or
            $editor.QuotaText.TextTrimming -ne 'CharacterEllipsis' -or $editor.ModelText.TextTrimming -ne 'CharacterEllipsis') { throw "Menu data failed: $role" }
        $rows=@($editor.Menu.Child.Children | Where-Object { $_ -is [Windows.Controls.Button] } | ForEach-Object { $_.Content })
        if (($rows -join ',') -cne '帮我看看,切换模型,隐藏') { throw "Wrong action order: $role" }
        foreach ($choice in @(@('AskSelection','帮我看看','askSelection'),@('PickModel','切换模型','pickModel'),@('HideCompanion','隐藏','hide'))) {
            $button=$view.FindName($choice[0])
            if ($button.Content -cne $choice[1] -or $button.Focusable -or $button.IsTabStop) { throw "Menu label or focus: $role" }
            $click=[Windows.RoutedEventArgs]::new([Windows.Controls.Primitives.ButtonBase]::ClickEvent)
            if ($editor.Menu.Visibility -ne 'Visible') { Click-CheckButton $portrait 'Right' $false }
            if ($editor.CheckEvents.Count -ne 1 -or $editor.CheckEvents[0] -cne 'menuOpened') { throw "Every fresh opening must request metadata: $role" }
            $editor.CheckEvents.Clear()
            $button.RaiseEvent($click)
            if ($editor.Menu.Visibility -eq 'Visible' -or $editor.CheckEvents.Count -ne 1 -or $editor.CheckEvents[0] -cne $choice[2]) { throw "Menu action failed: $role" }
            $button.RaiseEvent($click)
            if ($editor.CheckEvents.Count -ne 1) { throw 'A closed menu must not perform an action' }
            $editor.CheckEvents.Clear()
        }
        Open-EditorMenu ([Windows.Point]::new(40,40))
        $editor.CheckEvents.Clear()
        $authClick=[Windows.RoutedEventArgs]::new([Windows.Documents.Hyperlink]::ClickEvent)
        $request=@{type='state';generation=$generation;focused=$true;role=$role;model=$model;quota='点击授权查看 Copilot 额度';quotaAction=$true}
        Receive-EditorMessage $request
        if (!$editor.QuotaLink.IsEnabled -or $editor.QuotaLink.Focusable -or $editor.QuotaPrompt.Visibility -ne 'Visible' -or
            $editor.QuotaText.Visibility -ne 'Collapsed' -or $editor.QuotaActionText.Text -cne $request.quota -or
            $editor.QuotaPrompt.ToolTip -cne $request.quota -or $editor.QuotaLink.Cursor -ne [Windows.Input.Cursors]::Hand) { throw "Quota authorization link failed: $role" }
        $editor.QuotaLink.RaiseEvent($authClick)
        if ($editor.Menu.Visibility -ne 'Collapsed' -or $editor.CheckEvents.Count -ne 1 -or
            $editor.CheckEvents[0] -cne 'quotaDetails') { throw "Quota authorization action failed: $role" }
        Open-EditorMenu ([Windows.Point]::new(40,40))
        $editor.CheckEvents.Clear()
        foreach ($inactive in $false,'true',$null) {
            $request.quotaAction=$inactive
            Receive-EditorMessage $request
            $editor.QuotaLink.RaiseEvent($authClick)
            if ($editor.QuotaLink.IsEnabled -or $editor.QuotaText.Visibility -ne 'Visible' -or
                $editor.QuotaPrompt.Visibility -ne 'Collapsed' -or $editor.Menu.Visibility -ne 'Visible' -or
                $editor.CheckEvents.Count) { throw "An ordinary quota must remain read-only: $role" }
        }
        Close-EditorMenu
        Click-CheckButton $portrait 'Middle' $false
        if ($tab.Visibility -ne 'Visible' -or $portrait.Visibility -ne 'Collapsed') { throw "Collapse failed: $role" }
        $expand=[Windows.Input.MouseButtonEventArgs]::new([Windows.Input.Mouse]::PrimaryDevice,0,'Left')
        $expand.RoutedEvent=[Windows.UIElement]::MouseLeftButtonDownEvent
        $tab.RaiseEvent($expand)
        if ($portrait.Visibility -ne 'Visible') { throw "Expand failed: $role" }
    }
    # The minimum supported bubble scale (0.65) gives the overlay 177 x 233 DIPs.
    $view.Width=177; $view.Height=233
    foreach ($reason in 'escape','outside','blur') {
        Open-EditorMenu ([Windows.Point]::new($view.Width-1,$view.Height-1))
        $mx=[Windows.Controls.Canvas]::GetLeft($editor.Menu)
        $my=[Windows.Controls.Canvas]::GetTop($editor.Menu)
        if ($mx -lt 0 -or $my -lt 0 -or $mx+$editor.Menu.Width -gt $view.Width -or $my+$editor.Menu.Height -gt $view.Height) { throw 'Menu placement extends beyond the overlay' }
        $root=$view.Content
        $size=[Windows.Size]::new($view.Width,$view.Height)
        $root.Measure($size); $root.Arrange([Windows.Rect]::new($size)); $root.UpdateLayout()
        foreach ($name in 'AskSelection','PickModel','HideCompanion') {
            $button=$view.FindName($name)
            $point=$button.TranslatePoint([Windows.Point]::new(15,15),$root)
            $hit=[Windows.Media.VisualTreeHelper]::HitTest($root,$point).VisualHit
            if (!$hit -or ($hit -ne $button -and !$button.IsAncestorOf($hit))) { throw "Menu row hit test failed: $name" }
        }
        Update-EditorMenuDismissal ($reason -ne 'blur') ($reason -eq 'escape') ($reason -eq 'outside')
        if ($editor.Menu.Visibility -ne 'Collapsed' -or $editor.MenuTimer.IsEnabled) { throw "Dismissal failed: $reason" }
    }
    Open-EditorMenu ([Windows.Point]::new(0,0))
    $editor.CheckEvents.Clear()
    $editor.Generation++
    Invoke-EditorMenuChoice 'askSelection'
    if ($editor.CheckEvents.Count) { throw 'A stale menu must never send its action' }
    Set-EditorRole ''
    if ($editor.Role -or $anchor.Bound -ne [IntPtr]::Zero) { throw 'Unbound editor must stay hidden' }
    [pscustomobject]@{ok=$true; roles=3; portraitDip=[int]$sprite.Width; visible=$view.IsVisible; shiftYieldSeconds=4; menuActions=3} | ConvertTo-Json -Compress
}
