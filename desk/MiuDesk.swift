// MiuDesk: the one process on this Mac that holds the Screen Recording and Accessibility
// grants. Anything running as this user (the harness, a Worker, a person over SSH) sees and
// operates the desktop through it with `miu-desk`, without grants of its own.
//
// The unit of work is a window, not the screen:
//   apps                      which apps are running and which windows they have
//   state <window>            a screenshot of that window plus its accessibility tree as text,
//                             every line carrying an [index]
//   click / type / set / ...  act on an [index] from the latest state of that window, or on a
//                             coordinate in that window's screenshot
// Acting on an index goes through the accessibility API where the element supports it (no
// pointer, no focus needed); coordinates and typing fall back to synthetic input events, for
// which the window is brought to the front first. Window 0 is the whole main display, for
// things that are not an app window (system dialogs, the login screen).
//
// Indexes are stable: an element keeps its [index] from one state to the next for as long as
// it exists, so a caller can compare two states line by line and keep using an index it saw.
//
// Some apps are off limits (terminals, the keychain, System Settings by default; see `policy`),
// and password fields are refused by default unless the owner is typing during hand-off or the
// caller explicitly opts in with `allowPassword: true` for owner-provided credentials.
//
// Protocol: a Unix socket only this user can open; one JSON object per connection, one reply.
// The binary is signed with a fixed identity so that rebuilding it keeps the grants.

import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import CoreMedia
import ImageIO
import ScreenCaptureKit
import VideoToolbox

let maxFrameWidth = 1600.0
let maxElements = 600
let maxTreeChars = 60_000

struct Fail: Error {
    let message: String
    let code: String?
    init(message: String, code: String? = nil) { self.message = message; self.code = code }
}

// MARK: - small helpers

func run(_ path: String, _ args: [String]) -> (Int32, String) {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: path)
    p.arguments = args
    let pipe = Pipe()
    p.standardError = pipe
    p.standardOutput = pipe
    do { try p.run() } catch { return (-1, "\(error)") }
    p.waitUntilExit()
    let out = String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
    return (p.terminationStatus, out.trimmingCharacters(in: .whitespacesAndNewlines))
}

func needAX() throws {
    if !AXIsProcessTrusted() { throw Fail(message: "Accessibility is not granted to MiuDesk (System Settings > Privacy & Security > Accessibility)") }
}

func needScreen() throws {
    if !CGPreflightScreenCaptureAccess() {
        throw Fail(message: "Screen Recording is not granted to MiuDesk (System Settings > Privacy & Security > Screen & System Audio Recording)")
    }
}

func clip(_ s: String, _ n: Int) -> String {
    let flat = s.replacingOccurrences(of: "\n", with: "⏎ ")
    return flat.count > n ? String(flat.prefix(n)) + "…" : flat
}

// MARK: - windows

struct Win {
    let id: Int
    let pid: pid_t
    let app: String
    let title: String
    let bounds: CGRect   // screen points, origin top-left of the main display
    let layer: Int
}

let noiseOwners: Set<String> = ["Window Server", "Dock", "Control Center", "SystemUIServer", "Spotlight", "Notification Center", "WindowManager", "Wallpaper", "MiuDesk"]

func windows() -> [Win] {
    guard let raw = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return [] }
    var out: [Win] = []
    for w in raw {
        guard let id = w[kCGWindowNumber as String] as? Int, let pid = w[kCGWindowOwnerPID as String] as? Int,
              let b = w[kCGWindowBounds as String] as? [String: Any], let rect = CGRect(dictionaryRepresentation: b as CFDictionary) else { continue }
        let owner = w[kCGWindowOwnerName as String] as? String ?? "?"
        if noiseOwners.contains(owner) || rect.width < 60 || rect.height < 40 { continue }
        if let alpha = w[kCGWindowAlpha as String] as? Double, alpha < 0.05 { continue }
        out.append(Win(id: id, pid: pid_t(pid), app: owner, title: w[kCGWindowName as String] as? String ?? "", bounds: rect, layer: w[kCGWindowLayer as String] as? Int ?? 0))
    }
    return out   // front to back
}

func mainDisplay() -> CGRect { CGDisplayBounds(CGMainDisplayID()) }

func findWindow(_ id: Int) throws -> Win {
    if id == 0 { return Win(id: 0, pid: 0, app: "screen", title: "whole display", bounds: mainDisplay(), layer: 0) }
    guard let w = windows().first(where: { $0.id == id }) else { throw Fail(message: "no window \(id) on screen now; run `apps` for the current list") }
    return w
}

// Screenshots are handed out at most maxFrameWidth wide; `scale` converts a coordinate in that
// frame back to screen points.
func frame(of w: Win) -> (w: Int, h: Int, scale: Double) {
    let fw = min(Double(w.bounds.width), maxFrameWidth)
    let scale = Double(w.bounds.width) / fw
    return (Int(fw.rounded()), Int((Double(w.bounds.height) / scale).rounded()), scale)
}

func screenPoint(_ w: Win, _ x: Double, _ y: Double) -> CGPoint {
    let f = frame(of: w)
    let px = Double(w.bounds.minX) + min(max(x, 0), Double(f.w - 1)) * f.scale
    let py = Double(w.bounds.minY) + min(max(y, 0), Double(f.h - 1)) * f.scale
    return CGPoint(x: px, y: py)
}

// MARK: - accessibility

func attr(_ e: AXUIElement, _ name: String) -> AnyObject? {
    var v: CFTypeRef?
    return AXUIElementCopyAttributeValue(e, name as CFString, &v) == .success ? v : nil
}

func axString(_ e: AXUIElement, _ name: String) -> String {
    guard let v = attr(e, name) else { return "" }
    if let s = v as? String { return s }
    if let n = v as? NSNumber { return n.stringValue }
    return ""
}

func axFrame(_ e: AXUIElement) -> CGRect? {
    guard let p = attr(e, "AXPosition"), let s = attr(e, "AXSize"), CFGetTypeID(p) == AXValueGetTypeID(), CFGetTypeID(s) == AXValueGetTypeID() else { return nil }
    var pt = CGPoint.zero, sz = CGSize.zero
    guard AXValueGetValue(p as! AXValue, .cgPoint, &pt), AXValueGetValue(s as! AXValue, .cgSize, &sz) else { return nil }
    return CGRect(origin: pt, size: sz)
}

func axActions(_ e: AXUIElement) -> [String] {
    var names: CFArray?
    guard AXUIElementCopyActionNames(e, &names) == .success, let list = names as? [String] else { return [] }
    return list
}

func axChildren(_ e: AXUIElement) -> [AXUIElement] { (attr(e, "AXChildren") as? [AXUIElement]) ?? [] }

// Chromium-based apps (Electron, Feishu, Chrome itself) build the accessibility tree of their web
// content only once a client asks for it; until then a window ends at an empty web view. Setting
// AXManualAccessibility is how a client asks. Apps that do not know the attribute ignore it.
var askedForTree = Set<pid_t>()

func axApp(_ pid: pid_t) -> AXUIElement {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 1.5)
    if askedForTree.insert(pid).inserted {
        // Feishu answers both calls with an error and builds the tree all the same, so the
        // results are not a signal. The second attribute is the one VoiceOver sets; older
        // Chromium builds listen only for it.
        if AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue) != .success {
            AXUIElementSetAttributeValue(app, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
        }
        usleep(800_000)   // the app builds the tree after the request
    }
    return app
}

// The accessibility window that is the given on-screen window: matched by frame, since the
// public API has no window-number lookup.
func axWindow(_ w: Win) -> AXUIElement? {
    let app = axApp(w.pid)
    let list = (attr(app, "AXWindows") as? [AXUIElement]) ?? []
    var best: AXUIElement?, bestDelta = 40.0
    for el in list {
        guard let f = axFrame(el) else { continue }
        let d = abs(f.minX - w.bounds.minX) + abs(f.minY - w.bounds.minY) + abs(f.width - w.bounds.width) + abs(f.height - w.bounds.height)
        if d < bestDelta { best = el; bestDelta = d }
    }
    return best ?? (attr(app, "AXFocusedWindow") as! AXUIElement?) ?? list.first
}

let alwaysShown: Set<String> = ["AXButton", "AXTextField", "AXTextArea", "AXSecureTextField", "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXMenuButton",
                                "AXLink", "AXSlider", "AXComboBox", "AXSearchField", "AXSwitch", "AXToggle", "AXDisclosureTriangle", "AXIncrementor", "AXTab", "AXMenuItem"]
let mainActions: Set<String> = ["AXPress", "AXShowMenu", "AXPick", "AXConfirm", "AXIncrement", "AXDecrement", "AXOpen"]

struct AXKey: Hashable {
    let el: AXUIElement
    static func == (a: AXKey, b: AXKey) -> Bool { CFEqual(a.el, b.el) }
    func hash(into h: inout Hasher) { h.combine(CFHash(el)) }
}
struct Snapshot { var elements: [Int: AXUIElement] = [:]; var ids: [AXKey: Int] = [:]; var next = 1; var win: Win }
var snapshots: [Int: Snapshot] = [:]
var lastNodes: [[String: Any]] = []

func tree(_ w: Win, skipWeb: Bool = false) throws -> String {
    try needAX()
    let roots: [AXUIElement]
    if w.id == 0 {
        // Whole display: the frontmost app's windows, plus system dialogs that own a window.
        var seen = Set<pid_t>(), list: [AXUIElement] = []
        for x in windows() where seen.insert(x.pid).inserted { if let el = axWindow(x) { list.append(el) } }
        roots = list
    } else {
        guard let el = axWindow(w) else { throw Fail(message: "\(w.app) exposes no accessibility window; use the screenshot and coordinates") }
        roots = [el]
    }
    let f = frame(of: w)
    let old = snapshots[w.id]
    var snap = Snapshot(next: old?.next ?? 1, win: w)
    var nodes: [[String: Any]] = []
    var lines: [String] = []
    var chars = 0
    var truncated = false

    func walk(_ e: AXUIElement, _ depth: Int) {
        if snap.elements.count >= maxElements || chars >= maxTreeChars { truncated = true; return }
        if depth > 40 { return }
        let role = axString(e, "AXRole")
        if role == "AXRuler" { return }   // dozens of tab-stop markers nobody acts on
        if skipWeb && role == "AXWebArea" { return }
        let rect = axFrame(e)
        if let rect, depth > 0, !rect.intersects(w.bounds) || rect.width < 1 || rect.height < 1 { return }
        let title = axString(e, "AXTitle"), desc = axString(e, "AXDescription")
        let secure = isSecure(e)
        var value = secure ? (axString(e, "AXValue").isEmpty ? "" : "••••") : axString(e, "AXValue")
        if role == "AXStaticText", value == title { value = "" }
        let actions = axActions(e)
        let shown = depth == 0 || secure || alwaysShown.contains(role) || !title.isEmpty || !desc.isEmpty || !value.isEmpty || !mainActions.isDisjoint(with: actions)
        var next = depth
        if shown {
            let key = AXKey(el: e)
            var id = old?.ids[key] ?? 0
            if id == 0 || snap.elements[id] != nil { id = snap.next; snap.next += 1 }
            let shortRole = secure ? "SecureTextField" : (role.hasPrefix("AX") ? String(role.dropFirst(2)) : role)
            var node: [String: Any] = ["id": id, "depth": min(depth, 20), "role": shortRole]
            if !title.isEmpty { node["title"] = clip(title, 80) }
            if !desc.isEmpty, desc != title { node["desc"] = clip(desc, 60) }
            if !value.isEmpty { node["value"] = clip(value, 120) }
            var line = String(repeating: " ", count: min(depth, 20)) + "[\(id)] \(shortRole)"
            if !title.isEmpty { line += " \"\(clip(title, 80))\"" }
            if !desc.isEmpty, desc != title { line += " (\(clip(desc, 60)))" }
            if !value.isEmpty { line += " value=\"\(clip(value, 120))\"" }
            if let rect {
                let x = Int(((Double(rect.minX) - Double(w.bounds.minX)) / f.scale).rounded()), y = Int(((Double(rect.minY) - Double(w.bounds.minY)) / f.scale).rounded())
                let rw = Int((Double(rect.width) / f.scale).rounded()), rh = Int((Double(rect.height) / f.scale).rounded())
                line += " @\(x),\(y) \(rw)×\(rh)"
                node["x"] = x; node["y"] = y; node["w"] = rw; node["h"] = rh
            }
            if (attr(e, "AXEnabled") as? Bool) == false { line += " disabled"; node["disabled"] = true }
            if (attr(e, "AXFocused") as? Bool) == true { line += " focused"; node["focused"] = true }
            let extra = actions.filter { $0 != "AXPress" && $0 != "AXShowMenu" && !$0.contains("\n") }.map { $0.hasPrefix("AX") ? String($0.dropFirst(2)) : $0 }
            if !extra.isEmpty { line += " actions:" + extra.prefix(4).joined(separator: ","); node["actions"] = Array(extra.prefix(4)) }
            if actions.contains("AXPress") { node["press"] = true }
            snap.elements[id] = e
            snap.ids[key] = id
            nodes.append(node)
            lines.append(line)
            chars += line.count + 1
            next = depth + 1
        }
        for c in axChildren(e) { walk(c, next) }
    }
    for r in roots { walk(r, 0) }
    snapshots[w.id] = snap
    if snapshots.count > 40 { let live = Set(windows().map { $0.id }); for k in snapshots.keys where k != 0 && !live.contains(k) { snapshots[k] = nil } }
    lastNodes = nodes
    if truncated { lines.append("… tree cut at \(snap.elements.count) elements; act on what is listed, scroll, then take a new state") }
    return lines.joined(separator: "\n")
}

func element(_ req: [String: Any], _ w: Win) throws -> AXUIElement {
    guard let i = req["index"] as? Int else { throw Fail(message: "needs index") }
    guard let snap = snapshots[w.id] else { throw Fail(message: "no state taken for window \(w.id) yet; run `state \(w.id)` first") }
    guard let el = snap.elements[i] else { throw Fail(message: "element \(i) is not in the latest state of window \(w.id) (it may have gone); take a new state") }
    return el
}

// MARK: - policy

// Apps nobody operates through the bridge unless the owner says otherwise in config.json:
//   "desk": { "deny": ["bundle.id", ...] }   replaces this list
//   "desk": { "allow": ["bundle.id", ...] }  if present and not empty, only these may be operated
// A guard against mistakes and against text on screen talking the agent into something, not a
// wall: a process running as this user has other ways to do harm.
// It is about what agents do. A window handed to the owner is the owner's own hand on their own
// Mac, so a hand-off may open any app, these included, and the owner's input reaches it.
let defaultDeny = ["com.apple.Terminal", "com.googlecode.iterm2", "dev.warp.Warp-Stable", "com.mitchellh.ghostty", "net.kovidgoyal.kitty", "io.alacritty",
                   "com.apple.keychainaccess", "com.apple.Passwords", "com.apple.systempreferences", "com.apple.SecurityAgent",
                   "com.1password.1password", "com.bitwarden.desktop"]
var configPath = ""

func policy() -> (deny: Set<String>, allow: Set<String>) {
    var deny = defaultDeny, allow: [String] = []
    if let data = FileManager.default.contents(atPath: configPath), let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let desk = obj["desk"] as? [String: Any] {
        if let d = desk["deny"] as? [String] { deny = d }
        if let a = desk["allow"] as? [String] { allow = a }
    }
    return (Set(deny.map { $0.lowercased() }), Set(allow.map { $0.lowercased() }))
}

func guardApp(_ pid: pid_t) throws {
    if ownerInput { return }   // part of a hand-off: the owner's window, the owner's input
    guard pid != 0, let app = NSRunningApplication(processIdentifier: pid) else { return }
    let id = (app.bundleIdentifier ?? "").lowercased(), name = app.localizedName ?? "this app"
    let p = policy()
    if p.deny.contains(id) { throw Fail(message: "\(name) is off limits: the owner has not opened it to agents (terminals, password stores and system settings are closed by default). The owner can do a step in it themselves: handOff(app, reason) gives them the window.", code: "off_limits") }
    if !p.allow.isEmpty, !p.allow.contains(id) { throw Fail(message: "\(name) (\(id)) is not on the owner's list of apps agents may operate (desk.allow in config.json). Ask the owner.", code: "off_limits") }
}

// For the whole display (window 0) there is no one app: go by what would receive the input.
func guardTarget(_ w: Win, at p: CGPoint? = nil) throws {
    if w.id != 0 { try guardApp(w.pid); return }
    if let p, let top = windows().first(where: { $0.bounds.contains(p) }) { try guardApp(top.pid); return }
    if let front = NSWorkspace.shared.frontmostApplication { try guardApp(front.processIdentifier) }
}

let handOff = "It is a password field. Passwords require explicit owner authorization: hand this step to the owner (handOff()), or pass allowPassword: true when the owner explicitly provided the credential and asked you to enter it."

func isSecure(_ e: AXUIElement) -> Bool { axString(e, "AXRole") == "AXSecureTextField" || axString(e, "AXSubrole") == "AXSecureTextField" }

// Refuses when the keyboard focus of the app that would get the keys is in a password field,
// unless ownerInput is active (hand-off) or the caller explicitly passed allowPassword: true
// (only for credentials the owner explicitly provided and authorized entering).
var ownerInput = false

func guardFocus(_ w: Win, allowPassword: Bool = false) throws {
    if ownerInput || allowPassword { return }
    let pid = w.id != 0 ? w.pid : (NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0)
    guard pid != 0, let f = attr(axApp(pid), "AXFocusedUIElement") else { return }
    if CFGetTypeID(f) == AXUIElementGetTypeID(), isSecure(f as! AXUIElement) { throw Fail(message: handOff, code: "password") }
}

// MARK: - input events

let source = CGEventSource(stateID: .hidSystemState)
// Where synthetic events go: nil = the system's input stream (whatever is in front gets them);
// a pid = straight to that process, which may be in the background.
var eventPid: pid_t?

/// The gap an app needs between synthetic events. The owner's own input comes one event at a
/// time already spaced by their hands, so it gets a fraction of it.
func pause(_ ms: UInt32) { usleep((ownerInput ? max(1, ms / 6) : ms) * 1000) }

func post(_ e: CGEvent?) throws {
    guard let e else { throw Fail(message: "could not create the event") }
    if let pid = eventPid { e.postToPid(pid) } else { e.post(tap: .cghidEventTap) }
    pause(12)
}

// Chooses how the events of this request are delivered and returns a word for the receipt.
func aim(_ w: Win, _ req: [String: Any]) -> String {
    if (req["background"] as? Bool) == true, w.id != 0 {
        eventPid = w.pid
        return "sent to the app in the background"
    }
    eventPid = nil
    bringToFront(w)
    return "window brought to the front"
}

// Raw events go to whatever is in front, so the target window is brought there first.
func bringToFront(_ w: Win) {
    guard w.id != 0 else { return }
    if NSWorkspace.shared.frontmostApplication?.processIdentifier == w.pid, windows().first(where: { $0.layer == 0 })?.id == w.id { return }
    if let el = axWindow(w) {
        AXUIElementPerformAction(el, "AXRaise" as CFString)
        AXUIElementSetAttributeValue(el, "AXMain" as CFString, kCFBooleanTrue)
    }
    AXUIElementSetAttributeValue(axApp(w.pid), "AXFrontmost" as CFString, kCFBooleanTrue)
    NSRunningApplication(processIdentifier: w.pid)?.activate(options: [])
    usleep(200_000)
}

func mouseClick(_ p: CGPoint, right: Bool, count: Int) throws {
    try post(CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: p, mouseButton: .left))
    pause(60)
    for n in 1...count {
        let down = CGEvent(mouseEventSource: source, mouseType: right ? .rightMouseDown : .leftMouseDown, mouseCursorPosition: p, mouseButton: right ? .right : .left)
        let up = CGEvent(mouseEventSource: source, mouseType: right ? .rightMouseUp : .leftMouseUp, mouseCursorPosition: p, mouseButton: right ? .right : .left)
        down?.setIntegerValueField(.mouseEventClickState, value: Int64(n))
        up?.setIntegerValueField(.mouseEventClickState, value: Int64(n))
        try post(down)
        pause(30)
        try post(up)
        pause(60)
    }
}

let keyCodes: [String: CGKeyCode] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12, "w": 13, "e": 14, "r": 15,
    "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29,
    "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44,
    "n": 45, "m": 46, ".": 47, "`": 50,
    "return": 36, "enter": 36, "tab": 48, "space": 49, "delete": 51, "backspace": 51, "escape": 53, "esc": 53,
    "forwarddelete": 117, "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
    "left": 123, "right": 124, "down": 125, "up": 126,
    "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
]

func pressKey(_ code: CGKeyCode, _ flags: CGEventFlags) throws {
    for down in [true, false] {
        let e = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down)
        e?.flags = flags
        try post(e)
    }
}

func typeEvents(_ text: String) throws {
    for ch in text {
        if ch == "\n" { try pressKey(36, []); continue }
        let units = Array(String(ch).utf16)
        for down in [true, false] {
            let e = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down)
            e?.flags = []
            e?.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
            try post(e)
        }
    }
}

// MARK: - commands

func status() -> [String: Any] {
    let d = mainDisplay()
    return ["ok": true, "accessibility": AXIsProcessTrusted(), "screenRecording": CGPreflightScreenCaptureAccess(),
            "display": "\(Int(d.width))×\(Int(d.height)) points", "pid": Int(getpid())]
}

// NSWorkspace refreshes its list of running apps from the main run loop, and this process
// spends its life blocked in accept(). Without a turn of the run loop the list stays as it was
// when the helper started: an app that was quit and opened again keeps its old process id.
func runningApps() -> [NSRunningApplication] {
    RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.03))
    return NSWorkspace.shared.runningApplications.filter { !$0.isTerminated }
}

func apps() -> [String: Any] {
    let wins = windows()
    var lines: [String] = []
    for app in runningApps() where app.activationPolicy == .regular {
        let name = app.localizedName ?? "?"
        lines.append("\(name)  (\(app.bundleIdentifier ?? "no bundle id"))\(app.isActive ? "  frontmost" : "")")
        for w in wins where w.pid == app.processIdentifier {
            lines.append("  window \(w.id)  \(Int(w.bounds.width))×\(Int(w.bounds.height))  \(w.title.isEmpty ? "(untitled)" : clip(w.title, 70))")
        }
    }
    let regular = Set(runningApps().filter { $0.activationPolicy == .regular }.map { $0.processIdentifier })
    let others = wins.filter { !regular.contains($0.pid) }
    if !others.isEmpty {
        lines.append("other windows (system dialogs, helpers):")
        for w in others { lines.append("  window \(w.id)  \(w.app)  \(Int(w.bounds.width))×\(Int(w.bounds.height))  \(clip(w.title, 60))") }
    }
    return ["ok": true, "text": lines.joined(separator: "\n")]
}

// The window server's own picture of a window, taken in this process: a few tens of milliseconds
// where starting screencapture and sips takes a few hundred. The SDK no longer declares the
// function, so it is looked up by name; when that fails, capture() falls back to the commands.
private typealias WindowImageFn = @convention(c) (CGRect, UInt32, UInt32, UInt32) -> Unmanaged<CGImage>?
private let windowImage: WindowImageFn? = {
    guard let sym = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "CGWindowListCreateImage") else { return nil }
    return unsafeBitCast(sym, to: WindowImageFn.self)
}()

/// `native`: keep the screen's own pixels (twice the points on a Retina screen), for a person to look at.
/// Otherwise one pixel per point, so a point in the picture is a point on the screen.
func captureDirect(_ w: Win, _ path: String, _ pw: Int, _ ph: Int, native: Bool) -> Bool {
    guard let fn = windowImage, pw > 0, ph > 0 else { return false }
    let shot = w.id == 0
        ? fn(CGDisplayBounds(CGMainDisplayID()), CGWindowListOption.optionOnScreenOnly.rawValue, kCGNullWindowID, 0)
        : fn(CGRect.null, CGWindowListOption.optionIncludingWindow.rawValue, UInt32(w.id), CGWindowImageOption.boundsIgnoreFraming.rawValue)
    guard let image = shot?.takeRetainedValue(), image.width > 1 else { return false }
    let fw = native ? image.width : pw, fh = native ? image.height : ph
    guard let ctx = CGContext(data: nil, width: fw, height: fh, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return false }
    ctx.interpolationQuality = .medium
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: fw, height: fh))
    guard let small = ctx.makeImage(),
          let dest = CGImageDestinationCreateWithURL(URL(fileURLWithPath: path) as CFURL, "public.jpeg" as CFString, 1, nil) else { return false }
    CGImageDestinationAddImage(dest, small, [kCGImageDestinationLossyCompressionQuality: native ? 0.6 : 0.7] as CFDictionary)
    return CGImageDestinationFinalize(dest)
}

// For a hand-off: the screen's own pixels, and after the first picture only the part that changed.
// A blinking cursor or a typed letter is then a few kilobytes instead of the whole window.
// `key` names who is watching (each keeps its own "last picture"); `full` asks for all of it again.
// Returns pixelW, pixelH and either same (nothing changed, no file written) or patch [x, y, w, h]
// in pixels from the top-left, whose picture is at `path`. nil: could not take the picture this way.
var lastPictures: [String: (w: Int, h: Int, rowBytes: Int, data: Data)] = [:]

/// Composites the live macOS cursor onto a hand-off capture context (`CGWindowListCreateImage`
/// omits the hardware cursor plane). Returns the cursor's window-relative point when inside bounds.
@discardableResult
func drawCursor(in ctx: CGContext, window w: Win, pw: Int, ph: Int) -> [Int]? {
    guard let loc = CGEvent(source: nil)?.location, w.bounds.width > 0, w.bounds.height > 0 else { return nil }
    guard w.bounds.insetBy(dx: -48, dy: -48).contains(loc) else { return nil }
    let rx = Double(loc.x - w.bounds.minX), ry = Double(loc.y - w.bounds.minY)
    let sx = Double(pw) / Double(w.bounds.width), sy = Double(ph) / Double(w.bounds.height)
    let tipX = rx * sx, tipY = ry * sy
    let inBounds = w.bounds.contains(loc) ? [Int(rx.rounded()), Int(ry.rounded())] : nil

    if let cur = NSCursor.currentSystem, cur.image.size.width > 0, cur.image.size.height > 0 {
        let cw = Double(cur.image.size.width) * sx, ch = Double(cur.image.size.height) * sy
        var proposed = CGRect(x: 0, y: 0, width: cw, height: ch)
        if let cg = cur.image.cgImage(forProposedRect: &proposed, context: nil, hints: nil) {
            let left = tipX - Double(cur.hotSpot.x) * sx
            let top = tipY - Double(cur.hotSpot.y) * sy
            let rect = CGRect(x: left, y: Double(ph) - top - ch, width: cw, height: ch)
            ctx.saveGState()
            ctx.interpolationQuality = .high
            ctx.draw(cg, in: rect)
            ctx.restoreGState()
            return inBounds
        }
    }
    // Crisp vector arrow fallback when the system cursor bitmap is unavailable.
    let s = max(1.0, (sx + sy) / 2.0)
    let pts: [(Double, Double)] = [(0, 0), (0, 17), (4.2, 13.4), (7.2, 19.6), (9.6, 18.5), (6.6, 12.2), (12.2, 12.2)]
    ctx.saveGState()
    ctx.beginPath()
    for (i, p) in pts.enumerated() {
        let pt = CGPoint(x: tipX + p.0 * s, y: Double(ph) - (tipY + p.1 * s))
        if i == 0 { ctx.move(to: pt) } else { ctx.addLine(to: pt) }
    }
    ctx.closePath()
    ctx.setFillColor(CGColor(gray: 0.05, alpha: 1))
    ctx.setStrokeColor(CGColor(gray: 1, alpha: 1))
    ctx.setLineWidth(1.5 * s)
    ctx.setLineJoin(.round)
    ctx.drawPath(using: .fillStroke)
    ctx.restoreGState()
    return inBounds
}

func captureDelta(_ w: Win, _ path: String, key: String, full: Bool) -> [String: Any]? {
    guard let fn = windowImage else { return nil }
    let shot = w.id == 0
        ? fn(CGDisplayBounds(CGMainDisplayID()), CGWindowListOption.optionOnScreenOnly.rawValue, kCGNullWindowID, 0)
        : fn(CGRect.null, CGWindowListOption.optionIncludingWindow.rawValue, UInt32(w.id), CGWindowImageOption.boundsIgnoreFraming.rawValue)
    guard let image = shot?.takeRetainedValue(), image.width > 1 else { return nil }
    let pw = image.width, ph = image.height
    guard let ctx = CGContext(data: nil, width: pw, height: ph, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue),
          let base = ctx.data else { return nil }
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: pw, height: ph))
    let cursor = drawCursor(in: ctx, window: w, pw: pw, ph: ph)
    let rowBytes = ctx.bytesPerRow
    var x0 = 0, y0 = 0, x1 = pw, y1 = ph   // the changed box, x1 and y1 exclusive
    if !full, let prev = lastPictures[key], prev.w == pw, prev.h == ph, prev.rowBytes == rowBytes {
        let same: Bool = prev.data.withUnsafeBytes { old in
            guard let o = old.baseAddress else { return false }
            let row = { (y: Int) in memcmp(base + y * rowBytes, o + y * rowBytes, pw * 4) != 0 }
            var top = 0
            while top < ph, !row(top) { top += 1 }
            if top == ph { return true }
            var bottom = ph - 1
            while bottom > top, !row(bottom) { bottom -= 1 }
            var left = pw, right = -1
            for y in top...bottom {
                let a = (base + y * rowBytes).assumingMemoryBound(to: UInt32.self), b = (o + y * rowBytes).assumingMemoryBound(to: UInt32.self)
                var l = 0
                while l < left, a[l] == b[l] { l += 1 }
                if l < left { left = l }
                var r = pw - 1
                while r > right, a[r] == b[r] { r -= 1 }
                if r > right { right = r }
            }
            // Out to a multiple of 16 with a margin, so the patch's edges do not show against what is around it.
            x0 = max(0, (left - 8) / 16 * 16); y0 = max(0, (top - 8) / 16 * 16)
            x1 = min(pw, (right + 8) / 16 * 16 + 16); y1 = min(ph, (bottom + 8) / 16 * 16 + 16)
            return false
        }
        if same {
            var res: [String: Any] = ["pixelW": pw, "pixelH": ph, "same": true]
            if let cursor { res["cursor"] = cursor }
            return res
        }
    }
    lastPictures[key] = (pw, ph, rowBytes, Data(bytes: base, count: rowBytes * ph))
    if lastPictures.count > 8 { lastPictures = lastPictures.filter { $0.key == key } }
    guard let whole = ctx.makeImage(), let part = whole.cropping(to: CGRect(x: x0, y: y0, width: x1 - x0, height: y1 - y0)),
          let dest = CGImageDestinationCreateWithURL(URL(fileURLWithPath: path) as CFURL, "public.jpeg" as CFString, 1, nil) else { return nil }
    CGImageDestinationAddImage(dest, part, [kCGImageDestinationLossyCompressionQuality: 0.6] as CFDictionary)
    guard CGImageDestinationFinalize(dest) else { return nil }
    var res: [String: Any] = ["pixelW": pw, "pixelH": ph, "patch": [x0, y0, x1 - x0, y1 - y0]]
    if let cursor { res["cursor"] = cursor }
    return res
}

func capture(_ w: Win, _ path: String, native: Bool = false) throws -> (Int, Int) {
    try needScreen()
    let f = frame(of: w)
    if captureDirect(w, path, f.w, f.h, native: native) { return (f.w, f.h) }
    let args = w.id == 0 ? ["-x", "-m", "-t", "jpg", path] : ["-x", "-o", "-l", String(w.id), "-t", "jpg", path]
    let (rc, out) = run("/usr/sbin/screencapture", args)
    guard rc == 0, FileManager.default.fileExists(atPath: path) else { throw Fail(message: "screencapture failed: \(out)") }
    if native { return (f.w, f.h) }
    let (rc2, out2) = run("/usr/bin/sips", ["-z", String(f.h), String(f.w), "-s", "formatOptions", "70", path])
    guard rc2 == 0 else { throw Fail(message: "resize failed: \(out2)") }
    return (f.w, f.h)
}

func state(_ req: [String: Any]) throws -> [String: Any] {
    let w = try findWindow((req["window"] as? Int) ?? 0)
    var reply: [String: Any] = ["ok": true, "window": w.id, "app": w.app, "title": w.title]
    let f = frame(of: w)
    reply["frameW"] = f.w
    reply["frameH"] = f.h
    if w.id != 0 { try guardApp(w.pid) }
    if (req["text"] as? Bool) ?? true {
        do {
            let skipWeb = (req["skipWeb"] as? Bool) ?? false
            var text = try tree(w, skipWeb: skipWeb)
            // The interface may still be moving after an action: read again until two reads agree.
            if (req["settle"] as? Bool) == true {
                for _ in 0..<5 {
                    usleep(180_000)
                    let again = try tree(w, skipWeb: skipWeb)
                    if again == text { break }
                    text = again
                }
            }
            reply["tree"] = text
            if (req["nodes"] as? Bool) == true { reply["nodes"] = lastNodes }
        } catch let e as Fail { reply["treeError"] = e.message }
    }
    if let path = req["shot"] as? String {
        guard path.hasPrefix("/") else { throw Fail(message: "shot needs an absolute path") }
        if let key = req["delta"] as? String, CGPreflightScreenCaptureAccess(), let d = captureDelta(w, path, key: key, full: (req["full"] as? Bool) ?? false) {
            for (k, v) in d { reply[k] = v }
            if d["same"] == nil { reply["shot"] = path }
        } else {
            do { _ = try capture(w, path, native: (req["native"] as? Bool) ?? false); reply["shot"] = path } catch let e as Fail { reply["shotError"] = e.message }
        }
    }
    return reply
}

func click(_ req: [String: Any]) throws -> [String: Any] {
    try needAX()
    let w = try findWindow((req["window"] as? Int) ?? 0)
    let right = (req["button"] as? String) == "right"
    let count = max(1, min(3, (req["count"] as? Int) ?? 1))
    if req["index"] != nil {
        try guardTarget(w)
        let el = try element(req, w)
        if !right, count == 1, axActions(el).contains("AXPress") {
            let r = AXUIElementPerformAction(el, "AXPress" as CFString)
            if r == .success { return ["ok": true, "how": "accessibility press"] }
        }
        if right, axActions(el).contains("AXShowMenu"), AXUIElementPerformAction(el, "AXShowMenu" as CFString) == .success { return ["ok": true, "how": "accessibility show-menu"] }
        guard let rect = axFrame(el) else { throw Fail(message: "that element has no position; take a new state") }
        let how = aim(w, req)
        try mouseClick(CGPoint(x: rect.midX, y: rect.midY), right: right, count: count)
        return ["ok": true, "how": "pointer click at the element's centre, \(how)"]
    }
    guard let x = req["x"] as? Double, let y = req["y"] as? Double else { throw Fail(message: "click needs an index, or x and y") }
    try guardTarget(w, at: screenPoint(w, x, y))
    let how = aim(w, req)
    try mouseClick(screenPoint(w, x, y), right: right, count: count)
    return ["ok": true, "how": "pointer click, \(how)"]
}

func setValue(_ req: [String: Any]) throws -> [String: Any] {
    try needAX()
    let w = try findWindow((req["window"] as? Int) ?? 0)
    try guardTarget(w)
    let el = try element(req, w)
    let allowPassword = (req["allowPassword"] as? Bool) == true
    if !allowPassword, isSecure(el) { throw Fail(message: handOff, code: "password") }
    guard let value = req["value"] as? String else { throw Fail(message: "set needs value") }
    let r = AXUIElementSetAttributeValue(el, "AXValue" as CFString, value as CFString)
    guard r == .success else { throw Fail(message: "this element does not accept a value (\(r.rawValue)); click it and use type instead") }
    return ["ok": true, "how": "accessibility value"]
}

func typeText(_ req: [String: Any]) throws -> [String: Any] {
    try needAX()
    let w = try findWindow((req["window"] as? Int) ?? 0)
    guard let text = req["text"] as? String else { throw Fail(message: "type needs text") }
    try guardTarget(w)
    let allowPassword = (req["allowPassword"] as? Bool) == true
    if !allowPassword, req["index"] != nil, isSecure(try element(req, w)) { throw Fail(message: handOff, code: "password") }
    let how = aim(w, req)
    if req["index"] != nil {
        let el = try element(req, w)
        if AXUIElementSetAttributeValue(el, "AXFocused" as CFString, kCFBooleanTrue) != .success, let rect = axFrame(el) {
            try mouseClick(CGPoint(x: rect.midX, y: rect.midY), right: false, count: 1)
        }
        usleep(120_000)
    }
    try guardFocus(w, allowPassword: allowPassword)
    try typeEvents(text)
    return ["ok": true, "how": "key events, \(how)"]
}

func key(_ req: [String: Any]) throws -> [String: Any] {
    try needAX()
    let w = try findWindow((req["window"] as? Int) ?? 0)
    guard let combo = req["combo"] as? String else { throw Fail(message: "key needs combo, e.g. cmd+shift+g or return") }
    var flags: CGEventFlags = []
    var code: CGKeyCode?
    for part in combo.lowercased().split(separator: "+").map(String.init) {
        switch part {
        case "cmd", "command": flags.insert(.maskCommand)
        case "shift": flags.insert(.maskShift)
        case "alt", "opt", "option": flags.insert(.maskAlternate)
        case "ctrl", "control": flags.insert(.maskControl)
        case "fn": flags.insert(.maskSecondaryFn)
        default:
            guard let c = keyCodes[part] else { throw Fail(message: "unknown key \"\(part)\"") }
            code = c
        }
    }
    guard let code else { throw Fail(message: "combo has no key, only modifiers") }
    try guardTarget(w)
    let how = aim(w, req)
    // Keys that put characters into a field are typing; shortcuts and navigation are not.
    let allowPassword = (req["allowPassword"] as? Bool) == true
    if flags.isDisjoint(with: [.maskCommand, .maskControl]), ![36, 48, 53, 115, 116, 119, 121, 123, 124, 125, 126].contains(Int(code)) { try guardFocus(w, allowPassword: allowPassword) }
    for _ in 0..<max(1, min(50, (req["count"] as? Int) ?? 1)) { try pressKey(code, flags) }
    return ["ok": true, "how": "key events, \(how)"]
}

func scroll(_ req: [String: Any]) throws -> [String: Any] {
    try needAX()
    let w = try findWindow((req["window"] as? Int) ?? 0)
    let dy = Int32((req["dy"] as? Int) ?? 0)
    var p = CGPoint(x: w.bounds.midX, y: w.bounds.midY)
    if req["index"] != nil, let rect = axFrame(try element(req, w)) { p = CGPoint(x: rect.midX, y: rect.midY) }
    else if let x = req["x"] as? Double, let y = req["y"] as? Double { p = screenPoint(w, x, y) }
    try guardTarget(w, at: p)
    let how = aim(w, req)
    let dx = Int32((req["dx"] as? Int) ?? 0)
    try post(CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: p, mouseButton: .left))
    // Positive dy moves towards the end of the content, positive dx towards its right edge.
    // In lines, or with pixels: true in screen points (a finger moving the content under it).
    let wheel = CGEvent(scrollWheelEvent2Source: source, units: (req["pixels"] as? Bool) == true ? .pixel : .line, wheelCount: 2, wheel1: -dy, wheel2: -dx, wheel3: 0)
    wheel?.location = p
    try post(wheel)
    return ["ok": true, "how": "wheel events, \(how)"]
}

func drag(_ req: [String: Any]) throws -> [String: Any] {
    try needAX()
    let w = try findWindow((req["window"] as? Int) ?? 0)
    guard let x = req["x"] as? Double, let y = req["y"] as? Double, let x2 = req["x2"] as? Double, let y2 = req["y2"] as? Double else {
        throw Fail(message: "drag needs x, y, x2, y2")
    }
    let a = screenPoint(w, x, y), b = screenPoint(w, x2, y2)
    try guardTarget(w, at: a)
    let how = aim(w, req)
    try post(CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: a, mouseButton: .left))
    try post(CGEvent(mouseEventSource: source, mouseType: .leftMouseDown, mouseCursorPosition: a, mouseButton: .left))
    for i in 1...20 {
        let t = Double(i) / 20
        try post(CGEvent(mouseEventSource: source, mouseType: .leftMouseDragged, mouseCursorPosition: CGPoint(x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t), mouseButton: .left))
    }
    try post(CGEvent(mouseEventSource: source, mouseType: .leftMouseUp, mouseCursorPosition: b, mouseButton: .left))
    return ["ok": true, "how": "pointer drag, \(how)"]
}

func action(_ req: [String: Any]) throws -> [String: Any] {
    try needAX()
    let w = try findWindow((req["window"] as? Int) ?? 0)
    try guardTarget(w)
    let el = try element(req, w)
    guard let name = req["name"] as? String else { throw Fail(message: "action needs name") }
    let have = axActions(el)
    guard let match = have.first(where: { $0.caseInsensitiveCompare(name) == .orderedSame || $0.caseInsensitiveCompare("AX" + name) == .orderedSame }) else {
        throw Fail(message: "this element has no action \"\(name)\" (it has: \(have.joined(separator: ", ")))")
    }
    let r = AXUIElementPerformAction(el, match as CFString)
    guard r == .success else { throw Fail(message: "action failed (\(r.rawValue))") }
    return ["ok": true, "how": "accessibility \(match)"]
}

func runningApp(_ name: String) -> NSRunningApplication? {
    let apps = runningApps().filter { $0.activationPolicy != .prohibited }
    let file = { (a: NSRunningApplication) in a.bundleURL?.deletingPathExtension().lastPathComponent ?? "" }
    return apps.first { $0.bundleIdentifier?.caseInsensitiveCompare(name) == .orderedSame || $0.bundleURL?.path == name }
        ?? apps.first { $0.localizedName?.caseInsensitiveCompare(name) == .orderedSame || file($0).caseInsensitiveCompare(name) == .orderedSame }
}

// One app by name, bundle id or path: started if it is not running (without taking the front
// unless asked), then its windows, front to back.
func openApp(_ req: [String: Any]) throws -> [String: Any] {
    guard let name = req["app"] as? String, !name.isEmpty else { throw Fail(message: "open needs an app name, bundle id or path") }
    var app = runningApp(name)
    var launched = false
    if app == nil {
        if (req["launch"] as? Bool) == false { throw Fail(message: "\(name) is not running") }
        let target = name.hasPrefix("/") ? [name] : (name.contains(".") && !name.contains(" ") ? ["-b", name] : ["-a", name])
        let (rc, out) = run("/usr/bin/open", ((req["background"] as? Bool) == true ? ["-g"] : []) + target)
        guard rc == 0 else { throw Fail(message: "could not open \(name): \(out). Use a name, bundle id or path from `apps`.") }
        launched = true
        for _ in 0..<40 { app = runningApp(name); if app != nil { break }; usleep(250_000) }
    }
    guard let app else { throw Fail(message: "\(name) was started but is not among the running apps; look at `apps` for the name it runs under") }
    try guardApp(app.processIdentifier)
    let mine = { windows().filter { $0.pid == app.processIdentifier && $0.layer == 0 } }
    var wins = mine()
    // Running with no window (its last one was closed): opening it again makes most apps show one.
    if wins.isEmpty, !launched, (req["launch"] as? Bool) != false {
        let target = app.bundleIdentifier.map { ["-b", $0] } ?? ["-a", name]
        _ = run("/usr/bin/open", ((req["background"] as? Bool) == true ? ["-g"] : []) + target)
        launched = true
    }
    // A cold start can take well over ten seconds to show its first window.
    for _ in 0..<(launched ? 100 : 0) {
        if !wins.isEmpty { break }
        usleep(250_000)
        wins = mine()
    }
    return ["ok": true, "name": app.localizedName ?? name, "bundle": app.bundleIdentifier ?? "", "pid": Int(app.processIdentifier), "launched": launched,
            "windows": wins.map { ["id": $0.id, "title": $0.title, "w": Int($0.bounds.width), "h": Int($0.bounds.height)] as [String: Any] }]
}

func activate(_ req: [String: Any]) throws -> [String: Any] {
    let w = try findWindow((req["window"] as? Int) ?? 0)
    try guardTarget(w)
    bringToFront(w)
    return ["ok": true]
}

func menu(_ req: [String: Any]) throws -> [String: Any] {
    try needAX()
    guard let name = req["app"] as? String, let app = runningApp(name) else { throw Fail(message: "menu needs the name or bundle id of a running app") }
    try guardApp(app.processIdentifier)
    let path = (req["path"] as? [String]) ?? []
    guard var node = attr(axApp(app.processIdentifier), "AXMenuBar") as! AXUIElement? else { throw Fail(message: "\(name) has no menu bar") }
    func items(_ e: AXUIElement) -> [AXUIElement] {
        let kids = axChildren(e)
        if kids.count == 1, axString(kids[0], "AXRole") == "AXMenu" { return axChildren(kids[0]) }
        return kids
    }
    func norm(_ s: String) -> String { s.lowercased().replacingOccurrences(of: "…", with: "").replacingOccurrences(of: "...", with: "").trimmingCharacters(in: .whitespaces) }
    for step in path {
        guard let nextNode = items(node).first(where: { norm(axString($0, "AXTitle")) == norm(step) }) else {
            throw Fail(message: "no menu item \"\(step)\"; here: " + items(node).map { axString($0, "AXTitle") }.filter { !$0.isEmpty }.joined(separator: " | "))
        }
        node = nextNode
    }
    // A menu or submenu is listed, never pressed: pressing it would only leave it hanging open.
    if (req["list"] as? Bool) == true || path.isEmpty || !items(node).isEmpty {
        return ["ok": true, "text": items(node).map { axString($0, "AXTitle") }.filter { !$0.isEmpty }.joined(separator: "\n")]
    }
    let r = AXUIElementPerformAction(node, "AXPress" as CFString)
    guard r == .success else { throw Fail(message: "could not press that menu item (\(r.rawValue))") }
    return ["ok": true, "how": "accessibility press on the menu item"]
}

func launch(_ req: [String: Any]) throws -> [String: Any] {
    guard let name = req["app"] as? String, !name.isEmpty else { throw Fail(message: "launch needs an app name, bundle id or path") }
    let args = name.hasPrefix("/") ? [name] : (name.contains(".") && !name.contains(" ") ? ["-b", name] : ["-a", name])
    let (rc, out) = run("/usr/bin/open", args)
    guard rc == 0 else { throw Fail(message: "could not open \(name): \(out)") }
    return ["ok": true]
}

func handle(_ req: [String: Any]) -> [String: Any] {
    ownerInput = (req["owner"] as? Bool) == true
    do {
        switch req["cmd"] as? String {
        case "status": return status()
        case "apps": return apps()
        case "state": return try state(req)
        case "click": return try click(req)
        case "set": return try setValue(req)
        case "type": return try typeText(req)
        case "key": return try key(req)
        case "scroll": return try scroll(req)
        case "drag": return try drag(req)
        case "mouse": return try mouse(req)
        case "action": return try action(req)
        case "menu": return try menu(req)
        case "launch": return try launch(req)
        case "open": return try openApp(req)
        case "activate": return try activate(req)
        case "record": return try record(req)
        default: return ["ok": false, "error": "unknown cmd (status, apps, open, state, click, set, type, key, scroll, drag, action, menu, launch, activate, record)"]
        }
    } catch let f as Fail {
        var r: [String: Any] = ["ok": false, "error": f.message]
        if let code = f.code { r["code"] = code }
        return r
    } catch {
        return ["ok": false, "error": "\(error)"]
    }
}

// MARK: - socket server

func serve(_ path: String) -> Never {
    unlink(path)
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else { fputs("socket() failed\n", stderr); exit(1) }
    var addr = sockaddr_un()
    addr.sun_family = sa_family_t(AF_UNIX)
    let bytes = Array(path.utf8)
    guard bytes.count < MemoryLayout.size(ofValue: addr.sun_path) else { fputs("socket path too long\n", stderr); exit(1) }
    withUnsafeMutableBytes(of: &addr.sun_path) { raw in
        for (i, b) in bytes.enumerated() { raw[i] = b }
    }
    umask(0o077)
    let len = socklen_t(MemoryLayout<sockaddr_un>.size)
    let bound = withUnsafePointer(to: &addr) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, len) } }
    guard bound == 0, listen(fd, 8) == 0 else { fputs("bind/listen failed on \(path): \(String(cString: strerror(errno)))\n", stderr); exit(1) }
    chmod(path, 0o600)
    fputs("MiuDesk listening on \(path)\n", stderr)

    while true {
        let c = accept(fd, nil, nil)
        if c < 0 { continue }
        var data = Data()
        var buf = [UInt8](repeating: 0, count: 65536)
        while data.count < 1_000_000 {
            let n = read(c, &buf, buf.count)
            if n <= 0 { break }
            data.append(buf, count: n)
            if buf[n - 1] == 0x0A { break }
        }
        var reply: [String: Any]
        if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            var req = obj
            for k in ["x", "y", "x2", "y2"] { if let n = obj[k] as? NSNumber { req[k] = n.doubleValue } }
            for k in ["count", "dy", "dx", "window", "index"] { if let n = obj[k] as? NSNumber { req[k] = n.intValue } }
            if (req["cmd"] as? String) == "cast" { startCast(req, c); continue }   // this connection stays open and carries video
            reply = autoreleasepool { handle(req) }
        } else {
            reply = ["ok": false, "error": "request is not a JSON object"]
        }
        var out = (try? JSONSerialization.data(withJSONObject: reply)) ?? Data("{\"ok\":false}".utf8)
        out.append(0x0A)
        out.withUnsafeBytes { _ = write(c, $0.baseAddress, out.count) }
        close(c)
    }
}

// MARK: - live video of a window (for a hand-off)

// A window as video: ScreenCaptureKit hands over frames as the window changes, the hardware
// encoder turns them into H.264, and the result is written to the connection that asked, for as
// long as it stays open. The picture is the bound window's rectangle with every window of the
// same app drawn in it, so a sheet, a menu or a pop-up of that app shows too; no other app's
// windows do, even ones lying on top.
//
// What is written, repeatedly: 4 bytes of length (big-endian, counting what follows), 1 byte of
// kind, then the payload.
//   M  JSON: { w, h (the size clicks are measured in), pixelW, pixelH, app, title }, at the start and when it changes
//   V  1 byte (1 = key frame), 8 bytes of time in microseconds, then one frame as Annex-B H.264
//   E  JSON: { error }, then the connection closes
// What is read: the byte "k" asks for a key frame; closing the connection ends the video.
var casters: [Int32: Caster] = [:]
let castersLock = NSLock()

// What ScreenCaptureKit is pointed at for window `window`: that window's rectangle with every
// window of its app drawn in it, or for 0 the whole main display with everything on it.
struct Aim {
    let filter: SCContentFilter
    let config: SCStreamConfiguration
    let bounds: CGRect
    let members: [Int]
    let meta: [String: Any]
}

func aim(_ content: SCShareableContent, window: Int, fps: Int, maxSide: Double = 2560) throws -> Aim {
    let display: SCDisplay, b: CGRect, filter: SCContentFilter
    var members: [Int] = [], app = "screen", title = "whole display"
    if window == 0 {
        guard let d = content.displays.first(where: { $0.displayID == CGMainDisplayID() }) ?? content.displays.first else { throw Fail(message: "no display") }
        display = d
        b = mainDisplay()
        filter = SCContentFilter(display: d, excludingWindows: [])
    } else {
        guard let target = content.windows.first(where: { Int($0.windowID) == window }), let pid = target.owningApplication?.processID else { throw Fail(message: "the window is closed") }
        guard let d = content.displays.first(where: { $0.frame.intersects(target.frame) }) ?? content.displays.first else { throw Fail(message: "no display") }
        display = d
        let mine = content.windows.filter { $0.owningApplication?.processID == pid }
        filter = SCContentFilter(display: d, including: mine)
        let all = windows()
        if let w = all.first(where: { $0.id == window }) {
            b = w.bounds
            members = all.filter { $0.pid == w.pid }.map { $0.id }.sorted()
            app = w.app; title = w.title
        } else {
            b = target.frame
            members = mine.map { Int($0.windowID) }.sorted()
        }
    }
    let density = CGDisplayCopyDisplayMode(display.displayID).map { Double($0.pixelWidth) / Double(max(1, $0.width)) } ?? 2
    let scale = min(density, maxSide / Double(max(b.width, b.height)))
    let pw = max(2, Int(Double(b.width) * scale) / 2 * 2), ph = max(2, Int(Double(b.height) * scale) / 2 * 2)
    let cfg = SCStreamConfiguration()
    cfg.sourceRect = CGRect(x: b.minX - display.frame.minX, y: b.minY - display.frame.minY, width: b.width, height: b.height)
    cfg.width = pw; cfg.height = ph
    cfg.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(fps))
    cfg.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
    cfg.showsCursor = true
    let f = frame(of: Win(id: window, pid: 0, app: app, title: title, bounds: b, layer: 0))
    return Aim(filter: filter, config: cfg, bounds: b, members: members, meta: ["w": f.w, "h": f.h, "pixelW": pw, "pixelH": ph, "app": app, "title": title])
}

final class Caster: NSObject, SCStreamOutput, SCStreamDelegate {
    let windowID: Int, fd: Int32, fps: Int, bitrate: Int
    let queue = DispatchQueue(label: "org.miu.desk.cast")
    let out = DispatchQueue(label: "org.miu.desk.cast.out")
    var stream: SCStream?
    var session: VTCompressionSession?
    var encW = 0, encH = 0
    var bounds = CGRect.null
    var members: [Int] = []
    var lastBuffer: CVPixelBuffer?
    var wantKey = true
    var lastKey = 0.0
    var stopped = false
    var refreshing = false
    var timer: DispatchSourceTimer?

    init(window: Int, fd: Int32, fps: Int, bitrate: Int) {
        self.windowID = window; self.fd = fd; self.fps = fps; self.bitrate = bitrate
    }

    func send(_ kind: UInt8, _ payload: Data) {
        out.async { [self] in
            if stopped { return }
            var all = Data()
            var n = UInt32(payload.count + 1).bigEndian
            withUnsafeBytes(of: &n) { all.append(contentsOf: $0) }
            all.append(kind)
            all.append(payload)
            let ok = all.withUnsafeBytes { p -> Bool in
                var off = 0
                while off < all.count { let r = write(fd, p.baseAddress! + off, all.count - off); if r <= 0 { return false }; off += r }
                return true
            }
            if !ok { stop() }
        }
    }

    func fail(_ message: String) {
        send(69, (try? JSONSerialization.data(withJSONObject: ["error": message])) ?? Data())
        out.async { [self] in stop() }
    }

    func stop() {
        castersLock.lock(); let mine = casters[fd] === self; if mine { casters[fd] = nil }; castersLock.unlock()
        if stopped { return }
        stopped = true
        timer?.cancel()
        stream?.stopCapture { _ in }
        if let session { VTCompressionSessionInvalidate(session) }
        close(fd)
    }

    func start() {
        Thread { [self] in   // the other end's requests
            var b = [UInt8](repeating: 0, count: 1)
            while read(fd, &b, 1) > 0 {
                if b[0] == 107 { queue.async { [self] in wantKey = true; if let l = lastBuffer { encode(l) } } }
            }
            out.async { [self] in stop() }
        }.start()
        queue.async { [self] in refresh() }
        let t = DispatchSource.makeTimerSource(queue: queue)
        t.schedule(deadline: .now() + 0.5, repeating: 0.4)
        t.setEventHandler { [self] in
            if stopped || refreshing { return }
            if windowID == 0 { if mainDisplay() != bounds { refresh() }; return }
            let all = windows()
            guard let w = all.first(where: { $0.id == windowID }) else { fail("the window is closed"); return }
            let ids = all.filter { $0.pid == w.pid }.map { $0.id }.sorted()
            if w.bounds != bounds || ids != members { refresh() }
        }
        t.resume()
        timer = t
    }

    // Aims the capture at the window as it is now: where it is, how large, and which windows of its app exist.
    func refresh() {
        refreshing = true
        SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true) { [self] content, error in
            queue.async { [self] in
                defer { refreshing = false }
                if stopped { return }
                guard let content else { fail("could not list windows: \(error?.localizedDescription ?? "?")"); return }
                let a: Aim
                do { a = try aim(content, window: windowID, fps: fps) } catch let f as Fail { fail(f.message); return } catch { fail("\(error)"); return }
                let filter = a.filter, cfg = a.config
                cfg.queueDepth = 4
                bounds = a.bounds
                members = a.members
                send(77, (try? JSONSerialization.data(withJSONObject: a.meta)) ?? Data())
                if let stream {
                    stream.updateContentFilter(filter) { _ in }
                    stream.updateConfiguration(cfg) { _ in }
                    wantKey = true
                } else {
                    let s = SCStream(filter: filter, configuration: cfg, delegate: self)
                    do { try s.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue) } catch { fail("could not start the video: \(error.localizedDescription)"); return }
                    stream = s
                    s.startCapture { [self] err in if let err { fail("could not start the video: \(err.localizedDescription)") } }
                }
            }
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) { fail("the video stopped: \(error.localizedDescription)") }

    func stream(_ stream: SCStream, didOutputSampleBuffer sb: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, !stopped, sb.isValid, let px = CMSampleBufferGetImageBuffer(sb) else { return }
        if let info = CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
           let raw = info.first?[.status] as? Int, let status = SCFrameStatus(rawValue: raw), status != .complete { return }
        lastBuffer = px
        encode(px)
    }

    func makeSession(_ w: Int, _ h: Int) {
        if let session { VTCompressionSessionInvalidate(session) }
        session = nil
        var s: VTCompressionSession?
        let lowLatency = [kVTVideoEncoderSpecification_EnableLowLatencyRateControl: true] as CFDictionary
        if VTCompressionSessionCreate(allocator: nil, width: Int32(w), height: Int32(h), codecType: kCMVideoCodecType_H264, encoderSpecification: lowLatency, imageBufferAttributes: nil, compressedDataAllocator: nil, outputCallback: nil, refcon: nil, compressionSessionOut: &s) != noErr || s == nil {
            VTCompressionSessionCreate(allocator: nil, width: Int32(w), height: Int32(h), codecType: kCMVideoCodecType_H264, encoderSpecification: nil, imageBufferAttributes: nil, compressedDataAllocator: nil, outputCallback: nil, refcon: nil, compressionSessionOut: &s)
        }
        guard let s else { return }
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_ProfileLevel, value: kVTProfileLevel_H264_High_AutoLevel)
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_AverageBitRate, value: bitrate as CFNumber)
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_ExpectedFrameRate, value: fps as CFNumber)
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_MaxKeyFrameInterval, value: 100_000 as CFNumber)
        VTCompressionSessionPrepareToEncodeFrames(s)
        session = s; encW = w; encH = h; wantKey = true
    }

    func encode(_ px: CVPixelBuffer) {
        let w = CVPixelBufferGetWidth(px), h = CVPixelBufferGetHeight(px)
        if session == nil || w != encW || h != encH { makeSession(w, h) }
        guard let session else { return }
        let now = ProcessInfo.processInfo.systemUptime
        var props: CFDictionary?
        if wantKey || now - lastKey > 3 { props = [kVTEncodeFrameOptionKey_ForceKeyFrame: true] as CFDictionary; wantKey = false; lastKey = now }
        let pts = CMTime(value: CMTimeValue(now * 1_000_000), timescale: 1_000_000)
        VTCompressionSessionEncodeFrame(session, imageBuffer: px, presentationTimeStamp: pts, duration: .invalid, frameProperties: props, infoFlagsOut: nil) { [weak self] status, _, sample in
            guard status == noErr, let sample, let self else { return }
            self.emit(sample)
        }
    }

    // The encoder's frame (each unit led by its length) as Annex-B (each led by a start code), with
    // the parameter sets in front of a key frame so that a viewer can start there.
    func emit(_ s: CMSampleBuffer) {
        guard let block = CMSampleBufferGetDataBuffer(s), let fmt = CMSampleBufferGetFormatDescription(s) else { return }
        var key = true
        if let a = CMSampleBufferGetSampleAttachmentsArray(s, createIfNecessary: false) as? [[CFString: Any]], let notSync = a.first?[kCMSampleAttachmentKey_NotSync] as? Bool { key = !notSync }
        var data = Data([key ? 1 : 0])
        var pts = UInt64(max(0, CMSampleBufferGetPresentationTimeStamp(s).seconds * 1_000_000)).bigEndian
        withUnsafeBytes(of: &pts) { data.append(contentsOf: $0) }
        let start: [UInt8] = [0, 0, 0, 1]
        if key {
            var count = 0
            CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt, parameterSetIndex: 0, parameterSetPointerOut: nil, parameterSetSizeOut: nil, parameterSetCountOut: &count, nalUnitHeaderLengthOut: nil)
            for i in 0..<count {
                var p: UnsafePointer<UInt8>?
                var n = 0
                if CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt, parameterSetIndex: i, parameterSetPointerOut: &p, parameterSetSizeOut: &n, parameterSetCountOut: nil, nalUnitHeaderLengthOut: nil) == noErr, let p {
                    data.append(contentsOf: start); data.append(p, count: n)
                }
            }
        }
        var bytes = [UInt8](repeating: 0, count: CMBlockBufferGetDataLength(block))
        guard CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: bytes.count, destination: &bytes) == kCMBlockBufferNoErr else { return }
        var off = 0
        while off + 4 <= bytes.count {
            let len = Int(bytes[off]) << 24 | Int(bytes[off + 1]) << 16 | Int(bytes[off + 2]) << 8 | Int(bytes[off + 3])
            off += 4
            if len <= 0 || off + len > bytes.count { break }
            data.append(contentsOf: start); data.append(contentsOf: bytes[off..<(off + len)])
            off += len
        }
        send(86, data)
    }
}

/// Starts the video of a window on connection `fd`, which stays open; see Caster.
func startCast(_ req: [String: Any], _ fd: Int32) {
    let caster = Caster(window: (req["window"] as? Int) ?? 0, fd: fd,
                        fps: max(5, min(60, (req["fps"] as? NSNumber)?.intValue ?? 30)),
                        bitrate: max(300_000, min(20_000_000, (req["bitrate"] as? NSNumber)?.intValue ?? 4_000_000)))
    castersLock.lock(); casters[fd] = caster; castersLock.unlock()
    if !CGPreflightScreenCaptureAccess() { caster.fail("Screen Recording is not granted to MiuDesk"); return }
    if (try? findWindow(caster.windowID)) == nil { caster.fail("no such window on screen"); return }
    ownerInput = (req["owner"] as? Bool) == true   // the video of a hand-off goes to the owner
    if let w = try? findWindow(caster.windowID), (try? guardApp(w.pid)) == nil { caster.fail("that app is off limits"); return }
    caster.start()
}

// MARK: - recording to a file

// A window or the whole display recorded to an H.264 .mp4 for as long as it runs: ScreenCaptureKit
// writes the file itself (SCRecordingOutput, macOS 15). The picture is aimed as for a hand-off
// (see aim()); a window's recording follows it when it moves, at the size it had at the start.
// Sound is the sound the Mac plays (a window's recording: that app's), unless audio is false.
// Each recording has an id; `record` with action start, stop or list. One that is not stopped ends
// by itself after `minutes` (default 30).
var recorders: [String: Recorder] = [:]
let recordersLock = NSLock()

final class Recorder: NSObject, SCStreamOutput, SCStreamDelegate, SCRecordingOutputDelegate {
    let id: String, windowID: Int, path: String, fps: Int, audio: Bool
    let queue = DispatchQueue(label: "org.miu.desk.record")
    var stream: SCStream?
    var output: SCRecordingOutput?
    var started = Date(), app = "", title = ""
    var bounds = CGRect.null, size = (w: 0, h: 0)
    var failure: String?
    var finished = DispatchSemaphore(value: 0)
    var began = DispatchSemaphore(value: 0)
    var timer: DispatchSourceTimer?
    var ended = false

    init(id: String, window: Int, path: String, fps: Int, audio: Bool) { self.id = id; self.windowID = window; self.path = path; self.fps = fps; self.audio = audio }

    func start(minutes: Double) throws {
        let got = DispatchSemaphore(value: 0)
        var content: SCShareableContent?, listError: Error?
        SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true) { c, e in content = c; listError = e; got.signal() }
        if got.wait(timeout: .now() + 10) == .timedOut { throw Fail(message: "ScreenCaptureKit did not list the windows within 10 s") }
        guard let content else { throw Fail(message: "could not list windows: \(listError?.localizedDescription ?? "?")") }
        let a = try aim(content, window: windowID, fps: fps, maxSide: 1920)
        bounds = a.bounds; size = (a.config.width, a.config.height)
        app = a.meta["app"] as? String ?? ""; title = a.meta["title"] as? String ?? ""
        if audio { a.config.capturesAudio = true; a.config.excludesCurrentProcessAudio = true; a.config.sampleRate = 48000; a.config.channelCount = 2 }
        let s = SCStream(filter: a.filter, configuration: a.config, delegate: self)
        try s.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)   // frames also go here and are dropped; the file is written by the recording output
        if audio { try s.addStreamOutput(self, type: .audio, sampleHandlerQueue: queue) }
        let rc = SCRecordingOutputConfiguration()
        rc.outputURL = URL(fileURLWithPath: path)
        rc.outputFileType = .mp4
        rc.videoCodecType = .h264
        let o = SCRecordingOutput(configuration: rc, delegate: self)
        try s.addRecordingOutput(o)
        stream = s; output = o
        let go = DispatchSemaphore(value: 0)
        var startError: Error?
        s.startCapture { e in startError = e; go.signal() }
        if go.wait(timeout: .now() + 10) == .timedOut { throw Fail(message: "the capture did not start within 10 s") }
        if let startError { throw Fail(message: "could not start recording: \(startError.localizedDescription)") }
        _ = began.wait(timeout: .now() + 5)
        if let failure { throw Fail(message: "could not start recording: \(failure)") }
        started = Date()
        let t = DispatchSource.makeTimerSource(queue: queue)
        t.schedule(deadline: .now() + 0.5, repeating: 0.5)
        t.setEventHandler { [self] in follow() }
        t.resume()
        timer = t
        DispatchQueue.global().asyncAfter(deadline: .now() + minutes * 60) { [self] in _ = end() }
    }

    // A window that moved or changed size: the same app's windows at the new place, scaled into the size the file has.
    func follow() {
        if ended { return }
        if windowID == 0 { return }
        guard let w = windows().first(where: { $0.id == windowID }) else { return }   // closed or hidden: the file goes on, empty
        if w.bounds == bounds { return }
        bounds = w.bounds
        SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true) { [self] content, _ in
            queue.async { [self] in
                guard !ended, let content, let stream, let a = try? aim(content, window: windowID, fps: fps) else { return }
                a.config.width = size.w; a.config.height = size.h
                stream.updateContentFilter(a.filter) { _ in }
                stream.updateConfiguration(a.config) { _ in }
            }
        }
    }

    /// Stops and waits for the file to be closed. Returns what is known about it.
    func end() -> [String: Any] {
        var first = false
        queue.sync { if !ended { ended = true; first = true } }
        if first {
            timer?.cancel()
            if let output, let stream { try? stream.removeRecordingOutput(output) }
            _ = finished.wait(timeout: .now() + 15)
            let done = DispatchSemaphore(value: 0)
            stream?.stopCapture { _ in done.signal() }
            _ = done.wait(timeout: .now() + 5)
            recordersLock.lock(); recorders[id] = nil; recordersLock.unlock()
        }
        return info()
    }

    func info() -> [String: Any] {
        let bytes = (try? FileManager.default.attributesOfItem(atPath: path)[.size] as? Int) ?? 0
        var r: [String: Any] = ["id": id, "path": path, "window": windowID, "app": app, "title": title, "seconds": Int(Date().timeIntervalSince(started).rounded()), "bytes": bytes, "width": size.w, "height": size.h, "audio": audio, "recording": !ended]
        if let failure { r["error"] = failure }
        return r
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sb: CMSampleBuffer, of type: SCStreamOutputType) {}
    func stream(_ stream: SCStream, didStopWithError error: Error) { failure = failure ?? error.localizedDescription; began.signal(); finished.signal() }
    func recordingOutputDidStartRecording(_ o: SCRecordingOutput) { began.signal() }
    func recordingOutput(_ o: SCRecordingOutput, didFailWithError error: Error) { failure = error.localizedDescription; began.signal(); finished.signal() }
    func recordingOutputDidFinishRecording(_ o: SCRecordingOutput) { finished.signal() }
}

func record(_ req: [String: Any]) throws -> [String: Any] {
    switch req["action"] as? String {
    case "start":
        try needScreen()
        let w = try findWindow((req["window"] as? Int) ?? 0)
        if w.id != 0 { try guardApp(w.pid) }   // as for a picture: the whole display is not one app's
        guard let path = req["path"] as? String, path.hasPrefix("/"), path.lowercased().hasSuffix(".mp4") else { throw Fail(message: "record start needs path: an absolute path ending in .mp4") }
        if FileManager.default.fileExists(atPath: path) { throw Fail(message: "\(path) exists already; give another path") }
        try? FileManager.default.createDirectory(atPath: (path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
        let id = String(UUID().uuidString.prefix(8)).lowercased()
        let r = Recorder(id: id, window: w.id, path: path, fps: max(1, min(60, (req["fps"] as? NSNumber)?.intValue ?? 30)), audio: (req["audio"] as? Bool) ?? true)
        try r.start(minutes: max(0.1, min(240, (req["minutes"] as? NSNumber)?.doubleValue ?? 30)))
        recordersLock.lock(); recorders[id] = r; recordersLock.unlock()
        return ["ok": true].merging(r.info()) { a, _ in a }
    case "stop":
        recordersLock.lock(); let all = recorders; recordersLock.unlock()
        let which = (req["id"] as? String).map { id in all.filter { $0.key == id }.map { $0.value } } ?? Array(all.values)
        if which.isEmpty { throw Fail(message: (req["id"] as? String).map { "no recording \($0) is running" } ?? "no recording is running") }
        return ["ok": true, "stopped": which.map { $0.end() }]
    case "list":
        recordersLock.lock(); let all = recorders.values.map { $0.info() }; recordersLock.unlock()
        return ["ok": true, "recordings": all]
    default: throw Fail(message: "record action is start (window, path, fps?, minutes?, audio?), stop (id?) or list")
    }
}

// The pointer in three steps, for an owner's hand on a mouse or a finger: the button goes down,
// the pointer moves (dragging while it is down), the button comes up.
var buttonDown = false

func mouse(_ req: [String: Any]) throws -> [String: Any] {
    try needAX()
    let w = try findWindow((req["window"] as? Int) ?? 0)
    guard let x = req["x"] as? Double, let y = req["y"] as? Double, let phase = req["phase"] as? String else { throw Fail(message: "mouse needs phase (down, move, up), x and y") }
    let p = screenPoint(w, x, y)
    let right = (req["button"] as? String) == "right"
    let count = Int64(max(1, min(3, (req["count"] as? Int) ?? 1)))
    switch phase {
    case "down":
        try guardTarget(w, at: p)
        _ = aim(w, req)
        try post(CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: p, mouseButton: .left))
        let e = CGEvent(mouseEventSource: source, mouseType: right ? .rightMouseDown : .leftMouseDown, mouseCursorPosition: p, mouseButton: right ? .right : .left)
        e?.setIntegerValueField(.mouseEventClickState, value: count)
        try post(e)
        buttonDown = !right
    case "move":
        try post(CGEvent(mouseEventSource: source, mouseType: buttonDown ? .leftMouseDragged : .mouseMoved, mouseCursorPosition: p, mouseButton: .left))
    case "up":
        let e = CGEvent(mouseEventSource: source, mouseType: right ? .rightMouseUp : .leftMouseUp, mouseCursorPosition: p, mouseButton: right ? .right : .left)
        e?.setIntegerValueField(.mouseEventClickState, value: count)
        try post(e)
        buttonDown = false
    default: throw Fail(message: "mouse phase is down, move or up")
    }
    return ["ok": true, "how": "pointer \(phase)"]
}

// MARK: - main

let args = CommandLine.arguments
let socketArg = args.dropFirst().first { !$0.hasPrefix("-psn_") }
guard let socketPath = socketArg else {
    // Only treat as user double-click from Launchpad/Finder when launched by LaunchServices (ppid == 1).
    // CLI invocations and background non-TTY subprocesses keep standard usage + exit(2) without popping GUI dialogs.
    if getppid() != 1 {
        fputs("usage: MiuDesk <socket path>\n", stderr)
        exit(2)
    }
    // User double-clicked MiuDesk.app from Launchpad / Finder / Applications:
    // auto-launch Miu.app if installed, otherwise show a clear explanation instead of silently exiting.
    let fm = FileManager.default
    var miuAppURL = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "ai.miulab.MiuApp")
    if miuAppURL == nil {
        let candidates = [
            "/Applications/Miu.app",
            (NSHomeDirectory() as NSString).appendingPathComponent("Applications/Miu.app"),
        ]
        if let found = candidates.first(where: { fm.fileExists(atPath: $0) }) {
            miuAppURL = URL(fileURLWithPath: found)
        }
    }
    if let appURL = miuAppURL {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
        proc.arguments = ["-a", appURL.path]
        try? proc.run()
        proc.waitUntilExit()
        exit(0)
    }
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    app.activate(ignoringOtherApps: true)
    let alert = NSAlert()
    alert.alertStyle = .informational
    alert.messageText = "MiuDesk 是 Miu 的后台辅助组件"
    alert.informativeText = "MiuDesk 会在后台自动运行，无需手动打开。请从「应用程序」或启动台打开「Miu」主程序。"
    alert.addButton(withTitle: "知道了")
    alert.runModal()
    exit(0)
}
signal(SIGPIPE, SIG_IGN)

// A process in the background has its sleeps stretched (a 12 ms pause between two events became
// 50 ms and more). This one's pauses are part of how fast a person's key press shows up.
let awake = ProcessInfo.processInfo.beginActivity(options: [.userInitiated, .latencyCritical], reason: "input events are timed")

// Ask once at start, so that MiuDesk shows up in both lists in System Settings with a switch
// to turn on. Neither call blocks; without the grants `status` says so and actions refuse.
_ = CGRequestScreenCaptureAccess()
_ = AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt": true] as CFDictionary)

// config.json sits next to run/: <home>/run/bridge.sock -> <home>/config.json
configPath = URL(fileURLWithPath: socketPath).deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("config.json").path

serve(socketPath)
