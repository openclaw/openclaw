use serde::de::DeserializeOwned;
use std::env;
use std::ffi::OsString;
use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Output, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

// AppImage libraries belong to the companion and WebKit, not its host programs.
pub(crate) fn host_command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut command = Command::new(program);
    if !cfg!(target_os = "windows") && env::var_os("APPDIR").is_some() {
        command.env_remove("LD_LIBRARY_PATH");
    }
    command
}

pub(crate) type SpawnCommand<'a> = dyn Fn(&mut Command) -> Result<Child, String> + 'a;

const DEFAULT_EXECUTABLE: &str = if cfg!(target_os = "windows") {
    "openclaw.cmd"
} else {
    "openclaw"
};

#[derive(Clone, Debug)]
pub struct OpenClawCli {
    executable: PathBuf,
    openclaw_home: PathBuf,
    available: Arc<AtomicBool>,
    allow_runtime_management: bool,
    bundled: Option<(crate::runtime_action::BundledRuntime, PathBuf)>,
}

#[derive(Debug)]
pub enum CliError {
    Missing,
    Environment(String),
    Spawn(String),
    CommandFailed(String),
    InvalidJson(String),
}

impl fmt::Display for CliError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Missing => write!(formatter, "OpenClaw CLI not found"),
            Self::Environment(message)
            | Self::Spawn(message)
            | Self::CommandFailed(message)
            | Self::InvalidJson(message) => formatter.write_str(message),
        }
    }
}

impl std::error::Error for CliError {}

impl OpenClawCli {
    pub fn discover() -> Result<Self, CliError> {
        let cli = Self::locate()?;
        match cli.verify() {
            Ok(()) => Ok(cli),
            Err(_) if cli.executable == PathBuf::from(DEFAULT_EXECUTABLE) => Err(CliError::Missing),
            Err(error) => Err(error),
        }
    }

    /// Resolve the executable for an owner that supplies cancellable process supervision.
    pub(crate) fn locate() -> Result<Self, CliError> {
        let home = openclaw_home()?;
        if crate::test_profile::enabled() {
            return crate::test_profile::cli().map_err(CliError::Environment);
        }
        if let Some(override_path) = env::var_os("OPENCLAW_DESKTOP_CLI") {
            let mut cli = Self::new(PathBuf::from(override_path), home);
            cli.allow_runtime_management = false;
            return Ok(cli);
        }

        let managed = managed_launcher(&home);
        if managed.is_file() {
            return Ok(Self::new(managed, home));
        }

        Ok(Self::new(PathBuf::from(DEFAULT_EXECUTABLE), home))
    }

    fn new(executable: PathBuf, openclaw_home: PathBuf) -> Self {
        Self {
            executable,
            openclaw_home,
            available: Arc::new(AtomicBool::new(true)),
            allow_runtime_management: true,
            bundled: None,
        }
    }

    pub(crate) fn from_bundled(
        runtime: &crate::runtime_action::BundledRuntime,
        entry: PathBuf,
        home: PathBuf,
    ) -> Self {
        Self::new(runtime.executable.clone(), home).with_bundled_runtime(runtime, entry)
    }

    pub(crate) fn executable_path(&self) -> &Path {
        self.bundled
            .as_ref()
            .map(|(runtime, _)| runtime.executable.as_path())
            .unwrap_or(&self.executable)
    }

    pub(crate) fn with_bundled_runtime(
        &self,
        runtime: &crate::runtime_action::BundledRuntime,
        entry: PathBuf,
    ) -> Self {
        let mut cli = self.clone();
        cli.bundled = Some((runtime.clone(), entry));
        cli
    }

    pub(crate) fn browser_runtime(prefix: PathBuf) -> Result<Self, CliError> {
        // The install prefix supplies executable/PATH only; the user’s config and state stay unchanged.
        let cli = Self::new(managed_launcher(&prefix), prefix);
        cli.verify()?;
        Ok(cli)
    }

    pub(crate) fn matches_version(&self, version: &str) -> bool {
        self.output(["--version"]).is_ok_and(|output| {
            let stdout = String::from_utf8_lossy(&output.stdout);
            let reported = stdout.trim();
            let reported = reported.strip_prefix("OpenClaw ").unwrap_or(reported);
            output.status.success() && reported.split_whitespace().next() == Some(version)
        })
    }

    pub fn is_available(&self) -> bool {
        self.available.load(Ordering::Acquire)
    }

    fn verify(&self) -> Result<(), CliError> {
        let output = self.output(["--version"])?;
        if output.status.success() {
            return Ok(());
        }
        Err(CliError::Spawn(format!(
            "OpenClaw CLI exited with {}",
            output.status
        )))
    }

    pub fn command<I, S>(&self, args: I) -> Result<Command, CliError>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<std::ffi::OsStr>,
    {
        let mut command = if let Some((runtime, entry)) = &self.bundled {
            runtime.command(entry)
        } else {
            #[cfg(target_os = "windows")]
            let command = crate::runtime_action::managed_command(self)
                .map_err(CliError::Environment)?
                .unwrap_or_else(|| host_command(&self.executable));
            #[cfg(not(target_os = "windows"))]
            let command = host_command(&self.executable);
            command
        };
        crate::test_profile::configure_command(&mut command).map_err(CliError::Environment)?;
        command.args(args);
        command.env("PATH", self.command_path()?);
        command.stdin(Stdio::null());
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            // Background Gateway inspection must not flash a console window.
            command.creation_flags(0x0800_0000);
        }
        Ok(command)
    }

    pub fn output<I, S>(&self, args: I) -> Result<Output, CliError>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<std::ffi::OsStr>,
    {
        let mut command = self.command(args)?;
        command.stdout(Stdio::piped()).stderr(Stdio::piped());
        self.spawn(&mut command)?
            .wait_with_output()
            .map_err(|error| {
                CliError::Spawn(format!("Failed to read OpenClaw CLI output: {error}"))
            })
    }

    fn spawn(&self, command: &mut Command) -> Result<Child, CliError> {
        command.spawn().map_err(|error| {
            self.available.store(false, Ordering::Release);
            CliError::Spawn(format!("Failed to run OpenClaw CLI: {error}"))
        })
    }

    pub fn json<T, I, S>(&self, args: I) -> Result<T, CliError>
    where
        T: DeserializeOwned,
        I: IntoIterator<Item = S>,
        S: AsRef<std::ffi::OsStr>,
    {
        parse_json_output(self.output(args)?)
    }

    pub(crate) fn json_before<T: DeserializeOwned>(
        &self,
        args: &[&str],
        deadline: Instant,
        label: &str,
    ) -> Result<T, CliError> {
        let capture_error = |error| CliError::Spawn(format!("Could not capture {label}: {error}"));
        let mut command = self.command(args)?;
        let mut stdout = CliCapture::new().map_err(capture_error)?;
        let mut stderr = CliCapture::new().map_err(capture_error)?;
        command
            .env("OPENCLAW_NO_RESPAWN", "1")
            .stdout(stdout.writer().map_err(capture_error)?)
            .stderr(stderr.writer().map_err(capture_error)?);
        if Instant::now() >= deadline {
            return Err(CliError::CommandFailed(format!("{label} timed out.")));
        }
        let child = self.spawn(&mut command)?;
        let status = wait_before(child, deadline, || Ok(()))?;
        let stdout = stdout.bytes().map_err(capture_error)?;
        let stderr = stderr.bytes().map_err(capture_error)?;
        let Some(status) = status else {
            let detail = output_tail(&stderr).or_else(|| output_tail(&stdout));
            let mut message = format!("{label} timed out.");
            if let Some(detail) = detail {
                message.push('\n');
                message.push_str(&detail);
            }
            return Err(CliError::CommandFailed(message));
        };
        parse_json_output(Output {
            status,
            stdout,
            stderr,
        })
    }

    pub(crate) fn bounded_json<T: DeserializeOwned>(
        &self,
        args: &[&str],
        spawn: &SpawnCommand<'_>,
        timeout: Duration,
    ) -> Result<T, CliError> {
        let mut command = self.command(args)?;
        let mut output = CliCapture::new().map_err(|error| {
            CliError::Spawn(format!("Could not prepare Chrome setup output: {error}"))
        })?;
        let stdout = output
            .writer()
            .map_err(|error| CliError::Spawn(format!("Could not capture Chrome setup: {error}")))?;
        command
            .env("OPENCLAW_NO_RESPAWN", "1")
            .stdout(stdout)
            .stderr(Stdio::null());
        let child = spawn(&mut command).map_err(CliError::Spawn)?;
        let status = wait_before(child, Instant::now() + timeout, || {
            if output
                .file
                .metadata()
                .map(|metadata| metadata.len() > 1024 * 1024)
                .unwrap_or(true)
            {
                Err(CliError::InvalidJson(
                    "Chrome setup output exceeded its limit.".into(),
                ))
            } else {
                Ok(())
            }
        })?
        .ok_or_else(|| {
            CliError::CommandFailed(
                "Chrome setup timed out; retry with openclaw browser extension install.".into(),
            )
        })?;
        if !status.success() {
            return Err(CliError::CommandFailed(
                "Chrome setup process failed.".into(),
            ));
        }
        let mut bytes = Vec::new();
        output
            .file
            .rewind()
            .and_then(|_| {
                (&mut output.file)
                    .take((1024 * 1024) + 1)
                    .read_to_end(&mut bytes)
            })
            .map_err(|error| CliError::Spawn(format!("Could not read Chrome setup: {error}")))?;
        if bytes.len() > 1024 * 1024 {
            return Err(CliError::InvalidJson(
                "Chrome setup output exceeded its limit.".into(),
            ));
        }
        serde_json::from_slice(&bytes)
            .map_err(|_| CliError::InvalidJson("Chrome setup returned no valid result.".into()))
    }

    pub(crate) fn managed_wrapper(&self) -> Option<PathBuf> {
        let managed = managed_launcher(&self.openclaw_home);
        (self.allow_runtime_management && self.executable == managed).then_some(managed)
    }

    fn command_path(&self) -> Result<OsString, CliError> {
        let mut paths = vec![
            self.openclaw_home.join("bin"),
            self.openclaw_home.join("tools/node/bin"),
        ];
        if let Some(current) = env::var_os("PATH") {
            paths.extend(env::split_paths(&current));
        }
        env::join_paths(paths)
            .map_err(|error| CliError::Environment(format!("Could not construct PATH: {error}")))
    }
}

/// Keep discovery, installation, and runtime binding on the same launcher path.
pub(crate) fn managed_launcher(prefix: &Path) -> PathBuf {
    prefix.join(if cfg!(target_os = "windows") {
        "bin/openclaw.cmd"
    } else {
        "bin/openclaw"
    })
}

struct CliCapture {
    file: File,
    path: PathBuf,
}

impl CliCapture {
    fn new() -> io::Result<Self> {
        let path = env::temp_dir().join(format!("openclaw-cli-{}.log", uuid::Uuid::new_v4()));
        let mut options = OpenOptions::new();
        options.read(true).write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let file = options.open(&path)?;
        Ok(Self { file, path })
    }

    fn writer(&self) -> io::Result<Stdio> {
        OpenOptions::new()
            .write(true)
            .open(&self.path)
            .map(Stdio::from)
    }

    fn bytes(&mut self) -> io::Result<Vec<u8>> {
        let len = self.file.metadata()?.len();
        let mut bytes = Vec::new();
        (&mut self.file).take(len).read_to_end(&mut bytes)?;
        Ok(bytes)
    }
}

impl Drop for CliCapture {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

fn wait_before(
    mut child: Child,
    deadline: Instant,
    check_output: impl Fn() -> Result<(), CliError>,
) -> Result<Option<ExitStatus>, CliError> {
    let result = loop {
        if let Err(error) = check_output() {
            break Err(error);
        }
        match child.try_wait() {
            Ok(Some(status)) => return Ok(Some(status)),
            Ok(None) => {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    break Ok(None);
                }
                thread::sleep(Duration::from_millis(50).min(remaining));
            }
            Err(error) => break Err(CliError::Spawn(format!("Could not wait for CLI: {error}"))),
        }
    };
    let _ = child.kill();
    child
        .wait()
        .map_err(|error| CliError::Spawn(format!("Could not reap CLI: {error}")))?;
    result
}

fn parse_json_output<T: DeserializeOwned>(output: Output) -> Result<T, CliError> {
    // Failed commands own their stderr; parsing first would mislabel real
    // failures as missing CLI dashboard support.
    if !output.status.success() {
        let message = output_tail(&output.stderr)
            .or_else(|| output_tail(&output.stdout))
            .unwrap_or_else(|| format!("OpenClaw CLI exited with {}", output.status));
        return Err(CliError::CommandFailed(message));
    }
    serde_json::from_slice(&output.stdout).map_err(|error| {
        CliError::InvalidJson(format!("OpenClaw CLI returned invalid JSON: {error}"))
    })
}

pub(crate) fn output_tail(output: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(output);
    let mut lines: Vec<&str> = text
        .lines()
        .filter(|line| !line.trim().is_empty())
        .collect();
    // Repeated progress lines carry no additional failure context.
    lines.dedup();
    let start = lines.len().saturating_sub(12);
    let tail = &lines[start..];
    (!tail.is_empty()).then(|| tail.join("\n"))
}

pub fn openclaw_home() -> Result<PathBuf, CliError> {
    if crate::test_profile::enabled() {
        return crate::test_profile::state_root().map_err(CliError::Environment);
    }
    #[cfg(target_os = "windows")]
    let home = env::var_os("HOME")
        .filter(|value| !value.is_empty())
        .or_else(|| env::var_os("USERPROFILE").filter(|value| !value.is_empty()));
    #[cfg(not(target_os = "windows"))]
    let home = env::var_os("HOME").filter(|value| !value.is_empty());
    let home = home.ok_or_else(|| CliError::Environment("HOME is not set".to_string()))?;
    Ok(PathBuf::from(home).join(".openclaw"))
}

#[cfg(test)]
mod tests {
    use super::{output_tail, OpenClawCli};
    use std::path::PathBuf;

    #[test]
    fn output_tail_keeps_the_last_twelve_nonempty_lines() {
        let output = (1..=15)
            .map(|line| format!("message {line}"))
            .collect::<Vec<_>>()
            .join("\n\n");
        let expected = (4..=15)
            .map(|line| format!("message {line}"))
            .collect::<Vec<_>>()
            .join("\n");

        assert_eq!(output_tail(output.as_bytes()), Some(expected));
        assert_eq!(output_tail(b"\n  \n"), None);
        assert_eq!(
            output_tail(b"waiting\n\nwaiting\nfailed\nwaiting"),
            Some("waiting\nfailed\nwaiting".into())
        );
    }

    #[cfg(unix)]
    #[test]
    fn chrome_setup_preserves_canonical_pending_and_blocked_results() {
        use crate::chrome_setup::{run, Action};
        use serde_json::json;
        use std::fs;
        use std::os::unix::fs::symlink;
        use std::process::Command;

        struct Fixture(PathBuf);
        impl Drop for Fixture {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        let fixture = Fixture(
            std::env::temp_dir().join(format!("openclaw-chrome-setup-{}", uuid::Uuid::new_v4())),
        );
        fs::create_dir_all(&fixture.0).unwrap();
        let executable = fixture.0.join("openclaw");
        // A concurrent test's fork can inherit a script writer and make execve fail with ETXTBSY.
        symlink(
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/chrome-setup-cli.sh"),
            &executable,
        )
        .unwrap();
        let cli = OpenClawCli::new(executable, fixture.0.clone());
        let spawn = |command: &mut Command| command.spawn().map_err(|error| error.to_string());
        assert!(cli.matches_version("2026.9.4"));
        assert!(!cli.matches_version("2026.9.3"));
        let denied = run(&cli, Action::Install, &|_| {
            Err("fixture-revoked-authority".into())
        })
        .unwrap_err();
        assert!(!denied.contains("fixture-revoked-authority"));
        assert!(!fixture.0.join("calls").exists());
        for (action, name, phase) in [
            (Action::Inspect, "inspect", "inspection_required"),
            (Action::Install, "install", "needs_browser_action"),
            (Action::Verify, "verify", "blocked"),
        ] {
            let expected = json!({
                "action": name,
                "target": {"kind": "local-host", "platform": "fixture", "hostname": "fixture",
                    "profile": "work", "relayPort": 18792},
                "phase": phase, "reason": "fixture",
                "installation": {"nativeHostRegistered": false, "installRequested": false,
                    "installedProfiles": 0, "discoveredProfiles": 0, "awaitingApproval": false,
                    "automaticBootstrapSupported": false},
                "connection": {"state": "not_checked"}, "nextAction": "install"
            });
            fs::write(fixture.0.join("result.json"), expected.to_string()).unwrap();
            assert_eq!(run(&cli, action, &spawn).unwrap(), expected);
        }
        assert_eq!(
            fs::read_to_string(fixture.0.join("calls")).unwrap(),
            ["inspect", "install", "verify"]
                .map(|action| format!(
                    "browser extension setup --action {action} --json --wait-ms 1000\n"
                ))
                .concat()
        );
        fs::write(fixture.0.join("fail"), "").unwrap();
        let error = run(&cli, Action::Install, &spawn).unwrap_err();
        assert!(error.contains("Chrome setup failed"));
        assert!(!error.contains("fixture-private-diagnostic"));
        fs::remove_file(fixture.0.join("fail")).unwrap();
        fs::write(fixture.0.join("result.json"), "x".repeat(1024 * 1024 + 1)).unwrap();
        assert!(run(&cli, Action::Inspect, &spawn)
            .unwrap_err()
            .contains("invalid Chrome setup result"));
        fs::write(fixture.0.join("result.json"), "invalid JSON").unwrap();
        assert!(run(&cli, Action::Inspect, &spawn)
            .unwrap_err()
            .contains("invalid Chrome setup result"));
    }

    #[test]
    fn missing_executable_invalidates_the_cached_cli() {
        let cli = OpenClawCli::new(
            PathBuf::from("openclaw-test-executable-that-does-not-exist"),
            PathBuf::new(),
        );

        assert!(cli.is_available());
        assert!(cli.output(["--version"]).is_err());
        assert!(!cli.is_available());
    }
    /// Runs the calling test again in a child test process with the given APPDIR
    /// and LD_LIBRARY_PATH; returns true in the child, which runs the body.
    #[cfg(not(target_os = "windows"))]
    fn in_child_process_with(appdir: Option<&str>, library_path: &str) -> bool {
        const CHILD: &str = "OPENCLAW_HOST_LIBRARIES_CHILD";
        if std::env::var_os(CHILD).is_some() {
            return true;
        }
        let mut command = std::process::Command::new(std::env::current_exe().unwrap());
        command
            .args(["--exact", std::thread::current().name().unwrap()])
            .env(CHILD, "1")
            .env("LD_LIBRARY_PATH", library_path);
        match appdir {
            Some(appdir) => command.env("APPDIR", appdir),
            None => command.env_remove("APPDIR"),
        };
        let output = command.output().unwrap();
        assert!(
            output.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(String::from_utf8_lossy(&output.stdout).contains("test result: ok. 1 passed"));
        false
    }

    #[cfg(not(target_os = "windows"))]
    fn library_path_seen_by_cli_program() -> String {
        let cli = OpenClawCli::new(PathBuf::from("/bin/sh"), PathBuf::new());
        let output = cli
            .output(["-c", "printf '%s' \"${LD_LIBRARY_PATH-unset}\""])
            .unwrap();
        assert!(output.status.success(), "probe failed: {output:?}");
        String::from_utf8_lossy(&output.stdout).into_owned()
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn cli_programs_do_not_inherit_the_appimage_libraries() {
        let bundle = "/tmp/.mount_oc/usr/lib/:/tmp/.mount_oc/usr/lib/x86_64-linux-gnu/:";
        if in_child_process_with(Some("/tmp/.mount_oc"), bundle) {
            assert_eq!(library_path_seen_by_cli_program(), "unset");
        }
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn outside_an_appimage_cli_programs_keep_their_library_path() {
        if in_child_process_with(None, "/opt/cuda/lib64") {
            assert_eq!(library_path_seen_by_cli_program(), "/opt/cuda/lib64");
        }
    }
}

#[cfg(all(test, target_os = "windows"))]
#[path = "cli_windows_tests.rs"]
mod windows_tests;
