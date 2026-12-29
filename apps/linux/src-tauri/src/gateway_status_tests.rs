#[cfg(not(any(target_os = "linux", target_os = "macos")))]
use super::ensure_ready;
use crate::cli::OpenClawCli;
use serde_json::{json, Value};
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::process::Command;

const CHILD: &str = "OPENCLAW_STATUS_CONTRACT_CHILD";
const TEST: &str = "gateway::status_tests::cli_service_status_lifecycle_contract";
const BROWSER_URL: &str = "http://127.0.0.1:18789/#bootstrapToken=fixture-status-grant";
const INSPECTION_ERROR: &str = "systemctl is-enabled timed out";
const RPC_ERROR: &str = "Gateway authentication failed: fixture token rejected";
const CLI: &str = r#"#!/bin/sh
root=$(dirname "$0")
printf '%s\n' "$*" >> "$root/calls"
case "$*" in
  --version) printf '0.0.0-test\n' ;;
  'gateway status --json')
    if test -f "$root/recovering"; then
      cat "$root/status.json"
      mv "$root/recovering" "$root/started"
    elif test -f "$root/started"; then
      cat "$root/healthy.json"
    elif test -f "$root/installed"; then
      cat "$root/stopped.json"
    else
      cat "$root/status.json"
    fi ;;
  'gateway status --json --timeout '*)
    if test -f "$root/stall"; then
      printf '%s\n' "$$" > "$root/probe.pid"
      printf 'fixture service inspection pending\n' >&2
      sleep 4
    fi
    if test -f "$root/fail"; then
      printf 'fixture stdout\n'
      printf 'fixture service inspection failed\n' >&2
      exit 1
    fi
    cat "$root/healthy.json" ;;
  'gateway install --json')
    touch "$root/installed"
    printf '{"ok":true}\n' ;;
  'gateway start --json')
    touch "$root/started"
    printf '{"ok":true}\n' ;;
  'dashboard --json --no-open') cat "$root/dashboard.json" ;;
  *) printf 'Unexpected fixture CLI invocation\n' >&2; exit 1 ;;
esac
"#;

struct TestDirectory(PathBuf);

impl TestDirectory {
    fn with_cli() -> Self {
        let root =
            std::env::temp_dir().join(format!("openclaw-status-contract-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
        let directory = Self(root);
        let executable = directory.0.join("openclaw");
        fs::write(&executable, CLI).unwrap();
        fs::set_permissions(&executable, fs::Permissions::from_mode(0o700)).unwrap();
        directory
    }

    fn child(&self, test: &str) -> Command {
        let mut child = Command::new(std::env::current_exe().unwrap());
        child
            .args(["--exact", test, "--nocapture"])
            .env_clear()
            .env(CHILD, &self.0)
            .env("HOME", &self.0)
            .env("PATH", "/usr/bin:/bin")
            .env("OPENCLAW_DESKTOP_CLI", self.0.join("openclaw"));
        child
    }
}

impl Drop for TestDirectory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

enum Expected {
    Ready {
        install: bool,
        start: bool,
        recover: bool,
        initial_phase: &'static str,
    },
    Unknown {
        inspection: bool,
        auth: bool,
    },
    Invalid,
}

fn status(loaded: Value, running: bool, reachable: bool) -> Value {
    json!({
        "service": {
            "loaded": loaded,
            "command": null,
            "runtime": {"status": if running { "running" } else { "stopped" }},
        },
        "rpc": {"ok": reachable}
    })
}

#[test]
fn cli_service_status_lifecycle_contract() {
    // A fresh process owns CLI discovery and HOME; parallel Rust tests never
    // observe a temporary override or share this test's service-call recorder.
    if let Some(root) = std::env::var_os(CHILD) {
        let cli = OpenClawCli::discover().expect("discover isolated fixture CLI");
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        let result = match super::status(&cli) {
            Ok(snapshot) => json!({
                "ok": true,
                "reachable": snapshot.reachable,
                "phase": snapshot.phase,
            }),
            Err(error) => json!({"ok": false, "error": error}),
        };
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        let result = match ensure_ready(&cli) {
            Ok(ready) => json!({
                "ok": true,
                "reachable": ready.snapshot.reachable,
                "phase": ready.snapshot.phase,
                "dashboardUrl": ready.dashboard_url,
            }),
            Err(error) => json!({"ok": false, "error": error}),
        };
        fs::write(
            PathBuf::from(root).join("result.json"),
            serde_json::to_vec(&result).unwrap(),
        )
        .expect("record Gateway connection result");
        return;
    }

    let mut unknown = status(Value::Null, false, false);
    unknown["service"]["loadState"] = json!({"status": "unknown", "detail": INSPECTION_ERROR});
    unknown["service"]["runtime"]["status"] = json!("unknown");
    unknown["rpc"]["error"] = json!(RPC_ERROR);
    let mut unknown_healthy = unknown.clone();
    unknown_healthy["rpc"] = json!({"ok": true});
    let mut unknown_with_command = unknown.clone();
    unknown_with_command["service"]["command"] =
        json!({"programArguments": ["openclaw", "gateway"]});
    let mut unknown_runtime = unknown.clone();
    unknown_runtime["service"]["loaded"] = json!(true);
    unknown_runtime["service"]["loadState"] = json!({"status": "loaded"});
    let mut missing_runtime_status = unknown_runtime.clone();
    missing_runtime_status["service"]["runtime"] = json!({});
    let mut missing_loaded = status(Value::Null, false, false);
    missing_loaded["service"]
        .as_object_mut()
        .unwrap()
        .remove("loaded");

    let cases = [
        (
            "unknown-healthy",
            unknown_healthy.to_string(),
            Expected::Ready {
                install: false,
                start: false,
                recover: false,
                initial_phase: "connected",
            },
        ),
        (
            "loaded-runtime-unknown",
            unknown_runtime.to_string(),
            Expected::Ready {
                install: false,
                start: false,
                recover: true,
                initial_phase: "reconnecting",
            },
        ),
        (
            "loaded-runtime-status-omitted",
            missing_runtime_status.to_string(),
            Expected::Ready {
                install: false,
                start: false,
                recover: true,
                initial_phase: "reconnecting",
            },
        ),
        (
            "unknown-unreachable-no-command",
            unknown.to_string(),
            Expected::Unknown {
                inspection: true,
                auth: true,
            },
        ),
        (
            "unknown-unreachable-with-command",
            unknown_with_command.to_string(),
            Expected::Unknown {
                inspection: true,
                auth: true,
            },
        ),
        (
            "known-absent",
            status(json!(false), false, false).to_string(),
            Expected::Ready {
                install: true,
                start: true,
                recover: false,
                initial_phase: "notInstalled",
            },
        ),
        (
            "loaded-stopped",
            status(json!(true), false, false).to_string(),
            Expected::Ready {
                install: false,
                start: true,
                recover: false,
                initial_phase: "stopped",
            },
        ),
        (
            "healthy-unmanaged",
            status(json!(false), true, true).to_string(),
            Expected::Ready {
                install: false,
                start: false,
                recover: false,
                initial_phase: "connected",
            },
        ),
        (
            "healthy-managed",
            status(json!(true), true, true).to_string(),
            Expected::Ready {
                install: false,
                start: false,
                recover: false,
                initial_phase: "connected",
            },
        ),
        (
            "missing-loaded",
            missing_loaded.to_string(),
            Expected::Unknown {
                inspection: false,
                auth: false,
            },
        ),
        (
            "malformed-loaded",
            status(json!("false"), false, false).to_string(),
            Expected::Invalid,
        ),
        (
            "missing-service",
            json!({"rpc": {"ok": false}}).to_string(),
            Expected::Invalid,
        ),
        ("malformed-json", "{invalid".to_string(), Expected::Invalid),
    ];
    let mut failures = Vec::new();
    for (name, initial_status, expected) in cases {
        let directory = TestDirectory::with_cli();
        let root = &directory.0;
        fs::write(root.join("status.json"), initial_status).unwrap();
        if matches!(&expected, Expected::Ready { recover: true, .. }) {
            fs::write(root.join("recovering"), "").unwrap();
        }
        fs::write(
            root.join("healthy.json"),
            status(json!(true), true, true).to_string(),
        )
        .unwrap();
        fs::write(
            root.join("stopped.json"),
            status(json!(true), false, false).to_string(),
        )
        .unwrap();
        fs::write(
            root.join("dashboard.json"),
            json!({
                "ok": true,
                "url": "http://127.0.0.1:18789/#token=fixture-status-token",
                "browserUrl": BROWSER_URL,
                "wsUrl": "ws://127.0.0.1:18789",
            })
            .to_string(),
        )
        .unwrap();
        let output = directory
            .child(TEST)
            .output()
            .expect("run isolated Gateway connection contract");
        assert!(
            output.status.success(),
            "{name}: fixture child failed: {}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        let result: Value =
            serde_json::from_slice(&fs::read(root.join("result.json")).unwrap()).unwrap();
        let calls = fs::read_to_string(root.join("calls")).unwrap();
        let lifecycle: Vec<_> = calls
            .lines()
            .filter(|call| *call != "--version" && *call != "gateway status --json")
            .collect();
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        let mut expected_calls = Vec::new();
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        let expected_calls: Vec<&str> = Vec::new();
        let valid = match expected {
            Expected::Ready {
                install,
                start,
                initial_phase,
                ..
            } => {
                #[cfg(any(target_os = "linux", target_os = "macos"))]
                {
                    // Startup and reconnects observe service state; only explicit
                    // setup and user actions may install or start the service.
                    let _ = (install, start);
                    result["ok"] == true
                        && result["reachable"] == (initial_phase == "connected")
                        && result["phase"] == initial_phase
                }
                #[cfg(not(any(target_os = "linux", target_os = "macos")))]
                {
                    let _ = initial_phase;
                    if install {
                        expected_calls.push("gateway install --json");
                    }
                    if start {
                        expected_calls.push("gateway start --json");
                    }
                    expected_calls.push("dashboard --json --no-open");
                    result["ok"] == true
                        && result["reachable"] == true
                        && result["phase"] == "connected"
                        && result["dashboardUrl"] == BROWSER_URL
                }
            }
            Expected::Unknown { inspection, auth } => {
                let error = result["error"].as_str().unwrap_or("");
                result["ok"] == false
                    && error.contains("openclaw gateway status")
                    && !error.contains("invalid JSON")
                    && (!inspection || error.contains(INSPECTION_ERROR))
                    && (!auth || error.contains(RPC_ERROR))
            }
            Expected::Invalid => result["ok"] == false,
        };
        let passed = valid && lifecycle == expected_calls;
        println!(
            "{} {name}: result={result}; lifecycle={lifecycle:?}",
            if passed { "PASS" } else { "FAIL" }
        );
        if !passed {
            failures.push(name);
        }
    }
    assert!(
        failures.is_empty(),
        "CLI status contract failures: {failures:?}"
    );
}

#[test]
fn configured_start_ready_bounds_the_status_process() {
    const TEST: &str = "gateway::status_tests::configured_start_ready_bounds_the_status_process";
    if let Some(root) = std::env::var_os(CHILD) {
        let root = PathBuf::from(root);
        let cli = OpenClawCli::discover().unwrap();
        let start = || super::act(&cli, super::GatewayAction::Start);
        fs::write(root.join("stall"), "").unwrap();
        let before = std::time::Instant::now();
        let error = start().expect_err("stalled CLI must not report ready");
        assert!(before.elapsed() < std::time::Duration::from_secs(3));
        assert!(error.contains("timed out"), "{error}");
        assert!(
            error.contains("fixture service inspection pending"),
            "{error}"
        );
        let pid = fs::read_to_string(root.join("probe.pid")).unwrap();
        assert!(!Command::new("sh")
            .args(["-c", r#"kill -0 "$1""#, "sh", pid.trim()])
            .output()
            .unwrap()
            .status
            .success());
        fs::remove_file(root.join("stall")).unwrap();

        fs::write(root.join("fail"), "").unwrap();
        assert_eq!(start().unwrap_err(), "fixture service inspection failed");
        fs::remove_file(root.join("fail")).unwrap();
        assert!(start().unwrap().reachable);
        let calls = fs::read_to_string(root.join("calls")).unwrap();
        let probe_budgets: Vec<u64> = calls
            .lines()
            .filter_map(|call| call.strip_prefix("gateway status --json --timeout "))
            .map(|ms| ms.parse().unwrap())
            .collect();
        assert_eq!(probe_budgets.len(), 3);
        assert!(probe_budgets.iter().all(|ms| (1..=500).contains(ms)));
        return;
    }

    let directory = TestDirectory::with_cli();
    fs::write(
        directory.0.join("healthy.json"),
        status(json!(true), true, true).to_string(),
    )
    .unwrap();
    let output = directory
        .child(TEST)
        .env(
            "OPENCLAW_TIMEOUTS",
            r#"{"desktop.gateway.start-ready":500}"#,
        )
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}
