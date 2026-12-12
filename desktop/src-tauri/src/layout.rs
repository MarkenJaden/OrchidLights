//! Where the daemon and its data live, resolved once at startup.
//!
//! Two worlds:
//!
//!  - **Installed**: everything sits in the bundle's resource directory. On
//!    Linux it mirrors the AppImage layout the project already ships (`bin/`,
//!    `lib/`, `qtplugins/`, `plugins/orchidlights/`, `share/orchidlights/`).
//!    On Windows and macOS it keeps QLC+'s own layouts, the ones the engine's
//!    compiled-in relative paths expect: flat next to `orchidlightsd.exe` on
//!    Windows, and `MacOS/`, `Frameworks/`, `PlugIns/`, `Resources/` on
//!    macOS.
//!  - **Development**: nothing is installed, so nothing is guessed. The
//!    `ORCHID_SIDECAR` environment variable names the daemon binary and the
//!    data directories are derived from the repository around it, with
//!    `ORCHID_FIXTURE_DIR`/`ORCHID_PLUGIN_DIR`/`ORCHID_WEB_DIR` as overrides.
//!    A missing piece is a clear error now, not a daemon that starts and
//!    serves nothing.

use std::path::{Path, PathBuf};

use crate::sidecar::Layout;

pub fn resolve(resource_dir: Option<PathBuf>) -> Result<Layout, String> {
    if let Ok(daemon) = std::env::var("ORCHID_SIDECAR") {
        return development(Path::new(&daemon));
    }

    if let Some(resources) = resource_dir {
        let layout = installed(&resources.join("sidecar"));
        if layout.daemon.exists() {
            return Ok(layout);
        }
    }

    Err("no daemon found: neither packaged resources nor ORCHID_SIDECAR pointing to a build".into())
}

#[cfg(target_os = "windows")]
fn installed(root: &Path) -> Layout {
    // The DLLs and Qt's own plugins sit next to the executable, where Windows
    // and Qt look first: nothing to point at.
    Layout {
        daemon: root.join("orchidlightsd.exe"),
        fixtures: root.join("Fixtures"),
        plugins: root.join("Plugins"),
        web: root.join("web"),
        lib_dir: None,
        qt_plugin_dir: None,
    }
}

#[cfg(target_os = "macos")]
fn installed(root: &Path) -> Layout {
    // The libraries are found through the install names the staging script
    // rewrote; Qt's plugins share PlugIns/ with ours, one level down.
    Layout {
        daemon: root.join("MacOS/orchidlightsd"),
        fixtures: root.join("Resources/Fixtures"),
        plugins: root.join("PlugIns"),
        web: root.join("Resources/web"),
        lib_dir: None,
        qt_plugin_dir: Some(root.join("PlugIns")),
    }
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn installed(root: &Path) -> Layout {
    Layout {
        daemon: root.join("bin/orchidlightsd"),
        fixtures: root.join("share/orchidlights/fixtures"),
        plugins: root.join("plugins/orchidlights"),
        web: root.join("share/orchidlights/web"),
        lib_dir: Some(root.join("lib")),
        qt_plugin_dir: Some(root.join("qtplugins")),
    }
}

/// Where the MCP server and the CLI travel inside the sidecar, as one `.mjs`
/// file each. (Linux reaches them through its shell launcher instead.)
#[cfg(any(target_os = "windows", target_os = "macos"))]
pub fn agent_dir(root: &Path) -> PathBuf {
    if cfg!(target_os = "windows") {
        root.join("mcp")
    } else {
        root.join("Resources/mcp")
    }
}

/// The uninstalled world: daemon from the build tree, data from the repo.
fn development(daemon: &Path) -> Result<Layout, String> {
    if !daemon.exists() {
        return Err(format!(
            "ORCHID_SIDECAR points to {} which does not exist",
            daemon.display()
        ));
    }

    // build/server/src/orchidlightsd -> the repository holds the build tree.
    // ancestors() yields the path itself first, so the repo is the FOURTH
    // ancestor -- nth(3) was the build directory, and the fixtures fallback
    // half-worked from there (CMake mirrors resources/ into the build tree),
    // which made the real mistake read as a missing web directory.
    let repo = daemon
        .ancestors()
        .nth(4)
        .ok_or("ORCHID_SIDECAR does not appear to be inside a build tree")?;

    let fixtures = env_dir("ORCHID_FIXTURE_DIR", repo.join("resources/fixtures"))?;
    let web = env_dir("ORCHID_WEB_DIR", repo.join("web/dist"))?;

    /* Output plugins have no source-tree fallback in the daemon itself (the
    build scatters one directory per plugin), so development needs the flat
    directory the helper script builds -- same trick as the smoke tests. */
    let plugins =
        match std::env::var("ORCHID_PLUGIN_DIR") {
            Ok(dir) => PathBuf::from(dir),
            Err(_) => return Err(
                "missing ORCHID_PLUGIN_DIR: output plugins require a flat directory; \
                 generate one with desktop/scripts/dev-plugin-dir.sh"
                    .into(),
            ),
        };
    if !plugins.is_dir() {
        return Err(format!(
            "ORCHID_PLUGIN_DIR {} is not a directory",
            plugins.display()
        ));
    }

    Ok(Layout {
        daemon: daemon.to_path_buf(),
        fixtures,
        plugins,
        web,
        lib_dir: None,
        qt_plugin_dir: None,
    })
}

fn env_dir(name: &str, fallback: PathBuf) -> Result<PathBuf, String> {
    let dir = std::env::var(name).map(PathBuf::from).unwrap_or(fallback);
    if dir.is_dir() {
        Ok(dir)
    } else {
        Err(format!("{name}: {} does not exist", dir.display()))
    }
}

/// Where the daemon keeps per-user state; the shell reads the token there and
/// writes the daemon's log next to it. One directory for both programs, so
/// "where do I look" has one answer.
pub fn user_dir() -> Result<PathBuf, String> {
    let dir = home()
        .ok_or("missing user home directory")?
        .join(".orchidlights");
    std::fs::create_dir_all(&dir).map_err(|e| format!("could not create {}: {e}", dir.display()))?;
    Ok(dir)
}

pub fn read_token(user_dir: &Path) -> Option<String> {
    std::fs::read_to_string(user_dir.join("api-token"))
        .ok()
        .map(|token| token.trim().to_string())
        .filter(|token| !token.is_empty())
}

/// The user's home, where the daemon (through Qt) keeps `.orchidlights` too.
/// Windows has no HOME of its own; its profile is USERPROFILE, which is what
/// Qt and Node read there as well.
pub fn home() -> Option<PathBuf> {
    let names: &[&str] = if cfg!(windows) {
        &["USERPROFILE", "HOME"]
    } else {
        &["HOME"]
    };
    names
        .iter()
        .find_map(|name| std::env::var_os(name).filter(|value| !value.is_empty()))
        .map(PathBuf::from)
}
