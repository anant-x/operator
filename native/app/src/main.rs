//! Operator's desktop application (v17): its own windows, Dock icon, application menu, menu-bar
//! item and global shortcuts. The work happens in the desktop host (host.rs), which this shell
//! starts and supervises; closing the window leaves Operator running in the background.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod host;

use host::{Host, Inbound, EXIT_FOR_UPDATE};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuBuilder, MenuEvent, MenuItem, PredefinedMenuItem, Submenu, SubmenuBuilder};
use tauri::tray::{TrayIcon, TrayIconBuilder};
use tauri::{AppHandle, Emitter, Manager, RunEvent, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent, Wry};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use tauri_plugin_notification::NotificationExt;

const TRAY_IDLE: &[u8] = include_bytes!("../icons/tray-template.png");
const TRAY_ACTIVE: &[u8] = include_bytes!("../icons/tray-active-template.png");

struct Shell {
    host: Arc<Host>,
    tray: Mutex<Option<TrayIcon>>,
    items: Mutex<Option<TrayItems>>,
    shortcuts: Mutex<Value>,
    halted: AtomicBool,
    windows: AtomicU32,
    update: Mutex<Value>,
    quitting: AtomicBool,
}

struct TrayItems {
    status: MenuItem<Wry>,
    stop: MenuItem<Wry>,
    update_state: MenuItem<Wry>,
    install: MenuItem<Wry>,
    stable: CheckMenuItem<Wry>,
    nightly: CheckMenuItem<Wry>,
    auto: CheckMenuItem<Wry>,
    login: CheckMenuItem<Wry>,
}

// ------------------------------------------------------------------------------------------ windows

fn main_window(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    if let Some(w) = app.get_webview_window("main") {
        return Ok(w);
    }
    let b = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("Operator")
        .inner_size(1280.0, 820.0)
        .min_inner_size(880.0, 580.0)
        .background_color(tauri::window::Color(11, 11, 12, 255))
        .visible(false);
    #[cfg(target_os = "macos")]
    let b = b.title_bar_style(tauri::TitleBarStyle::Overlay).hidden_title(true);
    b.build()
}

fn show_main(app: &AppHandle) {
    dock(app, true);
    if let Ok(w) = main_window(app) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
    notify_visible(app, true);
}

fn new_window(app: &AppHandle, section: Option<&str>) {
    let shell = app.state::<Arc<Shell>>();
    let n = shell.windows.fetch_add(1, Ordering::Relaxed) + 1;
    let url = format!("index.html#{}", section.unwrap_or("overview"));
    dock(app, true);
    let b = WebviewWindowBuilder::new(app, format!("workspace-{n}"), WebviewUrl::App(url.into()))
        .title("Operator")
        .inner_size(1100.0, 760.0)
        .min_inner_size(880.0, 580.0)
        .background_color(tauri::window::Color(11, 11, 12, 255));
    #[cfg(target_os = "macos")]
    let b = b.title_bar_style(tauri::TitleBarStyle::Overlay).hidden_title(true);
    let _ = b.build();
}

/// The floating command window: frameless, above other windows, hidden when it loses focus.
fn toggle_command(app: &AppHandle, prefill: Option<String>) {
    let w = match app.get_webview_window("command") {
        Some(w) => w,
        None => {
            let b = WebviewWindowBuilder::new(app, "command", WebviewUrl::App("command.html".into()))
                .title("Operator Command")
                .inner_size(720.0, 460.0)
                .resizable(false)
                .decorations(false)
                .transparent(true)
                .always_on_top(true)
                .skip_taskbar(true)
                .center()
                .visible(false);
            match b.build() {
                Ok(w) => w,
                Err(_) => return,
            }
        }
    };
    if w.is_visible().unwrap_or(false) && prefill.is_none() {
        let _ = w.hide();
        return;
    }
    let _ = w.center();
    let _ = w.show();
    let _ = w.set_focus();
    let _ = app.emit_to("command", "operator://command-open", json!({ "text": prefill }));
}

/// macOS: a Dock icon and app menu while a workspace window is open; the menu bar alone (as in
/// v16) once they are all closed. The command window works either way.
fn dock(app: &AppHandle, on: bool) {
    #[cfg(target_os = "macos")]
    {
        let policy = if on { tauri::ActivationPolicy::Regular } else { tauri::ActivationPolicy::Accessory };
        let _ = app.set_activation_policy(policy);
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, on);
}

fn sync_dock(app: &AppHandle) {
    let open = app
        .webview_windows()
        .iter()
        .any(|(label, w)| (label == "main" || label.starts_with("workspace-")) && w.is_visible().unwrap_or(false));
    dock(app, open);
}

fn notify_visible(app: &AppHandle, visible: bool) {
    if !visible {
        sync_dock(app);
    }
    let shell = app.state::<Arc<Shell>>().inner().clone();
    tauri::async_runtime::spawn(async move {
        let _ = shell.host.request("ui.visible", json!({ "visible": visible }), Duration::from_secs(5)).await;
    });
}

// --------------------------------------------------------------------------------------- commands

/// The windows' one way into Operator: a request to the desktop host.
#[tauri::command]
async fn rpc(shell: tauri::State<'_, Arc<Shell>>, method: String, params: Option<Value>) -> Result<Value, String> {
    if method.len() > 64 || !method.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_') {
        return Err("Invalid request.".into());
    }
    // Long operations (an update download, a task graph) are bounded by the host itself.
    shell.host.request(&method, params.unwrap_or(json!({})), Duration::from_secs(600)).await
}

#[tauri::command]
fn command_window(app: AppHandle, open: bool, text: Option<String>) {
    if open {
        toggle_command(&app, text.or(Some(String::new())));
    } else if let Some(w) = app.get_webview_window("command") {
        let _ = w.hide();
    }
}

#[tauri::command]
fn open_window(app: AppHandle, section: Option<String>, main: Option<bool>) {
    if main.unwrap_or(false) {
        show_main(&app);
        if let Some(s) = section {
            let _ = app.emit_to("main", "operator://navigate", json!({ "section": s }));
        }
    } else {
        new_window(&app, section.as_deref());
    }
}

#[tauri::command]
fn autostart(app: AppHandle, enable: Option<bool>) -> Result<bool, String> {
    let m = app.autolaunch();
    if let Some(on) = enable {
        if on { m.enable() } else { m.disable() }.map_err(|e| e.to_string())?;
        if let Some(items) = app.state::<Arc<Shell>>().items.lock().unwrap().as_ref() {
            let _ = items.login.set_checked(on);
        }
    }
    m.is_enabled().map_err(|e| e.to_string())
}

/// System Settings panes for privacy permissions (only these addresses).
#[tauri::command]
fn open_settings_pane(pane: String) -> Result<(), String> {
    if !pane.starts_with("x-apple.systempreferences:") || pane.len() > 200 || pane.contains(char::is_whitespace) {
        return Err("Unknown settings pane.".into());
    }
    #[cfg(target_os = "macos")]
    std::process::Command::new("/usr/bin/open").arg(&pane).spawn().map_err(|e| e.to_string())?;
    Ok(())
}

/// The window's Stop and Resume buttons take the same path as the menu and the global shortcut.
#[tauri::command]
fn global_stop(app: AppHandle, stop: bool, reason: Option<String>) {
    if stop {
        let reason: String = reason.unwrap_or_else(|| "Stopped by you.".into()).chars().take(300).collect();
        halt(&app, &reason);
    } else {
        resume(&app);
    }
}

#[tauri::command]
fn shell_info(app: AppHandle) -> Value {
    let shell = app.state::<Arc<Shell>>();
    json!({
        "shortcuts": shell.shortcuts.lock().unwrap().clone(),
        "halted": shell.halted.load(Ordering::SeqCst),
        "update": shell.update.lock().unwrap().clone(),
        "platform": std::env::consts::OS,
        "host": shell.host.running(),
        "log": shell.host.paths().log,
    })
}

// ------------------------------------------------------------------------------- global shortcuts

fn register_shortcuts(app: &AppHandle, wanted: &Value) -> Value {
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();
    let mut result = serde_json::Map::new();
    for action in ["command", "stop", "show", "voice"] {
        let Some(accel) = wanted.get(action).and_then(Value::as_str).filter(|s| !s.is_empty()) else {
            result.insert(action.into(), json!({ "ok": false, "accel": "", "error": "off" }));
            continue;
        };
        let act = action.to_string();
        let r = gs.on_shortcut(accel, move |app, _sc, ev| {
            let pressed = ev.state == ShortcutState::Pressed;
            match act.as_str() {
                "command" if pressed => toggle_command(app, None),
                "show" if pressed => show_main(app),
                "stop" if pressed => halt(app, "Stopped with the keyboard shortcut."),
                // Push to talk: the command window listens while the keys are held.
                "voice" => {
                    if pressed {
                        toggle_command(app, Some(String::new()));
                    }
                    let _ = app.emit_to("command", "operator://voice", json!({ "pressed": pressed }));
                }
                _ => {}
            }
        });
        result.insert(action.into(), match r {
            Ok(()) => json!({ "ok": true, "accel": accel }),
            Err(e) => json!({ "ok": false, "accel": accel, "error": e.to_string() }),
        });
    }
    let v = Value::Object(result);
    let _ = app.emit("operator://shortcuts", v.clone());
    v
}

// ------------------------------------------------------------------------------------- global stop

/// Stops everything at once. The daemon enforces it; if the host does not answer, the bundled
/// operatord is called directly so the stop never depends on the host being healthy.
fn halt(app: &AppHandle, reason: &str) {
    let shell = app.state::<Arc<Shell>>().inner().clone();
    shell.halted.store(true, Ordering::SeqCst);
    set_tray_state(app, "halted", 0);
    let reason = reason.to_string();
    let app2 = app.clone();
    tauri::async_runtime::spawn(async move {
        let r = shell.host.request("control.halt", json!({ "reason": reason }), Duration::from_secs(3)).await;
        if r.is_err() {
            if let Some(bin) = shell.host.daemon_binary() {
                let _ = std::process::Command::new(bin).args(["halt", &reason]).output();
            }
        }
        let _ = app2.emit("operator://halted", json!({ "halted": true, "reason": reason }));
    });
}

fn resume(app: &AppHandle) {
    let shell = app.state::<Arc<Shell>>().inner().clone();
    let app2 = app.clone();
    tauri::async_runtime::spawn(async move {
        if shell.host.request("control.resume", json!({}), Duration::from_secs(10)).await.is_ok() {
            shell.halted.store(false, Ordering::SeqCst);
            set_tray_state(&app2, "idle", 0);
            let _ = app2.emit("operator://halted", json!({ "halted": false }));
        }
    });
}

// ---------------------------------------------------------------------------------------- menu bar

fn set_tray_state(app: &AppHandle, state: &str, running: u64) {
    let shell = app.state::<Arc<Shell>>();
    if let Some(tray) = shell.tray.lock().unwrap().as_ref() {
        let bytes = if state == "active" { TRAY_ACTIVE } else { TRAY_IDLE };
        if let Ok(img) = Image::from_bytes(bytes) {
            let _ = tray.set_icon_templated(Some(img));
        }
        let tip = match state {
            "halted" => "Operator — stopped".to_string(),
            "active" => format!("Operator — {running} running"),
            _ => "Operator".to_string(),
        };
        let _ = tray.set_tooltip(Some(tip));
    }
    if let Some(items) = shell.items.lock().unwrap().as_ref() {
        let halted = state == "halted";
        let _ = items.status.set_text(match state {
            "halted" => "Stopped — nothing runs until you resume".to_string(),
            "active" => format!("{running} task{} running", if running == 1 { "" } else { "s" }),
            _ => "Idle".to_string(),
        });
        let _ = items.stop.set_text(if halted { "Resume Operator" } else { "Stop Everything" });
    };
}

fn version_of(v: &Value, key: &str) -> String {
    v.get(key).and_then(|x| x.get("version")).and_then(Value::as_str).unwrap_or("").to_string()
}

/// The same update states v16's menu showed.
fn refresh_update_items(app: &AppHandle, u: &Value) {
    let shell = app.state::<Arc<Shell>>();
    let guard = shell.items.lock().unwrap();
    let Some(items) = guard.as_ref() else { return };
    let state = u.get("state").and_then(Value::as_str).unwrap_or("idle");
    let enabled = u.get("enabled").and_then(Value::as_bool).unwrap_or(false);
    let (current, ready, available) = (version_of(u, "current"), version_of(u, "ready"), version_of(u, "available"));
    let title = match state {
        "disabled" => "Automatic updates unavailable".to_string(),
        "checking" => "Checking for updates…".to_string(),
        "downloading" => format!("Downloading {available} — {}%", (u.get("progress").and_then(Value::as_f64).unwrap_or(0.0) * 100.0) as i64),
        "verifying" => format!("Verifying {available}…"),
        "ready" => format!("{ready} ready to install"),
        "installing" => format!("Installing {ready}…"),
        "up_to_date" => format!("Operator {current} — up to date"),
        // A newer release that cannot be installed now is never shown as "up to date".
        "blocked" => {
            let v = u.pointer("/blocked/version").and_then(Value::as_str).unwrap_or("An update");
            format!("{v} could not be installed — see Settings › Updates")
        }
        "waiting" => "Update waiting — see Settings › Updates".to_string(),
        "error" => "Update problem — see Check for Updates".to_string(),
        _ => format!("Operator {current}"),
    };
    let _ = items.update_state.set_text(title);
    let _ = items.install.set_enabled(enabled && !ready.is_empty() && state != "installing");
    let _ = items.install.set_text(if ready.is_empty() { "Install Update Now".to_string() } else { format!("Install {ready} Now") });
    let settings = u.get("settings").cloned().unwrap_or(json!({}));
    let channel = settings.get("channel").and_then(Value::as_str).unwrap_or("stable");
    let _ = items.stable.set_checked(channel == "stable");
    let _ = items.nightly.set_checked(channel == "nightly");
    let _ = items.auto.set_checked(settings.get("auto").and_then(Value::as_bool).unwrap_or(true));
    for i in [&items.stable, &items.nightly, &items.auto] {
        let _ = i.set_enabled(enabled);
    }
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let status = MenuItem::with_id(app, "status", "Starting…", false, None::<&str>)?;
    let stop = MenuItem::with_id(app, "stop", "Stop Everything", true, Some("Alt+Shift+Super+9"))?;
    let update_state = MenuItem::with_id(app, "update-state", "Updates", false, None::<&str>)?;
    let check = MenuItem::with_id(app, "update-check", "Check for Updates…", true, None::<&str>)?;
    let install = MenuItem::with_id(app, "update-install", "Install Update Now", false, None::<&str>)?;
    let stable = CheckMenuItem::with_id(app, "update-stable", "Stable", true, true, None::<&str>)?;
    let nightly = CheckMenuItem::with_id(app, "update-nightly", "Nightly", true, false, None::<&str>)?;
    let auto = CheckMenuItem::with_id(app, "update-auto", "Install Updates Automatically", true, true, None::<&str>)?;
    let rollback = MenuItem::with_id(app, "update-rollback", "Go Back to Previous Version…", true, None::<&str>)?;
    let login = CheckMenuItem::with_id(app, "login", "Open at Login", true, app.autolaunch().is_enabled().unwrap_or(false), None::<&str>)?;
    let channel = Submenu::with_items(app, "Update Channel", true, &[&stable, &nightly])?;
    let updates = Submenu::with_items(app, "Updates", true, &[&update_state, &check, &install, &channel, &auto, &rollback])?;
    let menu = MenuBuilder::new(app)
        .item(&MenuItem::with_id(app, "show", "Open Operator", true, None::<&str>)?)
        .item(&MenuItem::with_id(app, "command", "Command…", true, Some("Alt+Space"))?)
        .separator()
        .item(&status)
        .item(&stop)
        .separator()
        .item(&updates)
        .item(&login)
        .separator()
        .item(&MenuItem::with_id(app, "quit", "Quit Operator", true, Some("CmdOrCtrl+Q"))?)
        .build()?;
    let tray = TrayIconBuilder::with_id("operator")
        .icon_templated(Image::from_bytes(TRAY_IDLE)?)
        .tooltip("Operator")
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_menu_event(|app, e| on_menu(app, e))
        .build(app)?;
    let shell = app.state::<Arc<Shell>>();
    *shell.tray.lock().unwrap() = Some(tray);
    *shell.items.lock().unwrap() = Some(TrayItems { status, stop, update_state, install, stable, nightly, auto, login });
    Ok(())
}

fn build_app_menu(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    let about = PredefinedMenuItem::about(app, Some("About Operator"), None)?;
    let app_menu = SubmenuBuilder::new(app, "Operator")
        .item(&about)
        .separator()
        .item(&MenuItem::with_id(app, "settings", "Settings…", true, Some("CmdOrCtrl+,"))?)
        .item(&MenuItem::with_id(app, "update-check", "Check for Updates…", true, None::<&str>)?)
        .separator()
        .item(&PredefinedMenuItem::hide(app, None)?)
        .item(&PredefinedMenuItem::hide_others(app, None)?)
        .item(&PredefinedMenuItem::show_all(app, None)?)
        .separator()
        .item(&MenuItem::with_id(app, "quit", "Quit Operator", true, Some("CmdOrCtrl+Q"))?)
        .build()?;
    let file = SubmenuBuilder::new(app, "File")
        .item(&MenuItem::with_id(app, "new-window", "New Window", true, Some("CmdOrCtrl+N"))?)
        .item(&MenuItem::with_id(app, "command", "Command…", true, None::<&str>)?)
        .separator()
        .item(&PredefinedMenuItem::close_window(app, None)?)
        .build()?;
    let edit = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;
    let mut view = SubmenuBuilder::new(app, "View");
    let sections = [
        ("overview", "Overview"), ("command", "Command"), ("autopilot", "Autopilot"), ("agents", "Agents"), ("automations", "Automations"),
        ("life", "Life"), ("knowledge", "Knowledge"), ("skills", "Skills"), ("connections", "Connections"), ("activity", "Activity"),
    ];
    for (i, (id, label)) in sections.iter().enumerate() {
        let accel = if i < 9 { Some(format!("CmdOrCtrl+{}", i + 1)) } else { Some("CmdOrCtrl+0".to_string()) };
        view = view.item(&MenuItem::with_id(app, format!("nav:{id}"), *label, true, accel.as_deref())?);
    }
    let view = view
        .separator()
        .item(&MenuItem::with_id(app, "search", "Search…", true, Some("CmdOrCtrl+K"))?)
        .item(&PredefinedMenuItem::fullscreen(app, None)?)
        .build()?;
    let window = SubmenuBuilder::new(app, "Window")
        .item(&PredefinedMenuItem::minimize(app, None)?)
        .item(&PredefinedMenuItem::maximize(app, None)?)
        .separator()
        .item(&MenuItem::with_id(app, "show", "Operator", true, Some("CmdOrCtrl+Shift+O"))?)
        .build()?;
    let control = SubmenuBuilder::new(app, "Control")
        .item(&MenuItem::with_id(app, "stop", "Stop Everything", true, None::<&str>)?)
        .item(&MenuItem::with_id(app, "resume", "Resume", true, None::<&str>)?)
        .build()?;
    MenuBuilder::new(app).items(&[&app_menu, &file, &edit, &view, &control, &window]).build()
}

fn on_menu(app: &AppHandle, e: MenuEvent) {
    let id = e.id().as_ref().to_string();
    let shell = app.state::<Arc<Shell>>().inner().clone();
    let send = |line: &str| {
        let _ = shell.host.send_line(line);
    };
    match id.as_str() {
        "show" => show_main(app),
        "command" => toggle_command(app, Some(String::new())),
        "new-window" => new_window(app, None),
        "settings" => {
            show_main(app);
            let _ = app.emit_to("main", "operator://navigate", json!({ "section": "settings" }));
        }
        "search" => {
            let _ = app.emit("operator://menu", json!({ "id": "search" }));
        }
        "stop" => {
            if shell.halted.load(Ordering::SeqCst) {
                resume(app)
            } else {
                halt(app, "Stopped from the menu.")
            }
        }
        "resume" => resume(app),
        "update-check" => {
            send("update.check");
            show_main(app);
            let _ = app.emit_to("main", "operator://navigate", json!({ "section": "settings", "tab": "updates" }));
        }
        "update-install" => send("update.install"),
        "update-stable" => send("update.channel stable"),
        "update-nightly" => send("update.channel nightly"),
        "update-auto" => {
            let on = shell.update.lock().unwrap().get("settings").and_then(|s| s.get("auto")).and_then(Value::as_bool).unwrap_or(true);
            send(if on { "update.auto off" } else { "update.auto on" });
        }
        "update-rollback" => {
            show_main(app);
            let _ = app.emit_to("main", "operator://navigate", json!({ "section": "settings", "tab": "updates", "confirm": "rollback" }));
        }
        "login" => {
            let on = app.autolaunch().is_enabled().unwrap_or(false);
            let _ = autostart(app.clone(), Some(!on));
        }
        "quit" => quit(app),
        other if other.starts_with("nav:") => {
            show_main(app);
            let _ = app.emit_to("main", "operator://navigate", json!({ "section": &other[4..] }));
        }
        _ => {}
    }
}

fn quit(app: &AppHandle) {
    let shell = app.state::<Arc<Shell>>().inner().clone();
    if shell.quitting.swap(true, Ordering::SeqCst) {
        return;
    }
    let app2 = app.clone();
    std::thread::spawn(move || {
        // Autopilot saves its run, the browser profile closes cleanly; the core keeps running.
        shell.host.shutdown(Duration::from_secs(10));
        app2.exit(0);
    });
}

// ------------------------------------------------------------------------------ host messages

fn on_host(app: &AppHandle, msg: Inbound) {
    let shell = app.state::<Arc<Shell>>().inner().clone();
    match msg {
        Inbound::Event(v) => {
            let _ = app.emit("operator://event", v);
        }
        Inbound::Update(v) => {
            if v.get("type").and_then(Value::as_str) == Some("update") {
                *shell.update.lock().unwrap() = v.clone();
                refresh_update_items(app, &v);
            }
            let _ = app.emit("operator://update", v);
        }
        Inbound::Ready(v) => {
            // Launch checks (tests/native/app-smoke.py) read this line.
            eprintln!("Operator host ready: {v}");
            let _ = app.emit("operator://ready", v);
            // Shortcuts come from the owner's settings.
            let app2 = app.clone();
            tauri::async_runtime::spawn(async move {
                let s = app2.state::<Arc<Shell>>().inner().clone();
                if let Ok(settings) = s.host.request("settings.get", json!({}), Duration::from_secs(10)).await {
                    let wanted = settings.get("shortcuts").cloned().unwrap_or(json!({}));
                    *s.shortcuts.lock().unwrap() = register_shortcuts(&app2, &wanted);
                }
            });
        }
        Inbound::Shell(v) => match v.get("action").and_then(Value::as_str).unwrap_or("") {
            "notify" => {
                let title = v.get("title").and_then(Value::as_str).unwrap_or("Operator");
                let body = v.get("body").and_then(Value::as_str).unwrap_or("");
                let _ = app.notification().builder().title(title).body(body).show();
            }
            "tray" => {
                let state = v.get("state").and_then(Value::as_str).unwrap_or("idle");
                shell.halted.store(state == "halted", Ordering::SeqCst);
                set_tray_state(app, state, v.get("running").and_then(Value::as_u64).unwrap_or(0));
                let _ = app.emit("operator://tray", v.clone());
            }
            "show" => show_main(app),
            // The host asks the whole app to quit (Restart from Applications, app.quit).
            "quit" => quit(app),
            "hide-all" => {
                for (_, w) in app.webview_windows() {
                    let _ = w.hide();
                }
                notify_visible(app, false);
            }
            "settings" => {
                let wanted = v.get("settings").and_then(|s| s.get("shortcuts")).cloned().unwrap_or(json!({}));
                *shell.shortcuts.lock().unwrap() = register_shortcuts(app, &wanted);
                let _ = app.emit("operator://settings", v.get("settings").cloned().unwrap_or(json!({})));
            }
            "error" => {
                let _ = app.emit("operator://host", json!({ "state": "failed", "message": v.get("message") }));
            }
            _ => {}
        },
        Inbound::Exited { code, restarting } => {
            if code == Some(EXIT_FOR_UPDATE) {
                // The installer waits for this process to exit, then starts the new version.
                shell.quitting.store(true, Ordering::SeqCst);
                app.exit(0);
                return;
            }
            if shell.quitting.load(Ordering::SeqCst) {
                return;
            }
            let _ = app.emit("operator://host", json!({ "state": if restarting { "restarting" } else { "failed" }, "code": code }));
            if !restarting {
                let _ = app
                    .notification()
                    .builder()
                    .title("Operator stopped working")
                    .body("Its background host exited repeatedly. Quit and reopen Operator; your tasks are saved.")
                    .show();
            }
        }
    }
}

// --------------------------------------------------------------------------------------------- main

fn main() {
    let host = Host::new(host::locate());
    let shell = Arc::new(Shell {
        host: host.clone(),
        tray: Mutex::new(None),
        items: Mutex::new(None),
        shortcuts: Mutex::new(json!({})),
        halted: AtomicBool::new(false),
        windows: AtomicU32::new(0),
        update: Mutex::new(json!({})),
        quitting: AtomicBool::new(false),
    });

    let app = tauri::Builder::default()
        // A second launch (Spotlight, the Dock, Finder) shows the running Operator.
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if let Some(url) = args.iter().find(|a| a.starts_with("operator://")) {
                open_url(app, url);
            } else {
                show_main(app);
            }
            // Which copy was launched: another copy (Applications while a temporary one runs)
            // is reported by the host, which offers to switch to it.
            if let Some(exe) = args.first().cloned() {
                let h = app.clone();
                tauri::async_runtime::spawn(async move {
                    let s = h.state::<Arc<Shell>>().inner().clone();
                    let _ = s.host.request("app.second_launch", json!({ "executable": exe }), Duration::from_secs(15)).await;
                });
            }
        }))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, Some(vec!["--background"])))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_window_state::Builder::default().with_denylist(&["command"]).build())
        .manage(shell.clone())
        .invoke_handler(tauri::generate_handler![rpc, command_window, open_window, autostart, open_settings_pane, global_stop, shell_info])
        .menu(build_app_menu)
        .on_menu_event(on_menu)
        .setup(move |app| {
            let handle = app.handle().clone();
            build_tray(&handle)?;
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                let h = handle.clone();
                app.deep_link().on_open_url(move |e| {
                    if let Some(u) = e.urls().first() {
                        open_url(&h, u.as_str());
                    }
                });
            }
            let background = std::env::args().any(|a| a == "--background");
            let w = main_window(&handle)?;
            if background {
                dock(&handle, false);
            } else {
                let _ = w.show();
            }
            let h = handle.clone();
            let on: Arc<dyn Fn(Inbound) + Send + Sync> = Arc::new(move |m| on_host(&h, m));
            if let Err(e) = host.start(on) {
                let _ = handle.emit("operator://host", json!({ "state": "failed", "message": e }));
            }
            Ok(())
        })
        .on_window_event(|window, event| match event {
            // Closing the main window leaves Operator working in the background.
            WindowEvent::CloseRequested { api, .. } if window.label() == "main" => {
                let shell = window.app_handle().state::<Arc<Shell>>();
                if !shell.quitting.load(Ordering::SeqCst) {
                    api.prevent_close();
                    let _ = window.hide();
                    notify_visible(window.app_handle(), false);
                }
            }
            WindowEvent::Focused(false) if window.label() == "command" => {
                let _ = window.hide();
            }
            WindowEvent::Destroyed if window.label().starts_with("workspace-") => sync_dock(window.app_handle()),
            _ => {}
        })
        .build(tauri::generate_context!())
        .expect("Operator could not start");

    app.run(|app, event| match event {
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => show_main(app),
        RunEvent::ExitRequested { api, code, .. } => {
            // Last window closed: keep running in the menu bar. An explicit quit passes a code.
            let shell = app.state::<Arc<Shell>>();
            if code.is_none() && !shell.quitting.load(Ordering::SeqCst) {
                api.prevent_exit();
            }
        }
        RunEvent::Exit => {
            let shell = app.state::<Arc<Shell>>();
            if shell.host.running() {
                shell.host.shutdown(Duration::from_secs(5));
            }
        }
        _ => {}
    });
}

/// operator://command?text=…  operator://open/<section>  operator://stop
fn open_url(app: &AppHandle, url: &str) {
    let rest = url.trim_start_matches("operator://");
    if let Some(q) = rest.strip_prefix("command") {
        let text = q.split_once("text=").map(|(_, t)| decode(t.split('&').next().unwrap_or(""))).unwrap_or_default();
        toggle_command(app, Some(text.chars().take(4000).collect()));
    } else if let Some(section) = rest.strip_prefix("open/") {
        show_main(app);
        let s: String = section.chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '-').collect();
        let _ = app.emit_to("main", "operator://navigate", json!({ "section": s }));
    } else if rest.starts_with("connect-chrome") {
        // The Connections section runs Connect Chrome (the same as clicking its button).
        show_main(app);
        let _ = app.emit_to("main", "operator://navigate", json!({ "section": "connections", "action": "connect-chrome" }));
    } else if rest.starts_with("stop") {
        halt(app, "Stopped from a link.");
    } else {
        show_main(app);
    }
}

fn decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'+' => out.push(b' '),
            b'%' if i + 2 < b.len() => {
                if let Ok(v) = u8::from_str_radix(std::str::from_utf8(&b[i + 1..i + 3]).unwrap_or(""), 16) {
                    out.push(v);
                    i += 2;
                } else {
                    out.push(b'%');
                }
            }
            c => out.push(c),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}
