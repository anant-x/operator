import Cocoa
import PDFKit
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
func point(_ obj:Obj,_ x:String,_ y:String,_ r:CGRect) throws -> CGPoint {
    guard let a=obj[x] as? Double,let b=obj[y] as? Double,(0..<1000).contains(a),(0..<1000).contains(b) else {throw Failure("Invalid coordinates")}
    return CGPoint(x:r.minX+a*r.width/1000,y:r.minY+b*r.height/1000)
}
func mouse(_ kind:CGEventType,_ p:CGPoint,_ count:Int64=1) {
    let e=CGEvent(mouseEventSource:nil,mouseType:kind,mouseCursorPosition:p,mouseButton:.left)
    e?.setIntegerValueField(.mouseEventClickState,value:count)
    e?.post(tap:.cghidEventTap)
}
func perform(_ o:Obj,_ pid:Int32,_ bounds:CGRect) throws {
    try check(pid)
    let kind=o["action"] as? String ?? ""
    switch kind {
    case "click","double","move","drag","scroll":
        let p=try point(o,"x","y",bounds)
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
            let q=try point(o,"toX","toY",bounds)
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
func windowFrame(_ window:SCWindow) async throws -> CGImage {
    let config=SCStreamConfiguration()
    let ratio=min(2,2000/max(window.frame.width,window.frame.height))
    config.width=max(1,Int(window.frame.width*ratio))
    config.height=max(1,Int(window.frame.height*ratio))
    config.showsCursor=false
    config.ignoreShadowsSingleWindow=true
    return try await SCScreenshotManager.captureImage(contentFilter:SCContentFilter(desktopIndependentWindow:window),configuration:config)
}
func encodedFrame(_ image:CGImage) throws -> String {
    guard let data=NSBitmapImageRep(cgImage:image).representation(using:.jpeg,properties:[.compressionFactor:0.84]) else {throw Failure("Image encoding failed.")}
    return "data:image/jpeg;base64,"+data.base64EncodedString()
}
@MainActor func selfTest() async throws {
    let box=NSPanel(contentRect:NSRect(x:50,y:50,width:620,height:180),styleMask:[.borderless,.nonactivatingPanel],backing:.buffered,defer:false)
    box.backgroundColor = .white
    let label=NSTextField(labelWithString:"Operator ready")
    label.font=NSFont.systemFont(ofSize:52); label.textColor = .black
    label.sizeToFit(); label.setFrameOrigin(NSPoint(x:70,y:62))
    box.contentView?.addSubview(label)
    box.orderFrontRegardless()
    defer {box.orderOut(nil)}
    try await Task.sleep(nanoseconds:400000000)
    let list=try await SCShareableContent.excludingDesktopWindows(true,onScreenWindowsOnly:true)
    guard let win=list.windows.first(where:{Int($0.windowID)==box.windowNumber && $0.owningApplication?.processID==getpid()}) else {throw Failure("Could not find the test window.")}
    let image=try await windowFrame(win)
    let ok=readScreen(image).contains{($0["label"] as? String ?? "").lowercased().contains("operator")}
    guard ok else {throw Failure("Test window captured but text was not recognized.")}
    send(["ok":true,"width":image.width,"height":image.height,"input":AXIsProcessTrusted()])
}
func axAttr(_ e:AXUIElement,_ name:String)->CFTypeRef? {
    var value:CFTypeRef?
    return AXUIElementCopyAttributeValue(e,name as CFString,&value) == .success ? value:nil
}
func axText(_ e:AXUIElement,_ name:String)->String {
    return String(((axAttr(e,name) as? String) ?? "").prefix(180))
}
func axLabel(_ e:AXUIElement)->String {
    for name in [kAXTitleAttribute,kAXDescriptionAttribute,kAXPlaceholderValueAttribute,kAXIdentifierAttribute] {
        let label=axText(e,name)
        if !label.isEmpty{return label}
    }
    return ""
}
func walkControls(_ root:AXUIElement)->[(AXUIElement,String,String)]{
    var queue=[root],index=0
    var rows:[(AXUIElement,String,String)]=[]
    while index<queue.count && index<450 && rows.count<120 {
        let el=queue[index]; index+=1
        if axText(el,kAXSubroleAttribute)=="AXSecureTextField"{continue}
        let role=axText(el,kAXRoleAttribute)
        let label=axLabel(el)
        if !label.isEmpty && !role.isEmpty {rows.append((el,role,label))}
        if let children=axAttr(el,kAXChildrenAttribute) as? [AXUIElement] {
            queue.append(contentsOf:children.prefix(max(0,450-queue.count)))
        }
    }
    return rows
}
@MainActor func structured(_ req:Obj) throws -> Obj {
    guard AXIsProcessTrusted() else {
        _=AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt":true] as CFDictionary)
        throw Failure("Enable Accessibility for the Operator launcher and reopen it.")
    }
    guard let name=req["app"] as? String,!name.isEmpty else {throw Failure("Specify a running app.")}
    let apps=NSWorkspace.shared.runningApplications.filter{$0.activationPolicy == .regular && $0.localizedName==name}
    guard apps.count==1,let target=apps.first else {throw Failure("Open exactly one matching application.")}
    let app=AXUIElementCreateApplication(target.processIdentifier)
    AXUIElementSetMessagingTimeout(app,1)
    let windows=axAttr(app,kAXWindowsAttribute) as? [AXUIElement] ?? []
    let titles=windows.map{axText($0,kAXTitleAttribute)}
    let title=req["window"] as? String ?? ""
    let mode=req["op"] as? String ?? ""
    if mode=="windows" {return ["app":name,"windows":titles]}
    let matches=windows.filter{title.isEmpty || axText($0,kAXTitleAttribute)==title}
    let root:AXUIElement
    if title=="@menu" {
        guard let menu=axAttr(app,kAXMenuBarAttribute) else {throw Failure("No menu available.")}
        root=menu as! AXUIElement
    }else{
        guard matches.count==1,let win=matches.first else {throw Failure("Provide an exact unique window title from windows.")}
        root=win
    }
    let rows=walkControls(root)
    if mode=="controls" {return ["app":name,"window":title,"controls":rows.map{["role":$0.1,"label":$0.2]}]}
    guard let label=req["label"] as? String,!label.isEmpty else {throw Failure("Choose a named control.")}
    let found=rows.filter{$0.2==label && (req["role"]==nil || req["role"] as? String==$0.1)}
    guard found.count==1,let row=found.first else {throw Failure("No unique matching accessible control. Reinspect the window.")}
    let el=row.0
    guard axText(el,kAXSubroleAttribute) != "AXSecureTextField",!target.isTerminated else {throw Failure("Control unavailable.")}
    if mode=="setField" {
        guard ["AXTextArea","AXTextField"].contains(row.1),let text=req["text"] as? String,text.count<8000 else {throw Failure("Unsupported field or value.")}
        guard AXUIElementSetAttributeValue(el,kAXValueAttribute as CFString,text as CFString) == .success else {throw Failure("The app refused the field change.")}
        guard axAttr(el,kAXValueAttribute) as? String==text else {throw Failure("Field change unconfirmed. Check before retrying.")}
        return ["verified":true,"label":label]
    }
    if mode=="press" {
        guard ["AXButton","AXMenuItem","AXCheckBox","AXRadioButton","AXPopUpButton"].contains(row.1) else {throw Failure("Unsupported control role.")}
        let before=axText(el,kAXTitleAttribute)
        guard AXUIElementPerformAction(el,kAXPressAction as CFString) == .success else {throw Failure("Press not confirmed. Inspect the app before retrying.")}
        return ["issued":true,"verified":false,"label":before,"detail":"Press issued. Verify final state separately."]
    }
    throw Failure("Unsupported structured operation.")
}

@main struct Helper {
 @MainActor static func main() async {
    let app=NSApplication.shared
    app.setActivationPolicy(.accessory)
    do {
        if CommandLine.arguments.contains("--status") {
            send(["screen":CGPreflightScreenCaptureAccess(),"input":AXIsProcessTrusted()]);return
        }
        guard let line=readLine(),let request=try JSONSerialization.jsonObject(with:Data(line.utf8)) as? Obj else {return}
        let mode=request["action"] as? String
        if mode=="pdfText" {
            guard let path=request["path"] as? String, let doc=PDFDocument(url:URL(fileURLWithPath:path)), !doc.isLocked,
                  doc.pageCount<=100,let text=doc.string,!text.isEmpty,text.utf8.count<=131072 else {throw Failure("Use a text PDF up to 100 pages and 128 KiB extracted text.")}
            send(["text":text,"pages":doc.pageCount]);return
        }
        if mode=="clipboardWrite" {
            guard let text=request["text"] as? String else {throw Failure("Missing clipboard text.")}
            let board=NSPasteboard.general
            board.clearContents()
            guard board.setString(text,forType:.string),board.string(forType:.string)==text else {throw Failure("Clipboard write unverified.")}
            send(["verified":true]);return
        }
        if mode=="structured" {send(try structured(request));return}
        if mode=="apps" {
            send(["apps":NSWorkspace.shared.runningApplications.filter{$0.activationPolicy == .regular}.compactMap{$0.localizedName}.sorted()]);return
        }
        guard CGPreflightScreenCaptureAccess() else { _=CGRequestScreenCaptureAccess();throw Failure("Allow Screen Recording in Privacy & Security, then reopen Operator.") }
        if mode=="test" {try await selfTest();return}
        if mode=="sources" || mode=="inspect" {
            let list=try await SCShareableContent.excludingDesktopWindows(true,onScreenWindowsOnly:true)
            let windows=list.windows.filter { $0.windowLayer==0 && $0.frame.width>80 && $0.frame.height>50 && $0.owningApplication != nil }
            if mode=="sources" {
                let items:[Obj]=windows.map { ["id":$0.windowID,"pid":$0.owningApplication!.processID,"app":$0.owningApplication!.applicationName,"title":String(($0.title ?? "").prefix(80))] }
                let monitors:[Obj]=list.displays.map { ["id":$0.displayID,"width":$0.width,"height":$0.height] }
                send(["windows":items,"displays":monitors]);return
            }
            guard let id=request["id"] as? UInt32,let pid=request["pid"] as? Int32,
                  let win=windows.first(where:{$0.windowID==id && $0.owningApplication?.processID==pid}) else {throw Failure("Window closed or unavailable. Select it again.")}
            let image=try await windowFrame(win)
            send(["image":try encodedFrame(image),"labels":readScreen(image),"app":win.owningApplication!.applicationName]);return
        }
        guard AXIsProcessTrusted() else {
            _=AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt":true] as CFDictionary)
            throw Failure("Allow Accessibility in Privacy & Security, then reopen Operator.")
        }
        let displayID=request["display"] as? UInt32 ?? CGMainDisplayID()
        guard CGDisplayIsActive(displayID) != 0 else {throw Failure("Selected display disconnected.")}
        let bounds=CGDisplayBounds(displayID)
        if request["action"] as? String=="capture" {
            let target=try front()
            try check(target.processIdentifier)
            let focus=focusContext(target.processIdentifier)
            let list=try await SCShareableContent.excludingDesktopWindows(false,onScreenWindowsOnly:true)
            guard let display=list.displays.first(where:{$0.displayID==displayID}) else {throw Failure("Missing display")}
            let config=SCStreamConfiguration()
            config.width=min(2048,display.width);config.height=config.width*display.height/display.width
            config.showsCursor=false
            let image=try await SCScreenshotManager.captureImage(contentFilter:SCContentFilter(display:display,excludingWindows:[]),configuration:config)
            try check(target.processIdentifier)
            guard let data=NSBitmapImageRep(cgImage:image).representation(using:.jpeg,properties:[.compressionFactor:0.78]) else {throw Failure("Capture failed")}
            let labels=readScreen(image)
            try check(target.processIdentifier)
            guard NSDictionary(dictionary:focus).isEqual(to:focusContext(target.processIdentifier)) else {throw Failure("Focus changed during capture.")}
            send(["display":displayID,"bounds":NSStringFromRect(bounds),"focus":focus,"labels":labels,"pid":target.processIdentifier,"app":target.localizedName ?? "App","image":"data:image/jpeg;base64,"+data.base64EncodedString()])
        } else {
            guard let pid=request["pid"] as? Int32,let action=request["step"] as? Obj else {throw Failure("Missing review")}
            let target=try front()
            try check(pid)
            guard let focus=request["focus"] as? Obj, !focus.isEmpty,
                  NSDictionary(dictionary:focus).isEqual(to:focusContext(pid)) else {throw Failure("Window or focused control changed. Review the current app.")}
            guard request["bounds"] as? String==NSStringFromRect(bounds) else {throw Failure("Display layout changed.")}
            var destination:NSRunningApplication?
            if action["action"] as? String=="switchApp" {
                guard let next=action["destination"] as? Int32,let dest=NSRunningApplication(processIdentifier:next),
                      dest.activationPolicy == .regular, dest.localizedName == action["name"] as? String else {throw Failure("Destination application changed.")}
                destination=dest
            }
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
            guard let expiry=request["expires"] as? Double,Date().timeIntervalSince1970*1000<expiry else {throw Failure("Approval expired. Review a new image.")}
            guard NSWorkspace.shared.frontmostApplication?.processIdentifier==getpid() || NSWorkspace.shared.frontmostApplication?.processIdentifier==pid else {throw Failure("Another app is active.")}
            if let dest=destination {
                guard !escape(),!dest.isTerminated, dest.activate(options:[]) else {throw Failure("Could not switch applications.")}
                try await Task.sleep(nanoseconds:500000000)
                guard try front().processIdentifier==dest.processIdentifier else {throw Failure("Application did not come forward.")}
                send(["ok":true]);return
            }
            target.activate(options:[])
            try await Task.sleep(nanoseconds:350000000)
            guard NSDictionary(dictionary:focus).isEqual(to:focusContext(pid)) else {throw Failure("Window or control changed during approval.")}
            guard bounds==CGDisplayBounds(displayID), CGDisplayIsActive(displayID) != 0 else {throw Failure("Display changed.")}
            guard CGEventSource.secondsSinceLastEventType(.combinedSessionState,eventType:.mouseMoved)>0.22,
                  CGEventSource.secondsSinceLastEventType(.combinedSessionState,eventType:.keyDown)>0.22 else {throw Failure("User activity detected. Input paused.")}
            try perform(action,pid,bounds)
            send(["ok":true])
        }
    } catch { send(["error":(error as? Failure)?.message ?? error.localizedDescription]) }
 }
}
