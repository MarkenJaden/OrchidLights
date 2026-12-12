//! OrchidLights desktop: the engine daemon in a native window.
//!
//! The shell is deliberately dumb. It starts `orchidlightsd` as a child,
//! points a webview at it, and takes it down cleanly when the window goes.
//! The window is one more client of the same origin the phones on the venue
//! network use -- nothing of the desk itself lives here.
//!
//! That principle decides who does what in the project cycle too. The shell
//! contributes exactly the pieces a browser cannot have -- native file
//! dialogs, files dropped from the file manager, a second launch carrying a
//! path -- and every one of them funnels into the SAME web code paths a
//! browser uses (`orchid-open-request` events, the daemon's token-gated
//! routes). The interface asks the questions; the shell moves the process.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod agent;
mod kiosk;
mod layout;
mod sidecar;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use sidecar::{Shared, Sidecar};
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_dialog::{DialogExt, FilePath};

struct ShellState {
    sidecar: Shared,
    token: Option<String>,
}

/// An open request waiting for the page to be ready to take it.
///
/// Pushing the path in with a one-shot eval loses it whenever the event fires
/// before the page has mounted its listeners -- a cold WebKit on a CI box
/// showed exactly that. So the shell PARKS the request and pings; the page
/// pulls it with `take_pending_open`, which consumes under the lock, making
/// double delivery (mount pull + ping pull) structurally impossible.
#[derive(Default)]
struct PendingOpen(std::sync::Mutex<Option<String>>);

/// Native "open a project" dialog. The webview holds no dialog permission of
/// its own: the page asks the shell, the shell asks the operator.
#[tauri::command]
async fn pick_open_file(app: tauri::AppHandle) -> Option<String> {
    let (send, receive) = std::sync::mpsc::channel::<Option<FilePath>>();
    app.dialog()
        .file()
        .add_filter("QLC+ / OrchidLights Projects", &["qxw"])
        .pick_file(move |picked| {
            let _ = send.send(picked);
        });
    receive.recv().ok().flatten().map(|path| path.to_string())
}

/// Native "save as" dialog, same contract.
#[tauri::command]
async fn pick_save_file(app: tauri::AppHandle) -> Option<String> {
    let (send, receive) = std::sync::mpsc::channel::<Option<FilePath>>();
    app.dialog()
        .file()
        .add_filter("QLC+ / OrchidLights Projects", &["qxw"])
        .set_file_name("project.qxw")
        .save_file(move |picked| {
            let _ = send.send(picked);
        });
    receive.recv().ok().flatten().map(|path| path.to_string())
}

/// The page collects a parked open request. Consuming: whoever asks first
/// gets it, everyone after gets None.
#[tauri::command]
fn take_pending_open(pending: tauri::State<PendingOpen>) -> Option<String> {
    pending.0.lock().expect("pending lock").take()
}

/// The page answered the close question. `save` already happened (the page
/// saves through the daemon, where saving lives); all that is left here is
/// the process: take the daemon down tidy and end.
#[tauri::command]
fn resolve_close(app: tauri::AppHandle) {
    if let Some(state) = app.try_state::<ShellState>() {
        state.sidecar.shut_down(state.token.as_deref());
    }
    app.exit(0);
}

/// Ctrl+F11 from the page: the window's own fullscreen, not the browser's.
#[tauri::command]
fn toggle_fullscreen(window: tauri::WebviewWindow) {
    let now = window.is_fullscreen().unwrap_or(false);
    let _ = window.set_fullscreen(!now);
}

/// A second window onto the same engine: the desk on one monitor, the plan
/// on another. The window is only another client of the same daemon, which
/// is the whole architecture in one line.
#[tauri::command]
fn open_view_window(app: tauri::AppHandle, view: String) -> Result<(), String> {
    let state = app
        .try_state::<ShellState>()
        .ok_or("engine is not ready yet")?;
    let path = match view.as_str() {
        "desk" | "mesa" => "#/mesa",
        "plan" | "planta" => "#/planta",
        "functions" | "funciones" => "#/funciones",
        "remote" | "remoto" => "#/remoto",
        _ => "#/vc",
    };
    let url = match &state.token {
        Some(token) => format!("{}/{path}#token={token}", state.sidecar.base_url()),
        None => format!("{}/{path}", state.sidecar.base_url()),
    };
    let label = format!("view-{}", view.replace(|c: char| !c.is_alphanumeric(), ""));
    let parsed: tauri::Url = url.parse().map_err(|e| format!("Invalid URL: {e}"))?;
    if let Some(existing) = app.get_webview_window(&label) {
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(());
    }
    WebviewWindowBuilder::new(&app, label, WebviewUrl::External(parsed))
        .title(format!("OrchidLights · {view}"))
        .inner_size(1000.0, 700.0)
        .build()
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// A projector window: fullscreen on the chosen monitor, showing the
/// surface page filtered to that screen index. The daemon directs what
/// plays; this window only exists and sits on the right glass.
#[tauri::command]
fn open_surface_window(app: tauri::AppHandle, screen: usize) -> Result<(), String> {
    let state = app
        .try_state::<ShellState>()
        .ok_or("engine is not ready yet")?;
    let url = format!("{}/#/surface?screen={screen}", state.sidecar.base_url());
    let label = format!("surface-{screen}");
    if let Some(existing) = app.get_webview_window(&label) {
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(());
    }
    let parsed: tauri::Url = url.parse().map_err(|e| format!("Invalid URL: {e}"))?;
    let window = WebviewWindowBuilder::new(&app, label, WebviewUrl::External(parsed))
        .title(format!("OrchidLights · Surface {screen}"))
        .inner_size(960.0, 540.0)
        .build()
        .map_err(|e| e.to_string())?;

    // Onto the right glass, when it exists: monitor N for surface N.
    if let Ok(monitors) = window.available_monitors() {
        if let Some(monitor) = monitors.get(screen) {
            let at = monitor.position();
            let _ = window.set_position(tauri::PhysicalPosition::new(at.x, at.y));
        }
    }
    let _ = window.set_fullscreen(true);
    Ok(())
}

/// The kiosk's door as it stands now.
///
/// It starts where the command line left it (`--kiosk`, `--kiosk-pin`), and
/// it moves at run time: operator mode closes it from the page, the PIN opens
/// it. Kept apart from `BootMode`, which only says how the desk was started.
struct KioskDoor(std::sync::Mutex<Door>);

struct Door {
    shut: bool,
    /// None: anybody may leave.
    pin: Option<String>,
}

/// Close the kiosk's door from the page, where operator mode offers it.
///
/// The same cage `--kiosk` builds at boot -- fullscreen, the window on an
/// operator's key, the daemon's mask on the kiosk preset -- with the PIN the
/// person closing it chose on the way in. An empty PIN is a door anybody may
/// open. True when the door closed; the window then reloads as the kiosk.
///
/// Async so the pairing round trips run off the main thread: the window keeps
/// painting while the daemon answers.
#[tauri::command]
async fn enter_kiosk(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    pin: Option<String>,
) -> Result<bool, String> {
    let (Some(door), Some(state)) = (app.try_state::<KioskDoor>(), app.try_state::<ShellState>())
    else {
        return Ok(false);
    };
    if door.0.lock().expect("kiosk lock").shut {
        return Ok(false);
    }

    let base = state.sidecar.base_url().to_string();
    let window_key = state
        .token
        .as_deref()
        .map(|master| kiosk_key(&base, master));
    if let Some(master) = &state.token {
        set_access_preset(&base, master, "kiosk");
    }

    {
        let mut door = door.0.lock().expect("kiosk lock");
        door.shut = true;
        door.pin = pin.filter(|pin| !pin.is_empty());
    }

    let _ = window.set_fullscreen(true);
    let url = window_url(&base, KIOSK_VIEW, window_key.as_deref());
    let parsed = url.parse().map_err(|e| format!("URL inválida: {e}"))?;
    window.navigate(parsed).map_err(|e| e.to_string())?;
    Ok(true)
}

/// The kiosk's door: with a PIN configured, only the PIN opens it.
#[tauri::command]
fn leave_kiosk(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    pin: Option<String>,
) -> Result<bool, String> {
    let Some(door) = app.try_state::<KioskDoor>() else {
        return Ok(false);
    };
    {
        let mut door = door.0.lock().expect("kiosk lock");
        if !door.shut {
            return Ok(false);
        }
        if let Some(expected) = &door.pin {
            if pin.as_deref() != Some(expected.as_str()) {
                return Ok(false);
            }
        }
        door.shut = false;
        door.pin = None;
    }

    let _ = window.set_fullscreen(false);
    // Back to the whole desk: same origin, no kiosk flag.
    if let Some(state) = app.try_state::<ShellState>() {
        let base = state.sidecar.base_url();
        if let Ok(parsed) = window_url(base, "", state.token.as_deref()).parse() {
            let _ = window.navigate(parsed);
        }
        // The daemon's cage opens with it, or the phones stay locked out --
        // back to what the desk was started with, which for `--operate` is
        // still a closed mask.
        if let Some(token) = &state.token {
            let operate = app.try_state::<BootMode>().is_some_and(|mode| mode.operate);
            set_access_preset(base, token, if operate { "operate" } else { "all" });
        }
    }
    Ok(true)
}

/// The view a kiosk window shows. It rides in the URL so a reload keeps the
/// cage on.
const KIOSK_VIEW: &str = "#/vc?kiosk=1";

/// The address the main window loads: a view of the daemon's page, with the
/// key it enters with.
fn window_url(base: &str, view: &str, key: Option<&str>) -> String {
    match key {
        Some(key) => format!("{base}/{view}#token={key}"),
        None => format!("{base}/{view}"),
    }
}

/// The kiosk window's key: an operator's, or the master when none could be
/// had -- said out loud, because then only the interface keeps the cage.
fn kiosk_key(base: &str, master: &str) -> String {
    layout::user_dir()
        .ok()
        .and_then(|user_dir| kiosk::operator_key(base, master, &user_dir))
        .unwrap_or_else(|| {
            eprintln!(
                "orchidlights-desktop: no operator key, kiosk falling back to master key (UI-only lock)"
            );
            master.to_string()
        })
}

/// Close or open the daemon's own doors: the phones on the same desk obey the
/// same mask as this window.
fn set_access_preset(base: &str, master: &str, preset: &str) {
    let _ = ureq::put(&format!("{base}/api/v1/access"))
        .set("Authorization", &format!("Bearer {master}"))
        .set("Content-Type", "application/json")
        .send_string(&format!("{{\"preset\":\"{preset}\"}}"));
}

fn main() {
    // --mcp / --ctl: an agent tool, not a desk. Never returns when asked.
    agent::hand_over_if_asked();

    // A project given on the command line rides along to the daemon.
    let project: Option<PathBuf> = std::env::args()
        .skip(1)
        .find(|arg| arg.ends_with(".qxw"))
        .map(PathBuf::from);

    // --kiosk: fullscreen, the console and nothing else, a PIN to leave.
    // --operate: the access mask closes the editors before anybody types.
    let kiosk = std::env::args().any(|arg| arg == "--kiosk");
    let operate = std::env::args().any(|arg| arg == "--operate");
    let kiosk_pin: Option<String> = {
        let args: Vec<String> = std::env::args().collect();
        args.iter()
            .position(|arg| arg == "--kiosk-pin")
            .and_then(|at| args.get(at + 1))
            .cloned()
    };

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            // A second launch means "bring me the desk", not "give me two" --
            // and if it carried a project, the desk it brings is that one.
            // The path resolves against the SECOND process's directory, which
            // is what `orchidlights show.qxw` from some other terminal means.
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_focus();
            }
            let asked: Option<PathBuf> =
                args.iter()
                    .skip(1)
                    .find(|arg| arg.ends_with(".qxw"))
                    .map(|arg| {
                        let candidate = Path::new(arg);
                        if candidate.is_absolute() {
                            candidate.to_path_buf()
                        } else {
                            Path::new(&cwd).join(candidate)
                        }
                    });
            if let Some(path) = asked {
                forward_open_request(app, &path);
            }
        }))
        .invoke_handler(tauri::generate_handler![
            pick_open_file,
            pick_save_file,
            take_pending_open,
            resolve_close,
            toggle_fullscreen,
            open_view_window,
            open_surface_window,
            enter_kiosk,
            leave_kiosk
        ])
        .manage(PendingOpen::default())
        .setup(move |app| {
            let handle = app.handle().clone();

            // The window first, on the splash, so launching feels immediate
            // even while the engine loads a big fixture library.
            let window =
                WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                    .title("OrchidLights")
                    .inner_size(1280.0, 860.0)
                    .min_inner_size(720.0, 480.0)
                    .build()?;

            let resources = app.path().resource_dir().ok();
            let project = project.clone();

            // Everything slow happens off the main thread; the splash owns
            // the screen meanwhile.
            std::thread::spawn(move || {
                match boot(
                    &handle,
                    resources,
                    project.as_deref(),
                    BootMode {
                        kiosk,
                        operate,
                        kiosk_pin: kiosk_pin.clone(),
                    },
                ) {
                    Ok(()) => {}
                    Err(trouble) => {
                        // Stderr as well as the splash: a headless run (the smoke
                        // test, a CI box) has no window to read.
                        eprintln!("orchidlights-desktop: {trouble}");
                        let detail = trouble.replace('`', "'").replace('\\', "/");
                        let _ = window.eval(format!(
                            "document.body.dataset.state='error';\
                         document.getElementById('state').textContent='Could not start';\
                         document.getElementById('trouble').textContent={detail:?};"
                        ));
                    }
                }
            });

            Ok(())
        })
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::CloseRequested { api, .. } => {
                let app = window.app_handle();
                let Some(state) = app.try_state::<ShellState>() else {
                    return;
                };

                /* Unsaved edits make closing a question, and the page asks it
                -- in the desk's own design, with the three answers a
                two-button native dialog cannot offer. The page calls
                `resolve_close` when the answer is "go". Asking is only
                worth it when there is something to lose, so the daemon is
                consulted first; if it cannot answer, there is nothing left
                to protect and the close proceeds. */
                if is_dirty(&state) {
                    api.prevent_close();
                    if let Some(view) = app.get_webview_window("main") {
                        let _ = view
                            .eval("window.dispatchEvent(new CustomEvent('orchid-close-request'))");
                    }
                    return;
                }

                // Clean: the daemon dies with its window, and dies tidy --
                // the rig goes dark (--zero-on-exit), not latched on a look.
                state.sidecar.shut_down(state.token.as_deref());
            }
            tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) => {
                // A .qxw from the file manager. The page decides what opening
                // means (confirm over unsaved edits, then the daemon route).
                if let Some(path) = paths.iter().find(|p| {
                    p.extension()
                        .is_some_and(|ext| ext.eq_ignore_ascii_case("qxw"))
                }) {
                    forward_open_request(window.app_handle(), path);
                }
            }
            _ => {}
        })
        .run(tauri::generate_context!())
        .expect("desktop shell failed to start");
}

/// Hand a project path to the page: park it, then ping.
///
/// The ping carries nothing; the page pulls the path with a command. A parked
/// request also survives the page not existing yet at all -- the app pulls on
/// mount -- and a newer request simply replaces an unclaimed older one, which
/// is what dropping two files in a row should mean.
fn forward_open_request(app: &tauri::AppHandle, path: &Path) {
    if let Some(pending) = app.try_state::<PendingOpen>() {
        *pending.0.lock().expect("pending lock") = Some(path.to_string_lossy().into_owned());
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.eval("window.dispatchEvent(new CustomEvent('orchid-open-ping'))");
    }
}

/// Whether the daemon holds unsaved edits. `false` when it cannot say --
/// a daemon that is gone has nothing left to protect.
fn is_dirty(state: &ShellState) -> bool {
    let url = format!("{}/api/v1/project", state.sidecar.base_url());
    let mut request = ureq::get(&url).timeout(Duration::from_millis(900));
    if let Some(token) = &state.token {
        request = request.set("Authorization", &format!("Bearer {token}"));
    }
    let Ok(response) = request.call() else {
        return false;
    };
    let Ok(body) = response.into_json::<serde_json::Value>() else {
        return false;
    };
    body.get("modified").and_then(|m| m.as_bool()) == Some(true)
}

/// Start the daemon, wait for it, hand the window over to it.
#[derive(Clone, Default)]
struct BootMode {
    kiosk: bool,
    operate: bool,
    kiosk_pin: Option<String>,
}

fn boot(
    handle: &tauri::AppHandle,
    resources: Option<PathBuf>,
    project: Option<&std::path::Path>,
    mode: BootMode,
) -> Result<(), String> {
    let layout = layout::resolve(resources)?;
    let user_dir = layout::user_dir()?;
    let log_path = user_dir.join("daemon.log");

    // A fresh port per run, retried a few times because between picking it
    // and the daemon binding it, something else could squat on it.
    let mut last_error = String::new();
    for _ in 0..3 {
        let port = Sidecar::free_port().map_err(|e| e.to_string())?;
        let sidecar =
            Arc::new(Sidecar::spawn(&layout, port, project, &log_path).map_err(|e| e.to_string())?);

        match sidecar.wait_ready(Duration::from_secs(15)) {
            Ok(()) => {
                // The token exists once the daemon is up -- it creates it on
                // every start. Read after readiness, never before.
                let token = layout::read_token(&user_dir);

                let view = if mode.kiosk { KIOSK_VIEW } else { "" };

                // The kiosk window enters with an operator's key, so the
                // daemon keeps its cage and not only the interface. The shell
                // itself -- tray, panic, leaving the kiosk -- keeps the master.
                let window_key = match (&token, mode.kiosk) {
                    (Some(master), true) => Some(kiosk_key(sidecar.base_url(), master)),
                    _ => token.clone(),
                };
                let url = window_url(sidecar.base_url(), view, window_key.as_deref());

                // Operate and kiosk close the daemon's own doors, not just
                // this window's: the phones on the same desk obey the same
                // mask. Needs the token; without one the daemon refuses, and
                // saying so beats pretending.
                if mode.operate || mode.kiosk {
                    let preset = if mode.kiosk { "kiosk" } else { "operate" };
                    match &token {
                        Some(token) => set_access_preset(sidecar.base_url(), token, preset),
                        None => eprintln!(
                            "orchidlights-desktop: no token, cannot set access mask {preset}"
                        ),
                    }
                }

                // Dónde acabó esta mesa, para quien la busque sin saber el
                // puerto: el servidor MCP y orchidctl leen este fichero, y así
                // el comando que se registra una vez sirve para siempre.
                sidecar.publish(&user_dir);

                watch(handle.clone(), sidecar.clone());
                arm_signals(sidecar.clone(), token.clone());
                arm_panic_shortcut(handle, sidecar.base_url().to_string(), token.clone());
                arm_tray(handle, sidecar.base_url().to_string(), token.clone());
                handle.manage(KioskDoor(std::sync::Mutex::new(Door {
                    shut: mode.kiosk,
                    pin: mode.kiosk_pin.clone(),
                })));
                handle.manage(ShellState { sidecar, token });
                handle.manage(mode.clone());

                let window = handle
                    .get_webview_window("main")
                    .ok_or("main window disappeared")?;
                if mode.kiosk {
                    let _ = window.set_fullscreen(true);
                }
                let parsed = url.parse().map_err(|e| format!("Invalid URL: {e}"))?;
                window.navigate(parsed).map_err(|e| e.to_string())?;
                return Ok(());
            }
            Err(error) => {
                last_error = error;
                sidecar.shut_down(None);
            }
        }
    }

    Err(format!(
        "{last_error}. Log file: {}",
        log_path.display()
    ))
}

/// Ctrl+Shift+Esc stops every running function, window focused or not.
///
/// QLC+'s own panic combination. Global because mid-show the operator may be
/// in a media player when everything needs to stop; the web page binds the
/// same keys for browsers, where "global" is not a thing a page can have.
/// The tray: the three things worth reaching without finding the window.
/// Panic and blackout go straight to the daemon -- the tray must work even
/// when the webview is wedged, which is exactly when it is needed.
fn arm_tray(handle: &tauri::AppHandle, base: String, token: Option<String>) {
    use tauri::menu::{MenuBuilder, MenuItemBuilder};
    use tauri::tray::TrayIconBuilder;

    // A tray needs a session bus with a StatusNotifier host behind it. On a
    // bare xvfb (the CI) there is neither, and asking GTK for one can wedge
    // the main loop -- which then never delivers the open-request evals the
    // single-instance flow depends on. No bus, no tray, said out loud.
    if std::env::var_os("DBUS_SESSION_BUS_ADDRESS").is_none()
        || std::env::var_os("ORCHID_NO_TRAY").is_some()
    {
        eprintln!("orchidlights-desktop: tray disabled (no session bus or ORCHID_NO_TRAY)");
        return;
    }

    let handle = handle.clone();
    let build = move || -> tauri::Result<()> {
        let panic_item = MenuItemBuilder::with_id("panic", "Panic (Stop All)").build(&handle)?;
        let blackout_item = MenuItemBuilder::with_id("blackout", "Blackout").build(&handle)?;
        let show_item = MenuItemBuilder::with_id("show", "Show Desk").build(&handle)?;
        let desk_item =
            MenuItemBuilder::with_id("window-desk", "New Window: Simple Desk").build(&handle)?;
        let plan_item =
            MenuItemBuilder::with_id("window-plan", "New Window: 2D Plan").build(&handle)?;
        let surface_item =
            MenuItemBuilder::with_id("window-surface", "Video Surface").build(&handle)?;
        let remote_item =
            MenuItemBuilder::with_id("window-remote", "Remote Connections").build(&handle)?;
        let quit_item = MenuItemBuilder::with_id("quit", "Quit").build(&handle)?;
        let menu = MenuBuilder::new(&handle)
            .items(&[
                &panic_item,
                &blackout_item,
                &show_item,
                &desk_item,
                &plan_item,
                &surface_item,
                &remote_item,
                &quit_item,
            ])
            .build()?;

        let base = base.clone();
        let token = token.clone();
        TrayIconBuilder::with_id("orchid")
            .icon(
                handle
                    .default_window_icon()
                    .cloned()
                    .unwrap_or_else(|| tauri::image::Image::new_owned(vec![0, 0, 0, 255], 1, 1)),
            )
            .menu(&menu)
            .on_menu_event(move |app, event| {
                let authed = |request: ureq::Request| match &token {
                    Some(token) => request.set("Authorization", &format!("Bearer {token}")),
                    None => request,
                };
                match event.id().as_ref() {
                    "panic" => {
                        let _ = authed(ureq::post(&format!("{base}/api/v1/stop")))
                            .set("Content-Type", "application/json")
                            .send_string("{}");
                    }
                    "blackout" => {
                        let _ = authed(ureq::post(&format!("{base}/api/v1/blackout")))
                            .set("Content-Type", "application/json")
                            .send_string("{}");
                    }
                    "show" => {
                        if let Some(window) = app.get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.set_focus();
                        }
                    }
                    "window-desk" => {
                        let _ = open_view_window(app.clone(), "desk".into());
                    }
                    "window-plan" => {
                        let _ = open_view_window(app.clone(), "plan".into());
                    }
                    "window-surface" => {
                        let _ = open_surface_window(app.clone(), 0);
                    }
                    "window-remote" => {
                        let _ = open_view_window(app.clone(), "remoto".into());
                    }
                    "quit" => {
                        if let Some(window) = app.get_webview_window("main") {
                            let _ = window.eval(
                                "window.dispatchEvent(new CustomEvent('orchid-close-request'))",
                            );
                        } else {
                            app.exit(0);
                        }
                    }
                    _ => {}
                }
            })
            .build(&handle)?;
        Ok(())
    };

    if let Err(trouble) = build() {
        // A desk without a tray still works; say so and carry on.
        eprintln!("orchidlights-desktop: tray disabled: {trouble}");
    }
}

fn arm_panic_shortcut(handle: &tauri::AppHandle, base: String, token: Option<String>) {
    use tauri_plugin_global_shortcut::{
        Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState,
    };

    let plugin = tauri_plugin_global_shortcut::Builder::new()
        .with_handler(move |_app, _shortcut, event| {
            if event.state() != ShortcutState::Pressed {
                return;
            }
            let mut request = ureq::post(&format!("{base}/api/v1/stop"))
                .timeout(std::time::Duration::from_secs(2));
            if let Some(token) = &token {
                request = request.set("Authorization", &format!("Bearer {token}"));
            }
            let _ = request.send_json(serde_json::json!({ "fadeMs": 0 }));
        })
        .build();

    if handle.plugin(plugin).is_err() {
        eprintln!("orchidlights-desktop: global panic shortcut unavailable");
        return;
    }

    let combo = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::SHIFT), Code::Escape);
    if handle.global_shortcut().register(combo).is_err() {
        // Wayland without the portal, some sandboxes: the page's own binding
        // still works while the window is focused. Said, not hidden.
        eprintln!("orchidlights-desktop: failed to register global panic shortcut");
    }
}

/// SIGTERM and SIGINT run the same orderly shutdown as the close button.
///
/// Tauri's event loop never sees a signal: the process just dies, the
/// window-close path never runs, and the daemon is orphaned -- still driving
/// the rig with its window gone. The smoke test terminates the shell exactly
/// this way, on purpose, because a logout does too.
fn arm_signals(sidecar: Shared, token: Option<String>) {
    #[cfg(unix)]
    {
        use signal_hook::consts::{SIGINT, SIGTERM};
        use signal_hook::iterator::Signals;

        std::thread::spawn(move || {
            let Ok(mut signals) = Signals::new([SIGTERM, SIGINT]) else {
                return;
            };
            if signals.forever().next().is_some() {
                sidecar.shut_down(token.as_deref());
                std::process::exit(0);
            }
        });
    }
    #[cfg(not(unix))]
    {
        let _ = (sidecar, token);
    }
}

/// Watch the child; if it dies without being asked, say so on the splash.
///
/// Restarting silently would be the other choice, and it is the wrong one for
/// a desk: the daemon dying mid-show means every fader position and every
/// running function is gone, and a shell that hides that behind an automatic
/// restart turns a catastrophe into a mystery. The operator gets the truth
/// and a working "reopen" (relaunch) instead.
fn watch(handle: tauri::AppHandle, sidecar: Shared) {
    std::thread::spawn(move || {
        let code = sidecar.wait();
        if sidecar.is_stopping() {
            return;
        }

        let Some(window) = handle.get_webview_window("main") else {
            return;
        };
        let detail = format!(
            "Engine exited unexpectedly (code {}). Relaunch the app; log is at ~/.orchidlights/daemon.log",
            code.unwrap_or(-1)
        );
        // The webview is showing the dead daemon's page; bring back the
        // splash and its error line.
        let _ = window.eval(format!(
            "document.location.replace('tauri://localhost/index.html');\
             setTimeout(() => {{\
               document.body.dataset.state='error';\
               const state = document.getElementById('state');\
               if (state) state.textContent='Engine crashed';\
               const trouble = document.getElementById('trouble');\
               if (trouble) trouble.textContent={detail:?};\
             }}, 400);"
        ));
    });
}
