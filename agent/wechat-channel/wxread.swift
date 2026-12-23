// wxread: capture WeChat's main window (only that window, never the screen) and
// print its recognised text with positions as JSON. Reads only: it never
// clicks, types or activates anything. Needs Screen Recording for the process
// that starts it. The picture stays in memory and is never written to disk.
//
//   {"ok":true,"width","height","lines":[{text,conf,x,y,w,h}],"badges":[y,...]}
//
// `badges`: y (points) of each unread badge: red pixels in the narrow strip just
// right of the avatars, where the badge overhangs (an avatar's own red never
// reaches it).
//
// `wxread --all` instead reads every WeChat window on screen (the main one, the
// search popup, the Add Contacts and friend-request windows), for contacts.mjs:
//   {"ok":true,"windows":[{id,title,width,height,lines}]}
import AppKit
import ScreenCaptureKit
import Vision

struct Line: Codable { let text: String; let conf: Float; let x, y, w, h: Double }
struct Out: Codable { var ok: Bool; var error: String?; var width = 0.0; var height = 0.0; var lines: [Line] = []; var badges: [Double] = [] }
struct Win: Codable { let id: Int; let title: String; let width, height: Double; let lines: [Line] }
struct All: Codable { let ok: Bool; let windows: [Win] }
func emit(_ o: Out) -> Never { FileHandle.standardOutput.write(try! JSONEncoder().encode(o)); exit(o.ok ? 0 : 1) }
func fail(_ e: String) -> Never { emit(Out(ok: false, error: e)) }

_ = NSApplication.shared // ScreenCaptureKit asserts without it in a command-line tool
guard CGPreflightScreenCaptureAccess() else { fail("no-screen-recording") }

func resized(_ img: CGImage, _ w: Int, _ h: Int) -> CGImage {
  if img.width == w && img.height == h { return img }
  guard let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return img }
  ctx.interpolationQuality = .high
  ctx.draw(img, in: CGRect(x: 0, y: 0, width: w, height: h))
  return ctx.makeImage() ?? img
}

func badgeRows(_ img: CGImage, scale: Double) -> [Double] {
  let w = img.width, h = img.height
  var px = [UInt8](repeating: 0, count: w * h * 4)
  guard let ctx = CGContext(data: &px, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4, space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return [] }
  ctx.draw(img, in: CGRect(x: 0, y: 0, width: w, height: h))
  let x0 = Int(109 * scale), x1 = min(w, Int(117 * scale))
  var out: [Double] = [], start: Int? = nil
  for y in 0..<h {
    var red = 0
    for x in x0..<x1 { let i = (y * w + x) * 4; if px[i] > 220 && px[i + 1] < 110 && px[i + 2] < 110 { red += 1 } }
    if red >= 3 { if start == nil { start = y } }
    else if let s = start { if Double(y - s) >= 5 * scale { out.append(Double(s + y) / 2 / scale) }; start = nil }
  }
  return out
}

// One window as a 2x picture plus its recognised text. The picture stays in memory.
func look(_ win: SCWindow) async throws -> (CGImage, [Line]) {
  let W = Double(win.frame.width), H = Double(win.frame.height), scale = 2.0
  let cfg = SCStreamConfiguration()
  let filter = SCContentFilter(desktopIndependentWindow: win)
  // Capture at the display's own scale (1 without Screen Sharing's Retina display;
  // a larger picture would only be padded), then enlarge: small text reads better at 2x.
  let native = Double(filter.pointPixelScale)
  cfg.width = Int(W * native); cfg.height = Int(H * native); cfg.showsCursor = false
  let img = resized(try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg), Int(W * scale), Int(H * scale))
  let req = VNRecognizeTextRequest()
  req.recognitionLevel = .accurate
  req.usesLanguageCorrection = false
  req.recognitionLanguages = ["zh-Hans", "en-US"]
  try VNImageRequestHandler(cgImage: img).perform([req])
  let lines = (req.results ?? []).compactMap { o -> Line? in
    guard let c = o.topCandidates(1).first else { return nil }
    let b = o.boundingBox
    return Line(text: c.string, conf: c.confidence, x: b.minX * W, y: (1 - b.maxY) * H, w: b.width * W, h: b.height * H)
  }
  return (img, lines)
}

let all = CommandLine.arguments.contains("--all")

Task {
  do {
    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
    if all {
      var windows: [Win] = []
      for w in content.windows where w.owningApplication?.bundleIdentifier == "com.tencent.xinWeChat" && w.isOnScreen && w.frame.width >= 200 && w.frame.height >= 100 {
        windows.append(Win(id: Int(w.windowID), title: w.title ?? "", width: w.frame.width, height: w.frame.height, lines: try await look(w).1))
      }
      FileHandle.standardOutput.write(try JSONEncoder().encode(All(ok: true, windows: windows))); exit(0)
    }
    let mine = content.windows.filter { $0.owningApplication?.bundleIdentifier == "com.tencent.xinWeChat" && $0.windowLayer == 0 }
    if mine.isEmpty { fail("wechat-not-running") }
    guard let win = mine.filter({ $0.frame.width >= 500 && $0.frame.height >= 400 }).max(by: { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height }) else { fail("no-main-window") }
    let (img, lines) = try await look(win)
    emit(Out(ok: true, width: Double(win.frame.width), height: Double(win.frame.height), lines: lines, badges: badgeRows(img, scale: 2.0)))
  } catch { fail("\(error)") }
}
RunLoop.main.run(until: Date().addingTimeInterval(20))
fail("timeout")
