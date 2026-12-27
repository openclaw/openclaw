use std::env;
use std::fs;
use std::io::{self, Read, Write};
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

fn report_git_error(case: &str, error: &str) {
    if error.trim().is_empty() {
        println!("{case}-stderr empty");
        return;
    }
    let head_lock = error.lines().find_map(|line| {
        line.split_once("cannot lock ref 'head': ")
            .map(|(_, nested)| nested)
    });
    if let Some(nested) = head_lock {
        let stage = if nested.starts_with("unable to create directory for ") {
            "leading-directory"
        } else if nested.starts_with("unable to create lock file ") {
            "nondirectory-component"
        } else if nested.starts_with("unable to create '") {
            "open-lockfile"
        } else if nested.starts_with("unable to resolve reference 'head'") {
            "read-reference"
        } else {
            "unclassified"
        };
        println!("{case}-head-lock {stage}");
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
    let unknown_reason =
        if head_lock.is_some_and(|detail| detail.starts_with("unable to create directory for ")) {
            "not-reported"
        } else {
            "unclassified"
        };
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
    .map_or(unknown_reason, |(_, label)| label);
    println!("{case}-operation {operation}\n{case}-reason {reason}");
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
    if matches!(case, "private-init" | "control-ref-write" | "reftable-init") && !status.success() {
        report_git_error(case, &error);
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

fn native_file_control(gitdir: &Path) -> Result<(), (&'static str, io::Error)> {
    let lock = gitdir.join("mxc-probe.lock");
    let result = gitdir.join("mxc-probe-result");
    let mut file = fs::File::create_new(&lock).map_err(|e| ("create", e))?;
    file.write_all(b"fixture\n").map_err(|e| ("write", e))?;
    file.sync_all().map_err(|e| ("flush", e))?;
    drop(file);
    fs::rename(lock, &result).map_err(|e| ("rename", e))?;
    let contents = fs::read(result).map_err(|e| ("read", e))?;
    if contents != b"fixture\n" {
        return Err(("verify", io::Error::other("content mismatch")));
    }
    Ok(())
}

fn check_private_source(git: &Path, root: &Path, home: &Path, prefix: &str) -> io::Result<()> {
    let git_at = |args: &[&str], step, expected: &[u8]| {
        report(
            &mut hardened(git, root, home)?,
            args,
            &format!("{prefix}-{step}"),
            expected,
        )
    };
    git_at(&["symbolic-ref", "-q", "HEAD"], "head", b"refs/heads/main")?;
    let source = root.join("discount.js");
    fs::write(&source, b"return total > 100;\n")?;
    if !git_at(&["add", "--", "discount.js"], "add", b"")? {
        return Ok(());
    }
    let fixed = b"return total >= 100;\n";
    fs::write(&source, fixed)?;
    git_at(
        &["cat-file", "blob", ":discount.js"],
        "index",
        b"return total > 100;\n",
    )?;
    let verdict = if fs::read(source)? == fixed {
        "expected"
    } else {
        "unexpected-output"
    };
    println!("{prefix}-working-copy 0 {verdict}");
    Ok(())
}

fn check_ref_write(git: &Path, temp: &Path, home: &Path) -> io::Result<()> {
    let control = temp.join("git-empty-ref-control");
    fs::create_dir(&control)?;
    let refs = control.join(".git");
    fs::create_dir_all(refs.join("refs").join("heads"))?;
    fs::create_dir(refs.join("objects"))?;
    fs::write(refs.join("HEAD"), b"ref: refs/heads/before\n")?;
    let ref_at = |args: &[&str], step, expected: &[u8]| {
        report(&mut hardened(git, &control, home)?, args, step, expected)
    };
    let head = ["symbolic-ref", "-q", "HEAD"];
    if ref_at(&head, "control-ref-before", b"refs/heads/before")?
        && ref_at(
            &["symbolic-ref", "HEAD", "refs/heads/after"],
            "control-ref-write",
            b"",
        )?
    {
        ref_at(&head, "control-ref-after", b"refs/heads/after")?;
    }
    Ok(())
}

fn diagnose_private_init(git: &Path, private: &Path, temp: &Path, home: &Path) -> io::Result<()> {
    let gitdir = private.join(".git");
    for name in ["config", "refs", "HEAD", "objects"] {
        let status = match gitdir.join(name).try_exists() {
            Ok(true) => "present",
            Ok(false) => "absent",
            Err(_) => "unreadable",
        };
        println!("private-init-{} {status}", name.to_ascii_lowercase());
    }
    match native_file_control(&gitdir) {
        Ok(()) => println!("private-native-rename 0 expected"),
        Err((step, error)) => println!(
            "private-native-{step} {} os-error",
            error.raw_os_error().unwrap_or(-1)
        ),
    }
    if let Err(error) = check_ref_write(git, temp, home) {
        println!(
            "control-ref-io {} os-error",
            error.raw_os_error().unwrap_or(-1)
        );
    }
    let reftable = temp.join("git-reftable-control");
    fs::create_dir(&reftable)?;
    if report(
        &mut hardened(git, &reftable, home)?,
        &[
            "init",
            "-q",
            "--template=",
            "--ref-format=reftable",
            "-b",
            "main",
        ],
        "reftable-init",
        b"",
    )? && report(
        &mut hardened(git, &reftable, home)?,
        &["rev-parse", "--show-ref-format"],
        "reftable-format",
        b"reftable",
    )? {
        check_private_source(git, &reftable, home, "reftable")?;
    }
    Ok(())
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
    if !report(
        &mut hardened(&git, &private, &home)?,
        &["init", "-q", "--template=", "-b", "main"],
        "private-init",
        b"",
    )? {
        return diagnose_private_init(&git, &private, &temp, &home);
    }
    report_owner("guest-private-gitdir", &private.join(".git"));
    check_private_source(&git, &private, &home, "private")
}

fn main() {
    if let Err(error) = run() {
        eprintln!("Git ownership check failed ({:?}).", error.kind());
        std::process::exit(1);
    }
}
