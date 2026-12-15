@preconcurrency import AppKit
import AVFAudio
import CoreGraphics
import Foundation

typealias Message = [String: Any]

func message(_ line: String) -> Message? {
    guard line.utf8.count < 1_048_576, let data = line.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data) as? Message,
          obj["type"] is String else { return nil }
    return obj
}

func emit(_ obj: Message) {
    guard var data = try? JSONSerialization.data(withJSONObject: obj) else { return }
    data.append(10)
    try? FileHandle.standardOutput.write(contentsOf: data)
}

func limit(_ value: CGFloat, _ low: CGFloat, _ high: CGFloat) -> CGFloat {
    min(max(value, low), max(low, high))
}

func number(_ obj: Message, _ key: String, _ fallback: CGFloat, _ low: CGFloat, _ high: CGFloat) -> CGFloat {
    guard let n = obj[key] as? NSNumber, n.doubleValue.isFinite else { return fallback }
    return limit(CGFloat(n.doubleValue), low, high)
}

struct Taps {
    var times = [TimeInterval]()
    mutating func next(_ now: TimeInterval) -> Bool {
        times.removeAll { $0 > now || now - $0 > 1.5 }
        times.append(now)
        if times.count < 3 { return false }
        times.removeAll()
        return true
    }
}

func appKitBounds(_ quartz: CGRect, primaryTop: CGFloat) -> CGRect {
    CGRect(x: quartz.minX, y: primaryTop - quartz.maxY, width: quartz.width, height: quartz.height)
}

func visiblePart(_ host: CGRect, screens: [CGRect]) -> CGRect? {
    let corner = CGPoint(x: host.maxX - 1, y: host.minY + 1)
    if let screen = screens.first(where: { $0.contains(corner) }) { return host.intersection(screen) }
    return screens.map { $0.intersection(host) }.filter { !$0.isNull && !$0.isEmpty }
        .max { $0.width * $0.height < $1.width * $1.height }
}

func avatarRect(host: CGRect, size: CGFloat, collapsed: Bool, fraction: CGPoint, rightInset: CGFloat = 0, bottomInset: CGFloat = 0) -> CGRect {
    let w = min(host.width, collapsed ? 48 : size)
    let h = min(host.height, collapsed ? 28 : size)
    let minX = host.minX
    let maxX = max(minX, host.maxX - w - max(0, rightInset))
    let maxY = max(host.minY, host.maxY - h)
    let minY = min(max(host.minY, host.minY + max(0, bottomInset)), maxY)
    let x = minX + (maxX - minX) * limit(fraction.x, 0, 1)
    let y = minY + (maxY - minY) * limit(fraction.y, 0, 1)
    return CGRect(x: limit(x.rounded(), minX, maxX),
                  y: limit(y.rounded(), minY, maxY), width: w, height: h)
}

struct BubbleLayout {
    let frame: CGRect
    let above: Bool
    let tailRight: Bool
    init(host: CGRect, pet: CGRect, scale: CGFloat) {
        let upperSpace = host.maxY - pet.maxY + pet.height * 0.2
        let lowerSpace = pet.minY - host.minY + pet.height * 0.2
        above = upperSpace >= 152 * scale || upperSpace >= lowerSpace
        let ratio = min(scale, host.width / 222, host.height / 152)
        let size = CGSize(width: 222 * ratio, height: 152 * ratio)
        tailRight = pet.midX > host.midX
        let tailX = CGFloat(tailRight ? 168 : 54) * ratio
        let y = above ? pet.maxY - pet.height * 0.2 : pet.minY + pet.height * 0.2 - size.height
        frame = CGRect(x: limit((pet.midX - tailX).rounded(), host.minX, host.maxX - size.width),
                       y: limit(y.rounded(), host.minY, host.maxY - size.height), width: size.width, height: size.height)
    }
}

// Keep the sprite's original right and bottom cut lines outside the viewport during a lean.
func spriteTransform(size: CGSize, angle: CGFloat, sx: CGFloat, sy: CGFloat) -> CGAffineTransform {
    let a = cos(angle) * sx, b = sin(angle) * sx, c = -sin(angle) * sy, d = cos(angle) * sy
    return CGAffineTransform(a: a, b: b, c: c, d: d,
        tx: max(0, size.width * (1 - a)) + max(0, -c * size.height),
        ty: -size.width * b + min(0, b * size.width))
}

func textStyle(font: NSFont, color: NSColor, alignment: NSTextAlignment = .center) -> [NSAttributedString.Key: Any] {
    let paragraph = NSMutableParagraphStyle()
    paragraph.alignment = alignment
    paragraph.lineBreakMode = .byWordWrapping
    return [.font: font, .foregroundColor: color, .paragraphStyle: paragraph]
}

let ink = NSColor(srgbRed: 0.16, green: 0.22, blue: 0.47, alpha: 1)
let gold = NSColor(srgbRed: 0.58, green: 0.34, blue: 0.08, alpha: 1)
let textOptions: NSString.DrawingOptions = [.usesLineFragmentOrigin, .usesFontLeading]

class InteractionView: NSView {
    var onDown: ((CGPoint) -> Void)?
    var onDrag: ((CGPoint) -> Void)?
    var onUp: ((CGPoint) -> Void)?
    var onQuota: (() -> Void)?
    var onCollapse: (() -> Void)?
    private var modifiedClick = false
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    func screenPoint(_ e: NSEvent) -> CGPoint { window?.convertPoint(toScreen: e.locationInWindow) ?? .zero }
    override func mouseDown(with event: NSEvent) {
        // Control-click is the Mac secondary click for one-button mice and trackpads without two-finger click.
        if event.modifierFlags.contains(.control) && onQuota != nil {
            modifiedClick = true
            onQuota?()
            return
        }
        modifiedClick = event.modifierFlags.contains(.option) && onCollapse != nil
        if modifiedClick { onCollapse?() } else { onDown?(screenPoint(event)) }
    }
    override func mouseDragged(with event: NSEvent) { if !modifiedClick { onDrag?(screenPoint(event)) } }
    override func mouseUp(with event: NSEvent) {
        if !modifiedClick { onUp?(screenPoint(event)) }
        modifiedClick = false
    }
    override func rightMouseDown(with event: NSEvent) { onQuota?() }
    override func otherMouseDown(with event: NSEvent) { if event.buttonNumber == 2 { onCollapse?() } }
}

class PetView: InteractionView {
    var image: NSImage?
    var label = ""
    var collapsed = false
    var motion = true
    var pressed = false
    var pressStarted: TimeInterval = 0
    var released: TimeInterval = -.infinity
    var lastTap: TimeInterval = -.infinity
    var lastCombo: TimeInterval = -.infinity
    var working = false
    var resting = true

    func isKinetic(at t: TimeInterval) -> Bool {
        pressed || (t - released) < 0.26 || (t - lastTap) < 0.40 || (t - lastCombo) < 2.25
    }

    func transform(at t: TimeInterval) -> CGAffineTransform {
        guard motion else { return .identity }
        let age = t - lastTap, combo = t - lastCombo
        var angle: CGFloat = 0, sx: CGFloat = 1, sy: CGFloat = 1
        if combo >= 0 && combo < 2.2 {
            let wave = (1 - cos(combo * 2 * .pi / 0.55)) / 2
            angle = CGFloat(-1 + 2.5 * wave)
            sy += CGFloat(0.03 * wave)
        } else if age >= 0 && age < 0.38 {
            let p = CGFloat(age / 0.38)
            angle = p < 0.45 ? -2 + 4 * p / 0.45 : 2 * (1 - p) / 0.55
            sx += 0.04 * (1 - p) * cos(p * .pi)
            sy -= 0.06 * (1 - p) * cos(p * .pi)
        } else if working {
            let u = CGFloat(t.truncatingRemainder(dividingBy: 0.68) / 0.68)
            let h = max(64, bounds.height)
            let y1 = 0.98 - 1 / h, y2 = 1.02 + 2 / h
            func ease(_ x: CGFloat) -> CGFloat { CGFloat(1 - cos(Double(x) * .pi)) / 2 }
            if u < 0.35 {
                let f = ease(u / 0.35)
                sx = 1 + 0.02 * f
                sy = 1 + (y1 - 1) * f
            } else if u < 0.70 {
                let f = ease((u - 0.35) / 0.35)
                sx = 1.02 - 0.03 * f
                sy = y1 + (y2 - y1) * f
            } else {
                let f = ease((u - 0.70) / 0.30)
                sx = 0.99 + 0.01 * f
                sy = y2 + (1 - y2) * f
            }
        } else if resting {
            sy += CGFloat(0.011 * (1 - cos(t * 2 * .pi / 4.4)))
        }
        var pressure: CGFloat = 0
        if pressed { pressure = limit(CGFloat((t - pressStarted) / 0.07), 0, 1) }
        else if t - released < 0.24 { pressure = max(0, 1 - CGFloat((t - released) / 0.24)) }
        return spriteTransform(size: bounds.size, angle: angle * .pi / 180,
                               sx: sx * (1 + 0.06 * pressure), sy: sy * (1 - 0.13 * pressure))
    }

    func accepts(_ point: CGPoint) -> Bool {
        guard bounds.contains(point) else { return false }
        if collapsed { return true }
        guard let image = image, bounds.width > 0, bounds.height > 0 else { return false }
        let p = point.applying(transform(at: ProcessInfo.processInfo.systemUptime).inverted())
        guard bounds.contains(p) else { return false }
        let pixel = 1 / max(1, window?.backingScaleFactor ?? 1)
        return image.hitTest(CGRect(x: p.x - pixel / 2, y: p.y - pixel / 2, width: pixel, height: pixel),
                             withDestinationRect: bounds, context: nil, hints: nil, flipped: isFlipped)
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        if collapsed {
            let rect = bounds.insetBy(dx: 1, dy: 1)
            let shape = NSBezierPath(roundedRect: rect, xRadius: 10, yRadius: 10)
            NSColor.white.withAlphaComponent(0.96).setFill(); shape.fill()
            ink.setStroke(); shape.lineWidth = 1.5; shape.stroke()
            let style = textStyle(font: .systemFont(ofSize: 12, weight: .semibold), color: ink)
            let h = (label as NSString).size(withAttributes: style).height
            (label as NSString).draw(in: CGRect(x: 0, y: bounds.midY - h / 2, width: bounds.width, height: h), withAttributes: style)
            return
        }
        guard let ctx = NSGraphicsContext.current?.cgContext, let image = image else { return }
        ctx.saveGState()
        ctx.clip(to: bounds)
        ctx.concatenate(transform(at: ProcessInfo.processInfo.systemUptime))
        NSGraphicsContext.current?.imageInterpolation = .high
        image.draw(in: bounds, from: .zero, operation: .sourceOver, fraction: 1)
        ctx.restoreGState()
    }
}

class BubbleView: InteractionView {
    var text = ""
    var above = true
    var tailRight = true
    var attention = false

    var ellipse: CGRect {
        let ratio = bounds.width / 222
        return CGRect(x: 9 * ratio, y: (above ? 45 : 7) * ratio, width: 204 * ratio, height: 100 * ratio)
    }
    func accepts(_ p: CGPoint) -> Bool { NSBezierPath(ovalIn: ellipse).contains(p) }

    func bodyLayout() -> (CGRect, [NSAttributedString.Key: Any]) {
        let scale = bounds.width / 222
        let width = 162 * scale
        var fontSize = 14 * scale
        var style = textStyle(font: .systemFont(ofSize: fontSize, weight: .semibold), color: ink)
        func height() -> CGFloat {
            ceil((text as NSString).boundingRect(with: CGSize(width: width, height: 5000),
                options: textOptions, attributes: style).height)
        }
        var h = height()
        while h > 67 * scale && fontSize > 10 * scale {
            fontSize -= 0.5
            style = textStyle(font: .systemFont(ofSize: fontSize, weight: .semibold), color: ink)
            h = height()
        }
        h = min(h, 71 * scale)
        return (CGRect(x: ellipse.midX - width / 2, y: ellipse.midY - h / 2, width: width, height: h), style)
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        let ratio = bounds.width / 222
        func circle(_ rect: CGRect, _ line: CGFloat) {
            let path = NSBezierPath(ovalIn: rect)
            NSColor.white.withAlphaComponent(0.97).setFill(); path.fill()
            (attention ? gold : ink).setStroke(); path.lineWidth = line * ratio; path.stroke()
        }
        circle(ellipse, 2)
        for (cx, cy, rx, ry) in [(150.0,116.0,11.0,7.5),(168.0,134.0,7.0,5.0)] {
            let x = CGFloat(tailRight ? cx : 222 - cx), y = CGFloat(above ? 152 - cy : cy)
            circle(CGRect(x: (x - CGFloat(rx)) * ratio, y: (y - CGFloat(ry)) * ratio,
                          width: 2 * CGFloat(rx) * ratio, height: 2 * CGFloat(ry) * ratio), 1.5)
        }
        let (rect, style) = bodyLayout()
        (text as NSString).draw(with: rect, options: textOptions, attributes: style, context: nil)
    }
}

final class OverlayPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
    init(view: NSView) {
        super.init(contentRect: CGRect(x: 0, y: 0, width: 116, height: 116),
                   styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        backgroundColor = .clear
        isOpaque = false
        hasShadow = false
        isReleasedWhenClosed = false
        hidesOnDeactivate = false
        isFloatingPanel = true
        animationBehavior = .none
        level = .floating
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle, .stationary]
        view.frame = CGRect(origin: .zero, size: contentLayoutRect.size)
        view.autoresizingMask = [.width, .height]
        contentView = view
    }
}

final class AudioBank {
    var players = [String: AVAudioPlayer]()
    var volume: Float = 0.78
    var enabled = true
    var group = "boing"
    var pressEnd: TimeInterval = 0
    var releaseKey: String?

    func load(_ files: [String: String]) {
        stop()
        players.removeAll()
        for (key, file) in files where file.hasPrefix("/") {
            guard let player = try? AVAudioPlayer(contentsOf: URL(fileURLWithPath: file)) else { continue }
            player.prepareToPlay()
            players[key] = player
        }
    }
    func stop() { players.values.forEach { $0.stop() }; pressEnd = 0; releaseKey = nil }
    func play(_ key: String, delay: TimeInterval = 0) {
        guard enabled, volume > 0, let p = players[key] else { return }
        p.stop(); p.currentTime = 0; p.volume = volume
        if delay > 0.001 { p.play(atTime: p.deviceCurrentTime + delay) } else { p.play() }
    }
    func press() {
        if let key = releaseKey { players[key]?.stop() }
        releaseKey = nil
        let key = group + "_press"
        play(key)
        pressEnd = ProcessInfo.processInfo.systemUptime + (players[key]?.duration ?? 0)
    }
    func release(combo: Bool) {
        let key = combo ? "combo_chime" : group + "_release"
        releaseKey = key
        play(key, delay: combo ? 0.02 : max(0, pressEnd - ProcessInfo.processInfo.systemUptime - 0.028))
    }
}

struct Sprite {
    let image: NSImage
    init?(_ file: String) {
        guard file.hasPrefix("/"), let img = NSImage(contentsOfFile: file), img.isValid else { return nil }
        image = img
    }
}

struct EditorModelOption: Equatable {
    var key: String
    var label: String
    var detail: String
    var active: Bool
}

struct EditorModelGroup: Equatable {
    var id: String
    var label: String
    var active: Bool
    var models: [EditorModelOption]
}

struct EditorMenuModel {
    var model = "由 VS Code 决定"
    var quota = "选定模型后显示"
    var quotaAction = false
    var modelGroups = [EditorModelGroup]()
}

func parseEditorModelGroups(_ raw: Any?) -> [EditorModelGroup]? {
    guard let rows = raw as? [[String: Any]] else { return nil }
    var groups = [EditorModelGroup]()
    for g in rows.prefix(8) {
        guard let label = (g["label"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
              !label.isEmpty,
              let items = g["models"] as? [[String: Any]] else { continue }
        let gid = String(((g["id"] as? String) ?? label).prefix(64))
        var options = [EditorModelOption]()
        for m in items.prefix(48) {
            guard let key = m["key"] as? String, !key.isEmpty, key.count <= 512,
                  let mLabel = (m["label"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !mLabel.isEmpty else { continue }
            let detail = String(((m["detail"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).prefix(120))
            let mActive = (m["active"] as? Bool) ?? false
            options.append(EditorModelOption(key: key, label: String(mLabel.prefix(120)), detail: detail, active: mActive))
        }
        if !options.isEmpty {
            let gActive = ((g["active"] as? Bool) ?? false) || options.contains(where: { $0.active })
            groups.append(EditorModelGroup(id: gid, label: String(label.prefix(64)), active: gActive, models: options))
        }
    }
    return groups
}

@MainActor final class Companion: NSObject {
    let host: String
    let send: (Message) -> Void
    let pet = PetView(), bubble = BubbleView(), audio = AudioBank()
    lazy var petPanel = OverlayPanel(view: pet)
    lazy var bubblePanel = OverlayPanel(view: bubble)
    var apps: Set<String>
    var sprites = [String: Sprite]()
    var base = "idle", temporary = ""
    var poseUntil: TimeInterval = 0, talkUntil: TimeInterval = 0
    var showingRage = false
    var size: CGFloat = 116, scale: CGFloat = 1
    var rightInset: CGFloat = 0, bottomInset: CGFloat = 0
    var motionMode = "full"
    var enabled = true, visible = false, sessionActive = true, started = false
    var hostBounds: CGRect?, windowID: UInt32 = 0
    var fraction = CGPoint(x: 1, y: 0)
    var startPoint: CGPoint?, origin = CGPoint.zero, dragged = false
    var taps = Taps()
    var subscriptions = [NSObjectProtocol]()
    var followTimer: Timer?, paintTimer: Timer?
    var followInterval: TimeInterval = 0, paintInterval: TimeInterval = 0
    var lastMoveAt: TimeInterval = -.infinity
    var fastTick: UInt8 = 0
    var lastMouse = CGPoint(x: -99999, y: -99999)
    var hitDirty = true
    var lastBreathStep = -1
    var allowShiftYield = false, shiftYieldHeld = false, yieldUntil: TimeInterval = -.infinity
    var editorMenu: EditorMenuModel?
    weak var liveModelItem: NSMenuItem?
    weak var liveQuotaItem: NSMenuItem?
    weak var liveSwitchItem: NSMenuItem?
    let clock: () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }
    var testWindow: (() -> (CGRect, UInt32)?)?

    init(host: String, sender: @escaping (Message) -> Void = emit) {
        self.host = host
        send = sender
        if host == "claude" {
            apps = ["com.anthropic.claudefordesktop"]
        } else if host == "vscode" {
            apps = ["com.microsoft.vscode", "com.microsoft.vscodeinsiders", "com.vscodium"]
        } else {
            apps = ["com.openai.codex"]
        }
        super.init()
        pet.label = host == "claude" ? "克劳德" : (host == "vscode" ? "基米" : "白龙")
        pet.onDown = { [weak self] p in self?.begin(p) }
        pet.onDrag = { [weak self] p in self?.drag(p) }
        pet.onUp = { [weak self] p in self?.end(p) }
        pet.onQuota = { [weak self] in self?.quota() }
        pet.onCollapse = { [weak self] in guard let self = self else { return }; self.collapse(!self.pet.collapsed, notify: true) }
        bubble.onDown = { _ in }
        bubble.onUp = { [weak self] p in
            guard let self = self, self.visible,
                  self.bubble.accepts(self.bubblePanel.convertPoint(fromScreen: p)) else { return }
            self.send(["type":"tap","combo":false,"source":"bubble"])
        }
        bubble.onQuota = pet.onQuota
        pet.setAccessibilityElement(true)
        pet.setAccessibilityRole(.button)
        pet.setAccessibilityLabel("摸摸" + pet.label)
        bubble.setAccessibilityElement(true)
        bubble.setAccessibilityRole(.button)
    }

    func scheduleFollow(_ interval: TimeInterval) {
        guard started else { return }
        if interval <= 0 {
            followTimer?.invalidate()
            followTimer = nil
            followInterval = 0
            return
        }
        if followTimer != nil && abs(followInterval - interval) < 0.0005 { return }
        followTimer?.invalidate()
        followInterval = interval
        let t = Timer.scheduledTimer(withTimeInterval: interval, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.follow() }
        }
        t.tolerance = interval <= 0.02 ? 0 : interval * 0.15
        followTimer = t
    }

    func schedulePaint(_ interval: TimeInterval) {
        if interval <= 0 {
            paintTimer?.invalidate()
            paintTimer = nil
            paintInterval = 0
            return
        }
        if paintTimer != nil && abs(paintInterval - interval) < 0.001 { return }
        paintTimer?.invalidate()
        paintInterval = interval
        let t = Timer.scheduledTimer(withTimeInterval: interval, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.animate() }
        }
        t.tolerance = interval <= 0.02 ? 0 : interval * 0.15
        paintTimer = t
    }

    func start() {
        started = true
        let center = NSWorkspace.shared.notificationCenter
        for name in [NSWorkspace.didActivateApplicationNotification, NSWorkspace.didTerminateApplicationNotification,
                     NSWorkspace.activeSpaceDidChangeNotification, NSWorkspace.didHideApplicationNotification,
                     NSWorkspace.didUnhideApplicationNotification] {
            subscriptions.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.follow() }
            })
        }
        for (name, active) in [(NSWorkspace.sessionDidResignActiveNotification, false),
                               (NSWorkspace.screensDidSleepNotification, false),
                               (NSWorkspace.sessionDidBecomeActiveNotification, true),
                               (NSWorkspace.screensDidWakeNotification, true)] {
            subscriptions.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated {
                    self?.sessionActive = active
                    self?.follow()
                }
            })
        }
        send(["type":"ready"])
        follow()
    }

    func frontmostHostApp() -> NSRunningApplication? {
        guard sessionActive, let app = NSWorkspace.shared.frontmostApplication,
              !app.isHidden, let id = app.bundleIdentifier?.lowercased(), apps.contains(id) else { return nil }
        return app
    }

    func singleWindowBounds(_ targetID: UInt32, pid: pid_t, primaryTop: CGFloat, screens: [CGRect]) -> CGRect? {
        guard targetID != 0,
              let list = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(targetID)) as? [[String: Any]],
              let row = list.first,
              (row[kCGWindowIsOnscreen as String] as? Bool) == true,
              (row[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid,
              (row[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
              ((row[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1) > 0.01,
              let bounds = row[kCGWindowBounds as String] as? NSDictionary,
              let quartz = CGRect(dictionaryRepresentation: bounds as CFDictionary),
              quartz.width >= 250, quartz.height >= 145,
              let region = visiblePart(appKitBounds(quartz, primaryTop: primaryTop), screens: screens),
              region.width >= 100, region.height >= 80 else { return nil }
        return region
    }

    func frontWindow() -> (CGRect, UInt32)? {
        if let test = testWindow { return test() }
        guard let app = frontmostHostApp(),
              let primaryTop = NSScreen.screens.first?.frame.maxY else { return nil }
        let screens = NSScreen.screens.map { $0.frame }
        // Query only the tracked window on 3 of 4 ticks, both at rest and during a drag or resize.
        // The full scan on the fourth tick finds another host window that came to the front.
        if windowID != 0 {
            fastTick &+= 1
            if (fastTick & 3) != 0,
               let region = singleWindowBounds(windowID, pid: app.processIdentifier, primaryTop: primaryTop, screens: screens) {
                return (region, windowID)
            }
        }
        guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
                as? [[String: Any]] else { return nil }
        // Use only bounds, PID, window number and layer. No titles, pixels, AX requests or global event taps.
        for row in list {
            guard (row[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == app.processIdentifier,
                  (row[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
                  ((row[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1) > 0.01,
                  let bounds = row[kCGWindowBounds as String] as? NSDictionary,
                  let quartz = CGRect(dictionaryRepresentation: bounds as CFDictionary),
                  quartz.width >= 250, quartz.height >= 145,
                  let winID = row[kCGWindowNumber as String] as? NSNumber,
                  let region = visiblePart(appKitBounds(quartz, primaryTop: primaryTop), screens: screens),
                  region.width >= 100, region.height >= 80 else { continue }
            return (region, winID.uint32Value)
        }
        return nil
    }

    func updateShiftYield(now: TimeInterval, mouse: CGPoint) -> Bool {
        guard allowShiftYield else { return false }
        let flags = NSEvent.modifierFlags.intersection([.shift, .command, .control, .option])
        let pureShift = flags == [.shift] && NSEvent.pressedMouseButtons == 0 && startPoint == nil
        if shiftYieldHeld && !flags.contains(.shift) {
            shiftYieldHeld = false
            yieldUntil = now + 4.0
        } else if pureShift && !shiftYieldHeld {
            let overPet = petPanel.frame.contains(mouse) && pet.accepts(petPanel.convertPoint(fromScreen: mouse))
            let overBubble = bubblePanel.isVisible && bubblePanel.frame.contains(mouse) && bubble.accepts(bubblePanel.convertPoint(fromScreen: mouse))
            if overPet || overBubble {
                shiftYieldHeld = true
            }
        }
        return shiftYieldHeld || now < yieldUntil
    }

    func follow() {
        let now = clock()
        guard enabled, sprites["idle"] != nil, let (bounds, id) = frontWindow() else {
            hide()
            let hostFront = testWindow != nil || frontmostHostApp() != nil
            scheduleFollow(enabled && hostFront ? 0.16 : 1.5)
            return
        }
        if updateShiftYield(now: now, mouse: NSEvent.mouseLocation) {
            hide()
            scheduleFollow(0.10)
            return
        }
        let changed = windowID != id
        if changed && visible { hide() }
        let first = !visible
        let moved = hostBounds != bounds
        visible = true
        hostBounds = bounds
        windowID = id
        if moved && !first { lastMoveAt = now }
        if first || moved { layout() }
        if first {
            hitDirty = true
            petPanel.orderFrontRegardless()
            send(["type":"visibility","visible":true,"windowId":id])
        }
        let draggingHost = startPoint == nil && ((NSEvent.pressedMouseButtons & 1) != 0 || (now - lastMoveAt) < 0.40)
        scheduleFollow(draggingHost ? (1.0 / 60.0) : 0.12)
        animate()
    }

    func hide() {
        guard visible else { return }
        visible = false
        hostBounds = nil
        windowID = 0
        startPoint = nil
        pet.pressed = false
        pet.lastTap = -.infinity
        pet.lastCombo = -.infinity
        pet.released = -.infinity
        taps = Taps()
        poseUntil = 0
        temporary = ""
        talkUntil = 0
        lastBreathStep = -1
        hitDirty = true
        audio.stop()
        petPanel.orderOut(nil)
        bubblePanel.orderOut(nil)
        schedulePaint(0)
        updateImage()
        send(["type":"visibility","visible":false])
    }

    func layout() {
        guard let host = hostBounds else { return }
        let avatar = avatarRect(host: host, size: size, collapsed: pet.collapsed, fraction: fraction,
                                rightInset: rightInset, bottomInset: bottomInset)
        if petPanel.frame != avatar { petPanel.setFrame(avatar, display: true); hitDirty = true }
        let b = BubbleLayout(host: host, pet: avatar, scale: scale)
        bubble.above = b.above
        bubble.tailRight = b.tailRight
        if bubblePanel.frame != b.frame { bubblePanel.setFrame(b.frame, display: true); hitDirty = true }
        bubble.needsDisplay = true
    }

    func animate() {
        guard visible else { return }
        let current = clock()
        let mouse = NSEvent.mouseLocation
        if allowShiftYield && updateShiftYield(now: current, mouse: mouse) {
            hide()
            scheduleFollow(0.10)
            return
        }
        pet.motion = motionMode == "full" || !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        if !temporary.isEmpty && current >= poseUntil { temporary = ""; updateImage() }
        if current >= talkUntil && bubblePanel.isVisible { bubblePanel.orderOut(nil); hitDirty = true }

        let kinetic = pet.isKinetic(at: current)
        if mouse != lastMouse || hitDirty || kinetic {
            lastMouse = mouse
            hitDirty = false
            petPanel.ignoresMouseEvents = startPoint == nil && !pet.accepts(petPanel.convertPoint(fromScreen: mouse))
            bubblePanel.ignoresMouseEvents = !bubblePanel.isVisible || !bubble.accepts(bubblePanel.convertPoint(fromScreen: mouse))
        }

        if pet.motion && !pet.collapsed {
            if kinetic {
                lastBreathStep = -1
                pet.needsDisplay = true
                schedulePaint(1.0 / 60.0)
            } else if pet.working {
                lastBreathStep = -1
                pet.needsDisplay = true
                schedulePaint(1.0 / 30.0)
            } else if pet.resting {
                // 16 steps per breath, each well under a pixel, keep idle repaints near 7 per second.
                let step = Int(((1 - cos(current * 2 * .pi / 4.4)) * 8).rounded())
                if step != lastBreathStep {
                    lastBreathStep = step
                    pet.needsDisplay = true
                }
                schedulePaint(1.0 / 10.0)
            } else {
                lastBreathStep = -1
                schedulePaint(0.20)
            }
        } else {
            lastBreathStep = -1
            schedulePaint(0.20)
        }
    }

    func updateImage() {
        let key = temporary.isEmpty ? base : temporary
        let sprite = sprites[key] ?? sprites["idle"]
        pet.image = sprite?.image
        pet.working = key == "think"
        pet.resting = !["dead","dizzy"].contains(key)
        hitDirty = true
        pet.needsDisplay = true
    }

    func begin(_ point: CGPoint) {
        guard visible, pet.accepts(petPanel.convertPoint(fromScreen: point)) else { return }
        startPoint = point
        origin = petPanel.frame.origin
        dragged = false
        pet.pressed = !pet.collapsed
        pet.pressStarted = clock()
        if !pet.collapsed { audio.press() }
        pet.needsDisplay = true
        animate()
    }
    func drag(_ point: CGPoint) {
        guard let start = startPoint, let host = hostBounds else { return }
        let dx = point.x - start.x, dy = point.y - start.y
        guard dragged || hypot(dx, dy) > 6 else { return }
        if !dragged { taps = Taps(); audio.stop() }
        dragged = true
        pet.pressed = false
        let freeX = max(1, host.width - rightInset - petPanel.frame.width)
        let freeY = max(1, host.height - bottomInset - petPanel.frame.height)
        let x = limit(origin.x + dx - host.minX, 0, freeX)
        let y = limit(origin.y + dy - (host.minY + bottomInset), 0, freeY)
        fraction = CGPoint(x: x <= 10 ? 0 : (freeX - x <= 10 ? 1 : x / freeX),
                           y: y <= 10 ? 0 : (freeY - y <= 10 ? 1 : y / freeY))
        layout()
    }
    func end(_ point: CGPoint) {
        guard startPoint != nil else { return }
        startPoint = nil
        pet.pressed = false
        pet.released = clock()
        hitDirty = true
        guard !dragged, visible, petPanel.frame.contains(point) else {
            // Node saves the spot so the character returns there after a restart.
            if dragged { send(["type":"position","x":Double(fraction.x),"y":Double(fraction.y)]) }
            animate(); return
        }
        if pet.collapsed { collapse(false, notify: true); return }
        let now = clock()
        let combo = taps.next(now)
        pet.lastTap = now
        if combo { pet.lastCombo = now }
        audio.release(combo: combo)
        animate()
        send(["type":"tap","combo":combo,"source":"pet"])
    }

    func buildModelGroupsSubmenu(_ groups: [EditorModelGroup]) -> NSMenu? {
        guard !groups.isEmpty else { return nil }
        let sub = NSMenu(title: "切换模型")
        sub.autoenablesItems = false
        for group in groups {
            let pItem = NSMenuItem(title: group.label, action: nil, keyEquivalent: "")
            pItem.isEnabled = true
            pItem.state = group.active ? .on : .off
            let mMenu = NSMenu(title: group.label)
            mMenu.autoenablesItems = false
            for entry in group.models {
                let title = entry.detail.isEmpty || entry.detail.caseInsensitiveCompare(entry.label) == .orderedSame
                    ? entry.label : "\(entry.label) (\(entry.detail))"
                let mItem = NSMenuItem(title: title, action: #selector(onSelectModelChoice(_:)), keyEquivalent: "")
                mItem.target = self
                mItem.isEnabled = true
                mItem.state = entry.active ? .on : .off
                mItem.representedObject = entry.key
                mMenu.addItem(mItem)
            }
            pItem.submenu = mMenu
            sub.addItem(pItem)
        }
        sub.addItem(.separator())
        let more = NSMenuItem(title: "打开完整选择器…", action: #selector(onMenuChoice(_:)), keyEquivalent: "")
        more.target = self
        more.isEnabled = true
        more.representedObject = "pickModel"
        sub.addItem(more)
        return sub
    }

    func syncLiveMenuItems() {
        guard let info = editorMenu else { return }
        let modelStr = info.model.trimmingCharacters(in: .whitespacesAndNewlines)
        let quotaStr = info.quota.trimmingCharacters(in: .whitespacesAndNewlines)
        liveModelItem?.title = "模型 · " + (modelStr.isEmpty ? "由 VS Code 决定" : modelStr)
        let qText = quotaStr.isEmpty ? (info.quotaAction ? "点击授权查看额度" : "暂无可用额度数据") : quotaStr
        liveQuotaItem?.title = "额度 · " + qText.replacingOccurrences(of: "\n", with: " · ")
        liveQuotaItem?.isEnabled = info.quotaAction
        liveQuotaItem?.action = info.quotaAction ? #selector(onMenuChoice(_:)) : nil
        if let switchItem = liveSwitchItem {
            if let sub = buildModelGroupsSubmenu(info.modelGroups) {
                switchItem.submenu = sub
                switchItem.action = nil
                switchItem.representedObject = nil
            } else {
                switchItem.submenu = nil
                switchItem.target = self
                switchItem.action = #selector(onMenuChoice(_:))
                switchItem.representedObject = "pickModel"
            }
        }
    }

    @objc func onMenuChoice(_ sender: NSMenuItem) {
        if let action = sender.representedObject as? String {
            send(["type":"menuAction","action":action])
        }
    }

    @objc func onSelectModelChoice(_ sender: NSMenuItem) {
        if let key = sender.representedObject as? String, !key.isEmpty {
            send(["type":"menuAction","action":"selectModel","key":key])
        }
    }

    func openEditorContextMenu() {
        guard visible, editorMenu != nil else { return }
        talkUntil = 0
        bubblePanel.orderOut(nil)
        send(["type":"menuOpened"])
        let menu = NSMenu(title: "基米")
        menu.autoenablesItems = false
        let mItem = NSMenuItem(title: "", action: nil, keyEquivalent: "")
        mItem.isEnabled = false
        let qItem = NSMenuItem(title: "", action: nil, keyEquivalent: "")
        qItem.target = self
        qItem.representedObject = "quotaDetails"
        liveModelItem = mItem
        liveQuotaItem = qItem
        menu.addItem(mItem)
        menu.addItem(qItem)
        menu.addItem(.separator())
        for (title, action) in [("帮我看看", "askSelection"), ("切换模型", "pickModel"), ("隐藏", "hide")] {
            let item = NSMenuItem(title: title, action: #selector(onMenuChoice(_:)), keyEquivalent: "")
            item.target = self
            item.isEnabled = true
            item.representedObject = action
            if action == "pickModel" { liveSwitchItem = item }
            menu.addItem(item)
        }
        syncLiveMenuItems()
        let local = petPanel.convertPoint(fromScreen: NSEvent.mouseLocation)
        menu.popUp(positioning: nil, at: local, in: pet)
        liveModelItem = nil
        liveQuotaItem = nil
        liveSwitchItem = nil
    }

    func quota() {
        guard visible else { return }
        if editorMenu != nil {
            openEditorContextMenu()
            return
        }
        send(["type":"quota"])
    }
    func collapse(_ value: Bool, notify: Bool) {
        guard value != pet.collapsed else { return }
        pet.collapsed = value
        talkUntil = 0
        bubblePanel.orderOut(nil)
        taps = Taps()
        hitDirty = true
        layout()
        pet.needsDisplay = true
        if notify { send(["type":"collapse","collapsed":value]) }
    }

    func applyMenuUpdate(_ dict: Message) {
        var next = editorMenu ?? EditorMenuModel()
        if let m = dict["model"] as? String { next.model = String(m.prefix(300)) }
        if let q = dict["quota"] as? String { next.quota = String(q.prefix(300)) }
        if let act = dict["quotaAction"] as? Bool { next.quotaAction = act }
        if let parsedGroups = parseEditorModelGroups(dict["modelGroups"]) {
            next.modelGroups = parsedGroups
        }
        editorMenu = next
        syncLiveMenuItems()
    }

    func receive(_ m: Message) {
        switch m["type"] as? String {
        case "configure":
            size = number(m,"size",size,64,200)
            scale = number(m,"bubbleScale",scale,0.65,1.6)
            rightInset = number(m,"rightInset",rightInset,0,80)
            bottomInset = number(m,"bottomInset",bottomInset,0,80)
            fraction = CGPoint(x: number(m,"positionX",fraction.x,0,1), y: number(m,"positionY",fraction.y,0,1))
            if let sy = m["shiftYield"] as? Bool { allowShiftYield = sy }
            if let menuDict = m["menu"] as? Message { applyMenuUpdate(menuDict) }
            audio.volume = Float(number(m,"volume",CGFloat(audio.volume),0,1))
            if let setting = m["soundEnabled"] as? Bool {
                audio.enabled = setting
                if !setting { audio.stop() }
            }
            if let group = m["soundSet"] as? String, ["boing","nya","duck"].contains(group) { audio.group = group }
            if let mode = m["motionMode"] as? String, ["full","system"].contains(mode) { motionMode = mode }
            if let ids = m["bundleIds"] as? [String], !ids.isEmpty { apps = Set(ids.map { $0.lowercased() }) }
            if let files = m["frames"] as? [String: String] { sprites = files.compactMapValues(Sprite.init); updateImage() }
            if let files = m["sounds"] as? [String: String] { audio.load(files) }
            if let collapsed = m["collapsed"] as? Bool { collapse(collapsed, notify: false) }
            layout()
            follow()
        case "state":
            if let active = m["enabled"] as? Bool { enabled = active }
            if let menuDict = m["menu"] as? Message { applyMenuUpdate(menuDict) }
            if let pose = m["pose"] as? String {
                // An actual exhausted state always takes priority over a temporary response.
                if pose == "dead" && base != pose { temporary = "" }
                base = pose
                updateImage()
            }
            follow()
        case "menu":
            applyMenuUpdate(m)
        case "dismissRage":
            if showingRage {
                showingRage = false
                talkUntil = 0
                bubblePanel.orderOut(nil)
                hitDirty = true
            }
        case "say":
            guard visible, !pet.collapsed, let text = m["text"] as? String, !text.isEmpty else { return }
            showingRage = m["rage"] as? Bool == true
            let locked = ["dead", "dizzy"].contains(base)
            let attention = m["attention"] as? Bool ?? false
            if let pose = m["pose"] as? String, sprites[pose] != nil,
               !locked || pose == base || attention || (pose == "revived" && base != "dead") {
                temporary = pose
                poseUntil = clock() + TimeInterval(number(m,"poseMs",2200,0,60_000) / 1000)
                updateImage()
            }
            bubble.attention = m["attention"] as? Bool ?? false
            bubble.text = String(text.prefix(2048))
            bubble.setAccessibilityLabel(bubble.text)
            talkUntil = clock() + TimeInterval(number(m,"durationMs",8000,100,120_000) / 1000)
            layout()
            hitDirty = true
            bubble.needsDisplay = true
            bubblePanel.orderFrontRegardless()
        case "sound":
            if visible, let key = m["name"] as? String { audio.play(key) }
        case "quit":
            NSApp.terminate(nil)
        default: break
        }
    }
    func stop() {
        started = false
        let center = NSWorkspace.shared.notificationCenter
        for observer in subscriptions { center.removeObserver(observer) }
        subscriptions.removeAll()
        followTimer?.invalidate(); paintTimer?.invalidate()
        followTimer = nil; paintTimer = nil
        audio.stop()
        petPanel.orderOut(nil); bubblePanel.orderOut(nil)
    }
}

final class QuotaWindow: NSWindow {
    var onDismiss: (() -> Void)?
    override func cancelOperation(_ sender: Any?) {
        if let onDismiss = onDismiss { onDismiss() } else { close() }
    }
    override func sendEvent(_ event: NSEvent) {
        if event.type == .keyDown && event.keyCode == 53 {
            if let onDismiss = onDismiss { onDismiss() } else { close() }
            return
        }
        super.sendEvent(event)
    }
}

@MainActor final class Readout: NSObject, NSWindowDelegate {
    let window: QuotaWindow
    let body = NSTextView()
    var rageToggle: NSButton?
    let title: String
    let send: (Message) -> Void
    let keepWarm: Bool
    var shown = false
    var everCentered = false
    var idleTimer: Timer?
    var finish: () -> Void = { NSApp.terminate(nil) }

    init(host: String, keepWarm: Bool = false, sender: @escaping (Message) -> Void = emit) {
        send = sender
        self.keepWarm = keepWarm
        title = ["codex": "Codex 额度", "claude": "Claude 额度", "gemini": "Gemini 额度"][host] ?? "模型额度"
        window = QuotaWindow(contentRect: CGRect(x: 0, y: 0, width: 420, height: 255),
                             styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        super.init()
        window.minSize = CGSize(width: 260, height: 150)
        // Open on the current Space, including beside a full-screen host, instead of switching Spaces.
        window.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary]
        window.isReleasedWhenClosed = false
        window.title = title
        window.delegate = self
        if keepWarm {
            window.onDismiss = { [weak self] in self?.suspend() }
        }
        let scroll = NSScrollView()
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.borderType = .noBorder
        body.isEditable = false
        body.isSelectable = true
        body.isRichText = false
        body.isHorizontallyResizable = false
        body.isVerticallyResizable = true
        body.autoresizingMask = [.width]
        body.minSize = CGSize(width: 0, height: 0)
        body.maxSize = CGSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        body.textContainerInset = CGSize(width: 15, height: 15)
        body.textContainer?.widthTracksTextView = true
        body.textContainer?.containerSize = CGSize(width: 390, height: CGFloat.greatestFiniteMagnitude)
        body.font = .monospacedSystemFont(ofSize: 14, weight: .regular)
        body.backgroundColor = .textBackgroundColor
        body.textColor = .textColor
        scroll.documentView = body
        window.contentView = scroll
        body.frame.size.width = scroll.contentSize.width
    }

    func suspend() {
        guard shown else { return }
        shown = false
        window.orderOut(nil)
        send(["type":"panel-hidden"])
        idleTimer?.invalidate()
        let t = Timer.scheduledTimer(withTimeInterval: 15, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated { self?.finish() }
        }
        t.tolerance = 1
        idleTimer = t
    }

    // The standalone companion supplies this preference. Other readouts share this class.
    func showRageToggle(enabled: Bool) {
        if rageToggle == nil, let scroll = window.contentView as? NSScrollView {
            let box = NSView(frame: scroll.frame)
            window.contentView = box
            let toggle = NSButton(checkboxWithTitle: "暴躁模式", target: self, action: #selector(changeRage(_:)))
            toggle.toolTip = "模型运行时连续看窗口 20 秒，角色会爆粗口赶你走"
            for view: NSView in [scroll, toggle] {
                box.addSubview(view)
                view.translatesAutoresizingMaskIntoConstraints = false
            }
            NSLayoutConstraint.activate([
                scroll.topAnchor.constraint(equalTo: box.topAnchor), scroll.leadingAnchor.constraint(equalTo: box.leadingAnchor),
                scroll.trailingAnchor.constraint(equalTo: box.trailingAnchor), scroll.bottomAnchor.constraint(equalTo: toggle.topAnchor, constant: -6),
                toggle.leadingAnchor.constraint(equalTo: box.leadingAnchor, constant: 14), toggle.bottomAnchor.constraint(equalTo: box.bottomAnchor, constant: -8)
            ])
            rageToggle = toggle
        }
        rageToggle?.state = enabled ? .on : .off
    }

    @objc func changeRage(_ sender: NSButton) {
        send(["type":"setRage","enabled":sender.state == .on])
    }

    func receive(_ m: Message) {
        if m["type"] as? String == "quit" { idleTimer?.invalidate(); idleTimer = nil; finish(); return }
        guard m["type"] as? String == "panel", let text = m["text"] as? String else { return }
        idleTimer?.invalidate()
        idleTimer = nil
        let titleText = m["title"] as? String ?? title
        window.title = String(titleText.prefix(120))
        let display = String(text.prefix(100_000))
        if body.string != display { body.string = display }
        if let enabled = m["rageEnabled"] as? Bool { showRageToggle(enabled: enabled) }
        if !shown {
            shown = true
            if !everCentered {
                everCentered = true
                window.center()
            }
            NSApp.activate(ignoringOtherApps: true)
            window.makeKeyAndOrderFront(nil)
        }
        if window.isVisible, let id = m["requestId"] as? NSNumber, CFGetTypeID(id) != CFBooleanGetTypeID(),
           id.doubleValue > 0 && id.doubleValue <= 9_007_199_254_740_991 && Double(id.int64Value) == id.doubleValue {
            send(["type":"panel-shown","requestId":id.int64Value])
        }
    }
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if keepWarm { suspend(); return false }
        return true
    }
    func windowWillClose(_ notification: Notification) { if !keepWarm { finish() } }
    func windowDidResignKey(_ notification: Notification) {
        if shown {
            if keepWarm { suspend() } else { finish() }
        }
    }
}

func require(_ condition: @autoclosure () -> Bool, _ label: String) {
    if !condition() {
        FileHandle.standardError.write(Data(("self-test failed: " + label + "\n").utf8))
        exit(1)
    }
}

func selfTest() {
    require(message(#"{"type":"state","pose":"idle"}"#)?["pose"] as? String == "idle", "NDJSON state")
    require(message("null") == nil && message("{}") == nil && message("not JSON") == nil, "invalid input")
    var taps = Taps()
    require(!taps.next(2) && !taps.next(3) && taps.next(3.5) && !taps.next(4), "triple and reset")
    require(!taps.next(6) && !taps.next(7.51), "expired gestures")
    let screen = CGRect(x: 0, y: 0, width: 1440, height: 900)
    let left = CGRect(x: -1920, y: -180, width: 1920, height: 1080)
    let quartz = CGRect(x: -1500, y: 100, width: 800, height: 600)
    let host = appKitBounds(quartz, primaryTop: screen.maxY)
    require(host.minY == 200 && host.minX == -1500 && visiblePart(host, screens:[screen,left]) == host, "left screen mapping")
    require(visiblePart(CGRect(x: 3000,y: 100,width: 200,height: 200), screens:[screen,left]) == nil, "offscreen")
    let insetRect = avatarRect(host: host, size: 116, collapsed: false, fraction: CGPoint(x: 1, y: 0), rightInset: 14, bottomInset: 22)
    require(insetRect.maxX == host.maxX - 14 && insetRect.minY == host.minY + 22 && host.contains(insetRect), "editor statusbar inset")
    for s in [CGFloat(64),116,200] {
        for f in [CGPoint(x: 1,y: 0),CGPoint.zero,CGPoint(x: 0,y: 1),CGPoint(x: 1,y: 1)] {
            let rect = avatarRect(host: host, size: s, collapsed: false, fraction: f)
            require(host.contains(rect), "docked avatar")
            for scale in [CGFloat(0.65),1,1.6] {
                let bubble = BubbleLayout(host: host, pet: rect, scale: scale)
                require(host.contains(bubble.frame), "bubble inside host")
                require((f.y == 0) == bubble.above && (f.x == 1) == bubble.tailRight, "bubble direction")
            }
        }
        for (sx,sy) in [(0.97,1.04),(1.0,1.022),(1.06,0.87),(1.04 * 1.06,0.94 * 0.87)] {
            for degrees in stride(from: -2.0, through: 2, by: 0.1) {
                let t = spriteTransform(size: CGSize(width:s,height:s), angle: CGFloat(degrees) * .pi / 180, sx:CGFloat(sx), sy:CGFloat(sy))
                for y in [CGFloat(0),s] {
                    require(CGPoint(x:s,y:y).applying(t).x >= s - 0.00001, "right cut line")
                    require(CGPoint(x:0,y:y).applying(t).x >= -0.00001, "left outline kept inside")
                }
                for x in [CGFloat(0),s] { require(CGPoint(x:x,y:0).applying(t).y < 0.00001, "bottom cut line") }
            }
        }
    }
}

@MainActor func uiSmoke() {
    // Exercise shipped artwork with real alpha; capture only the test view, never another app or the screen.
    guard let screen = NSScreen.main else {
        require(false, "AppKit window server required")
        return
    }
    let root = URL(fileURLWithPath: FileManager.default.currentDirectoryPath, isDirectory: true)
    let frameDir = root.appendingPathComponent("codex-observer/assets/frames", isDirectory: true)
    let files = Dictionary(uniqueKeysWithValues: ["idle","dizzy","revived"].map { ($0,frameDir.appendingPathComponent($0+".png").path) })
    var output = [Message]()
    let widget = Companion(host:"codex", sender: { output.append($0) })
    defer { widget.stop() }
    let fake = CGRect(x:(screen.visibleFrame.midX - 250).rounded(),y:(screen.visibleFrame.midY - 160).rounded(),width:500,height:320)
    var subject: CGRect? = fake
    widget.testWindow = { subject.map { ($0,42) } }
    widget.receive(["type":"configure","frames":files,"size":116])
    require(widget.visible && widget.petPanel.isVisible && widget.petPanel.frame.maxX == fake.maxX, "real panel shown")
    for role in ["codex","claude"] {
        let url = root.appendingPathComponent(role+"-observer/assets/frames/idle.png")
        guard let sprite = Sprite(url.path),
              let sampled = widget.pet.bitmapImageRepForCachingDisplay(in:widget.pet.bounds) else {
            require(false,"packaged PNG and backing bitmap: " + role); return
        }
        widget.pet.image = sprite.image
        widget.pet.motion = false
        widget.pet.needsDisplay = true
        widget.pet.displayIfNeeded()
        widget.pet.cacheDisplay(in:widget.pet.bounds,to:sampled)
        let y = sampled.pixelsHigh / 2
        let centerAlpha = sampled.colorAt(x:sampled.pixelsWide / 2,y:y)?.alphaComponent ?? 0
        let leftAlpha = sampled.colorAt(x:1,y:y)?.alphaComponent ?? 1
        require(centerAlpha > 0.8 && leftAlpha < 0.1, "rendered PNG alpha: \(role), center=\(centerAlpha), left=\(leftAlpha)")
        require(widget.pet.accepts(CGPoint(x:58,y:58)) && !widget.pet.accepts(CGPoint(x:1,y:58)),
                "hit testing matches rendered pixels: " + role)
        require(widget.pet.accepts(CGPoint(x:114,y:2)) && !widget.pet.accepts(CGPoint(x:114,y:114)),
                "opaque lower right and transparent upper right: " + role)
    }
    widget.updateImage()
    let point = CGPoint(x:widget.petPanel.frame.midX,y:widget.petPanel.frame.midY)
    var eventTrace = [String]()
    func mouse(_ view: InteractionView, _ type: NSEvent.EventType, _ p: CGPoint, _ modifiers: NSEvent.ModifierFlags = []) {
        guard let window = view.window, let e = NSEvent.mouseEvent(with:type,location:window.convertPoint(fromScreen:p),
              modifierFlags:modifiers,timestamp:ProcessInfo.processInfo.systemUptime,windowNumber:window.windowNumber,
              context:nil,eventNumber:1,clickCount:1,pressure:1) else { require(false,"native mouse event"); return }
        switch type {
        case .leftMouseDown: view.mouseDown(with:e)
        case .leftMouseUp: view.mouseUp(with:e)
        case .rightMouseDown: view.rightMouseDown(with:e)
        case .leftMouseDragged: view.mouseDragged(with:e)
        default: break
        }
        if eventTrace.count < 6 {
            eventTrace.append("\(type.rawValue) local=\(e.locationInWindow) global=\(view.screenPoint(e)) held=\(widget.startPoint != nil)")
        }
    }
    for _ in 0..<3 { mouse(widget.pet,.leftMouseDown,point); mouse(widget.pet,.leftMouseUp,point) }
    let tapped = output.filter { $0["type"] as? String == "tap" }
    let local = widget.petPanel.convertPoint(fromScreen:point)
    require(tapped.count == 3 && tapped.last?["combo"] as? Bool == true,
            "real panel three clicks (emitted=\(tapped), panel=\(widget.petPanel.frame), view=\(widget.pet.bounds), local=\(local), accepts=\(widget.pet.accepts(local)), events=\(eventTrace))")
    mouse(widget.pet,.rightMouseDown,point)
    require(output.last?["type"] as? String == "quota", "right click")
    let beforeControl = output.count
    mouse(widget.pet,.leftMouseDown,point,.control)
    mouse(widget.pet,.leftMouseUp,point,.control)
    require(output.count == beforeControl + 1 && output.last?["type"] as? String == "quota", "Control-click opens the quota panel without a tap")
    let dropped = CGPoint(x:point.x - 60,y:point.y + 40)
    mouse(widget.pet,.leftMouseDown,point)
    mouse(widget.pet,.leftMouseDragged,dropped)
    mouse(widget.pet,.leftMouseUp,dropped)
    let place = output.last
    require(place?["type"] as? String == "position" && (place?["x"] as? Double ?? 1) < 1 && (place?["y"] as? Double ?? 0) > 0,
            "dragged position is reported: \(String(describing: place))")
    widget.receive(["type":"configure","positionX":0.25,"positionY":0.5])
    require(widget.fraction == CGPoint(x:0.25,y:0.5), "saved position restored")
    for top in [false,true] {
        widget.fraction = CGPoint(x:1,y:top ? 1 : 0)
        for sentence in ["在。","你还真点了\n1919810下？","第一行\n第二行\n第三行"] {
            widget.receive(["type":"say","text":sentence])
            let text = widget.bubble.bodyLayout().0, oval = widget.bubble.ellipse
            require(widget.bubblePanel.isVisible && widget.bubble.above != top, "native bubble")
            require(abs(text.midX - oval.midX) < 0.01 && abs(text.midY - oval.midY) < 0.01, "glyph block center")
            widget.bubble.display()
        }
    }
    let b = widget.bubble.ellipse
    mouse(widget.bubble,.leftMouseUp,widget.bubblePanel.convertPoint(toScreen:CGPoint(x:b.midX,y:b.midY)))
    require(output.last?["source"] as? String == "bubble", "bubble reply")
    let backing = widget.pet.convertToBacking(widget.pet.bounds)
    require(abs(backing.width - widget.pet.bounds.width * widget.petPanel.backingScaleFactor) <= 1, "backing scale")
    var foldPoint = CGPoint(x: widget.petPanel.frame.midX, y: widget.petPanel.frame.midY)
    mouse(widget.pet,.leftMouseDown,foldPoint,.option)
    mouse(widget.pet,.leftMouseUp,foldPoint,.option)
    require(widget.petPanel.frame.width == 48 && !widget.bubblePanel.isVisible, "collapse")
    foldPoint = CGPoint(x: widget.petPanel.frame.midX, y: widget.petPanel.frame.midY)
    mouse(widget.pet,.leftMouseDown,foldPoint,.option)
    mouse(widget.pet,.leftMouseUp,foldPoint,.option)
    require(widget.petPanel.frame.width == 116 && output.last?["collapsed"] as? Bool == false, "Option-click restore without a tap")
    subject = fake.offsetBy(dx:20,dy:8)
    widget.follow()
    require(widget.petPanel.frame.maxX == fake.maxX + 20, "host moves")
    subject = nil
    widget.follow()
    require(!widget.petPanel.isVisible && !widget.visible && !widget.bubblePanel.isVisible, "no host")

    // Verify warm-standby Readout hides in place and re-opens identically without recreating its window
    var acknowledgments = [Message]()
    var finishedCount = 0
    let readout = Readout(host:"gemini", keepWarm:true, sender:{ acknowledgments.append($0) })
    readout.finish = { finishedCount += 1 }
    readout.receive(["type":"panel","text":"设置 → 模型","requestId":1])
    let window = readout.window.windowNumber
    readout.receive(["type":"panel","title":"Gemini 额度","text":"模型额度已更新","requestId":2])
    require(readout.window.windowNumber == window && readout.body.string == "模型额度已更新", "panel updates in place")
    for invalid in [true, 0, 0.5, "3"] as [Any] {
        readout.receive(["type":"panel","text":"设置 → 模型","requestId":invalid])
    }
    require(acknowledgments.compactMap { ($0["requestId"] as? NSNumber)?.intValue } == [1,2], "visible panel acknowledges exact request IDs")
    readout.suspend()
    require(!readout.shown && !readout.window.isVisible && finishedCount == 0 && acknowledgments.last?["type"] as? String == "panel-hidden", "warm readout suspends without terminating")
    readout.receive(["type":"panel","text":"再次秒开","requestId":3])
    require(readout.shown && readout.window.isVisible && readout.window.windowNumber == window && (acknowledgments.last?["requestId"] as? NSNumber)?.intValue == 3, "warm readout reopens same native window")
    require(readout.rageToggle == nil, "quota-only panel keeps its original layout")
    readout.receive(["type":"panel","text":"测试","rageEnabled":false])
    require(readout.rageToggle?.state == .off, "rage checkbox starts off")
    readout.rageToggle?.performClick(nil)
    require(acknowledgments.last?["type"] as? String == "setRage" && acknowledgments.last?["enabled"] as? Bool == true, "rage checkbox updates the companion")
    readout.receive(["type":"panel","text":"测试","rageEnabled":true])
    require(readout.rageToggle?.state == .on, "rage checkbox restores saved selection")
    readout.idleTimer?.invalidate()
    readout.window.orderOut(nil)

    // Verify VS Code two-level cascading modelGroups menu and selectModel action
    var editorEvents = [Message]()
    let editorCompanion = Companion(host: "vscode", sender: { editorEvents.append($0) })
    defer { editorCompanion.stop() }
    editorCompanion.receive([
        "type": "menu",
        "model": "GPT-6.2-Astra",
        "quota": "每周剩余 70%",
        "quotaAction": false,
        "modelGroups": [[
            "id": "chatgpt",
            "label": "ChatGPT",
            "active": true,
            "models": [[
                "key": "codex/gpt-6.2-astra",
                "label": "GPT-6.2-Astra",
                "detail": "gpt-6.2-astra",
                "active": true
            ]]
        ]]
    ])
    editorCompanion.receive(["type": "menu", "quota": "每周剩余 69%"])
    require(editorCompanion.editorMenu?.modelGroups.count == 1, "partial menu update preserves modelGroups")
    let sub = editorCompanion.buildModelGroupsSubmenu(editorCompanion.editorMenu?.modelGroups ?? [])
    let modelMenuItem = sub?.items.first?.submenu?.items.first
    require(modelMenuItem != nil && sub?.items.first?.state == .on && modelMenuItem?.state == .on, "cascading NSMenu built with active state")
    if let item = modelMenuItem { editorCompanion.onSelectModelChoice(item) }
    require(editorEvents.last?["action"] as? String == "selectModel" && editorEvents.last?["key"] as? String == "codex/gpt-6.2-astra", "selectModel emitted")
}

@MainActor func main() -> Int32 {
    let args = Array(CommandLine.arguments.dropFirst())
    if args == ["--self-test"] { selfTest(); print("OK geometry, protocol and gestures"); return 0 }
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    if args == ["--ui-smoke"] {
        app.finishLaunching()
        selfTest()
        uiSmoke()
        print("OK native overlay, interaction, bubble layout, movement, visibility and quota panel")
        return 0
    }
    guard let i = args.firstIndex(of:"--host"), i + 1 < args.count else { return 2 }
    let host = args[i + 1], panelMode = args.contains("--panel"), keepWarm = args.contains("--keep-warm")
    guard ["codex","claude","vscode"].contains(host) || (host == "gemini" && panelMode) else { return 2 }
    let widget: Companion? = panelMode ? nil : Companion(host:host)
    let panel: Readout? = panelMode ? Readout(host:host, keepWarm:keepWarm) : nil
    app.finishLaunching()
    widget?.start()
    DispatchQueue.global(qos:.userInitiated).async {
        while let line = readLine() {
            guard let m = message(line) else { continue }
            RunLoop.main.perform(inModes: [.common]) {
                MainActor.assumeIsolated {
                    if let widget = widget { widget.receive(m) } else { panel?.receive(m) }
                }
            }
        }
        RunLoop.main.perform(inModes: [.common]) {
            MainActor.assumeIsolated {
                if widget != nil || keepWarm || panel?.shown != true { app.terminate(nil) }
            }
        }
    }
    app.run()
    widget?.stop()
    return 0
}

signal(SIGPIPE,SIG_IGN)
exit(MainActor.assumeIsolated { main() })
