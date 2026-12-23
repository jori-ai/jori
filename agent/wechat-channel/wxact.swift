// wxact: one small, checked input step in WeChat's main window. Every step
// refuses unless WeChat is in front; sender.mjs looks at the window between
// steps and decides whether to go on. Needs Accessibility.
//
//   wxact idle            seconds since the last key or mouse input on this Mac
//   wxact front           bring WeChat to the front
//   wxact back <bundle>   bring another app back to the front
//   wxact click <x> <y> [window id]
//                         click at window coordinates (the main window, or the WeChat
//                         window with that id from `wxread --all`), only if that
//                         window is what is there
//   wxact type            type stdin into the focused field (no line breaks)
//   wxact clear           select all in the focused field and delete it
//   wxact return          press Return once
import AppKit

let WX = "com.tencent.xinWeChat"
func out(_ d: [String: Any]) -> Never {
  FileHandle.standardOutput.write(try! JSONSerialization.data(withJSONObject: d)); exit((d["ok"] as? Bool) == true ? 0 : 1)
}
func fail(_ e: String) -> Never { out(["ok": false, "error": e]) }
let args = CommandLine.arguments
guard args.count > 1 else { fail("usage") }
_ = NSApplication.shared
let src = CGEventSource(stateID: .hidSystemState)

if args[1] == "idle" { out(["ok": true, "idle": CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: CGEventType(rawValue: ~0)!)]) }
guard CGPreflightPostEventAccess() else { fail("no-accessibility") }
func front() -> NSRunningApplication? { NSWorkspace.shared.frontmostApplication }
func activate(_ id: String) -> Bool {
  guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: id) else { return false }
  let c = NSWorkspace.OpenConfiguration(); c.activates = true
  NSWorkspace.shared.openApplication(at: url, configuration: c)
  for _ in 0..<40 { RunLoop.main.run(until: Date().addingTimeInterval(0.1)); if front()?.bundleIdentifier == id { return true } }
  return false
}
if args[1] == "front" {
  guard !NSRunningApplication.runningApplications(withBundleIdentifier: WX).isEmpty else { fail("wechat-not-running") }
  let was = front()?.bundleIdentifier ?? ""
  activate(WX) ? out(["ok": true, "was": was]) : fail("could-not-activate")
}
if args[1] == "back" { out(["ok": args.count > 2 && activate(args[2])]) }

guard let app = front(), app.bundleIdentifier == WX else { fail("wechat-not-in-front") }
let pid = app.processIdentifier
func key(_ code: CGKeyCode, _ flags: CGEventFlags = []) {
  for down in [true, false] { let e = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: down)!; e.flags = flags; e.postToPid(pid); usleep(30_000) }
}
switch args[1] {
case "click":
  guard args.count == 4 || args.count == 5, let x = Double(args[2]), let y = Double(args[3]) else { fail("usage") }
  let wins = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]) ?? []
  func rect(_ w: [String: Any]) -> CGRect { CGRect(dictionaryRepresentation: w[kCGWindowBounds as String] as! CFDictionary) ?? .zero }
  let named = args.count == 5 ? Int(args[4]) : nil
  let mine = wins.filter { w in
    guard (w[kCGWindowOwnerPID as String] as? pid_t) == pid else { return false }
    if let n = named { return (w[kCGWindowNumber as String] as? Int) == n }
    return rect(w).width >= 500 && rect(w).height >= 400
  }
  guard let win = mine.first else { fail(named == nil ? "no-main-window" : "no-such-window") }
  let p = CGPoint(x: rect(win).minX + x, y: rect(win).minY + y)
  // The Dock keeps a clear window over the whole screen; it only matters where
  // the Dock bar is, which visibleFrame leaves out. Notification Center does the
  // same at times; it only matters on the right, where its banners and panel are.
  guard let screen = NSScreen.screens.first(where: { let f = $0.visibleFrame, h = NSScreen.screens[0].frame.maxY; return CGRect(x: f.minX, y: h - f.maxY, width: f.width, height: f.height).contains(p) }) else { fail("point-off-screen-or-under-dock") }
  func clearOverlay(_ w: [String: Any]) -> Bool {
    // The mouse pointer itself is listed as a window on some displays.
    if (w[kCGWindowOwnerName as String] as? String) == "Window Server", let l = w[kCGWindowLayer as String] as? Int, l >= Int(CGWindowLevelForKey(.cursorWindow)) { return true }
    guard rect(w).width >= screen.frame.width && rect(w).height >= screen.frame.height else { return false }
    let owner = w[kCGWindowOwnerName as String] as? String
    return owner == "Dock" || (owner == "Notification Center" && p.x < screen.frame.maxX - 420)
  }
  // The list is front to back: the first window under the point must be this one.
  let top = wins.first { rect($0).contains(p) && (($0[kCGWindowAlpha as String] as? Double) ?? 1) > 0 && !clearOverlay($0) }
  guard let t = top?[kCGWindowNumber as String] as? Int, t == win[kCGWindowNumber as String] as? Int else { fail("something-covers-wechat") }
  for t in [CGEventType.mouseMoved, .leftMouseDown, .leftMouseUp] { CGEvent(mouseEventSource: src, mouseType: t, mouseCursorPosition: p, mouseButton: .left)!.post(tap: .cghidEventTap); usleep(60_000) }
case "type":
  let text = String(decoding: FileHandle.standardInput.readDataToEndOfFile(), as: UTF8.self)
  guard !text.isEmpty, !text.contains(where: { $0.isNewline }) else { fail("empty-or-multiline") }
  for ch in text {
    let u = Array(String(ch).utf16)
    for down in [true, false] { let e = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: down)!; e.flags = []; e.keyboardSetUnicodeString(stringLength: u.count, unicodeString: u); e.postToPid(pid) }
    usleep(UInt32.random(in: 18_000...55_000))
  }
case "clear": key(0, .maskCommand); key(51)
case "return": key(36)
default: fail("usage")
}
out(["ok": true])
