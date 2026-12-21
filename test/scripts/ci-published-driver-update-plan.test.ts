import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { shouldRunPublishedDriverUpdate } from "../../scripts/lib/ci-published-driver-update-plan.mts";
import { mainLanes } from "../../scripts/lib/docker-e2e-scenarios.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { runCiManifestFixture } from "./ci-workflow-manifest.test-support.js";
import {
  evaluateWorkflowExpression,
  readWorkflow,
  readWorkflowOutputs,
  runWorkflowShellScript,
  type WorkflowStep,
  requiredWorkflowStep,
  writeExecutable,
} from "./ci-workflow.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const updateWorkflow = readWorkflow(".github/workflows/ci-published-driver-update.yml");
const updateJob = updateWorkflow.jobs.update;
const updateStep = (name: string) => requiredWorkflowStep(updateJob.steps, name);
const actionStep = (action: string) =>
  updateJob.steps.find((step: WorkflowStep) =>
    action.endsWith("@") ? step.uses?.startsWith(action) : step.uses === action,
  );
const baseContext = {
  eventName: "workflow_dispatch",
  repository: "openclaw/openclaw",
  runAttempt: 1,
} as const;
const candidatePackage = "synthetic candidate package\n";
const cellScript = 'bash "$CELL_SCRIPT" "$CANDIDATE" "$ARTIFACTS"';
function fixture(
  label: string,
  inherited: NodeJS.ProcessEnv = { SystemRoot: process.env.SystemRoot, BASH_ENV: "", ENV: "" },
) {
  const root = tempDirs.make(`openclaw-published-driver-${label}-`);
  const file = (name: string, content?: string) => {
    const target = path.join(root, name);
    if (content !== undefined) {
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    return target;
  };
  mkdirSync(file("bin"));
  return {
    file,
    read: (name: string) => readFileSync(file(name), "utf8"),
    executable: (name: string, lines: string[]) => writeExecutable(file(`bin/${name}`), lines),
    run: (script: string, env: NodeJS.ProcessEnv) =>
      runWorkflowShellScript(script, {
        cwd: root,
        env: {
          ...inherited,
          PATH: `${file("bin")}${path.delimiter}${process.env.PATH ?? ""}`,
          ...env,
        },
      }),
  };
}

it.each([
  { paths: ["src\\infra\\update-runner.ts"], expected: true },
  { paths: ["src/state/openclaw-state-lease.ts"], expected: false },
  { paths: null, expected: true },
  { paths: [""], expected: true },
])("retains dispatch owner selection for $paths: $expected", ({ paths, expected }) => {
  expect(shouldRunPublishedDriverUpdate(paths, "workflow_dispatch")).toBe(expected);
  expect(shouldRunPublishedDriverUpdate(paths, "pull_request")).toBe(false);
});

it.each<
  [NonNullable<Parameters<typeof runCiManifestFixture>[0]["eventName"]>, string, boolean, boolean?]
>([
  ["pull_request", "src/infra/update-managed-service-handoff.ts", false],
  ["pull_request", "scripts/install.sh", true],
  ["pull_request", "scripts/install-policy.sh", true],
  ["pull_request", "scripts/e2e/install-npm-resident-systemd.sh", true],
  ["pull_request", ".github/workflows/ci.yml", true],
  ["pull_request", "src/daemon/systemd.ts", true],
  ["push", "src/agents/context-window-guard.ts", true],
  ["workflow_dispatch", "src/plugins/plugin-native-assignments.ts", true],
  ["schedule", "src/state/openclaw-state-db-open.ts", true],
  ["pull_request", "scripts/update-gateway.sh", false],
  ["workflow_dispatch", "src/infra/update-runner.ts", false, true],
] as const)(
  "connects %s %s to the required job",
  (eventName, file, selected, historical = false) => {
    const result = runCiManifestFixture({
      bundledPlanner: true,
      historicalCompatibility: historical,
      publishedDriverUpdateCapability: !historical,
      eventName,
      changedPaths: [file],
      runNode: file !== "scripts/update-gateway.sh",
      scopeEnv:
        eventName === "schedule"
          ? {
              OPENCLAW_CI_VALIDATION_TIER: "main",
              OPENCLAW_CI_WORKFLOW_REVISION: "a".repeat(40),
            }
          : {},
    });
    expect(result.status, result.output).toBe(0);
    expect(result.outputs.run_published_driver_update).toBe(String(selected));
    if (selected) {
      expect(result.outputs.run_build_artifacts).toBe("true");
    }
  },
);

it("keeps candidate execution read-only with permissions granted by its caller", () => {
  const checkout = actionStep("actions/checkout@");
  const revision = "a".repeat(40);
  expect(
    evaluateWorkflowExpression(checkout.with.ref, {
      ...baseContext,
      sha: revision,
      targetRef: "b".repeat(40),
    }),
  ).toBe(revision);
  expect(updateWorkflow.permissions).toEqual({ contents: "read", actions: "read" });
  expect(
    readWorkflow(".github/workflows/ci.yml").jobs["published-driver-update"].permissions,
  ).toEqual(updateWorkflow.permissions);
  expect(checkout.with["persist-credentials"]).toBe(false);
  const download = actionStep("actions/download-artifact@");
  expect(download.with["artifact-ids"]).toBe("${{ inputs.candidate_artifact_id }}");
  expect(download.with["github-token"]).toBe("${{ github.token }}");
});

it("passes the candidate companion registry through the native installer job", () => {
  const registry = {
    prepublishPluginRegistryArtifactId: "987654",
    prepublishPluginRegistryArtifactRunId: "123456",
    prepublishPluginRegistryManifestSha256: "a".repeat(64),
  };
  const registryJson = JSON.stringify(registry);
  const caller = readWorkflow(".github/workflows/openclaw-cross-os-release-checks-reusable.yml")
    .jobs.linux_shell_installer;
  const forwarded = evaluateWorkflowExpression(caller.with.prepublish_plugin_registry_json, {
    ...baseContext,
    additionalNeeds: { prepare: { outputs: { prepublish_plugin_registry_json: registryJson } } },
  });
  expect(forwarded).toBe(registryJson);
  const context = { ...baseContext, inputs: { prepublish_plugin_registry_json: forwarded } };
  const steps = updateWorkflow.jobs["shell-installer"].steps;
  const download = requiredWorkflowStep(steps, "Download matching prerelease companion registry");
  expect(evaluateWorkflowExpression(download.with["artifact-ids"], context)).toBe("987654");
  expect(evaluateWorkflowExpression(download.with["run-id"], context)).toBe("123456");
  const run = requiredWorkflowStep(steps, "Exercise native shell installer");
  expect(evaluateWorkflowExpression(run.env.REGISTRY_IDENTITY_JSON, context)).toBe(registryJson);
});

it
  .runIf(process.platform === "linux")
  .each([
    "one",
    "supervisor-handoff",
    "disk-exact",
    "disk-prefix",
    "disk-wrong-tail",
    "disk-untruncated",
    "disk-no-stop",
    "disk-foreign-stop",
    "disk-late-stop",
    "disk-wrong-job",
    "disk-failed-stop",
    "disk-sigint",
    "disk-no-verify",
    "disk-duplicate-restore",
    "chunks-only",
    "wrong-trigger",
    "extra-suffix",
    "wrong-predecessor",
    "unknown-predecessor",
    "wrong-record-build",
    "wrong-old-owner",
    "wrong-new-owner",
    "missing-old-endpoint",
    "missing-new-endpoint",
    "foreign-manager",
    "reversed-journal",
    "late-start",
    "missing-timestamp",
    "conflicting-link",
    "changed-final-pid",
    "not-planned",
    "extra-boot",
    "duplicate-restore",
    "other-stop",
    "wrong-install",
    "replacement",
    "unexplained",
    "missing-reason",
    "chunks-unavailable",
    "wrong-disk-build",
    "missing-middle",
    "missing-old",
    "unfinished-middle",
    "forced-middle",
    "overlap",
    "wrong-original-pid",
    "closed-current",
    "missing-invocation",
    "duplicate-invocation",
    "wrong-pid",
    "wrong-rpc-version",
    "one-fallback",
    "oversize-fallback",
    "disk-fallback",
    "disk-wrong-job-fallback",
    "wrong-new-owner-fallback",
    "wrong-unit",
    "wrong-port",
    "wrong-candidate",
    "wrong-version",
    "fallback",
    "extra-start",
    "missing-doctor",
  ])("checks published-running systemd evidence: %s", (scenario) => {
  const disk = scenario.startsWith("disk-");
  const published = disk
    ? `2026.11.33-release-${"p".repeat(12)}-2026-12-13T09-00-31.903Z`
    : "published";
  const candidate = disk ? `2026.11.34-${"c".repeat(12)}-2026-12-19T10-27-59.010Z` : "candidate";
  const f = fixture("published-running");
  const before = "a".repeat(32);
  const middle = "b".repeat(32);
  const after = "c".repeat(32);
  const unit = "openclaw-gateway.service";
  const version = scenario === "wrong-version" ? "2026.11.35" : "2026.11.34";
  const start = (id: string, pid: string) => [
    {
      _COMM: "systemd",
      _UID: scenario === "foreign-manager" ? "1003" : "1002",
      __REALTIME_TIMESTAMP:
        scenario === "missing-timestamp"
          ? undefined
          : pid === "42" && scenario !== "late-start"
            ? "2500"
            : "4500",
      USER_UNIT: unit,
      USER_INVOCATION_ID: id,
      MESSAGE_ID: "39f53479d3a045ac8e11786248231fbf",
    },
    { _UID: "1002", _SYSTEMD_USER_UNIT: unit, _PID: pid, _SYSTEMD_INVOCATION_ID: id },
  ];
  const intermediate =
    scenario === "missing-invocation" ? "" : scenario === "duplicate-invocation" ? after : middle;
  const stop = {
    _COMM: "systemd",
    _UID: "1002",
    USER_UNIT: unit,
    USER_INVOCATION_ID: scenario === "disk-foreign-stop" ? after : middle,
    JOB_ID: "7",
  };
  const journal = [
    ...(scenario.startsWith("one")
      ? []
      : start(intermediate, scenario === "wrong-pid" ? "99" : "42")),
    ...(disk && scenario !== "disk-no-stop"
      ? [
          { ...stop, MESSAGE_ID: "de5b426a63be47a7b6ac3eaac82e2f6f", __REALTIME_TIMESTAMP: "3500" },
          {
            ...stop,
            MESSAGE_ID: "9d1aaa27d60140bd96365438aad20286",
            __REALTIME_TIMESTAMP: scenario === "disk-late-stop" ? "5200" : "4200",
            JOB_ID: scenario.startsWith("disk-wrong-job") ? "8" : stop.JOB_ID,
            JOB_RESULT: scenario === "disk-failed-stop" ? "failed" : "done",
          },
        ]
      : []),
    ...(scenario === "extra-start" ? start("d".repeat(32), "44") : []),
    ...start(after, "43"),
  ];
  if (scenario === "conflicting-link") {
    journal.push({
      _UID: "1002",
      _SYSTEMD_USER_UNIT: unit,
      _PID: "42",
      _SYSTEMD_INVOCATION_ID: after,
    });
  }
  if (scenario === "reversed-journal") {
    journal.reverse();
  }
  f.file(
    "journal",
    scenario === "oversize-fallback"
      ? "{}\n".repeat(4097)
      : journal.map((row) => JSON.stringify(row)).join("\n") + "\n",
  );
  f.file("package/dist/build-info.json", JSON.stringify({ version, buildId: candidate }));
  f.file("native.sh", readFileSync("scripts/e2e/install-cli-stopped-systemd.sh", "utf8"));
  f.executable("id", [
    "#!/bin/bash",
    "if [[ $1 == -un ]]; then echo openclaw-e2e; else echo 1002; fi",
  ]);
  f.executable("curl", ["#!/bin/bash", "exit 0"]);
  f.executable("npm", ["#!/bin/bash", "exit 0"]);
  f.executable("journalctl", [
    "#!/bin/bash",
    'if [[ "$*" == *--show-cursor* ]]; then echo "-- cursor: test"; else cat journal; fi',
  ]);
  f.executable("systemctl", [
    "#!/bin/bash",
    `
    if [[ "$2" == start ]]; then exit 0; fi
    case "$4" in
      --property=LoadState) echo not-found ;;
      --property=InvocationID) if [[ -f installed ]]; then echo ${after}; else echo ${before}; fi ;;
      --property=MainPID) if [[ -f switched ]]; then echo 55; elif [[ -f installed ]]; then echo 43; else echo 41; fi ;;
      --property=FragmentPath) echo "$HOME/.config/systemd/user/${scenario === "wrong-unit" ? "other.service" : unit}" ;;
      --property=ExecStart) echo "$HOME/.local/lib/node_modules/openclaw/dist/index.js gateway --port ${scenario === "wrong-port" ? 1234 : 28789}" ;;
      --property=ActiveState) echo active ;;
      *) exit 1 ;;
    esac`,
  ]);
  f.file(
    "install.sh",
    `touch installed
    if [[ "$OPENCLAW_DIAGNOSTIC_EXPECTED_BUILD" == "${candidate}" ]]; then echo 'archive available'; fi
    cp package/dist/build-info.json "$HOME/.local/lib/node_modules/openclaw/dist/"
    ${disk ? "echo 'Could not check whether the Gateway was running; leaving it unchanged'" : ":"}
    echo 'Doctor: maintenance begin'
    ${disk ? ":" : "echo 'WARNING: The running Gateway restarted itself for the replaced installation during this stop; its service was inspected again and the restarted process is drained and stopped instead.'"}
    echo 'Stopped the managed Gateway for Doctor repair.'
    echo 'Doctor: maintenance finish'
    echo 'Restarted systemd service: openclaw-gateway.service'
    ${scenario.endsWith("duplicate-restore") ? "echo 'Restarted systemd service: openclaw-gateway.service'" : ":"}
    ${scenario === "missing-doctor" || scenario === "disk-no-verify" ? ":" : "echo 'Gateway restarted and verified after Doctor maintenance.'"}
    ${disk ? ":" : "echo 'Warning: Replaced stale Gateway PID 41 through its service manager; verified 2026.11.34 build candidate after Doctor maintenance.'"}
    echo 'Doctor: maintenance release'
    ${scenario.endsWith("fallback") ? "echo 'Gateway daemon detected; restarting'" : ":"}`,
  );
  const reasonPrefix =
    "gateway.installation_replaced: Installation replaced: running 2026.11.33 build published; on-disk ";
  const chunks = `${reasonPrefix}runtime chunks unavailable.`;
  const handoff = `${chunks}; restart (SIGUSR2: ${chunks})`;
  const reasons: Record<string, string | null> = {
    replacement: `${reasonPrefix}2026.11.34 build candidate.`,
    "chunks-only": "runtime chunks unavailable.",
    "wrong-trigger": `${chunks}; restart (SIGUSR2: other)`,
    "extra-suffix": `${handoff}; other`,
    "wrong-record-build": handoff.replaceAll("build published;", "build other;"),
    unexplained: "unrelated-private-shutdown-text",
    "missing-reason": null,
    "chunks-unavailable": chunks,
    "wrong-disk-build": `${reasonPrefix}2026.11.34 build other-private-build.`,
  };
  const context = `gateway.installation_replaced: Installation replaced: running 2026.11.33 build ${published}; on-disk 2026.11.34 build ${candidate}.`;
  if (disk) {
    expect(context).toHaveLength(211);
    reasons[scenario] = `${context}; restart (SIGUSR2: ${context.slice(0, 200)})`;
    reasons["disk-prefix"] = context;
    reasons["disk-wrong-tail"] = `${context}; restart (SIGUSR2: other)`;
    reasons["disk-untruncated"] = `${context}; restart (SIGUSR2: ${context})`;
  }
  const reason = Object.hasOwn(reasons, scenario) ? reasons[scenario] : handoff;
  const boots = [
    ...(scenario === "missing-old"
      ? []
      : [
          [
            scenario === "wrong-original-pid" ? 99 : 41,
            1,
            scenario === "overlap" ? 4 : 2,
            scenario === "not-planned" ? "clean_stop" : "planned_restart",
            reason,
          ],
        ]),
    ...(scenario === "missing-middle"
      ? []
      : [
          [
            42,
            3,
            scenario === "unfinished-middle" ? null : 4,
            scenario === "forced-middle" ? "forced_stop" : "clean_stop",
            scenario === "other-stop" || scenario === "disk-sigint"
              ? "stop (SIGINT)"
              : "stop (SIGTERM)",
          ],
        ]),
    ...(scenario === "extra-boot" ? [[44, 4, 5, "clean_stop", "stop (SIGTERM)"]] : []),
    [43, 5, scenario === "closed-current" ? 6 : null, null, null],
  ];
  const endpoint = (phase: "old" | "new") => {
    const pid = phase === "old" ? 41 : 43;
    const rpcVersion =
      phase === "old" || scenario === "wrong-rpc-version" ? "2026.11.33" : "2026.11.34";
    const buildId =
      phase === "old"
        ? scenario === "wrong-predecessor"
          ? "other"
          : scenario === "unknown-predecessor"
            ? "unknown"
            : published
        : scenario === "wrong-candidate"
          ? "other"
          : candidate;
    return JSON.stringify({
      service: {
        loaded: true,
        runtime: { state: "active", status: "running", pid, systemd: { scope: "user", unit } },
        layout: {
          packageRootReal:
            scenario === "wrong-install" ? "/other" : f.file(".local/lib/node_modules/openclaw"),
        },
      },
      gateway: { port: 28789, portSource: "service args" },
      port:
        scenario === `missing-${phase}-endpoint`
          ? undefined
          : {
              port: 28789,
              status: "busy",
              listeners: [{ pid: scenario.startsWith(`wrong-${phase}-owner`) ? 99 : pid }],
            },
      rpc: { ok: true, server: { version: rpcVersion, buildId } },
    });
  };
  const result = f.run(
    `
    mkdir -p .local/bin .local/lib/node_modules/openclaw/dist
    echo '{"version":"2026.11.33","buildId":"${published}"}' > .local/lib/node_modules/openclaw/dist/build-info.json
    tar -czf candidate.tgz package
    cat > .local/bin/openclaw <<'SH'
#!/bin/bash
case "$*" in
  'gateway status '*)
    if [[ -f installed ]]; then
      ${scenario === "changed-final-pid" ? "touch switched" : ":"}
      echo '${endpoint("new")}'
    else
      echo '${endpoint("old")}'
    fi ;;
  'gateway install '*)
    mkdir -p .openclaw/state
    node -e 'const db = new (require("node:sqlite").DatabaseSync)(".openclaw/state/openclaw.sqlite");
      db.exec("CREATE TABLE gateway_boot_lifecycle(pid,started_at_ms,completed_at_ms,outcome,reason)");
      const row = db.prepare("INSERT INTO gateway_boot_lifecycle VALUES (?,?,?,?,?)");
      for (const boot of ${JSON.stringify(boots)}) row.run(...boot);' ;;
  --version) echo 'OpenClaw 2026.11.34' ;;
esac
SH
    chmod +x .local/bin/openclaw
    bash native.sh candidate.tgz install.sh published-running`,
    { HOME: f.file(".") },
  );
  expect(result.status, result.stderr + result.stdout).toBe(
    scenario === "one" || scenario === "supervisor-handoff" ? 0 : 1,
  );
  expect(result.stderr.includes("supervisor-handoff=true")).toBe(scenario === "supervisor-handoff");
  expect(result.stderr).not.toContain(before.slice(0, 8));
  if (scenario.endsWith("fallback")) {
    expect(result.stdout).toContain("archive available");
    expect(result.stderr.trim().split("\n")).toEqual([
      "Unexpected installer fallback after published Gateway upgrade.",
      `Published-running: fallback old-owned=true new-owned=${scenario !== "wrong-new-owner-fallback"}`,
      scenario === "oversize-fallback"
        ? "Published-running: fallback journal unavailable"
        : `Published-running: fallback starts=${scenario === "one-fallback" ? 1 : 2} linked=true stop-events=${disk ? 2 : 0} stop-job=${scenario === "disk-fallback"}`,
    ]);
  } else if (disk) {
    expect(result.stderr).toContain(
      `disk-trigger=${!["disk-prefix", "disk-wrong-tail", "disk-untruncated"].includes(scenario)}`,
    );
    expect(result.stderr).toContain(
      `manager-stop=${!["disk-no-stop", "disk-foreign-stop", "disk-late-stop", "disk-wrong-job", "disk-failed-stop"].includes(scenario)}`,
    );
    expect(result.stderr).toContain(
      `doctor-repair=${!["disk-no-verify", "disk-duplicate-restore"].includes(scenario)}`,
    );
    expect(result.stderr).toContain(`middle-sigterm=${scenario !== "disk-sigint"}`);
    expect(result.stderr).toContain("Expected one published-running systemd start, observed 2");
    expect(result.stderr).not.toContain(published);
    expect(result.stderr).not.toContain(candidate);
  }
  const linkage = result.stderr
    .split("\n")
    .find((line) => line.startsWith("Published-running: rejected "));
  if (scenario === "missing-middle" || scenario === "missing-old") {
    expect(linkage).toBe(
      `Published-running: rejected manager=true invocations=true first-process=true final-process=true boot-roles=${scenario === "missing-middle" ? "old,current" : "middle,current"} stop-pair=false`,
    );
  } else if (scenario === "conflicting-link") {
    expect(linkage).toContain(
      "first-process=false final-process=true boot-roles=old,other,current",
    );
  } else if (scenario === "duplicate-invocation" || scenario === "missing-invocation") {
    expect(linkage).toContain("invocations=false first-process=false");
  } else if (scenario === "foreign-manager") {
    expect(linkage).toContain("manager=false");
  } else if (scenario === "disk-exact" || scenario === "disk-wrong-job") {
    expect(linkage).toContain(`stop-pair=${scenario === "disk-exact"}`);
  } else if (
    scenario === "one" ||
    scenario === "supervisor-handoff" ||
    scenario.endsWith("fallback")
  ) {
    expect(linkage).toBeUndefined();
  }
  const failures: Record<string, string> = {
    unexplained: "reason:unexpected",
    "missing-reason": "reason:missing",
    "chunks-unavailable": "disk:chunks-unavailable",
    "extra-boot": "rows:extra",
    "wrong-disk-build": "disk:mismatch",
    "missing-middle": "rows:missing",
    "missing-old": "rows:missing",
    "unfinished-middle": "middle-end:missing",
    "forced-middle": "middle-outcome:forced_stop",
    overlap: "old-to-middle:overlap",
    "wrong-original-pid": "old-pid:mismatch",
    "closed-current": "current-end:present",
  };
  if (Object.hasOwn(failures, scenario)) {
    expect(result.stderr.match(/lifecycle-failures=([^ ]+)/)?.[1]?.split(",")).toContain(
      failures[scenario],
    );
    expect(result.stderr).not.toContain("private-");
    expect(result.stderr).toContain("replacement-correlated=false");
  } else if (
    ["missing-invocation", "duplicate-invocation", "wrong-pid", "missing-doctor"].includes(scenario)
  ) {
    expect(result.stderr).toContain("lifecycle-failures=disk:chunks-unavailable");
    expect(result.stderr).toContain("replacement-correlated=false");
  }
  expect(result.stderr.includes("replacement-correlated=true"), result.stderr).toBe(
    scenario === "replacement",
  );
});

it.each([
  ["2026.11.34", "extended-stable/2026.11.33", "openclaw@2026.11.33", "published-running"],
  ["2026.11.34", "extended-stable/2026.11.33", "openclaw@2026.10.34", ""],
  ["2026.11.34", "", "openclaw@2026.11.33", ""],
  ["2026.11.35", "extended-stable/2026.11.33", "openclaw@2026.11.33", ""],
  ["2026.12.12", "", "", ""],
  ["2026.12.16", "main", "openclaw@2026.12.15", "resident"],
  ["2026.12.18-beta.2", "", "", "resident"],
])("routes native installer %s on %j from %j to %j", (version, target, baseline, expected) => {
  const caller = readWorkflow(".github/workflows/openclaw-cross-os-release-checks-reusable.yml")
    .jobs.linux_shell_installer;
  const context = {
    ...baseContext,
    targetContextRef: target,
    additionalNeeds: { prepare: { outputs: { baseline_spec: baseline } } },
  };
  const inputs = {
    target_context_ref: evaluateWorkflowExpression(caller.with.target_context_ref, context),
    shell_installer_baseline: evaluateWorkflowExpression(
      caller.with.shell_installer_baseline,
      context,
    ),
  };
  const f = fixture("native-installer");
  for (const name of ["standalone-installers.mjs", "release-version.mjs"]) {
    f.file(`scripts/lib/${name}`, readFileSync(`scripts/lib/${name}`, "utf8"));
  }
  f.file("installer-source/scripts/install.sh", "exit 1");
  f.file("package/package.json", JSON.stringify({ name: "openclaw", version }));
  f.executable("sudo", ["#!/bin/bash", 'printf "%s" "${!#}" > scenario']);
  const step = requiredWorkflowStep(
    updateWorkflow.jobs["shell-installer"].steps,
    "Exercise native shell installer",
  );
  const result = f.run(
    `mkdir shell-installer-package
    tar -czf shell-installer-package/test.tgz package
    CANDIDATE_SHA256=$(sha256sum shell-installer-package/test.tgz | cut -d' ' -f1)
    ${step.run}`,
    {
      RUNNER_TEMP: f.file("."),
      CANDIDATE_FILE_NAME: "test.tgz",
      REGISTRY_IDENTITY_JSON: "",
      INSTALLER_SCENARIO: "resident",
      TARGET_CONTEXT_REF: String(
        evaluateWorkflowExpression(step.env.TARGET_CONTEXT_REF, { ...baseContext, inputs }),
      ),
      BASELINE_SPEC: String(
        evaluateWorkflowExpression(step.env.BASELINE_SPEC, { ...baseContext, inputs }),
      ),
    },
  );
  if (expected) {
    expect(result.status, result.stderr).toBe(0);
    expect(f.read("scenario")).toBe(expected);
  } else {
    expect(result.status).not.toBe(0);
    expect(existsSync(f.file("scenario"))).toBe(false);
  }
});

it.each(["", "123456"])("downloads the selected candidate run %j", (candidateRunId) => {
  const download = actionStep("actions/download-artifact@");
  expect(
    evaluateWorkflowExpression(download.with["run-id"], {
      ...baseContext,
      runId: 654321,
      inputs: { candidate_run_id: candidateRunId },
    }),
  ).toBe(candidateRunId || 654321);
});

it.each<[number, number, boolean, boolean, boolean?]>([
  [124, 1, true, false],
  [42, 42, false, false],
  [0, 0, false, false],
  [0, 1, false, true],
  [0, 1, false, false, true],
] as const)(
  "reports command exit %s (expected=%s timeout=%s expired=%s checksum=%s) without cancelling the workflow",
  (commandExit, expectedExit, timedOut, expired, checksumMismatch = false) => {
    const f = fixture("budget", process.env);
    const actualSha256 = createHash("sha256").update(candidatePackage).digest("hex");
    const expectedSha256 = checksumMismatch ? "0".repeat(64) : actualSha256;
    f.file(".artifacts/published-driver-package/openclaw-candidate.tgz", candidatePackage);
    f.file("summary.md", "");
    f.executable("date", ["#!/bin/sh", "echo 1000"]);
    f.executable("timeout", [
      "#!/bin/sh",
      "printf '%s\\n' update > .artifacts/published-driver-update/phase.txt",
      `exit ${commandExit}`,
    ]);
    const step = updateStep("Update published driver to candidate");
    const result = f.run(step.run, {
      CELL_DEADLINE_EPOCH_SECONDS: expired ? "999" : "1525",
      CANDIDATE_SHA256: expectedSha256,
      DRIVER_VERSION: "2026.9.7",
      GITHUB_STEP_SUMMARY: f.file("summary.md"),
    });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(expectedExit);
    if (checksumMismatch) {
      expect(result.stdout).toContain("::error title=Candidate checksum mismatch::");
      expect(existsSync(f.file(".artifacts/published-driver-update/phase.txt"))).toBe(false);
    } else if (expired) {
      expect(f.read("summary.md")).toContain("candidate preparation exhausted the cell budget");
    } else if (timedOut) {
      expect(result.stdout).toContain("::error title=Published-driver cell stopped::");
      expect(f.read("summary.md")).toContain(
        `timed out or was killed during update (exit ${commandExit})`,
      );
    } else {
      expect(f.read("summary.md")).toBe("");
    }
  },
);

it.each([
  ["pull_request", false, { ref: "refs/pull/42/merge" }],
  ["pull_request_target", false, {}],
  ["schedule", true, {}],
  ["push", true, {}],
  ["workflow_dispatch", true, {}],
  ["workflow_dispatch", false, { ref: "refs/heads/release" }],
  ["schedule", false, { hit: "true" }],
  ["push", false, { repository: "contributor/openclaw" }],
] as const)("cache authorization: %s / allowed=%s / %j", (eventName, allowed, overrides) => {
  const prepare = updateStep("Prepare main published driver seed");
  const save = actionStep("actions/cache/save@");
  const restore = actionStep("actions/cache/restore@");
  const driver = updateJob.steps.find((step: WorkflowStep) => step.id === "driver");
  const context = {
    ...baseContext,
    eventName,
    ref: "refs/heads/main",
    hit: "false",
    ...overrides,
  };
  const cacheMode = String(evaluateWorkflowExpression(driver.env.DRIVER_CACHE_MODE, context));
  const f = fixture("cache-mode");
  f.file("package.json", JSON.stringify({ version: "2026.9.7" }));
  f.file(
    "scripts/lib/release-version.mjs",
    readFileSync("scripts/lib/release-version.mjs", "utf8"),
  );
  f.executable("npm", ["#!/bin/sh", `echo '"2026.9.7"'`]);
  const resolved = f.run(driver.run, {
    DRIVER_CACHE_MODE: cacheMode,
    GITHUB_OUTPUT: f.file("outputs"),
  });
  expect(resolved.status, `${resolved.stdout}${resolved.stderr}`).toBe(0);
  const driverOutputs = readWorkflowOutputs(f.file("outputs"));
  expect(driverOutputs).toMatchObject({ version: "2026.9.7", "cache-mode": cacheMode });
  for (const step of [prepare, save]) {
    expect(
      evaluateWorkflowExpression(`\${{ ${step.if} }}`, {
        ...context,
        steps: {
          driver: { outputs: driverOutputs },
          driver_cache: { outputs: { "cache-hit": context.hit } },
        },
      }),
    ).toBe(allowed);
  }
  expect(save.with.key).toBe(restore.with.key);
  expect(save.with.key).toContain("steps.driver.outputs.version");
  expect(restore.with["restore-keys"]).toBeUndefined();
});

it.each([0, 42])(
  "preserves the cell envelope and cleans its private volume after exit %s",
  (commandExit) => {
    const { CELL_DEADLINE_EPOCH_SECONDS: _inherited, ...env } = process.env;
    const f = fixture("envelope", env);
    f.file("github.env", "");
    f.file("candidate.tgz", candidatePackage);
    f.executable("docker", [
      `#!${process.execPath}`,
      'const fs = require("node:fs");',
      "const args = process.argv.slice(2);",
      `fs.appendFileSync(${JSON.stringify(f.file("docker.log"))}, JSON.stringify(args) + "\\n");`,
      'if (args[0] === "volume" && args[1] === "create") console.log("fixture-runtime-volume");',
      'if (args[0] === "run") {',
      `  fs.writeFileSync(${JSON.stringify(f.file("deadline.txt"))}, process.env.CELL_DEADLINE_EPOCH_SECONDS);`,
      '  fs.writeFileSync(args[args.indexOf("--cidfile") + 1], "fixture-container");',
      `  process.exitCode = ${commandExit};`,
      "}",
    ]);
    const budgetStep = updateStep("Start cell budget");

    const ciStarted = Math.floor(Date.now() / 1000);
    const ci = f.run(budgetStep.run, { GITHUB_ENV: f.file("github.env") });
    expect(ci.status, `${ci.stdout}${ci.stderr}`).toBe(0);
    const ciDeadline = /^CELL_DEADLINE_EPOCH_SECONDS=(\d+)$/m.exec(f.read("github.env"));
    const ciBudget = Number(ciDeadline?.[1]) - ciStarted;

    const directStarted = Math.floor(Date.now() / 1000);
    const direct = f.run(cellScript, {
      CELL_SCRIPT: path.resolve("scripts/e2e/published-driver-update-docker.sh"),
      CANDIDATE: f.file("candidate.tgz"),
      ARTIFACTS: f.file("artifacts"),
      OPENCLAW_SKIP_DOCKER_BUILD: "1",
    });
    expect(direct.status, `${direct.stdout}${direct.stderr}`).toBe(commandExit);
    const calls: string[][] = f
      .read("docker.log")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(calls.filter(([command]) => command === "volume")).toEqual([
      ["volume", "create"],
      ["volume", "rm", "fixture-runtime-volume"],
    ]);
    const run = calls.find(([command]) => command === "run")!;
    expect(run[run.indexOf("--mount") + 1]).toBe(
      "type=volume,source=fixture-runtime-volume,target=/tmp",
    );
    expect(calls.some(([command]) => command === "build" || command === "pull")).toBe(false);
    const directBudget = Number(f.read("deadline.txt")) - directStarted;

    expect(Math.abs(directBudget - ciBudget)).toBeLessThanOrEqual(2);
    const releaseLane = mainLanes.find((lane) => lane.name === "published-driver-update");
    expect(releaseLane?.timeoutMs).toBeGreaterThan(ciBudget * 1000);
  },
);

it.each([
  ["extended-stable/2026.10.33", "2026.10.33", "2026.9.37", "false"],
  ["release-prep/2026.10.33-final-notes", "2026.10.33", "2026.9.37", "false"],
  ["", "2026.10.33", "2026.9.37", "false"],
  ["main", "2026.11.4", "2026.11.5", "false"],
  ["main", "2026.11.5", "2026.11.5", "true"],
])(
  "resolves published upgrade coverage for context %j and candidate %s",
  (targetContextRef, candidateVersion, driverVersion, postgres) => {
    const driver = readWorkflow(
      ".github/workflows/ci-published-driver-update.yml",
    ).jobs.update.steps.find((step: WorkflowStep) => step.id === "driver");
    const root = tempDirs.make("openclaw-frozen-published-driver-");
    const bin = path.join(root, "bin");
    const lib = path.join(root, "scripts/lib");
    const output = path.join(root, "outputs");
    mkdirSync(bin);
    mkdirSync(lib, { recursive: true });
    for (const name of [
      "release-version.mjs",
      "release-upgrade-baseline.mjs",
      "canonical-json.mjs",
    ]) {
      copyFileSync(`scripts/lib/${name}`, path.join(lib, name));
    }
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: candidateVersion }));
    writeExecutable(path.join(bin, "npm"), ["#!/bin/sh", `echo '"2026.11.5"'`]);
    const result = runWorkflowShellScript(driver.run, {
      cwd: root,
      env: {
        PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
        SystemRoot: process.env.SystemRoot,
        BASH_ENV: "",
        ENV: "",
        TARGET_CONTEXT_REF: targetContextRef,
        QUALIFICATION_BASELINES_JSON: JSON.stringify({
          upgradeBaseline: "openclaw@2026.9.37",
          upgradeSurvivorBaselines: ["openclaw@2026.10.10", "openclaw@2026.9.37"],
        }),
        DRIVER_CACHE_MODE: "restore",
        GITHUB_OUTPUT: output,
      },
    });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    expect(readWorkflowOutputs(output)).toEqual({
      version: driverVersion,
      "cache-mode": "restore",
      postgres,
    });
  },
);
