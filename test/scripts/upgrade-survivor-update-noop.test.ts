import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const testBashExecPath = process.platform === "darwin" ? "/bin/bash" : "bash";
const source = readFileSync("scripts/e2e/lib/upgrade-survivor/run.sh", "utf8");
const functionStart = source.indexOf("assert_legacy_operator_update_noop() {");
const functionEnd = source.indexOf("\nassert_legacy_operator_doctor_clean()", functionStart);
const header = "  node --input-type=module - \"$ARTIFACT_ROOT/update-noop.json\" <<'NODE'\n";
const start = source.indexOf(header, functionStart);
const end = source.indexOf("\nNODE\n", start);
if (functionStart < 0 || start < functionStart || end < start || end >= functionEnd) {
  throw new Error("Expected the installed updater no-op assertion entry point");
}
const assertion = source.slice(start + header.length, end);
const doctorFunctionStart = functionEnd + 1;
const doctorFunctionEnd = source.indexOf(
  "\nprobe_legacy_operator_migration()",
  doctorFunctionStart,
);
if (doctorFunctionStart <= 0 || doctorFunctionEnd < doctorFunctionStart) {
  throw new Error("Expected the final legacy-operator Doctor assertion entry point");
}
const doctorAssertion = source.slice(doctorFunctionStart, doctorFunctionEnd);
const advisory = {
  name: "managed-service-reconciliation",
  command: "openclaw gateway install --force",
  cwd: "/fixture/openclaw",
  durationMs: 0,
  exitCode: 0,
  advisory: {
    kind: "recoverable-maintenance",
    message:
      "service management skipped: non-default state dir or config path. " +
      "Rerun with HOME set to the OS account home, without OPENCLAW_HOME, and with " +
      "OPENCLAW_STATE_DIR and OPENCLAW_CONFIG_PATH either unset or pointing at the " +
      "canonical paths for that account home and profile to manage the gateway service during update.",
  },
};
const cleanup = {
  name: "recovery-artifact-cleanup",
  command: "openclaw update cleanup",
  cwd: "",
  durationMs: 12,
  exitCode: 0,
  diagnostics: [
    "Update backup cleanup removed 1 item (400 logical bytes, 0 MiB).",
    "Removed /fixture/state/state/openclaw.sqlite.pre-startup-migration-1.bak (400 logical bytes, 0 MiB).",
  ],
};
const legacyCleanup = {
  ...cleanup,
  diagnostics: [
    "Recovery cleanup removed 2 files (400 logical bytes); protected recovery artifacts were retained.",
  ],
};
const noop = {
  status: "skipped",
  reason: "already-current",
  root: "/fixture/openclaw",
  steps: [],
};
const requested = { step: "requested", status: "completed", startedAtMs: 1, endedAtMs: 2 };
const staging = { step: "staging", status: "skipped", startedAtMs: 2, endedAtMs: 4 };
const plugins = { step: "plugins", status: "completed", startedAtMs: 3, endedAtMs: 4 };
const ledgerNoop = {
  ...noop,
  phase: "finished",
  origin: {},
  repair: [],
  steps: [requested, staging, plugins],
};
const legacyAuthWarning = {
  checkId: "core/doctor/browser",
  severity: "warning",
  message:
    "Legacy Browser Relay Authentication is enabled (browser.extensionRelay.allowLegacyAuth=true).",
};
const cleanDoctorReport = {
  schemaVersion: 1,
  ok: true,
  checksRun: 39,
  checksSkipped: 30,
  findings: [],
};
const legacyAuthDoctorReport = {
  ...cleanDoctorReport,
  ok: false,
  findings: [legacyAuthWarning],
};

function check(report: Record<string, unknown>) {
  const file = path.join(tempDirs.make("survivor-update-noop-"), "update.json");
  writeFileSync(file, "Plugin fixture notice\n" + JSON.stringify(report));
  return spawnSync(process.execPath, ["--input-type=module", "-", file], {
    input: assertion,
    encoding: "utf8",
    timeout: 10_000,
  });
}

function checkDoctor(
  report: Record<string, unknown>,
  doctorStatus: number,
  servedVersion = "2026.10.6",
) {
  const root = tempDirs.make("survivor-doctor-final-");
  const statusPath = path.join(root, "status.json");
  writeFileSync(statusPath, JSON.stringify({ gateway: { version: servedVersion } }));
  return spawnSync(
    testBashExecPath,
    [
      "-c",
      `set -Eeuo pipefail
ARTIFACT_ROOT="$1"
STATUS_JSON="$2"
candidate_version="$3"
baseline_version="$4"
COMMAND_TIMEOUT=1
openclaw_e2e_maybe_timeout() {
  printf '%s\\n' "$DOCTOR_REPORT" >"$ARTIFACT_ROOT/doctor-lint.json"
  : >"$ARTIFACT_ROOT/doctor-lint.err"
  return "$DOCTOR_STATUS"
}
${doctorAssertion}
assert_legacy_operator_doctor_clean
`,
      "legacy-operator-doctor-test",
      root,
      statusPath,
      "2026.10.6",
      "2026.10.5",
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        DOCTOR_REPORT: JSON.stringify(report),
        DOCTOR_STATUS: String(doctorStatus),
      },
      timeout: 10_000,
    },
  );
}

describe("legacy-operator already-current update", () => {
  const rejectLedger = (name: string, ...steps: Array<Record<string, unknown>>) => ({
    name,
    report: { ...ledgerNoop, steps },
  });
  const acceptSteps = (name: string, ...steps: Array<Record<string, unknown>>) => ({
    name,
    report: { ...noop, steps },
    accepted: true,
  });
  const rejectSteps = (name: string, ...steps: Array<Record<string, unknown>>) => ({
    name,
    report: { ...noop, steps },
  });
  const guidance = (changes: Partial<typeof advisory.advisory>) => ({
    ...advisory,
    advisory: { ...advisory.advisory, ...changes },
  });

  it.each<{ name: string; report: Record<string, unknown>; accepted?: boolean }>([
    { name: "accepts the release updater lifecycle record", report: ledgerNoop, accepted: true },
    rejectLedger(
      "rejects completed package staging",
      requested,
      { ...staging, status: "completed" },
      plugins,
    ),
    rejectLedger("rejects failed plugin maintenance", requested, staging, {
      ...plugins,
      status: "failed",
    }),
    rejectLedger("rejects missing plugin maintenance", requested, staging),
    rejectLedger("rejects an unexpected release step", requested, staging, plugins, {
      step: "publishing",
      status: "completed",
    }),
    { name: "rejects an unfinished release", report: { ...ledgerNoop, phase: "staging" } },
    {
      name: "rejects a release that ran a repair",
      report: { ...ledgerNoop, repair: [{ attempt: 1, status: "succeeded", startedAtMs: 1 }] },
    },
    {
      name: "rejects a release repair request",
      report: { ...ledgerNoop, origin: { nextAction: "openclaw update repair" } },
    },
    { name: "accepts no steps", report: noop, accepted: true },
    acceptSteps("accepts verified recovery cleanup", cleanup),
    acceptSteps("accepts the earlier one-sentence cleanup summary", legacyCleanup),
    acceptSteps("accepts cleanup after service guidance", advisory, cleanup),
    rejectSteps("rejects duplicate cleanup", cleanup, cleanup),
    rejectSteps("rejects failed cleanup", { ...cleanup, exitCode: 1 }),
    rejectSteps("rejects unexplained cleanup", { ...cleanup, diagnostics: [] }),
    rejectSteps("rejects unrelated cleanup commands", {
      ...cleanup,
      command: "openclaw gateway restart",
    }),
    acceptSteps("accepts the non-default service advisory", advisory),
    acceptSteps("accepts reworded service guidance", guidance({ message: "Rerun elsewhere." })),
    rejectSteps("rejects a package mutation", {
      name: "global install swap",
      exitCode: 0,
      durationMs: 0,
    }),
    rejectSteps("rejects unrelated maintenance", {
      ...advisory,
      name: "managed-service",
      command: "openclaw gateway status --deep",
    }),
    rejectSteps(
      "rejects a different advisory kind",
      guidance({ kind: "candidate-runtime-unavailable" }),
    ),
    rejectSteps("rejects an unexplained advisory", guidance({ message: " " })),
    rejectSteps("rejects an executed service operation", { ...advisory, advisory: undefined }),
    rejectSteps("rejects elapsed service work", { ...advisory, durationMs: 1 }),
    rejectSteps("rejects a failed service receipt", { ...advisory, exitCode: 1 }),
    {
      name: "rejects a repair request",
      report: { ...noop, steps: [advisory], nextAction: "openclaw update repair" },
    },
    { name: "rejects an executed update", report: { ...noop, status: "ok" } },
    { name: "rejects a different skip reason", report: { ...noop, reason: "no-update-root" } },
    { name: "rejects missing steps", report: { ...noop, steps: undefined } },
    rejectSteps("rejects repeated maintenance", advisory, advisory),
  ])("$name", ({ report, accepted }) => {
    const result = check(report);
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(result.status, result.stderr).toBe(accepted ? 0 : 1);
  });
});

describe("legacy-operator final Doctor report", () => {
  const rejectReport = (name: string, status: number, report: Record<string, unknown>) => ({
    name,
    status,
    report,
  });
  const rejectFindings = (name: string, ...findings: Array<typeof legacyAuthWarning>) =>
    rejectReport(name, 1, { ...legacyAuthDoctorReport, findings });

  it.each<{ name: string; report: Record<string, unknown>; accepted?: boolean; status: number }>([
    { name: "accepts a clean report", status: 0, report: cleanDoctorReport, accepted: true },
    {
      name: "accepts the sole legacy-auth advisory",
      status: 1,
      report: legacyAuthDoctorReport,
      accepted: true,
    },
    rejectFindings("rejects an additional warning", legacyAuthWarning, {
      checkId: "core/doctor/other",
      severity: "warning",
      message: "Other warning.",
    }),
    rejectFindings("rejects a different warning", {
      ...legacyAuthWarning,
      message: "Different warning.",
    }),
    rejectFindings("rejects an error", { ...legacyAuthWarning, severity: "error" }),
    rejectReport("rejects a command error", 2, legacyAuthDoctorReport),
    rejectReport("rejects an advisory with a clean exit", 0, legacyAuthDoctorReport),
    rejectReport("rejects a clean payload with a failing exit", 1, cleanDoctorReport),
    rejectReport("rejects an unhealthy empty report", 0, { ...cleanDoctorReport, ok: false }),
    rejectReport("rejects a report that ran no checks", 0, { ...cleanDoctorReport, checksRun: 0 }),
  ])("$name", ({ report, status, accepted }) => {
    const result = checkDoctor(report, status);
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(result.status, result.stdout + result.stderr).toBe(accepted ? 0 : 1);
  });

  it("still rejects a Gateway serving a different candidate", () => {
    const result = checkDoctor(cleanDoctorReport, 0, "2026.10.5");
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stderr).toContain("Gateway is not serving the candidate version");
  });
});
