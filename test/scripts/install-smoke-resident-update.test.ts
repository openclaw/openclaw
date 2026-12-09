import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const runner = readFileSync("scripts/docker/install-sh-smoke/run.sh", "utf8");
const functions = runner.slice(
  runner.indexOf("run_update_smoke() {"),
  runner.indexOf("\nrun_npm_global_smoke() {"),
);
const posixIt = process.platform === "win32" ? it.skip : it;

function runResidentSmoke(fault = "") {
  const root = tempDirs.make("installer-resident-update-");
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  writeFileSync(
    path.join(bin, "openclaw"),
    `#!/usr/bin/env bash
set -eu
case "$1 $2" in
  "update --channel")
    if [[ ! -f "$HOME/selected" ]]; then
      [[ "$*" == *--no-restart* ]]
      cat <<'JSON'
{"runId":"first-hop","phase":"activating","status":"running","before":{"version":"2026.12.2"},"target":{"kind":"package","version":"2026.12.6-beta.1"},"after":{"version":"2026.12.6-beta.1","buildId":"candidate-build"},"steps":[{"step":"prepare:pack","status":"completed"},{"step":"prepare:install","status":"completed"},{"step":"candidate-release-check","status":"completed"}]}
JSON
    else
      [[ ! -e "$HOME/gateway-running" ]]
      if [[ "$FAULT" == "changed-build" ]]; then printf 'different-build' >"$HOME/selected"; fi
      cat <<'JSON'
{"runId":"no-op","phase":"finished","status":"skipped","reason":"already-current","before":{"version":"2026.12.6-beta.1"},"target":{"version":"2026.12.6-beta.1"},"steps":[{"step":"prepare:pack","status":"completed"}]}
JSON
    fi
    ;;
  "gateway run")
    trap 'rm -f "$HOME/gateway-running"; exit 0' TERM
    touch "$HOME/gateway-running"
    printf 'candidate-build' >"$HOME/selected"
    while :; do sleep 0.05; done
    ;;
  "update status")
    if [[ ! -f "$HOME/first-status" ]]; then
      touch "$HOME/first-status"
      exit 0
    fi
    if [[ ! -f "$HOME/selected" ]]; then
      printf '{"activeRun":{"runId":"first-hop","status":"running"}}\n'
    else
      run_id=first-hop
      [[ "$FAULT" != "wrong-run" ]] || run_id=wrong-run
      status=succeeded
      [[ "$FAULT" != "rollback" ]] || status=rolled-back
      serving_build=candidate-build
      [[ "$FAULT" != "wrong-serving-build" ]] || serving_build=wrong-build
      printf '{"lastRun":{"runId":"%s","phase":"finished","status":"%s"},"releaseStatus":{"selectedRelease":{"version":"2026.12.6-beta.1","build":"%s"},"gateway":{"kind":"responding","version":"2026.12.6-beta.1","buildId":"%s"}}}\n' "$run_id" "$status" "$(cat "$HOME/selected")" "$serving_build"
    fi
    ;;
  *) exit 90 ;;
esac
`,
    { mode: 0o755 },
  );
  const shell = `set -euo pipefail
${functions}
quiet_npm() { printf '%s\n' "$HOME/global"; }
run_with_heartbeat() { shift; "$@"; }
resolve_update_baseline_version() { :; }
npm_install_global() { :; }
print_install_audit() { :; }
verify_candidate_ai_runtime() { :; }
verify_installed_cli() {
  if [[ "$2" == "$UPDATE_EXPECT_VERSION" ]]; then [[ -f "$HOME/selected" ]]; fi
}
assert_update_smoke_offline() { [[ ! -e "$HOME/gateway-running" ]]; }
run_update_smoke
`;
  return spawnSync("bash", ["--noprofile", "--norc", "-c", shell], {
    encoding: "utf8",
    timeout: 15_000,
    env: {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      HOME: root,
      PACKAGE_NAME: "openclaw",
      FAULT: fault,
      INSTALL_COMMAND_TIMEOUT: "8",
      UPDATE_BASELINE_VERSION: "2026.12.2",
      UPDATE_BASELINE_TAG_URL: "http://example.invalid/baseline.tgz",
      UPDATE_EXPECT_VERSION: "2026.12.6-beta.1",
      UPDATE_TAG_URL: "http://example.invalid/candidate.tgz",
    },
  });
}

posixIt("activates the staged installer update before checking the offline no-op", () => {
  const result = runResidentSmoke();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain(
    "Verify candidate already-current no-op without a Gateway service",
  );
});

posixIt.each([
  ["wrong-run", "different update run"],
  ["rollback", "rolled-back"],
  ["changed-build", "changed or omitted installed build identity"],
  ["wrong-serving-build", "different serving build"],
])("rejects %s during the resident installer smoke", (fault, diagnostic) => {
  const result = runResidentSmoke(fault);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(diagnostic);
});
