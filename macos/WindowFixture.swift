import AppKit
import CoreGraphics
import Foundation

// A real app activated by Launch Services. It observes only its own window bounds and
// those of the widget process given by the test. No titles, pixels or input hooks.
@MainActor final class WindowFixture {
    let folder: URL
    let windows: [NSWindow]
    let screen: CGRect
    var timer: Timer?
    var last = 0
    var lastRequestAt = ProcessInfo.processInfo.systemUptime

    init(_ folder: URL, _ screen: CGRect) {
        self.folder = folder
        self.screen = screen
        NSWindow.allowsAutomaticWindowTabbing = false
        let width = min(410, screen.width * 0.48), height = min(290, screen.height * 0.52)
        let positions: [CGFloat] = [0.12, 0.75]
        self.windows = positions.enumerated().map { i, fraction in
            let rect = CGRect(x: screen.minX + (screen.width - width) * fraction,
                              y: screen.minY + (screen.height - height - 36) * fraction,
                              width: width, height: height)
            let window = NSWindow(contentRect: rect, styleMask: [.titled,.miniaturizable,.closable],
                                  backing: .buffered, defer: false)
            window.title = "Jimi fixture \(i + 1)"
            window.animationBehavior = .none
            window.isReleasedWhenClosed = false
            return window
        }
    }

    func write(_ name: String, _ row: [String:Any]) throws {
        let data = try JSONSerialization.data(withJSONObject: row)
        try data.write(to: folder.appendingPathComponent(name), options: .atomic)
    }

    func front(_ index: Int) {
        let window = windows[index]
        if window.isMiniaturized { window.deminiaturize(nil) }
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
    }

    func start() throws {
        windows[1].orderFront(nil)
        front(0)
        try write("ready.json", ["pid": ProcessInfo.processInfo.processIdentifier,
                                  "bundleId": Bundle.main.bundleIdentifier ?? "",
                                  "ids": windows.map { $0.windowNumber }])
        timer = Timer.scheduledTimer(withTimeInterval: 0.045, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.poll() }
        }
    }

    func snapshot(_ widgetPID: Int32) -> [String:Any] {
        let mine = ProcessInfo.processInfo.processIdentifier
        var hosts = [[String:Any]](), overlays = [[String:Any]]()
        let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly,.excludeDesktopElements], kCGNullWindowID)
            as? [[String:Any]] ?? []
        for row in list {
            guard let pid = (row[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
                  pid == mine || pid == widgetPID,
                  let number = (row[kCGWindowNumber as String] as? NSNumber)?.intValue,
                  let bounds = row[kCGWindowBounds as String] as? NSDictionary,
                  let r = CGRect(dictionaryRepresentation: bounds as CFDictionary) else { continue }
            let result: [String:Any] = ["id":number,"x":r.minX,"y":r.minY,"w":r.width,"h":r.height]
            if pid == mine {
                if windows.contains(where: { $0.windowNumber == number }) { hosts.append(result) }
            } else { overlays.append(result) }
        }
        return ["hosts":hosts,"panels":overlays, "ids":windows.map { $0.windowNumber }, "minimized":windows.map { $0.isMiniaturized },
                "foreground":NSWorkspace.shared.frontmostApplication?.processIdentifier == mine]
    }

    func poll() {
        if !FileManager.default.fileExists(atPath: folder.path) || ProcessInfo.processInfo.systemUptime - lastRequestAt > 90 {
            timer?.invalidate()
            NSApp.terminate(nil)
            return
        }
        guard let data = try? Data(contentsOf: folder.appendingPathComponent("request.json")),
              let row = (try? JSONSerialization.jsonObject(with: data)) as? [String:Any],
              let sequence = row["id"] as? Int, sequence > last,
              let op = row["op"] as? String else { return }
        last = sequence
        lastRequestAt = ProcessInfo.processInfo.systemUptime
        let index = row["index"] as? Int ?? 0
        guard windows.indices.contains(index) else { return }
        switch op {
        case "front": front(index)
        case "move":
            let f = windows[index].frame
            windows[index].setFrameOrigin(CGPoint(x: screen.minX + (screen.width - f.width) * 0.38,
                                                   y: screen.minY + (screen.height - f.height) * 0.42))
        case "minimize": windows[index].miniaturize(nil)
        case "snapshot", "quit": break
        default: return
        }
        let widgetPID = (row["widgetPID"] as? NSNumber)?.int32Value ?? -1
        var reply = snapshot(widgetPID)
        reply["id"] = sequence
        try? write("response.json", reply)
        if op == "quit" { timer?.invalidate(); NSApp.terminate(nil) }
    }
}

@MainActor func runFixture() -> Int32 {
    guard CommandLine.arguments.count == 2 else { return 2 }
    let app = NSApplication.shared
    app.setActivationPolicy(.regular)
    app.finishLaunching()
    guard let screen = NSScreen.screens.first?.visibleFrame else { return 3 }
    let fixture = WindowFixture(URL(fileURLWithPath: CommandLine.arguments[1]), screen)
    do { try fixture.start() } catch { return 4 }
    withExtendedLifetime(fixture) { app.run() }
    return 0
}

exit(MainActor.assumeIsolated { runFixture() })
