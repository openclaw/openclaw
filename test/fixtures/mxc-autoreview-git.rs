use std::env;
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;

#[cfg(windows)]
#[path = "mxc-autoreview-owner.rs"]
mod owner;

fn report_owner(label: &str, path: &Path) {
    #[cfg(windows)]
    let category = owner::classify(path);
    #[cfg(not(windows))]
    let category = {
        let _ = path;
        "non-windows"
    };
    println!("{label} {category}");
}

fn limited(mut pipe: impl Read) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    pipe.by_ref().take(8193).read_to_end(&mut bytes)?;
    Ok(bytes)
}

fn report_init_error(error: &str) {
    if error.trim().is_empty() {
        println!("private-init-stderr empty");
        return;
    }
    let operation = [
        ("could not lock config file", "lock-config"),
        ("could not write config file", "write-config"),
        ("chmod on ", "chmod-config"),
        ("cannot lock ref", "lock-ref"),
        ("unable to create lock file", "lock-ref"),
        ("unable to resolve reference", "resolve-ref"),
        ("cannot update", "update-ref"),
        ("couldn't write", "write-ref"),
        ("couldn't set 'head'", "set-head"),
        ("unable to append to", "write-reflog"),
        ("failed to set up refs db", "create-refs"),
        ("unable to create directory", "create-directory"),
        ("home directory", "resolve-home"),
        ("unable to access", "access-file"),
    ]
    .into_iter()
    .find(|(text, _)| error.contains(text))
    .map_or("unclassified", |(_, label)| label);
    let reason = [
        ("permission denied", "access-denied"),
        ("access is denied", "access-denied"),
        ("no such file or directory", "missing-path"),
        ("invalid argument", "invalid-argument"),
        ("filename too long", "long-path"),
        ("file exists", "already-exists"),
        ("device or resource busy", "resource-busy"),
        ("operation not permitted", "not-permitted"),
    ]
    .into_iter()
    .find(|(text, _)| error.contains(text))
    .map_or("unclassified", |(_, label)| label);
    println!("private-init-operation {operation}\nprivate-init-reason {reason}");
}

fn report(command: &mut Command, args: &[&str], case: &str, expected: &[u8]) -> io::Result<bool> {
    let mut child = command
        .args([
            "--no-pager",
            "--no-replace-objects",
            "--literal-pathspecs",
            "-c",
            "core.fsmonitor=false",
        ])
        .args(args)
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
    let actual = if args.first() == Some(&"cat-file") {
        out.as_slice()
    } else {
        out.trim_ascii()
    };
    let kind = if out.len() > 8192 || stderr.len() > 8192 {
        "output-limit"
    } else if status.success() && actual == expected {
        "expected"
    } else if error.contains("dubious ownership") {
        "repository-ownership"
    } else if error.contains("not a git repository") {
        "repository-discovery"
    } else if error.contains("permission denied") || error.contains("access is denied") {
        "access-denied"
    } else if status.success() && out.is_empty() {
        "empty-output"
    } else if status.success() && out.starts_with(b"refs/heads/") {
        "different-branch"
    } else if status.success() {
        "unexpected-output"
    } else {
        "other"
    };
    println!("{case} {} {kind}", status.code().unwrap_or(-1));
    if case == "private-init" && !status.success() {
        report_init_error(&error);
    }
    if kind == "repository-ownership" {
        let detail = if error.contains("may refer to a non-local directory") {
            "nonlocal-path"
        } else if error.contains("is owned by:") && error.contains("current user is:") {
            "different-owner"
        } else if error.contains("not record ownership") {
            "unrecorded-owner"
        } else {
            "unspecified"
        };
        println!("{case}-detail {detail}");
    }
    Ok(kind == "expected")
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

fn hardened(git: &Path, root: &Path, home: &Path) -> io::Result<Command> {
    let dirs = env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .filter(|p| p.is_absolute() && !p.starts_with(root))
        .filter_map(|p| p.canonicalize().ok())
        .filter(|p| !p.starts_with(root))
        .collect::<Vec<_>>();
    let mut command = Command::new(git);
    command
        .current_dir(root)
        .env_clear()
        .env("PATH", env::join_paths(dirs).map_err(io::Error::other)?);
    for key in ["SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR"] {
        if let Some(value) = env::var_os(key) {
            command.env(key, value);
        }
    }
    command
        .env("HOME", home)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "NUL")
        .env("GIT_GRAFT_FILE", "NUL")
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_ALLOW_PROTOCOL", "")
        .env("LC_ALL", "C");
    Ok(command)
}

fn run() -> io::Result<()> {
    let root = env::current_dir()?.canonicalize()?;
    if !root.join(".git").is_dir() {
        return Err(io::Error::other("invalid fixture root"));
    }
    let mut args = env::args().skip(1);
    let arg = args
        .next()
        .ok_or_else(|| io::Error::other("missing probe mode"))?;
    if arg == "--host-owner" {
        report_owner("host-source", &root);
        report_owner("host-gitdir", &root.join(".git"));
        return Ok(());
    }
    let git = PathBuf::from(arg).canonicalize()?;
    let temp = env::temp_dir().canonicalize()?;
    if !external(&git, &root) || !external(&temp, &root) {
        return Err(io::Error::other("invalid fixture location"));
    }
    let home = temp.join("git-review-home");
    fs::create_dir(&home)?;
    report_owner("guest-git-home", &home);
    report_owner("guest-source", &root);
    report_owner("guest-gitdir", &root.join(".git"));
    let head = ["symbolic-ref", "-q", "HEAD"];
    let [head_ref, commit, staged, working]: [String; 4] = args
        .collect::<Vec<_>>()
        .try_into()
        .map_err(|_| io::Error::other("missing original snapshot"))?;
    if report(
        &mut hardened(&git, &root, &home)?,
        &head,
        "original-head",
        head_ref.as_bytes(),
    )? {
        let snapshot: [(&str, &[&str], String); 3] = [
            (
                "original-commit",
                &["rev-parse", "--verify", "HEAD"],
                commit,
            ),
            (
                "original-index",
                &["cat-file", "blob", ":discount.js"],
                staged,
            ),
            (
                "original-working",
                &["hash-object", "--no-filters", "--", "discount.js"],
                working,
            ),
        ];
        for (kind, args, value) in snapshot {
            report(
                &mut hardened(&git, &root, &home)?,
                args,
                kind,
                value.as_bytes(),
            )?;
        }
    }

    let private = temp.join("git-owner-control");
    fs::create_dir(&private)?;
    report_owner("guest-private-source", &private);
    let git_at = |args: &[&str], case, expected: &[u8]| {
        report(&mut hardened(&git, &private, &home)?, args, case, expected)
    };
    if !git_at(
        &["init", "-q", "--template=", "-b", "main"],
        "private-init",
        b"",
    )? {
        let gitdir = private.join(".git");
        for name in ["config", "refs", "HEAD", "objects"] {
            let status = match gitdir.join(name).try_exists() {
                Ok(true) => "present",
                Ok(false) => "absent",
                Err(_) => "unreadable",
            };
            println!("private-init-{} {status}", name.to_ascii_lowercase());
        }
        return Ok(());
    }
    report_owner("guest-private-gitdir", &private.join(".git"));
    git_at(&head, "private-head", b"refs/heads/main")?;
    let source = private.join("discount.js");
    fs::write(&source, b"return total > 100;\n")?;
    if !git_at(&["add", "--", "discount.js"], "private-add", b"")? {
        return Ok(());
    }
    let fixed = b"return total >= 100;\n";
    fs::write(&source, fixed)?;
    git_at(
        &["cat-file", "blob", ":discount.js"],
        "private-index",
        b"return total > 100;\n",
    )?;
    if fs::read(source)? == fixed {
        println!("private-working-copy 0 expected");
    }
    Ok(())
}

fn main() {
    if let Err(error) = run() {
        eprintln!("Git ownership check failed ({:?}).", error.kind());
        std::process::exit(1);
    }
}
