import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const source = (name) => readFileSync(new URL(`../src-tauri/src/${name}.rs`, import.meta.url), "utf8");
const main = source("main");
const gateway = source("gateway");

function method(text, name) {
  const declaration = new RegExp(
    `^( +)(?:pub(?:\\([^)]*\\))? )?(?:async )?fn ${name}\\b[^]*?^\\1}$`,
    "m",
  );
  const match = text.match(declaration);
  assert.ok(match, `missing production method ${name}`);
  return match[0];
}

function withoutOtherPlatformReadiness(text) {
  return text.replace(
    /#\[cfg\(not\(any\(target_os = "linux", target_os = "windows", target_os = "macos"\)\)\)\]\s*let \w+ = gateway::ensure_ready\([^;]+;/g,
    "",
  );
}

// Existing connection and recovery paths stay observational. First-run eligibility
// and automatic setup are covered at their Rust owner and by the native driver.
const serviceMutation =
  /runtime_migration|runtime_action::(?:fresh|activate)|gateway::(?:ensure_ready|act|run_service_command)|\.(?:connect_explicit_local|install_cli|runtime_action|submit_runtime|submit_action)\s*\(|GatewayOperation::(?:Install|Runtime|Action)\b|["']gateway["']\s*,\s*["'](?:install|start|stop|restart)["']/;

test("existing Linux, Windows, and macOS connections and reconnects never invoke Gateway service mutations", () => {
  for (const name of [
    "connect_selected",
    "resolve_cli",
    "finish_local_connection",
    "watch_local",
    "restore_healthy_local_dashboard",
  ]) {
    assert.doesNotMatch(withoutOtherPlatformReadiness(method(main, name)), serviceMutation, name);
  }
  assert.match(method(main, "connect"), /\.connect_selected\(/);
  assert.match(method(main, "connect_selected"), /gateway::status\(&cli\)/);
  assert.match(gateway, /#\[cfg\(not\(any\(target_os = "linux", target_os = "windows", target_os = "macos"\)\)\)\]\s*pub fn ensure_ready\b/);
});

test("explicit Linux, Windows, and macOS first-run setup installs only when no service is installed or reachable", () => {
  const explicit = method(main, "connect_explicit_local");
  assert.match(explicit, /#\[cfg\(any\(target_os = "linux", target_os = "windows", target_os = "macos"\)\)\]\s*if let Ok\(cli\) = self\.resolve_cli\(\)/);
  assert.match(explicit, /let snapshot = gateway::status\(&cli\)\?/);
  const absent = explicit.match(
    /if !snapshot\.installed && !snapshot\.reachable \{[^]*?^ {12}\}/m,
  );
  assert.ok(absent, "explicit setup must establish service absence before installing");
  assert.match(absent[0], /return self\.install_cli\(app, InstallChannel::Stable, selection\)/);
  assert.doesNotMatch(explicit.replace(absent[0], ""), /\.install_cli\(/);
});

test("app updates cannot install, restore, or switch the Gateway service", () => {
  const updater = source("updater").split("#[cfg(test)]")[0];
  assert.doesNotMatch(updater, serviceMutation);
  assert.doesNotMatch(updater, /OpenClawCli|run_service_command|runtime_action|bundled_runtime/);
});

test("bundled-runtime mutations belong only to local setup and confirmed runtime changes", () => {
  const setup = method(main, "install_cli");
  const action = method(main, "runtime_action");
  assert.match(setup, /runtime_action::fresh\(/);
  assert.match(action, /runtime_action::activate\(/);
  assert.doesNotMatch(
    main.replace(setup, "").replace(action, ""),
    /runtime_action::(?:fresh|activate)\(/,
  );
});

test("bundled runtime confirmation supports Linux, Windows, and macOS", () => {
  for (const module of ["bundled_runtime", "runtime_action"]) {
    assert.match(main, new RegExp(`^mod ${module};`, "m"));
  }
  assert.match(
    source("tray"),
    /#\[cfg\(any\(target_os = "linux", target_os = "windows", target_os = "macos"\)\)\]\s*(?:pub(?:\([^)]*\))?\s+)?fn confirm_runtime_action\b/,
  );
});

test("bundled runtime confirmation is reachable from the app window without a tray", () => {
  const gatewayWindows = source("gateway_windows").split("#[cfg(test)]")[0];
  const gatewaysUi = readFileSync(new URL("../ui/gateways.js", import.meta.url), "utf8");
  const gatewaySwitchUi = readFileSync(new URL("../ui/gateway-switch.js", import.meta.url), "utf8");

  // Both app-owned surfaces must route through native confirmation, never mutating services directly.
  assert.match(gatewayWindows, /"adopt-bundled-runtime"/);
  assert.match(gatewayWindows, /confirm_runtime_action\(/);
  assert.doesNotMatch(gatewayWindows, /runtime_action::(?:fresh|activate)|submit_runtime\(/);
  assert.match(gatewaysUi, /adopt-bundled-runtime/);
  assert.match(gatewaySwitchUi, /adopt-bundled-runtime/);
});
