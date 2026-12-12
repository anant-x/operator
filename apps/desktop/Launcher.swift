import Cocoa
import Carbon

@MainActor final class Launcher:NSObject,NSApplicationDelegate {
    let browser=Process()
    let commands=Pipe()
    var item:NSStatusItem!
    var shortcut:EventHotKeyRef?
    var closing=false
    func alert(_ message:String) {
        let dialog=NSAlert()
        dialog.messageText="Operator 14"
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
        browser.environment=env
        browser.executableURL=URL(fileURLWithPath:node)
        browser.arguments=[root.appendingPathComponent("apps/desktop/start.js").path]
        browser.currentDirectoryURL=root
        browser.standardInput=commands
        browser.terminationHandler={task in
            DispatchQueue.main.async {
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
        for (name,action) in [("Show workspace",#selector(show)),("Pause all",#selector(pause)),("Quit Operator",#selector(quit))] {
            let entry=menu.addItem(withTitle:name,action:action,keyEquivalent:"")
            entry.target=self
        }
        item.menu=menu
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
