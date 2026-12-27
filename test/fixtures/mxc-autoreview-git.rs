use std::env;
use std::ffi::OsString;
use std::fs::OpenOptions;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;

fn limited(mut pipe: impl Read) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    pipe.by_ref().take(8193).read_to_end(&mut bytes)?;
    Ok(bytes)
}

fn report(command: &mut Command, case: &str) -> io::Result<bool> {
    let mut child = command
        .args([
            "--no-pager",
            "--no-replace-objects",
            "--literal-pathspecs",
            "-c",
            "core.fsmonitor=false",
            "symbolic-ref",
            "-q",
            "HEAD",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let err = child.stderr.take().unwrap();
    let reader = thread::spawn(move || limited(err));
    let out = limited(child.stdout.take().unwrap())?;
    let status = child.wait()?;
    let stderr = reader
        .join()
        .map_err(|_| io::Error::other("Git reader stopped"))??;
    let error = String::from_utf8_lossy(&stderr).to_ascii_lowercase();
    let kind = if out.len() > 8192 || stderr.len() > 8192 {
        "output-limit"
    } else if status.success() && out.trim_ascii() == b"refs/heads/main" {
        "expected-head"
    } else if error.contains("unable to access 'nul'") || error.contains("cannot open nul") {
        "nul-device"
    } else if error.contains("dubious ownership") {
        "repository-ownership"
    } else if error.contains("working directory") || error.contains("could not chdir") {
        "working-directory"
    } else if error.contains("not a git repository") {
        "repository-discovery"
    } else if error.contains("home not set") || error.contains("$home is not set") {
        "home-unset"
    } else if error.contains("permission denied") || error.contains("access is denied") {
        "access-denied"
    } else if error.contains("config") {
        "configuration"
    } else if error.is_empty() {
        "no-diagnostic"
    } else {
        "other"
    };
    println!("{case} {} {kind}", status.code().unwrap_or(-1));
    Ok(kind == "expected-head")
}

fn external(path: &Path, root: &Path) -> bool {
    path.is_absolute()
        && !path.starts_with(root)
        && !path
            .components()
            .any(|part| part == std::path::Component::ParentDir)
        && path
            .ancestors()
            .find(|p| p.exists())
            .and_then(|p| p.canonicalize().ok())
            .is_some_and(|p| !p.starts_with(root))
}

fn run() -> io::Result<()> {
    let cwd = env::current_dir()?;
    let root = cwd.canonicalize()?;
    let git = PathBuf::from(
        env::args_os()
            .nth(1)
            .ok_or_else(|| io::Error::other("missing Git"))?,
    )
    .canonicalize()?;
    let temp = env::temp_dir().canonicalize()?;
    if !external(&git, &root) || !external(&temp, &root) || !root.join(".git").is_dir() {
        return Err(io::Error::other("invalid fixture root"));
    }
    let empty = temp.join("empty-git-config");
    OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&empty)?;
    let dirs = env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .filter(|p| p.is_absolute() && !p.starts_with(&root))
        .filter_map(|p| p.canonicalize().ok())
        .filter(|p| !p.starts_with(&root))
        .collect::<Vec<PathBuf>>();
    let path: OsString = env::join_paths(dirs).map_err(io::Error::other)?;
    let home = env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(env::home_dir)
        .filter(|p| external(p, &root));
    let canonical_ok = report(Command::new(&git).current_dir(&root), "inherited")?;
    if !canonical_ok {
        report(Command::new(&git).current_dir(&cwd), "inherited-plain-cwd")?;
    }

    let nul = Path::new("NUL");
    let hardened = |dir: &Path, global: &Path, grafts: &Path| {
        let mut command = Command::new(&git);
        command.current_dir(dir).env_clear().env("PATH", &path);

        for key in ["SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR"] {
            if let Some(value) = env::var_os(key) {
                command.env(key, value);
            }
        }
        if let Some(home) = &home {
            command.env("HOME", home);
        }
        command
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", global)
            .env("GIT_GRAFT_FILE", grafts)
            .env("GIT_NO_LAZY_FETCH", "1")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_OPTIONAL_LOCKS", "0")
            .env("GIT_ALLOW_PROTOCOL", "")
            .env("LC_ALL", "C");
        command
    };
    for (case, global, grafts) in [
        ("nul-nul", nul, nul),
        ("file-nul", empty.as_path(), nul),
        ("nul-file", nul, empty.as_path()),
        ("file-file", empty.as_path(), empty.as_path()),
    ] {
        report(&mut hardened(&root, global, grafts), case)?;
    }
    if !canonical_ok {
        report(&mut hardened(&cwd, nul, nul), "nul-nul-plain-cwd")?;
    }
    Ok(())
}

fn main() {
    if let Err(error) = run() {
        eprintln!("Git comparison failed ({:?}).", error.kind());
        std::process::exit(1);
    }
}
