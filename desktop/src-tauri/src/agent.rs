//! `--mcp` and `--ctl`: the agent tools that travel inside the package.
//!
//! The .deb puts `orchidlights-mcp` and `orchidctl` on the PATH. An AppImage
//! cannot: it is one file somebody put somewhere, and nothing it carries
//! reaches the PATH. What it does have is a path of its own that stays put, so
//! it answers for both -- `OrchidLights.AppImage --mcp` is the MCP server and
//! `OrchidLights.AppImage --ctl status` is `orchidctl status` -- by handing the
//! process to the same launcher the .deb installs. One launcher, so Node is
//! found, and its absence explained, in exactly one place.
//!
//! Windows and macOS have no shell launcher to hand over to, so the shell
//! runs Node on the bundled `.mjs` itself, from the same sidecar the desk
//! runs from.
//!
//! This runs before Tauri and before single-instance: an agent starting its
//! MCP server must neither raise a second window nor be swallowed by the
//! desk that is already open.

use std::ffi::{OsStr, OsString};
use std::path::PathBuf;
use std::process::Command;

/// Hands the process over when the first argument asks for an agent tool;
/// returns when it does not, so the desk starts as usual.
pub fn hand_over_if_asked() {
    let mut args = std::env::args_os().skip(1);
    let first = args.next();
    let tool = match first.as_deref().and_then(OsStr::to_str) {
        Some("--mcp") => "orchidlights-mcp",
        Some("--ctl") => "orchidctl",
        _ => return,
    };
    let rest: Vec<OsString> = args.collect();

    #[cfg(any(target_os = "windows", target_os = "macos"))]
    run_with_node(tool, &rest);

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    hand_to_launcher(tool, &rest);
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn hand_to_launcher(tool: &str, args: &[OsString]) -> ! {
    let Some(launcher) = find(tool) else {
        eprintln!(
            "orchidlights: this package does not include {tool}. It comes with the desktop .deb and AppImage; \
             from the repository run: node mcp/dist/{}.js",
            if tool == "orchidctl" { "cli" } else { "mcp" }
        );
        std::process::exit(1);
    };

    let mut command = Command::new(&launcher);
    command.args(args);
    clean_library_path(&mut command);

    use std::os::unix::process::CommandExt;
    // exec only returns on failure.
    let error = command.exec();
    eprintln!(
        "orchidlights: failed to exec {}: {error}",
        launcher.display()
    );
    std::process::exit(1);
}

/// The bundled `.mjs` under Node, waited for, its exit code passed on.
#[cfg(any(target_os = "windows", target_os = "macos"))]
fn run_with_node(tool: &str, args: &[OsString]) -> ! {
    let bundle = sidecar_root()
        .map(|root| crate::layout::agent_dir(&root).join(format!("{tool}.mjs")))
        .filter(|path| path.is_file());
    let Some(bundle) = bundle else {
        eprintln!("orchidlights: this installation does not include {tool}.mjs");
        std::process::exit(1);
    };

    let Some(node) = node() else {
        eprintln!(
            "orchidlights: --mcp and --ctl require Node.js 18 or later, which was not found. \
             Install it from https://nodejs.org and try again."
        );
        std::process::exit(1);
    };

    let mut command = Command::new(node);
    command.arg(bundle).args(args);

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        // The shell is a windowed program, so Windows gave it no console.
        // Started with its input or output redirected -- an MCP client over
        // pipes, a script capturing `--ctl` -- it already holds the handles
        // Node must use, and Node inherits them as they are: borrowing the
        // parent's console there would send the protocol to a screen. Typed
        // in a console, there is nothing to inherit, so Node is handed that
        // console explicitly. Either way, never a console window of its own.
        let console = if stdio_redirected() || !attach_parent_console() {
            None
        } else {
            console_stdio()
        };
        match console {
            Some((input, output, error)) => {
                command.stdin(input).stdout(output).stderr(error);
            }
            None => {
                command.creation_flags(CREATE_NO_WINDOW);
            }
        }
    }

    let code = command.status().ok().and_then(|s| s.code()).unwrap_or(1);
    std::process::exit(code);
}

/// `<install dir>/sidecar` on Windows, `OrchidLights.app/Contents/Resources/
/// sidecar` on macOS: Tauri's resource directory, seen from the executable.
#[cfg(any(target_os = "windows", target_os = "macos"))]
fn sidecar_root() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;
    let root = if cfg!(target_os = "macos") {
        dir.join("../Resources/sidecar")
    } else {
        dir.join("sidecar")
    };
    root.is_dir().then_some(root)
}

/// Node from the PATH, or from where its installers put it: an app opened
/// from the Finder or the Start menu does not get the PATH a terminal has.
#[cfg(any(target_os = "windows", target_os = "macos"))]
fn node() -> Option<PathBuf> {
    let name = if cfg!(windows) { "node.exe" } else { "node" };
    let mut candidates: Vec<PathBuf> = std::env::var_os("ORCHID_NODE")
        .map(PathBuf::from)
        .into_iter()
        .collect();
    if let Some(path) = std::env::var_os("PATH") {
        candidates.extend(std::env::split_paths(&path).map(|dir| dir.join(name)));
    }
    if cfg!(windows) {
        if let Some(programs) = std::env::var_os("ProgramFiles") {
            candidates.push(PathBuf::from(programs).join("nodejs").join(name));
        }
    } else {
        candidates.push(PathBuf::from("/opt/homebrew/bin/node"));
        candidates.push(PathBuf::from("/usr/local/bin/node"));
    }

    candidates.into_iter().find(|candidate| {
        candidate.is_file()
            && Command::new(candidate)
                .args([
                    "-e",
                    "process.exit(+process.versions.node.split('.')[0] >= 18 ? 0 : 1)",
                ])
                .status()
                .map(|status| status.success())
                .unwrap_or(false)
    })
}

/// Whether whoever started the shell gave it a pipe or a file for its input
/// or output, as opposed to nothing (a windowed program typed in a console).
#[cfg(windows)]
fn stdio_redirected() -> bool {
    use std::os::windows::io::AsRawHandle;
    #[link(name = "kernel32")]
    extern "system" {
        fn GetFileType(handle: std::os::windows::io::RawHandle) -> u32;
    }
    const FILE_TYPE_DISK: u32 = 1;
    const FILE_TYPE_PIPE: u32 = 3;
    [
        std::io::stdin().as_raw_handle(),
        std::io::stdout().as_raw_handle(),
    ]
    .into_iter()
    .filter(|handle| !handle.is_null())
    .any(|handle| {
        matches!(
            unsafe { GetFileType(handle) },
            FILE_TYPE_DISK | FILE_TYPE_PIPE
        )
    })
}

/// The console the shell just attached to, as Node's standard handles.
#[cfg(windows)]
fn console_stdio() -> Option<(
    std::process::Stdio,
    std::process::Stdio,
    std::process::Stdio,
)> {
    let open = |name: &str| {
        std::fs::File::options()
            .read(true)
            .write(true)
            .open(name)
            .ok()
    };
    let input = open("CONIN$")?;
    let output = open("CONOUT$")?;
    let error = output.try_clone().ok()?;
    Some((input.into(), output.into(), error.into()))
}

#[cfg(windows)]
fn attach_parent_console() -> bool {
    #[link(name = "kernel32")]
    extern "system" {
        fn AttachConsole(process_id: u32) -> i32;
    }
    const ATTACH_PARENT_PROCESS: u32 = u32::MAX;
    unsafe { AttachConsole(ATTACH_PARENT_PROCESS) != 0 }
}

/// The launcher sits in the sidecar, under Tauri's resource directory:
/// `<exe dir>/../lib/<product>/sidecar/bin`. That holds for /usr/bin in a .deb
/// and for usr/bin inside a mounted AppImage alike. The product directory's
/// name is the bundler's choice, so it is searched for, and the candidate is
/// confirmed by the file itself rather than by a directory that happens to
/// exist.
#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn find(tool: &str) -> Option<PathBuf> {
    let mut roots = Vec::new();
    if let Some(dir) = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(PathBuf::from))
    {
        roots.push(dir.join("../lib"));
    }
    if let Some(appdir) = std::env::var_os("APPDIR") {
        roots.push(PathBuf::from(appdir).join("usr/lib"));
    }

    roots.into_iter().find_map(|root| {
        std::fs::read_dir(root).ok()?.flatten().find_map(|entry| {
            let candidate = entry.path().join("sidecar/bin").join(tool);
            candidate.is_file().then_some(candidate)
        })
    })
}

/// The AppImage's AppRun points LD_LIBRARY_PATH into the bundle, for the
/// shell's own GTK. The launcher runs the SYSTEM's Node, and a system binary
/// loading the bundle's libraries fails in ways nobody can read. Only the
/// bundle's entries go; whatever the user had there before stays.
#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn clean_library_path(command: &mut Command) {
    let (Some(appdir), Some(paths)) = (
        std::env::var_os("APPDIR"),
        std::env::var_os("LD_LIBRARY_PATH"),
    ) else {
        return;
    };

    let kept: Vec<PathBuf> = std::env::split_paths(&paths)
        .filter(|path| !path.as_os_str().is_empty() && !path.starts_with(&appdir))
        .collect();

    match std::env::join_paths(&kept) {
        Ok(joined) if !kept.is_empty() => {
            command.env("LD_LIBRARY_PATH", joined);
        }
        _ => {
            command.env_remove("LD_LIBRARY_PATH");
        }
    }
}
