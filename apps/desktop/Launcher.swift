import Cocoa
import Carbon

@MainActor final class Launcher:NSObject,NSApplicationDelegate {
    let browser=Process()
    let commands=Pipe()
    let output=Pipe()
    var item:NSStatusItem!
    var shortcut:EventHotKeyRef?
    var closing=false
    // Updates: the Node side reports its state as "@operator {json}" lines on stdout.
    var pending=Data()
    var update:[String:Any]=[:]
    var manualCheck=false
    var shownNotice=""
    let updateState=NSMenuItem(title:"Updates",action:nil,keyEquivalent:"")
    let checkItem=NSMenuItem(title:"Check for Updates…",action:#selector(Launcher.checkUpdates),keyEquivalent:"")
    let installItem=NSMenuItem(title:"Install Update Now",action:#selector(Launcher.installUpdate),keyEquivalent:"")
    let stableItem=NSMenuItem(title:"Stable",action:#selector(Launcher.useStable),keyEquivalent:"")
    let nightlyItem=NSMenuItem(title:"Nightly",action:#selector(Launcher.useNightly),keyEquivalent:"")
    let autoItem=NSMenuItem(title:"Install Updates Automatically",action:#selector(Launcher.toggleAuto),keyEquivalent:"")
    let rollbackItem=NSMenuItem(title:"Go Back to Previous Version…",action:#selector(Launcher.rollBack),keyEquivalent:"")
    let historyItem=NSMenuItem(title:"Update History…",action:#selector(Launcher.showHistory),keyEquivalent:"")
    func alert(_ message:String) {
        let dialog=NSAlert()
        dialog.messageText="Operator"
        dialog.informativeText=message
        dialog.runModal()
    }
    func applicationDidFinishLaunching(_ notification:Notification) {
        let fm=FileManager.default
        let paths=["/opt/homebrew/bin/node","/usr/local/bin/node"]
        guard let node=paths.first(where:{fm.isExecutableFile(atPath:$0)}),let root=Bundle.main.resourceURL else {
            alert("Install Node.js 24.2 or newer in /opt/homebrew/bin or /usr/local/bin.");NSApp.terminate(nil);return
        }
        let brave="/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"
        var env=ProcessInfo.processInfo.environment
        if env["OPERATOR_CHROMIUM"]==nil && fm.isExecutableFile(atPath:brave) {env["OPERATOR_CHROMIUM"]=brave}
        env["OPERATOR_BUNDLED_HELPER"]=Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers/OperatorMac").path
        let daemon=Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers/operatord").path
        if env["OPERATOR_DAEMON_BIN"]==nil && fm.isExecutableFile(atPath:daemon) {env["OPERATOR_BUNDLED_DAEMON"]=daemon}
        env["OPERATOR_MENU"]="1"
        // The updater replaces this bundle and waits for this process to quit first.
        env["OPERATOR_APP_BUNDLE"]=Bundle.main.bundlePath
        env["OPERATOR_APP_PID"]=String(ProcessInfo.processInfo.processIdentifier)
        browser.environment=env
        browser.executableURL=URL(fileURLWithPath:node)
        browser.arguments=[root.appendingPathComponent("apps/desktop/start.js").path]
        browser.currentDirectoryURL=root
        browser.standardInput=commands
        browser.standardOutput=output
        output.fileHandleForReading.readabilityHandler={handle in
            let data=handle.availableData
            if data.isEmpty {handle.readabilityHandler=nil;return}
            FileHandle.standardOutput.write(data)
            DispatchQueue.main.async {self.received(data)}
        }
        browser.terminationHandler={task in
            DispatchQueue.main.async {
                // 75: quitting so the installer can put the new version in place and start it.
                if task.terminationStatus == 75 {self.closing=true;NSApp.terminate(nil);return}
                if task.terminationStatus != 0 && !self.closing {
                    self.alert("Workspace closed unexpectedly. Check Brave or Playwright Chromium is installed and close other Operator launchers sharing this profile.")
                }
                NSApp.terminate(nil)
            }
        }
        do {try browser.run()} catch {alert(error.localizedDescription);NSApp.terminate(nil);return}
        item=NSStatusBar.system.statusItem(withLength:NSStatusItem.variableLength)
        item.button?.title="Operator"
        let menu=NSMenu()
        for (name,action) in [("Show workspace",#selector(show)),("Pause all",#selector(pause))] {
            let entry=menu.addItem(withTitle:name,action:action,keyEquivalent:"")
            entry.target=self
        }
        menu.addItem(NSMenuItem.separator())
        updateState.isEnabled=false
        menu.addItem(updateState)
        let channels=NSMenu()
        for entry in [stableItem,nightlyItem] {entry.target=self;channels.addItem(entry)}
        let channelItem=NSMenuItem(title:"Update Channel",action:nil,keyEquivalent:"")
        channelItem.submenu=channels
        for entry in [checkItem,installItem] {entry.target=self;menu.addItem(entry)}
        menu.addItem(channelItem)
        for entry in [autoItem,rollbackItem,historyItem] {entry.target=self;menu.addItem(entry)}
        menu.addItem(NSMenuItem.separator())
        let quitItem=menu.addItem(withTitle:"Quit Operator",action:#selector(quit),keyEquivalent:"")
        quitItem.target=self
        menu.autoenablesItems=false
        item.menu=menu
        refreshUpdates()
        var event=EventTypeSpec(eventClass:OSType(kEventClassKeyboard),eventKind:UInt32(kEventHotKeyPressed))
        InstallEventHandler(GetApplicationEventTarget(),{_,_,_ in
            DispatchQueue.main.async { (NSApplication.shared.delegate as? Launcher)?.pause() }
            return noErr
        },1,&event,nil,nil)
        let result=RegisterEventHotKey(UInt32(kVK_ANSI_9),UInt32(cmdKey|optionKey|shiftKey),EventHotKeyID(signature:0x4F505431,id:1),GetApplicationEventTarget(),0,&shortcut)
        if result==noErr {menu.item(at:1)?.title="Pause all   ⌥⇧⌘9"}
        print("Operator menu ready")
        fflush(stdout)
    }
    func command(_ value:String) {
        guard browser.isRunning else {return}
        try? commands.fileHandleForWriting.write(contentsOf:Data((value+"\n").utf8))
    }
    func received(_ data:Data) {
        pending.append(data)
        while let end=pending.firstIndex(of:10) {
            let raw=pending.subdata(in:pending.startIndex..<end)
            pending.removeSubrange(pending.startIndex...end)
            guard let text=String(data:raw,encoding:.utf8),text.hasPrefix("@operator ") else {continue}
            let json=Data(text.dropFirst(10).utf8)
            if let message=(try? JSONSerialization.jsonObject(with:json)) as? [String:Any] {handle(message)}
        }
        if pending.count>1_000_000 {pending.removeAll()}
    }
    func handle(_ message:[String:Any]) {
        switch message["type"] as? String ?? "" {
        case "update":
            update=message
            refreshUpdates()
            let state=message["state"] as? String ?? ""
            if let notice=message["notice"] as? String,notice != shownNotice {
                shownNotice=notice
                if notice.contains("went back") || notice.contains("not installed") {alert(notice)}
            }
            if manualCheck {
                if state=="up_to_date" {manualCheck=false;alert("Operator \(version(message["current"])) is up to date.")}
                else if state=="error" {manualCheck=false;alert(message["error"] as? String ?? "The update check failed.")}
                else if state=="ready" {
                    manualCheck=false
                    alert("Operator \(version(message["ready"])) is ready. It installs when Operator is not busy, or choose Install Update Now.")
                }
            }
        case "update.error":
            manualCheck=false
            alert(message["message"] as? String ?? "The update failed.")
        case "update.history":
            let entries=message["entries"] as? [[String:Any]] ?? []
            let lines=entries.prefix(15).map {e -> String in
                let at=(e["at"] as? String ?? "").replacingOccurrences(of:"T",with:" ").prefix(16)
                let event=(e["event"] as? String ?? "").replacingOccurrences(of:"_",with:" ")
                let target=version(e["to"])
                let reason=(e["reason"] as? String).map {" — "+$0} ?? ""
                return "\(at)  \(event) \(target)\(reason)"
            }
            alert(lines.isEmpty ? "No updates yet." : lines.joined(separator:"\n"))
        default: break
        }
    }
    func version(_ value:Any?) -> String {
        guard let v=value as? [String:Any] else {return ""}
        return v["version"] as? String ?? ""
    }
    func refreshUpdates() {
        let state=update["state"] as? String ?? "idle"
        let enabled=(update["enabled"] as? Bool) ?? false
        let settings=update["settings"] as? [String:Any] ?? [:]
        let current=version(update["current"])
        let ready=version(update["ready"])
        let available=version(update["available"])
        var title="Operator \(current)"
        switch state {
        case "disabled": title="Automatic updates unavailable"
        case "checking": title="Checking for updates…"
        case "downloading":
            let p=Int(((update["progress"] as? Double) ?? 0)*100)
            title="Downloading \(available) — \(p)%"
        case "verifying": title="Verifying \(available)…"
        case "ready": title="\(ready) ready to install"
        case "installing": title="Installing \(ready)…"
        case "up_to_date": title="Operator \(current) — up to date"
        case "error": title="Update problem — see Check for Updates"
        default: break
        }
        updateState.title=title
        updateState.toolTip=(update["waiting"] as? String) ?? (update["blocker"] as? String) ?? (update["disabled"] as? String) ?? (update["error"] as? String)
        checkItem.isEnabled=enabled && state != "installing"
        installItem.isEnabled=enabled && !ready.isEmpty && state != "installing"
        installItem.title=ready.isEmpty ? "Install Update Now" : "Install \(ready) Now"
        let channel=settings["channel"] as? String ?? "stable"
        stableItem.state=channel=="stable" ? .on : .off
        nightlyItem.state=channel=="nightly" ? .on : .off
        stableItem.isEnabled=enabled
        nightlyItem.isEnabled=enabled
        autoItem.state=((settings["auto"] as? Bool) ?? true) ? .on : .off
        autoItem.isEnabled=enabled
        rollbackItem.isEnabled=enabled && state != "installing"
        historyItem.isEnabled=enabled
    }
    @objc func checkUpdates(){manualCheck=true;command("update.check")}
    @objc func installUpdate(){
        let dialog=NSAlert()
        dialog.messageText="Install \(version(update["ready"])) now?"
        dialog.informativeText="Operator restarts. Tasks in progress are saved and continue after the restart."
        dialog.addButton(withTitle:"Install and Restart")
        dialog.addButton(withTitle:"Cancel")
        if dialog.runModal() == .alertFirstButtonReturn {command("update.install")}
    }
    @objc func useStable(){command("update.channel stable")}
    @objc func useNightly(){command("update.channel nightly")}
    @objc func toggleAuto(){command(autoItem.state == .on ? "update.auto off" : "update.auto on")}
    @objc func rollBack(){
        let dialog=NSAlert()
        dialog.messageText="Go back to the previous version?"
        dialog.informativeText="Operator restarts with the version it had before the last update. The current version is not offered again."
        dialog.addButton(withTitle:"Go Back")
        dialog.addButton(withTitle:"Cancel")
        if dialog.runModal() == .alertFirstButtonReturn {command("update.rollback")}
    }
    @objc func showHistory(){command("update.history")}
    @objc func pause(){command("pause")}
    @objc func show(){command("show")}
    @objc func quit(){closing=true;command("quit")}
    func applicationWillTerminate(_ n:Notification){
        if let key=shortcut {UnregisterEventHotKey(key)}
        if browser.isRunning {browser.terminate()}
    }
}
@main struct Main {
@MainActor static func main(){
let app=NSApplication.shared
let delegate=Launcher()
app.delegate=delegate
app.setActivationPolicy(.accessory)
withExtendedLifetime(delegate){app.run()}
}
}
