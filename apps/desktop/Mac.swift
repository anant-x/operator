import Cocoa
import Vision
import ApplicationServices
import ScreenCaptureKit

typealias Obj = [String:Any]
struct Failure: Error { let message:String; init(_ s:String){message=s} }
func send(_ value:Obj) {
    let data = try! JSONSerialization.data(withJSONObject:value)
    FileHandle.standardOutput.write(data + Data([10]))
}
func escape() -> Bool { CGEventSource.keyState(.combinedSessionState,key:53) }
func front() throws -> NSRunningApplication {
    guard let a = NSWorkspace.shared.frontmostApplication, a.processIdentifier != getpid() else {throw Failure("No foreground app")}
    return a
}
func check(_ pid:Int32) throws {
    guard !escape(), try front().processIdentifier == pid else {throw Failure("Stopped or foreground app changed. Start again.")}
    guard AXIsProcessTrusted() else {throw Failure("Enable Accessibility in System Settings → Privacy & Security.")}
    var element:CFTypeRef?
    guard AXUIElementCopyAttributeValue(AXUIElementCreateSystemWide(),kAXFocusedUIElementAttribute as CFString,&element) == .success, let element else {throw Failure("Cannot verify focused control.")}
    var role:CFTypeRef?
    AXUIElementCopyAttributeValue(element as! AXUIElement,kAXSubroleAttribute as CFString,&role)
    if role as? String == "AXSecureTextField" {throw Failure("Finish secure input yourself.")}
}
func focusContext(_ pid:Int32) -> Obj {
    let a=AXUIElementCreateApplication(pid)
    func attr(_ e:AXUIElement,_ name:String) -> CFTypeRef? {
        var v:CFTypeRef?
        return AXUIElementCopyAttributeValue(e,name as CFString,&v) == .success ? v : nil
    }
    var result:Obj=[:]
    for (key,name) in [("window",kAXFocusedWindowAttribute),("control",kAXFocusedUIElementAttribute)] {
        guard let item=attr(a,name) else {continue}
        let el=item as! AXUIElement
        for (label,attribute) in [("Role",kAXRoleAttribute),("Title",kAXTitleAttribute),("Id",kAXIdentifierAttribute)] {
            if let value=attr(el,attribute) as? String {result[key+label]=String(value.prefix(120))}
        }
    }
    return result
}
func readScreen(_ image:CGImage) -> [Obj] {
    let request=VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection=false
    do {try VNImageRequestHandler(cgImage:image).perform([request])} catch {return []}
    return (request.results ?? []).prefix(90).compactMap { item -> Obj? in
        guard let text=item.topCandidates(1).first, text.confidence>=0.55 else {return nil}
        let box=item.boundingBox
        return ["label":String(text.string.prefix(120)),"x":Int(box.midX*1000),"y":Int((1-box.midY)*1000)]
    }
}
func point(_ obj:Obj,_ x:String,_ y:String) throws -> CGPoint {
    guard let a=obj[x] as? Double,let b=obj[y] as? Double,(0..<1000).contains(a),(0..<1000).contains(b) else {throw Failure("Invalid coordinates")}
    let r=CGDisplayBounds(CGMainDisplayID())
    return CGPoint(x:r.minX+a*r.width/1000,y:r.minY+b*r.height/1000)
}
func mouse(_ kind:CGEventType,_ p:CGPoint,_ count:Int64=1) {
    let e=CGEvent(mouseEventSource:nil,mouseType:kind,mouseCursorPosition:p,mouseButton:.left)
    e?.setIntegerValueField(.mouseEventClickState,value:count)
    e?.post(tap:.cghidEventTap)
}
func perform(_ o:Obj,_ pid:Int32) throws {
    try check(pid)
    let kind=o["action"] as? String ?? ""
    switch kind {
    case "click","double","move","drag","scroll":
        let p=try point(o,"x","y")
        guard let hit=CGWindowListCopyWindowInfo([.optionOnScreenOnly,.excludeDesktopElements],kCGNullWindowID) as? [Obj],
              let w=hit.first(where:{ row in
                guard let b=row["kCGWindowBounds"] as? NSDictionary,let r=CGRect(dictionaryRepresentation:b) else{return false}
                return r.contains(p) && (row["kCGWindowAlpha"] as? Double ?? 0)>0
              }),w["kCGWindowOwnerPID"] as? Int32 == pid else {throw Failure("Target is outside the foreground app.")}
        mouse(.mouseMoved,p)
        if kind=="move" {return}
        if kind=="scroll" {
            guard let n=o["lines"] as? Int32,(-12...12).contains(n) else {throw Failure("Invalid scroll")}
            CGEvent(scrollWheelEvent2Source:nil,units:.line,wheelCount:1,wheel1:n,wheel2:0,wheel3:0)?.post(tap:.cghidEventTap)
            return
        }
        if kind=="drag" {
            let q=try point(o,"toX","toY")
            guard let b=w["kCGWindowBounds"] as? NSDictionary, CGRect(dictionaryRepresentation:b)?.contains(q)==true else {throw Failure("Drag outside window")}
            var current=p
            mouse(.leftMouseDown,p)
            defer { mouse(.leftMouseUp,current) }
            for i in 1...20 {
                if escape() || NSWorkspace.shared.frontmostApplication?.processIdentifier != pid {throw Failure("Drag stopped")}
                current=CGPoint(x:p.x+(q.x-p.x)*CGFloat(i)/20,y:p.y+(q.y-p.y)*CGFloat(i)/20)
                mouse(.leftMouseDragged,current); usleep(12000)
            }
        } else {
            mouse(.leftMouseDown,p);mouse(.leftMouseUp,p)
            if kind=="double" {usleep(60000);try check(pid);mouse(.leftMouseDown,p,2);mouse(.leftMouseUp,p,2)}
        }
    case "type":
        guard let s=o["text"] as? String,s.utf16.count<=240,!s.unicodeScalars.contains(where:CharacterSet.controlCharacters.contains) else {throw Failure("Invalid text")}
        for c in s {
            try check(pid)
            let chars=Array(String(c).utf16)
            for down in [true,false] {
                let e=CGEvent(keyboardEventSource:nil,virtualKey:0,keyDown:down)
                e?.keyboardSetUnicodeString(stringLength:chars.count,unicodeString:chars)
                e?.post(tap:.cghidEventTap)
            }
            usleep(8000)
        }
    case "key":
        let codes:[String:CGKeyCode]=["return":36,"tab":48,"space":49,"backspace":51,"left":123,"right":124,"up":126,"down":125,"escape":53,"undo":6,"selectAll":0,"save":1]
        let key=o["key"] as? String ?? ""
        guard let code=codes[key] else {throw Failure("Unsupported key")}
        for down in [true,false] {
            let e=CGEvent(keyboardEventSource:nil,virtualKey:code,keyDown:down)
            if ["undo","selectAll","save"].contains(key) { e?.flags = .maskCommand }
            e?.post(tap:.cghidEventTap)
        }
    default: throw Failure("Unknown action")
    }
}
@main struct Helper {
 @MainActor static func main() async {
    let app=NSApplication.shared
    app.setActivationPolicy(.accessory)
    do {
        if CommandLine.arguments.contains("--status") {
            send(["screen":CGPreflightScreenCaptureAccess(),"input":AXIsProcessTrusted()]);return
        }
        guard CGPreflightScreenCaptureAccess() else { _=CGRequestScreenCaptureAccess();throw Failure("Allow Screen Recording in Privacy & Security, then reopen Operator.") }
        guard AXIsProcessTrusted() else {
            _=AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt":true] as CFDictionary)
            throw Failure("Allow Accessibility in Privacy & Security, then reopen Operator.")
        }
        guard let line=readLine(),let request=try JSONSerialization.jsonObject(with:Data(line.utf8)) as? Obj else {return}
        if request["action"] as? String=="capture" {
            let target=try front()
            try check(target.processIdentifier)
            let focus=focusContext(target.processIdentifier)
            let list=try await SCShareableContent.excludingDesktopWindows(false,onScreenWindowsOnly:true)
            guard let display=list.displays.first(where:{$0.displayID==CGMainDisplayID()}) else {throw Failure("Missing display")}
            let config=SCStreamConfiguration()
            config.width=min(1600,display.width);config.height=config.width*display.height/display.width
            config.showsCursor=false
            let image=try await SCScreenshotManager.captureImage(contentFilter:SCContentFilter(display:display,excludingWindows:[]),configuration:config)
            try check(target.processIdentifier)
            guard let data=NSBitmapImageRep(cgImage:image).representation(using:.jpeg,properties:[.compressionFactor:0.78]) else {throw Failure("Capture failed")}
            let labels=readScreen(image)
            try check(target.processIdentifier)
            guard NSDictionary(dictionary:focus).isEqual(to:focusContext(target.processIdentifier)) else {throw Failure("Focus changed during capture.")}
            send(["focus":focus,"labels":labels,"pid":target.processIdentifier,"app":target.localizedName ?? "App","image":"data:image/jpeg;base64,"+data.base64EncodedString()])
        } else {
            guard let pid=request["pid"] as? Int32,let action=request["step"] as? Obj else {throw Failure("Missing review")}
            let target=try front()
            try check(pid)
            guard let focus=request["focus"] as? Obj, !focus.isEmpty,
                  NSDictionary(dictionary:focus).isEqual(to:focusContext(pid)) else {throw Failure("Window or focused control changed. Review the current app.")}
            let dialog=NSAlert()
            dialog.messageText="Operator • "+(target.localizedName ?? "App")
            dialog.informativeText=String(decoding:try JSONSerialization.data(withJSONObject:action,options:[.prettyPrinted,.sortedKeys]),as:UTF8.self)
            if let encoded=request["preview"] as? String,let bytes=Data(base64Encoded:encoded),let picture=NSImage(data:bytes) {
                let size=NSSize(width:480,height:480*picture.size.height/picture.size.width)
                let preview=NSImage(size:size)
                preview.lockFocus()
                picture.draw(in:NSRect(origin:.zero,size:size))
                for (x,y) in [("x","y"),("toX","toY")] {
                    if let a=action[x] as? Double,let b=action[y] as? Double {
                        let ring=NSBezierPath(ovalIn:NSRect(x:a*size.width/1000-8,y:(1-b/1000)*size.height-8,width:16,height:16))
                        NSColor.white.setStroke();ring.lineWidth=5;ring.stroke()
                        NSColor.systemRed.setStroke();ring.lineWidth=3;ring.stroke()
                    }
                }
                preview.unlockFocus()
                let view=NSImageView(frame:NSRect(origin:.zero,size:size))
                view.image=preview
                dialog.accessoryView=view
            }
            dialog.addButton(withTitle:"Stop").keyEquivalent="\r"
            dialog.addButton(withTitle:"Allow once")
            app.activate(ignoringOtherApps:true)
            guard dialog.runModal() == .alertSecondButtonReturn else {throw Failure("Stopped by user")}
            target.activate(options:[])
            try await Task.sleep(nanoseconds:350000000)
            guard NSDictionary(dictionary:focus).isEqual(to:focusContext(pid)) else {throw Failure("Window or control changed during approval.")}
            try perform(action,pid)
            send(["ok":true])
        }
    } catch { send(["error":(error as? Failure)?.message ?? error.localizedDescription]) }
 }
}
