// Natively Remote: a menu-bar helper that sends keyboard shortcuts on this Mac
// to the Natively Mobile web app on your phone.
//
//   Option+[   start / stop listening
//   Option+]   switch between "They're talking" and "I'm talking"
//   Option+P   select part of the screen and send it to the phone
//   Option+\   send the whole screen to the phone
//   Option+Up / Option+Down   scroll the answer on the phone
//
// It always shows its icon in the menu bar while running. macOS only; the
// phone app itself works without it.
import AppKit
import Carbon.HIToolbox

let relayBase = ProcessInfo.processInfo.environment["NATIVELY_REMOTE_URL"] ?? "https://natively-remote.ggcodedevelopment.workers.dev"

struct Shortcut {
    let id: UInt32
    let key: Int
    let label: String
    let title: String
}

let shortcuts = [
    Shortcut(id: 1, key: kVK_ANSI_LeftBracket, label: "⌥[", title: "Start / stop listening"),
    Shortcut(id: 2, key: kVK_ANSI_RightBracket, label: "⌥]", title: "Switch who is talking"),
    Shortcut(id: 3, key: kVK_ANSI_P, label: "⌥P", title: "Send a selected area"),
    Shortcut(id: 4, key: kVK_ANSI_Backslash, label: "⌥\\", title: "Send the whole screen"),
    Shortcut(id: 5, key: kVK_UpArrow, label: "⌥↑", title: "Scroll the answer up"),
    Shortcut(id: 6, key: kVK_DownArrow, label: "⌥↓", title: "Scroll the answer down"),
]

// The pairing code is the only thing linking this Mac to the phone. It is made
// once from the system's secure random source and kept in Application Support.
func loadOrCreateCode() -> String {
    let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("NativelyRemote")
    let file = dir.appendingPathComponent("pairing-code.txt")
    if let saved = try? String(contentsOf: file, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines),
       saved.range(of: "^[a-z0-9]{12}$", options: .regularExpression) != nil {
        return saved
    }
    let alphabet = Array("abcdefghjkmnpqrstuvwxyz23456789") // no look-alikes (0/o, 1/l/i)
    var rng = SystemRandomNumberGenerator()
    let code = String((0..<12).map { _ in alphabet.randomElement(using: &rng)! })
    try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    try? code.write(to: file, atomically: true, encoding: .utf8)
    return code
}

func pretty(_ code: String) -> String {
    stride(from: 0, to: code.count, by: 4).map { i -> String in
        let a = code.index(code.startIndex, offsetBy: i)
        return String(code[a..<code.index(a, offsetBy: min(4, code.count - i))])
    }.joined(separator: "-")
}

final class Remote: NSObject, NSApplicationDelegate {
    let code = loadOrCreateCode()
    var item: NSStatusItem!
    var statusLine: NSMenuItem!
    var clearTimer: Timer?

    func applicationDidFinishLaunching(_ note: Notification) {
        item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        item.button?.title = "N▸"
        item.button?.toolTip = "Natively Remote"

        let menu = NSMenu()
        statusLine = NSMenuItem(title: "Ready", action: nil, keyEquivalent: "")
        menu.addItem(statusLine)
        menu.addItem(.separator())
        let pair = NSMenuItem(title: "Pairing code: \(pretty(code))  (click to copy)", action: #selector(copyCode), keyEquivalent: "")
        pair.target = self
        menu.addItem(pair)
        menu.addItem(.separator())
        for s in shortcuts {
            let m = NSMenuItem(title: "\(s.label)   \(s.title)", action: #selector(menuFire(_:)), keyEquivalent: "")
            m.target = self
            m.tag = Int(s.id)
            menu.addItem(m)
        }
        menu.addItem(.separator())
        menu.addItem(NSMenuItem(title: "Quit Natively Remote", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"))
        item.menu = menu

        registerHotKeys()
    }

    func registerHotKeys() {
        var spec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        InstallEventHandler(GetApplicationEventTarget(), { _, event, userData in
            var hk = EventHotKeyID()
            GetEventParameter(event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID), nil, MemoryLayout<EventHotKeyID>.size, nil, &hk)
            let me = Unmanaged<Remote>.fromOpaque(userData!).takeUnretainedValue()
            DispatchQueue.main.async { me.fire(hk.id) }
            return noErr
        }, 1, &spec, Unmanaged.passUnretained(self).toOpaque(), nil)

        var failed: [String] = []
        for s in shortcuts {
            var ref: EventHotKeyRef?
            let status = RegisterEventHotKey(UInt32(s.key), UInt32(optionKey), EventHotKeyID(signature: OSType(0x4E52_4D54), id: s.id), GetApplicationEventTarget(), 0, &ref)
            if status != noErr { failed.append(s.label) }
        }
        if !failed.isEmpty { show("In use by another app: \(failed.joined(separator: " "))", sticky: true) }
        print(failed.isEmpty ? "shortcuts registered: \(shortcuts.map { $0.label }.joined(separator: " "))" : "shortcuts already taken: \(failed.joined(separator: " "))")
        fflush(stdout)
    }

    @objc func copyCode() {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(pretty(code), forType: .string)
        show("Pairing code copied")
    }

    @objc func menuFire(_ sender: NSMenuItem) { fire(UInt32(sender.tag)) }

    func fire(_ id: UInt32) {
        switch id {
        case 1: command("listen")
        case 2: command("speaker")
        case 3: screenshot(region: true)
        case 4: screenshot(region: false)
        case 5: command("up")
        case 6: command("down")
        default: break
        }
    }

    func show(_ text: String, sticky: Bool = false) {
        statusLine.title = text
        item.button?.title = "N▸ \(text)"
        clearTimer?.invalidate()
        if sticky { return }
        clearTimer = Timer.scheduledTimer(withTimeInterval: 3, repeats: false) { [weak self] _ in
            self?.item.button?.title = "N▸"
        }
    }

    func post(_ path: String, body: Data, type: String, done: String) {
        guard let url = URL(string: "\(relayBase)/r/\(code)/\(path)") else { return }
        var req = URLRequest(url: url, timeoutInterval: 15)
        req.httpMethod = "POST"
        req.setValue(type, forHTTPHeaderField: "Content-Type")
        URLSession.shared.uploadTask(with: req, from: body) { data, response, error in
            var message = done
            if let error = error {
                message = "Not sent: \(error.localizedDescription)"
            } else if (response as? HTTPURLResponse)?.statusCode != 200 {
                message = "Not sent: relay error \((response as? HTTPURLResponse)?.statusCode ?? 0)"
            } else if let data = data, let reply = try? JSONSerialization.jsonObject(with: data) as? [String: Any], (reply["phones"] as? Int ?? 0) == 0 {
                message = "Phone is not connected"
            }
            DispatchQueue.main.async { self.show(message) }
        }.resume()
    }

    func command(_ name: String) {
        let body = try! JSONSerialization.data(withJSONObject: ["cmd": name])
        post("cmd", body: body, type: "application/json", done: ["listen": "Listen toggled", "speaker": "Speaker switched", "up": "Scrolled up", "down": "Scrolled down"][name] ?? "Sent")
    }

    func run(_ tool: String, _ args: [String]) -> Bool {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: tool)
        p.arguments = args
        p.standardOutput = FileHandle.nullDevice
        p.standardError = FileHandle.nullDevice
        do { try p.run() } catch { return false }
        p.waitUntilExit()
        return p.terminationStatus == 0
    }

    func screenshot(region: Bool) {
        DispatchQueue.global(qos: .userInitiated).async {
            let tmp = FileManager.default.temporaryDirectory
            let raw = tmp.appendingPathComponent("natively-remote-\(UUID().uuidString).png")
            let jpg = raw.deletingPathExtension().appendingPathExtension("jpg")
            defer { try? FileManager.default.removeItem(at: raw); try? FileManager.default.removeItem(at: jpg) }

            // -i lets you drag out an area (Esc cancels); -x is silent; -m is the main display.
            _ = self.run("/usr/sbin/screencapture", (region ? ["-i"] : ["-m"]) + ["-x", "-t", "png", raw.path])
            guard FileManager.default.fileExists(atPath: raw.path) else {
                if !region { DispatchQueue.main.async { self.show("No screenshot: allow Screen Recording", sticky: true) } }
                return
            }
            // Shrink until it fits in one relay message (under 1 MB).
            var data: Data?
            for (side, quality) in [("1568", "70"), ("1280", "55"), ("1024", "40")] {
                guard self.run("/usr/bin/sips", ["-Z", side, "-s", "format", "jpeg", "-s", "formatOptions", quality, raw.path, "--out", jpg.path]) else { break }
                data = try? Data(contentsOf: jpg)
                if let d = data, d.count < 950_000 { break }
            }
            guard let image = data, image.count < 950_000 else {
                DispatchQueue.main.async { self.show("Screenshot could not be prepared") }
                return
            }
            self.post("shot", body: image, type: "image/jpeg", done: "Screenshot sent")
        }
    }
}

let app = NSApplication.shared
let delegate = Remote()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
