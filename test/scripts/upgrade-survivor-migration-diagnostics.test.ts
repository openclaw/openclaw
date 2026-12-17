import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { publishDiagnostics } from "../../scripts/e2e/lib/upgrade-survivor/diagnostics.mjs";
import { redactSensitiveText } from "../../src/logging/redact.js";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { normalizeControlUiBuildInfo } from "../../ui/src/build-info-normalizers.ts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const dirs = useAutoCleanupTempDirTracker(afterEach);
const node = resolveTestNodeExecPath();
const observer = path.resolve("scripts/e2e/lib/upgrade-survivor/diagnostics.mjs");
const sibling = path.resolve("scripts/e2e/lib/upgrade-survivor/custom-plugin-siblings.mjs");
const secret = "sk-survivorMigrationCaptureSecret1234567890";
const privateBody = "PRIVATE_TRANSCRIPT_CONFIG_AND_UNLISTED_FIELDS";
const baselineGatewayLogs = [
  "missing-load-path/baseline-gateway.log",
  "missing-load-path/baseline-gateway-convergence-refusal.log",
];
const cronCliLogs = [
  "legacy-operator-add-survivor-default-owner.out",
  "legacy-operator-add-survivor-default-owner.err",
  "legacy-operator-add-survivor-ops-owner.out",
  "legacy-operator-add-survivor-ops-owner.err",
  ...["default", "ops"].flatMap((owner) =>
    ["out", "err"].map((extension) => `legacy-operator-run-survivor-${owner}-owner.${extension}`),
  ),
  "legacy-operator-post-update-transcript-0.out",
  "legacy-operator-post-update-transcript-0.err",
  "legacy-operator-candidate-transcript-1-earlier.out",
  "legacy-operator-candidate-transcript-1-earlier.err",
];
const nativeRecoveryLogs = [
  "native-recover.out",
  "native-recover.err",
  "native-recover-wait.out",
  "native-recover-wait.err",
];
const hash = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

function fixture() {
  const root = fs.realpathSync(dirs.make("survivor-migration-capture-"));
  const artifacts = path.join(root, "artifacts");
  const state = path.join(root, "state");
  fs.mkdirSync(artifacts);
  fs.mkdirSync(path.join(root, "openclaw-upgrade-survivor"));
  fs.mkdirSync(path.join(state, "state"), { recursive: true });
  return {
    root,
    artifacts,
    state,
    env: {
      PATH: process.env.PATH,
      HOME: root,
      TMPDIR: root,
      NODE_OPTIONS: "--no-warnings",
      OPENCLAW_STATE_DIR: state,
      OPENCLAW_CONFIG_PATH: path.join(state, "openclaw.json"),
      GATEWAY_AUTH_TOKEN_REF: "fixture-activation-token",
      OPENCLAW_UPGRADE_SURVIVOR_RUNTIME_ROOT: root,
      OPENCLAW_UPGRADE_SURVIVOR_ARTIFACT_ROOT: artifacts,
      OPENCLAW_UPGRADE_SURVIVOR_BASELINE_VERSION: "2026.9.4",
    },
  };
}

function write(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

function runNode(f: ReturnType<typeof fixture>, args: string[], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(node, args, { env: { ...f.env, ...env }, encoding: "utf8", timeout: 10_000 });
}

function capture(
  f: ReturnType<typeof fixture>,
  outcome: "failed" | "passed" = "failed",
  phase = "update-candidate",
  observationRoot = f.artifacts,
) {
  const result = runNode(f, [observer, "capture", f.artifacts, phase, "1", "", observationRoot]);
  expect(result.status, result.stderr).toBe(0);
  const output = path.join(f.root, "public");
  publishDiagnostics(f.artifacts, output, redactSensitiveText, outcome);
  const text = fs.readFileSync(
    path.join(output, outcome === "passed" ? "summary.json" : "failure.json"),
    "utf8",
  );
  expect(text).not.toContain(secret);
  expect(text).not.toContain(privateBody);
  return JSON.parse(text);
}

it.each([false, true])(
  "retains same-build evidence after log truncation (activation: %s)",
  (attempted) => {
    const f = fixture();
    const build = {
      version: "2026.11.34",
      buildId: "2026.11.34-release-0b779ad2f6f2-2026-12-17T12-43-37.000Z",
    };
    const identity = { runId: randomUUID(), before: build, after: build };
    const swaps = attempted ? [{ name: "package-swap", exitCode: 1 }] : [];
    const steps = attempted
      ? [{ step: "activating", status: "in_progress" }]
      : [{ step: "restart", status: "skipped" }];
    const run = { ...identity, phase: "finished", status: "succeeded", steps };
    write(path.join(f.artifacts, "candidate-build.json"), build);
    write(path.join(f.artifacts, "status.json"), {
      rpc: { ok: true, server: build, prompt: privateBody },
    });
    write(path.join(f.artifacts, "update.json"), {
      ...identity,
      status: "ok",
      mode: "npm",
      steps: [{ name: "package-install", exitCode: 0, stdoutTail: "x".repeat(18000) }, ...swaps],
      postUpdate: { plugins: { changed: true } },
      run: { ...run, steps: [{ step: privateBody, status: "completed" }, ...steps] },
    });
    const report = capture(f, "failed", "status");
    expect(report.omissions["update.json"]).toContain("truncated");
    expect(report.activation).toMatchObject({
      candidate: build,
      serving: build,
      rpcOk: true,
      trial: null,
      receipt: { ...identity, pluginsChanged: true, swaps, run },
    });
  },
);

it.each([
  [[], { complete: true, omitted: 0, failed: 0, unresolved: 0, unknown: 0 }],
  [
    [{ step: "history:truncated", status: "completed", detail: "3" }],
    { complete: false, omitted: 3 },
  ],
  [
    [{ step: "history:truncated", status: "completed", detail: "0" }],
    { complete: null, omitted: null },
  ],
  [
    [
      { step: "history:truncated", status: "completed", detail: "1" },
      { step: "history:truncated", status: "completed", detail: "2" },
    ],
    { complete: null, omitted: null },
  ],
  [[{ step: "plugins", status: "failed" }], { failed: 1 }],
  [[{ step: "finalize:plugins", status: "failed" }], { failed: 1 }],
  [[{ step: "finalize:owed:service-definition", status: "skipped" }], { unresolved: 1 }],
  [[{ step: "history:truncated", status: "completed" }], { complete: null, omitted: null }],
  [[{ step: "managed-service-restart", status: "completed" }], { failed: 0 }],
  [[{ step: "previous generation restoration", status: "in_progress" }], { unresolved: 1 }],
  [[{ step: "service-start", status: privateBody }], { unknown: 1 }],
  [[{ step: privateBody, status: "completed" }], { unknown: 1 }],
] as const)(
  "summarizes every retained same-tarball ledger row before log truncation %#",
  (extra, expected) => {
    const f = fixture();
    const build = {
      version: "2026.11.34",
      buildId: "2026.11.34-release-0b779ad2f6f2-2026-12-17T12-43-37.000Z",
    };
    const identity = { runId: randomUUID(), before: build, after: build };
    write(path.join(f.artifacts, "candidate-build.json"), build);
    write(path.join(f.artifacts, "status.json"), { rpc: { ok: true, server: build } });
    write(path.join(f.artifacts, "update.json"), {
      ...identity,
      mode: "npm",
      status: "ok",
      steps: [{ name: "package-install", exitCode: 0, stdoutTail: "x".repeat(18000) }],
      postUpdate: { plugins: { changed: false, status: "ok", reason: privateBody } },
      run: {
        ...identity,
        phase: "finished",
        status: "succeeded",
        steps: [...extra, { step: "restart", status: "skipped" }],
      },
    });
    const { activation, omissions } = capture(f, "failed", "status");
    expect(omissions["update.json"]).toContain("truncated");
    expect(activation).toMatchObject({
      candidate: build,
      serving: build,
      rpcOk: true,
      trialState: "absent",
      receipt: {
        ...identity,
        pluginsChanged: false,
        pluginStatus: "ok",
        pluginReason: "unknown",
        packages: {
          install: { succeeded: 1, failed: 0, unknown: 0 },
          swap: { succeeded: 0, failed: 0, unknown: 0 },
        },
        run: {
          ...identity,
          history: { scope: "reported-run-steps", ...expected, total: extra.length + 1 },
        },
      },
    });
    if (extra.length && extra[0].step !== "history:truncated") {
      const { step, status } = extra[0];
      expect(activation.receipt.run.history.rows[0]).toEqual({
        step: step === privateBody ? null : step,
        status: status === privateBody ? null : status,
      });
    }
  },
);

it.each(["malformed", "unreadable"])(
  "distinguishes %s trial from absence and preserves adverse outcomes",
  (state) => {
    const f = fixture();
    const file = path.join(f.state, "git-install/releases/.trial");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (state === "unreadable") {
      fs.symlinkSync("missing", file);
    } else {
      fs.writeFileSync(file, "{");
    }
    write(path.join(f.artifacts, "update.json"), {
      steps: [
        { name: "package-install", exitCode: 1 },
        { name: "global install swap", exitCode: null },
        { name: "package-swap", exitCode: 0, killed: true },
        { name: "managed-service-restart", exitCode: 1 },
        { name: "plugins", exitCode: null },
      ],
      rollbackOutcome: { status: "failed" },
      postUpdate: { plugins: { status: "error", reason: "plugin-update-failed" } },
      run: { steps: [], verification: { rollbackOutcome: { status: "succeeded" } } },
    });
    expect(capture(f, "failed", "gateway-status").activation).toMatchObject({
      trialState: state,
      trial: null,
      receipt: {
        pluginStatus: "error",
        pluginReason: "plugin-update-failed",
        rollback: "failed",
        run: { rollback: "succeeded" },
        commands: { failed: 3, unknown: 2, succeeded: 0 },
        packages: { install: { failed: 1 }, swap: { failed: 1, unknown: 1, succeeded: 0 } },
      },
    });
  },
);

it("retains a flat updater run without inventing package-swap observations", () => {
  const f = fixture();
  const run = {
    runId: randomUUID(),
    phase: "activating",
    status: "running",
    before: { version: "2026.11.33" },
    after: {
      version: "2026.11.34",
      buildId: "2026.11.34-release-0b779ad2f6f2-2026-12-17T12-43-37.000Z",
    },
    steps: [{ step: "activating", status: "in_progress" }],
  };
  write(path.join(f.artifacts, "update.json"), {
    ...run,
    steps: [{ step: "staging", detail: "x".repeat(18000) }, ...run.steps],
  });
  const report = capture(f, "failed", "status");
  expect(report.omissions["update.json"]).toContain("truncated");
  expect(report.activation.receipt.run).toMatchObject(run);
  expect(report.activation.receipt).not.toHaveProperty("swaps");
});

it.each([false, true])("uses the published beta observation (release marker: %s)", (release) => {
  const f = fixture();
  const observation = path.join(f.artifacts, "update-observation.Xy12ab");
  const { version, buildId } = normalizeControlUiBuildInfo({
    version: "2026.11.5-beta.1",
    release,
    commit: "0b779ad2f6f2a3e4b9bb28d3104087ce1b797a16",
    builtAt: "2026-12-17T12:43:37.000Z",
  });
  const candidate = { version, buildId };
  write(path.join(f.artifacts, "candidate-build.json"), { version: "2026.11.33" });
  write(path.join(observation, "candidate-build.json"), candidate);
  write(path.join(f.artifacts, "status.json"), { rpc: { ok: true, server: candidate } });
  expect(capture(f, "failed", "gateway-status", observation).activation).toMatchObject({
    candidate,
    serving: candidate,
    rpcOk: true,
  });
});

it.each([
  ["status", "rolled-back", "rolled-back"],
  ["gateway-status", "rolled-back", "rolled-back"],
  ["status", "succeeded", "succeeded"],
  ["status", "failed", null],
  ["gateway-status", privateBody, null],
] as const)("retains only launcher outcomes in %s diagnostics %#", (phase, status, expected) => {
  const f = fixture();
  write(path.join(f.state, "git-install/releases/.trial"), {
    phase: status === "succeeded" ? "committed" : "rolled-back",
    outcome: { status, reason: privateBody, stderrTail: secret },
  });
  const published = capture(f, "failed", phase);
  const raw = fs.readFileSync(path.join(f.artifacts, "diagnostics/raw.json"), "utf8");
  expect(raw).not.toContain(privateBody);
  expect(raw).not.toContain(secret);
  expect(JSON.parse(raw).activation.trial.outcome).toBe(expected);
  expect(published.activation.trial.outcome).toBe(expected);
});

it("does not attribute a foreign observation or malformed identity to the candidate", () => {
  const f = fixture();
  const foreign = path.join(f.root, "update-observation.Xy12ab");
  write(path.join(foreign, "candidate-build.json"), { version: "2026.11.33" });
  write(path.join(f.artifacts, "status.json"), {
    rpc: { server: { version: `2026.11.5-${privateBody}`, buildId: `2026.11.5-beta.1-${secret}` } },
  });
  expect(capture(f, "failed", "gateway-status", foreign).activation).toMatchObject({
    candidate: null,
    serving: { version: null, buildId: null },
  });
});

it.each([
  '{"run":',
  '{"status":"ok","mode":"npm","steps":[{"name":"package-install","exitCode":0}],"run":{"phase":"finished","status":"succeeded","steps":[',
  JSON.stringify({
    status: "ok",
    mode: "npm",
    swaps: [],
    pluginsChanged: false,
    run: {
      phase: "finished",
      status: "succeeded",
      steps: [{ step: "restart", status: "skipped" }],
    },
  }),
  JSON.stringify({ runId: randomUUID(), phase: "finished", steps: [{ name: "package-swap" }] }),
  '{"phase":"finished","steps":[],"run":null}',
  '{"steps":[{}],"run":{"steps":[]}}',
  "x".repeat(270000),
])("does not infer activation from incomplete receipts %#", (text) => {
  const f = fixture();
  fs.writeFileSync(path.join(f.artifacts, "update.json"), text);
  write(path.join(f.state, "git-install/releases/.trial"), {
    phase: "pending",
    runId: secret,
    detail: privateBody,
  });
  expect(capture(f, "failed", "status").activation).toMatchObject({
    receipt: { availability: "unknown" },
    trial: { phase: "pending", runId: null },
    serving: null,
  });
});

it("keeps the terminal activation error after bounded startup output", () => {
  const f = fixture();
  write(path.join(f.artifacts, "update.json.settled"), {
    runId: "failed-first-hop",
    phase: "finished",
    status: "failed",
    reason: `candidate-readiness-refused token=${secret}`,
  });
  fs.writeFileSync(
    path.join(f.artifacts, "pending-activation-launcher.log"),
    "EARLY_ACTIVATION_TRACE\n" +
      "startup trace: loading candidate modules\n".repeat(1000) +
      `Candidate activation failed: token=${secret}\n`,
  );
  const report = capture(f);
  expect(report.logs["update.json.settled"]).toContain("candidate-readiness-refused");
  const log = report.logs["pending-activation-launcher.log"];
  expect(log).toContain("Candidate activation failed:");
  expect(log).not.toContain("EARLY_ACTIVATION_TRACE");
  expect(Buffer.byteLength(JSON.stringify(log))).toBeLessThanOrEqual(16 * 1024);
  expect(report.omissions["pending-activation-launcher.log"]).toBe(
    "redacted output truncated at a complete line (16 KiB)",
  );
});

it("publishes sanitized baseline updater output and exit status after conversion fails", () => {
  const f = fixture();
  write(path.join(f.artifacts, "baseline-update.json"), {
    status: "error",
    reason: "baseline-conversion-refused",
    token: secret,
    steps: [
      {
        name: "preflight-deps-install",
        exitCode: 0,
        stdoutTail: Array(64)
          .fill(`Installed dependencies: ${"x".repeat(400)}`)
          .join("\n"),
      },
      {
        name: "preflight-build",
        exitCode: 1,
        stderrTail: `Preflight build failed: token=${secret}`,
      },
    ],
  });
  fs.writeFileSync(
    path.join(f.artifacts, "baseline-update.err"),
    `Baseline conversion refused: token=${secret}\n`,
  );
  fs.writeFileSync(path.join(f.artifacts, "baseline-update.exit"), "1\n");
  const report = capture(f);
  expect(report.logs["baseline-update.json"]).toContain("baseline-conversion-refused");
  expect(report.logs["baseline-update.err"]).toContain("Baseline conversion refused");
  expect(report.logs["baseline-update.exit"]).toBe("1\n");
  const update = JSON.parse(report.logs["baseline-update.json"]);
  expect(update.steps).toHaveLength(2);
  expect(update.steps[0].stdoutTail).toContain("Installed dependencies");
  expect(update.steps[1]).toMatchObject({
    name: "preflight-build",
    exitCode: 1,
    stderrTail: expect.stringContaining("Preflight build failed"),
  });
});

it.each([
  { name: "update.json", prefix: "", status: "ok", failure: { exitCode: 1 } },
  { name: "update.json", prefix: "", status: "error", failure: { exitCode: 1 } },
  {
    name: "recovery-update.json",
    prefix: "",
    status: "error",
    failure: { exitCode: null, termination: "timeout" },
  },
  {
    name: "update.json",
    prefix: "Update warning before JSON\n",
    status: "error",
    failure: { exitCode: 0, outputLimitExceeded: true },
  },
])(
  "keeps a later failed update step visible before successful output exhausts $name ($status, $failure)",
  ({ name, prefix, status, failure }) => {
    const f = fixture();
    const update = {
      status,
      reason: "runtime-verification-failed",
      steps: [
        {
          name: "candidate-doctor-lint",
          exitCode: 0,
          warnings: Array(64).fill(`Routine Doctor advisory: ${"x".repeat(400)}`),
        },
        {
          name: "candidate-plugins",
          exitCode: 1,
          advisory: { kind: "recoverable-maintenance", message: "Optional repair deferred" },
        },
        {
          name: "candidate-gateway-startup",
          ...failure,
          durationMs: 12824,
          failureFacts: [{ code: "candidate-startup-failed", message: "Candidate import failed" }],
          stderrTail: `Candidate import failed: token=${secret}\nStartup stack location`,
        },
        {
          name: "gateway recovery verification",
          exitCode: 1,
          stderrTail: "Secondary recovery error",
        },
      ],
    };
    write(path.join(f.artifacts, "diagnostics/raw.json"), {
      phase: "update-candidate",
      exitStatus: 1,
      signal: null,
      logs: { [name]: `${prefix}${JSON.stringify(update, null, 2)}` },
    });
    const output = path.join(f.root, "public");
    publishDiagnostics(f.artifacts, output, redactSensitiveText);
    const report = JSON.parse(fs.readFileSync(path.join(output, "failure.json"), "utf8"));
    const log = report.logs[name];
    expect(log).toContain("Reported failing update step 3 of 4");
    expect(log).toContain("Candidate import failed");
    expect(log).toContain("Startup stack location");
    expect(log).not.toContain(secret);
    expect(log.indexOf("candidate-gateway-startup")).toBeLessThan(
      log.indexOf("candidate-doctor-lint"),
    );
    expect(log).toContain("candidate-doctor-lint");
    expect(Buffer.byteLength(JSON.stringify(log))).toBeLessThanOrEqual(16 * 1024);
    expect(report.omissions[name]).toBe("redacted output truncated at a complete line (16 KiB)");
  },
);

it("returns only redacted failure coordinates after safe publication", () => {
  const f = fixture();
  vi.stubEnv("GITHUB_ACTIONS", "true");
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const raw = {
    phase: "update-candidate",
    exitStatus: 143,
    signal: "SIGTERM",
    logs: { "update.err": `${secret} ${privateBody} ::error::private-log` },
    command: privateBody,
    environment: { TOKEN: secret },
  };
  write(path.join(f.artifacts, "diagnostics/raw.json"), raw);
  const output = path.join(f.root, "public");
  const redact = (text: string) =>
    text === raw.phase ? "safe%phase\r\n::error::not-another-command" : redactSensitiveText(text);
  const failure = publishDiagnostics(f.artifacts, output, redact);
  expect(failure).toEqual({
    phase: "safe%phase\r\n::error::not-another-command",
    exitStatus: 143,
    signal: "SIGTERM",
  });
  expect(JSON.stringify(failure)).not.toContain(secret);
  expect(JSON.stringify(failure)).not.toContain(privateBody);
  expect(stderr.mock.calls.some(([text]) => String(text).startsWith("::error"))).toBe(false);
  expect(JSON.parse(fs.readFileSync(path.join(output, "failure.json"), "utf8"))).toMatchObject({
    phase: raw.phase,
    exitStatus: 143,
    signal: "SIGTERM",
  });
});

it("does not annotate local runs, invalid snapshots, or failed publication", () => {
  const f = fixture();
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const rawPath = path.join(f.artifacts, "diagnostics/raw.json");
  const raw = { phase: "update-candidate", exitStatus: 1, signal: null };
  write(rawPath, raw);
  vi.stubEnv("GITHUB_ACTIONS", "false");
  publishDiagnostics(f.artifacts, path.join(f.root, "local"), redactSensitiveText);
  vi.stubEnv("GITHUB_ACTIONS", "true");
  write(rawPath, { ...raw, phase: "update\n::error::injected" });
  expect(() =>
    publishDiagnostics(f.artifacts, path.join(f.root, "invalid"), redactSensitiveText),
  ).toThrow();
  write(rawPath, raw);
  const blocked = path.join(f.root, "blocked");
  fs.writeFileSync(blocked, "not a directory");
  expect(() => publishDiagnostics(f.artifacts, blocked, redactSensitiveText)).toThrow();
  expect(stderr.mock.calls.some(([text]) => String(text).startsWith("::error"))).toBe(false);
});

it("emits the published failure metadata through the host CLI without changing its exit status", () => {
  const f = fixture();
  write(path.join(f.artifacts, "diagnostics/raw.json"), {
    phase: "recovery-update-restart",
    exitStatus: 1,
    signal: null,
    logs: { "update.err": `${secret} ${privateBody}` },
  });
  const destination = path.join(f.root, "public");
  const result = runNode(
    f,
    [
      "--import",
      path.resolve("scripts/tsx.mjs"),
      path.resolve("scripts/upgrade-survivor-diagnostics.mjs"),
      "publish",
      f.artifacts,
      destination,
    ],
    { GITHUB_ACTIONS: "true" },
  );
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr.split("\n").filter((line) => line.startsWith("::error"))).toEqual([
    "::error title=Upgrade survivor failure::phase=recovery-update-restart; exitStatus=1; signal=none",
  ]);
  expect(result.stderr).not.toContain(secret);
  expect(result.stderr).not.toContain(privateBody);
  const control = path.join(f.root, "unannotated-publication");
  publishDiagnostics(f.artifacts, control, redactSensitiveText);
  expect(fs.readFileSync(path.join(destination, "failure.json"), "utf8")).toBe(
    fs.readFileSync(path.join(control, "failure.json"), "utf8"),
  );
});

function pluginPolicyReceipt() {
  return {
    baselineVersion: "2026.9.2",
    candidateVersion: "2026.9.6",
    oldAllowlist: ["webhooks"],
    baselineEnabledPlugins: ["memory-core", "telegram"],
    candidateEnabledPlugins: ["memory-core", "telegram"],
    activePlugins: ["memory-core"],
    configuredChannelPlugin: "telegram",
    selectedMemoryPlugin: "memory-core",
    deniedPlugins: ["device-pair"],
    ordinaryHooksPreserved: true,
    hooksSha256: "a".repeat(64),
    hookUnauthorizedStatus: 401,
  };
}

function policySuccessSummary(pluginPolicy: unknown) {
  return {
    status: "passed",
    baseline: { spec: "openclaw@2026.9.2", version: "2026.9.2" },
    candidate: { kind: "tarball", version: "2026.9.6" },
    scenario: "legacy-operator-state",
    installedVersion: "2026.9.6",
    candidateInstallMode: "updater",
    updateRestartMode: "manual",
    updateOutcome: "success",
    phases: [],
    pluginPolicy,
  };
}

it.each([false, true])(
  "requires missing policy evidence only after a completed probe: %s",
  (completed) => {
    const f = fixture();
    vi.stubEnv("GITHUB_ACTIONS", "true");
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    write(path.join(f.artifacts, "summary.json"), {
      ...policySuccessSummary(undefined),
      phases: completed
        ? [{ phase: "verify-sole-plugin-policy", status: "passed", at: "2026-09-25T12:00:00.000Z" }]
        : [],
    });
    write(path.join(f.artifacts, "webhooks-only-policy/result.json"), { privateBody });
    if (completed) {
      expect(() =>
        publishDiagnostics(f.artifacts, path.join(f.root, "public"), redactSensitiveText, "passed"),
      ).toThrow("Missing sole-plugin policy evidence after completed probe");
    } else {
      const report = capture(f, "passed");
      expect(report).not.toHaveProperty("pluginPolicy");
      expect(report.logs).not.toHaveProperty("webhooks-only-policy/result.json");
    }
    expect(stderr.mock.calls.some(([text]) => String(text).startsWith("::error"))).toBe(false);
  },
);

it("publishes the allowlisted sole-policy proof and redacted logs", () => {
  const f = fixture();
  const policy = pluginPolicyReceipt();
  write(path.join(f.artifacts, "summary.json"), policySuccessSummary({ ...policy, privateBody }));
  write(path.join(f.artifacts, "webhooks-only-policy/result.json"), policy);
  write(path.join(f.artifacts, "webhooks-only-policy/update.json"), { warning: `token=${secret}` });
  write(path.join(f.artifacts, "webhooks-only-policy/openclaw.json"), { privateBody, secret });
  const report = capture(f, "passed");
  expect(report.pluginPolicy).toEqual(policy);
  expect(JSON.parse(report.logs["webhooks-only-policy/result.json"])).toEqual(policy);
  expect(report.logs["webhooks-only-policy/update.json"]).not.toContain(secret);
  expect(report.logs).not.toHaveProperty("webhooks-only-policy/openclaw.json");
});

it.each([
  { candidateVersion: "2026.9.5" },
  { activePlugins: ["device-pair"] },
  { candidateEnabledPlugins: ["telegram"] },
  { baselineEnabledPlugins: [] },
  { hookUnauthorizedStatus: 200 },
  { hooksSha256: "invalid" },
  { ordinaryHooksPreserved: false },
])("rejects inconsistent sole-policy success receipts: %j", (patch) => {
  const f = fixture();
  write(
    path.join(f.artifacts, "summary.json"),
    policySuccessSummary({ ...pluginPolicyReceipt(), ...patch }),
  );
  expect(() =>
    publishDiagnostics(f.artifacts, path.join(f.root, "public"), redactSensitiveText, "passed"),
  ).toThrow("Invalid sole-plugin policy evidence");
});

it.each(["failed", "passed"] as const)(
  "retains redacted sibling refusal evidence after a %s attempt",
  (outcome) => {
    const f = fixture();
    write(path.join(f.artifacts, "summary.json"), {
      status: "passed",
      baseline: { spec: "openclaw@2026.9.6", version: "2026.9.6" },
      candidate: { kind: "tarball", version: "2026.9.5" },
      scenario: "custom-plugin-siblings",
      installedVersion: "2026.9.5",
      candidateInstallMode: "npm",
      updateRestartMode: "manual",
      updateOutcome: "success",
      phases: [],
    });
    write(path.join(f.artifacts, "update.json"), { status: "ok", runId: "healthy-retry" });
    write(path.join(f.artifacts, "sibling-refusal-update.json"), {
      status: "error",
      runId: "refused-run",
      reason: `output-limit; token=${secret}`,
    });
    const report = capture(f, outcome);
    expect(JSON.parse(report.logs["update.json"]).runId).toBe("healthy-retry");
    expect(JSON.parse(report.logs["sibling-refusal-update.json"])).toMatchObject({
      status: "error",
      runId: "refused-run",
      reason: expect.stringContaining("output-limit"),
    });
  },
);

function integrityFixture(
  identity: Record<string, unknown> = {},
  telemetry: Record<string, unknown> = {},
) {
  const f = fixture();
  write(path.join(f.artifacts, "diagnostics/process-42-started.json"), {
    event: "started",
    role: "update",
    packageVersion: "2026.9.4",
    pid: 42,
    parentPid: 1,
    timeOriginUnixMs: 100,
    ...identity,
  });
  const observation = {
    readerId: "42:1",
    timeOriginUnixMs: 100,
    event: "reader-settled",
    phase: "retained",
    budgetMs: 30000,
    elapsedMs: 30002,
    outcome: "timed-out",
    pendingIo: 0,
    ...telemetry,
  };
  fs.writeFileSync(
    path.join(f.root, "openclaw-upgrade-survivor", "gateway.jsonl"),
    JSON.stringify({
      0: JSON.stringify({ subsystem: "update/package-integrity" }),
      1: observation,
      2: observation.event,
      message: observation.event,
      _meta: { logLevelName: "DEBUG", path: privateBody },
      privateBody,
    }) + "\n",
  );
  return f;
}

it("captures only the actual baseline updater's released integrity envelope and preserves failure", () => {
  const f = fixture();
  write(path.join(f.root, "package.json"), {
    name: "openclaw",
    version: "2026.9.4",
    type: "module",
  });
  const entry = path.join(f.root, "openclaw.mjs");
  fs.writeFileSync(
    entry,
    `import fs from "node:fs";
const facts = {readerId: process.pid + ":1", timeOriginUnixMs: performance.timeOrigin,
  phase: "retained", budgetMs: 30000, secret: ${JSON.stringify(secret)},
  path: ${JSON.stringify(privateBody)}};
const records = [facts,
  {...facts, readerId: (process.pid + 1) + ":1"},
  {...facts, timeOriginUnixMs: facts.timeOriginUnixMs - 1}
].flatMap(identity => [
  {event: "reader-started"},
  {event: "reader-settled", outcome: "timed-out", elapsedMs: 30002, pendingIo: 1}
].map(event => ({0: JSON.stringify({subsystem: "update/package-integrity"}),
  1: {...identity, ...event}, 2: event.event, message: event.event,
  _meta: {logLevelName: "DEBUG", path: ${JSON.stringify(privateBody)}}})));
records.push({0: "{ordinary non-JSON log argument"});
fs.writeFileSync(${JSON.stringify(path.join(f.root, "openclaw-upgrade-survivor", "gateway.jsonl"))},
  records.map(record => JSON.stringify(record)).join("\\n") + "\\n");
process.exit(1);`,
  );
  const child = runNode(f, ["--import", observer, entry, "update"]);
  expect(child.status, child.stderr).toBe(1);
  const report = capture(f);
  const expected = [
    { readerId: `${child.pid}:1`, event: "reader-started", phase: "retained", budgetMs: 30000 },
    {
      readerId: `${child.pid}:1`,
      event: "reader-settled",
      phase: "retained",
      budgetMs: 30000,
      outcome: "timed-out",
      elapsedMs: 30002,
      pendingIo: 1,
    },
  ];
  expect(report).toMatchObject({ phase: "update-candidate", outcome: "failed", exitStatus: 1 });
  expect(report.packageIntegrity).toEqual({ availability: "captured", observations: expected });
  const rawPath = path.join(f.artifacts, "diagnostics/raw.json");
  const raw = JSON.parse(fs.readFileSync(rawPath, "utf8"));
  expect(fs.readFileSync(rawPath, "utf8")).not.toContain(privateBody);
  raw.packageIntegrity.observations[0].message = privateBody;
  raw.packageIntegrity.observations[0].secret = secret;
  write(rawPath, raw);
  const reprojected = path.join(f.root, "reprojected");
  publishDiagnostics(f.artifacts, reprojected, redactSensitiveText);
  const text = fs.readFileSync(path.join(reprojected, "failure.json"), "utf8");
  expect(text).not.toContain(privateBody);
  expect(text).not.toContain(secret);
  expect(JSON.parse(text).packageIntegrity.observations).toEqual(expected);
  raw.packageIntegrity.observations[0].budgetMs = "30000";
  write(rawPath, raw);
  const invalid = path.join(f.root, "invalid");
  publishDiagnostics(f.artifacts, invalid, redactSensitiveText);
  expect(JSON.parse(fs.readFileSync(path.join(invalid, "failure.json"), "utf8"))).toMatchObject({
    exitStatus: 1,
    packageIntegrity: { availability: "unavailable" },
    omissions: { "package integrity": "invalid observation; omitted" },
  });
});

const invalidIntegrityCases: {
  name: string;
  identity?: Record<string, unknown>;
  telemetry?: Record<string, unknown>;
  boundary?: "input" | "output" | "entries" | "symlink" | "directory-symlink" | "malformed";
}[] = [
  { name: "different PID", identity: { pid: 43 } },
  { name: "Doctor", identity: { role: "doctor" } },
  { name: "different package", identity: { packageVersion: "2026.9.5" } },
  { name: "missing settled outcome", telemetry: { outcome: undefined } },
  { name: "negative pending I/O", telemetry: { pendingIo: -1 } },
  ...(["input", "output", "entries", "symlink", "directory-symlink", "malformed"] as const).map(
    (boundary) => ({
      name: `${boundary} boundary`,
      telemetry: { phase: "transaction", pendingIo: 1 },
      boundary,
    }),
  ),
];

it.each(invalidIntegrityCases)(
  "omits integrity evidence from $name",
  ({ identity, telemetry, boundary }) => {
    const f = integrityFixture(identity, telemetry);
    if (boundary) {
      const log = path.join(f.root, "openclaw-upgrade-survivor", "gateway.jsonl");
      const line = fs.readFileSync(log, "utf8");
      if (boundary === "symlink") {
        fs.renameSync(log, path.join(f.root, "outside.jsonl"));
        fs.symlinkSync(path.join(f.root, "outside.jsonl"), log);
      } else if (boundary === "directory-symlink") {
        const directory = path.dirname(log);
        fs.renameSync(directory, path.join(f.root, "outside-logs"));
        fs.symlinkSync(path.join(f.root, "outside-logs"), directory, "dir");
      } else {
        fs.writeFileSync(
          log,
          boundary === "input"
            ? "x".repeat(256 * 1024 + 1)
            : boundary === "malformed"
              ? line + "{"
              : line.repeat(boundary === "entries" ? 129 : 128),
        );
      }
    }
    const report = capture(f);
    expect(report.exitStatus).toBe(1);
    expect(report.packageIntegrity).toEqual({ availability: "unavailable" });
    expect(report.omissions["package integrity"]).toBeTruthy();
  },
);

it("publishes bounded and redacted Gateway, Cron, native recovery, and update failures", () => {
  const f = fixture();
  for (const name of ["doctor-lint.json", "doctor-lint.err"]) {
    fs.writeFileSync(
      path.join(f.artifacts, name),
      `Doctor database check failed: token=${secret}\n`,
    );
  }
  write(path.join(f.artifacts, "update-noop.json"), {
    status: "error",
    reason: "second update failed",
    warning: `token=${secret}`,
  });
  fs.writeFileSync(
    path.join(f.artifacts, "update-noop.err"),
    `No-op update refused: token=${secret}\n` + "Update diagnostic line\n".repeat(1000),
  );
  fs.mkdirSync(path.join(f.artifacts, "missing-load-path"));
  for (const name of baselineGatewayLogs) {
    fs.writeFileSync(path.join(f.artifacts, name), `Baseline startup failed: token=${secret}\n`);
  }
  for (const name of cronCliLogs) {
    fs.writeFileSync(
      path.join(f.artifacts, name),
      `Published Cron run failed: token=${secret}\n` + "Cron run diagnostic line\n".repeat(1000),
    );
  }
  for (const stage of ["baseline", "candidate"]) {
    fs.writeFileSync(
      path.join(f.artifacts, `legacy-operator-${stage}-turn.err`),
      `Provider request failed during ${stage}: token=${secret}\n`,
    );
    fs.writeFileSync(
      path.join(f.artifacts, `legacy-operator-${stage}-turn.out`),
      `Agent ${stage} turn ended before completion: apiKey=${secret}\n`,
    );
  }
  for (const name of nativeRecoveryLogs) {
    write(path.join(f.artifacts, name), {
      runId: "native-recovery-probe",
      status: "error",
      error: `Native resume failed: token=${secret}`,
    });
  }
  fs.writeFileSync(
    path.join(f.artifacts, "native-assignment-messages.jsonl"),
    JSON.stringify({ phase: "seed-history", marker: "EARLY_NATIVE_SEED" }) +
      "\n" +
      (JSON.stringify({ phase: "seed-history", direction: "response" }) + "\n").repeat(1000) +
      JSON.stringify({ phase: "recover", error: `Native RPC rejected: token=${secret}` }) +
      "\n",
  );
  const report = capture(f);
  for (const name of ["doctor-lint.json", "doctor-lint.err"]) {
    expect(report.logs[name]).toContain("Doctor database check failed");
  }
  for (const name of nativeRecoveryLogs) {
    expect(report.logs[name]).toContain("native-recovery-probe");
    expect(JSON.parse(report.logs[name])).toMatchObject({
      runId: "native-recovery-probe",
      status: "error",
    });
  }
  expect(report.logs["native-assignment-messages.jsonl"]).toContain('"phase":"recover"');
  expect(report.logs["native-assignment-messages.jsonl"]).not.toContain("EARLY_NATIVE_SEED");
  expect(
    Buffer.byteLength(JSON.stringify(report.logs["native-assignment-messages.jsonl"])),
  ).toBeLessThanOrEqual(16 * 1024);
  expect(JSON.parse(report.logs["update-noop.json"])).toMatchObject({
    status: "error",
    reason: "second update failed",
  });
  expect(report.logs["update-noop.err"]).toContain("No-op update refused");
  expect(Buffer.byteLength(JSON.stringify(report.logs["update-noop.err"]))).toBeLessThanOrEqual(
    16 * 1024,
  );
  expect(report.omissions["update-noop.err"]).toBe(
    "redacted output truncated at a complete line (16 KiB)",
  );
  for (const name of baselineGatewayLogs) {
    expect(report.logs[name]).toContain("Baseline startup failed");
  }
  for (const name of cronCliLogs) {
    expect(report.logs[name]).toContain("Published Cron run failed");
    expect(Buffer.byteLength(JSON.stringify(report.logs[name]))).toBeLessThanOrEqual(16 * 1024);
    expect(report.omissions[name]).toBe("redacted output truncated at a complete line (16 KiB)");
  }
  for (const stage of ["baseline", "candidate"]) {
    expect(report.logs[`legacy-operator-${stage}-turn.err`]).toContain(
      `Provider request failed during ${stage}`,
    );
    expect(report.logs[`legacy-operator-${stage}-turn.out`]).toContain(
      `Agent ${stage} turn ended before completion`,
    );
  }
});

it("retains failed rollback producer evidence without converting qualified omissions into restored files", () => {
  const f = fixture();
  write(path.join(f.artifacts, "backup-rollback-create.json"), {
    verified: true,
    skippedVolatileCount: 3,
    skipped: [],
    warning: `token=${secret}`,
  });
  write(path.join(f.artifacts, "backup-rollback-restore.json"), { ok: true });
  const proof = {
    status: "failed",
    runtime: {
      version: "2026.9.4",
      manifestSha256: "a".repeat(64),
      entrySha256: "b".repeat(64),
    },
    rawTranscriptRestoration: "unsupported-by-published-backup",
    omittedRawTranscripts: [
      {
        relative: "agents/main/sessions/upgrade-restored-index-history.jsonl",
        sha256: "c".repeat(64),
        canonicalEventCount: 2,
        reason: "published-2026.9.4-volatile-transcript",
      },
    ],
    failure: { command: "verify", message: "baseline preflight failed" },
  };
  write(path.join(f.artifacts, "backup-rollback.json"), proof);
  fs.writeFileSync(path.join(f.artifacts, "backup-rollback-restore.json.err"), `token=${secret}\n`);
  const report = capture(f);
  expect(report.outcome).toBe("failed");
  expect(JSON.parse(report.logs["backup-rollback-create.json"])).toMatchObject({
    verified: true,
    skippedVolatileCount: 3,
    skipped: [],
  });
  expect(JSON.parse(report.logs["backup-rollback-restore.json"])).toEqual({ ok: true });
  expect(JSON.parse(report.logs["backup-rollback.json"])).toEqual(proof);
  expect(report.logs["backup-rollback-restore.json.err"]).not.toContain(secret);
  expect(report.logs["backup-rollback-create.json.err"]).toBeNull();
  expect(report.omissions["backup-rollback-create.json.err"]).toBe("missing or unsafe file");
});

it("retains rejected advisory step coordinates through bounded diagnostic publication", () => {
  const f = fixture();
  const updateFile = path.join(f.artifacts, "update.json");
  write(updateFile, {
    status: "ok",
    after: { version: "2026.9.5" },
    steps: [
      { name: "package-install", exitCode: 0, stdoutTail: "Package output\n".repeat(4000) },
      {
        name: `rejected inspection token=${secret}`,
        exitCode: 1,
        advisory: { kind: "other" },
        termination: "exit",
        signal: null,
        killed: false,
        outputLimitExceeded: false,
        failureFacts: [{ message: "private failure detail" }],
        doctorLintFindings: Array.from({ length: 10 }, (_, index) => ({
          checkId: `core/doctor/check-${index}`,
          severity: "warning",
          target: index === 0 ? `token=${secret}` : `survivor/${"x".repeat(200)}`,
          message: "private Doctor finding detail",
        })),
      },
    ],
    postUpdate: { plugins: { status: "ok", sync: { errors: [] }, npm: { outcomes: [] } } },
  });
  const checked = runNode(f, [
    path.resolve("scripts/e2e/lib/upgrade-survivor/assertions.mjs"),
    "assert-successful-update-json",
    updateFile,
    "2026.9.5",
    f.artifacts,
  ]);
  expect(checked.status).toBe(1);
  expect(checked.stderr).toContain("successful update contained a failed core step");
  const report = capture(f);
  expect(report.omissions["update.json"]).toContain("truncated at a complete line");
  expect(report.successfulUpdateCheck).toMatchObject({
    availability: "captured",
    outcome: "failed",
  });
  expect(report.successfulUpdateCheck.message).toContain("step 2 of 2");
  expect(report.successfulUpdateCheck.message).toContain("rejected inspection");
  expect(report.successfulUpdateCheck.message).toContain("exitCode=1");
  expect(report.successfulUpdateCheck.message).toContain('advisory="other"');
  expect(report.successfulUpdateCheck.message).toContain('"termination":"exit"');
  expect(report.successfulUpdateCheck.message).toContain('"signal":"null"');
  expect(report.successfulUpdateCheck.message).toContain('"killed":false');
  expect(report.successfulUpdateCheck.message).toContain('"outputLimitExceeded":false');
  expect(report.successfulUpdateCheck.message).toContain('"failureFactsCount":1');
  expect(report.successfulUpdateCheck.message).toContain('"doctorFindingsCount":10');
  expect(report.successfulUpdateCheck.message).toContain('"checkId":"core/doctor/check-7"');
  expect(report.successfulUpdateCheck.message).toContain('"severity":"warning"');
  expect(report.successfulUpdateCheck.message).toContain(`"target":"survivor/${"x".repeat(151)}"`);
  expect(report.successfulUpdateCheck.message).not.toContain(`survivor/${"x".repeat(152)}`);
  expect(report.successfulUpdateCheck.message).not.toContain(secret);
  expect(report.successfulUpdateCheck.message).not.toContain("core/doctor/check-8");
  expect(report.successfulUpdateCheck.message).not.toContain("private failure detail");
  expect(report.successfulUpdateCheck.message).not.toContain("private Doctor finding detail");
});

it.each([
  { name: "truncated Doctor output", opaqueCopies: 1, omission: "truncated at a complete line" },
  {
    name: "an oversized opaque plugin field",
    opaqueCopies: 8192,
    omission: "input exceeds cap; omitted whole",
  },
])("retains Doctor and plugin assertion failures with $name", ({ opaqueCopies, omission }) => {
  const f = fixture();
  write(path.join(f.root, "package.json"), {
    name: "openclaw",
    version: "2026.9.5",
    type: "module",
  });
  const entry = path.join(f.root, "openclaw.mjs");
  const uid = process.getuid?.();
  const doctorRoot = path.join(f.root, uid === undefined ? "openclaw" : `openclaw-${uid}`);
  fs.mkdirSync(doctorRoot, { mode: 0o700 });
  const resultPath = path.join(
    doctorRoot,
    `openclaw-update-doctor-${process.pid}-${randomUUID()}.json`,
  );
  const result = {
    status: "error",
    failureFacts: [{ check: "sessions", code: "step-refused", message: `token=${secret}` }],
    warnings: [`migration warning token=${secret}`],
    configChanges: [{ privateBody }],
    privateBody,
  };
  fs.writeFileSync(
    entry,
    `import fs from "node:fs"; fs.writeFileSync(process.env.OPENCLAW_UPDATE_POST_INSTALL_DOCTOR_RESULT_PATH, ${JSON.stringify(JSON.stringify(result))}); process.exit(1);`,
  );
  const child = runNode(f, ["--import", observer, entry, "doctor"], {
    OPENCLAW_UPDATE_POST_INSTALL_DOCTOR_RESULT_PATH: resultPath,
  });
  expect(child.status, child.stderr).toBe(1);
  fs.unlinkSync(resultPath);
  const updateFile = path.join(f.artifacts, "update.json");
  fs.writeFileSync(
    updateFile,
    JSON.stringify(
      {
        status: "ok",
        after: { version: "2026.9.5" },
        steps: [
          { name: "openclaw doctor", exitCode: 0, stdoutTail: "Doctor output\n".repeat(3000) },
        ],
        postUpdate: {
          plugins: {
            status: "warning",
            changed: true,
            sync: {
              changed: true,
              switchedToBundled: [],
              switchedToNpm: [],
              warnings: [],
              errors: [`plugin sync failure token=${secret}`],
            },
            npm: {
              changed: true,
              outcomes: [
                {
                  pluginId: "discord",
                  status: "error",
                  code: "fixture-repair",
                  message: `token=${secret}`,
                },
                { pluginId: "discord", status: "updated", nextVersion: "2026.9.5" },
              ],
            },
            integrityDrifts: [{ pluginId: "discord", action: "kept", spec: `token=${secret}` }],
            privateBody: privateBody.repeat(opaqueCopies),
          },
        },
      },
      null,
      2,
    ),
  );
  const checked = runNode(f, [
    path.resolve("scripts/e2e/lib/upgrade-survivor/assertions.mjs"),
    "assert-successful-update-json",
    updateFile,
    "2026.9.5",
    f.artifacts,
  ]);
  expect(checked.status).toBe(1);
  expect(checked.stderr).toContain("successful update failed plugin convergence");
  const receipt = fs.readFileSync(
    path.join(f.artifacts, "diagnostics/successful-update-check.json"),
    "utf8",
  );
  expect(Buffer.byteLength(receipt)).toBeLessThan(256 * 1024);
  expect(receipt).not.toContain(privateBody);
  expect(JSON.parse(receipt)).toMatchObject({
    availability: "captured",
    outcome: "failed",
    plugins: { status: "warning" },
  });
  const report = capture(f);
  expect(report.omissions["update.json"]).toContain(omission);
  if (opaqueCopies > 1) {
    expect(report.logs["update.json"]).toBeNull();
  } else {
    expect(report.logs["update.json"]).not.toContain("postUpdate");
  }
  expect(report.successfulUpdateCheck).toMatchObject({
    availability: "captured",
    outcome: "failed",
    message: "successful update failed plugin convergence",
    plugins: {
      status: "warning",
      sync: { errors: [expect.stringContaining("plugin sync failure")] },
      npm: {
        outcomes: [
          { pluginId: "discord", status: "error", code: "fixture-repair" },
          { pluginId: "discord", status: "updated", nextVersion: "2026.9.5" },
        ],
      },
      integrityDrifts: [{ pluginId: "discord", action: "kept" }],
    },
  });
  expect(report.migration.doctor).toMatchObject({
    availability: "captured",
    processes: [
      {
        exitCode: 1,
        result: { status: "error", failureFacts: [{ check: "sessions", code: "step-refused" }] },
      },
    ],
  });
  expect(report.migration.doctor.processes[0].result.warnings).toHaveLength(1);
  expect(report.migration.doctor.processes[0].result).not.toHaveProperty("configChanges");
});

it("projects retained-import obligations and archive receipts without reading session bodies or migrating SQLite", () => {
  const f = fixture();
  const store = path.join(f.state, "agents/main/sessions/sessions.json");
  const transcript = path.join(f.state, "agents/main/sessions/retained.jsonl");
  const archive = path.join(f.state, "agents/main/session-sqlite-import-archive/retained.jsonl");
  write(store, { privateBody });
  fs.writeFileSync(transcript, privateBody);
  const dbPath = path.join(f.state, "state/openclaw.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(
    "PRAGMA user_version=20; CREATE TABLE migration_runs(id TEXT, status TEXT, report_json TEXT); CREATE TABLE migration_sources(migration_kind TEXT, source_path TEXT, source_sha256 TEXT, status TEXT, removed_source INTEGER, report_json TEXT);",
  );
  db.prepare("INSERT INTO migration_runs VALUES (?, ?, ?)").run(
    "deferred-plugin-migration:discord",
    "pending",
    JSON.stringify({
      pluginId: "discord",
      reason: `waiting token=${secret}`,
      command: privateBody,
      requiresStateMigration: true,
    }),
  );
  db.prepare("INSERT INTO migration_sources VALUES (?, ?, ?, ?, ?, ?)").run(
    "deferred-plugin-session-import",
    store,
    hash(store),
    "completed",
    0,
    JSON.stringify({
      pluginIds: ["discord"],
      databaseIdentity: privateBody,
      sources: [{ path: transcript, identity: { sha256: hash(transcript) } }],
      privateBody,
    }),
  );
  db.close();
  const before = hash(dbPath);
  write(path.join(f.state, "session-sqlite-migration-runs/run.json"), {
    runId: "synthetic-run",
    completedAt: "2026-09-15T00:00:00.000Z",
    targets: [
      {
        agentId: "main",
        storePath: store,
        sqlitePath: path.join(f.state, "agents/main/agent/openclaw-agent.sqlite"),
        validationBeforeArchive: "passed",
        plannedMoves: [{ kind: "transcript", sourcePath: transcript, archivePath: archive }],
        completedMoves: [],
        issues: [
          {
            code: "plugin_migration_source_retained",
            message: `waiting token=${secret}`,
            sessionKey: privateBody,
          },
        ],
      },
    ],
    privateBody,
  });
  const report = capture(f);
  expect(report.migration.sessions).toMatchObject({
    availability: "captured",
    deferred: [{ status: "pending", pluginId: "discord" }],
    imports: [
      {
        status: "completed",
        removedSource: false,
        pluginIds: ["discord"],
        sources: [{ path: transcript, sha256: hash(transcript) }],
      },
    ],
  });
  expect(report.migration.archives).toMatchObject({
    availability: "captured",
    runs: [
      { targets: [{ plannedMoveCount: 1, completedMoves: [], validationBeforeArchive: "passed" }] },
    ],
  });
  expect(hash(dbPath)).toBe(before);
  expect(fs.readFileSync(transcript, "utf8")).toBe(privateBody);
});

it("retains the custom fixture's actual Doctor module and callback identities without argv contents", () => {
  const f = fixture();
  const seeded = runNode(f, [sibling, "seed"]);
  expect(seeded.status, seeded.stderr).toBe(0);
  const doctor = path.join(f.root, "custom-plugins/memory/doctor-contract-api.mjs");
  const invoked = runNode(f, [
    "--input-type=module",
    "-e",
    `const m = await import(${JSON.stringify(pathToFileURL(doctor).href)}); m.normalizeCompatibilityConfig({cfg:{}});`,
    privateBody,
  ]);
  expect(invoked.status, invoked.stderr).toBe(0);
  const report = capture(f);
  expect(report.migration.sibling).toMatchObject({
    availability: "captured",
    registrations: [
      { surface: "doctor-module", sourceSha256: hash(doctor), updateCanary: false },
      { surface: "doctor-contract", sourceSha256: hash(doctor), updateCanary: false },
    ],
  });
  expect(report.migration.sibling.registrations[0]).not.toHaveProperty("argv");
  expect(report.migration.sibling.registrations[0]).not.toHaveProperty("value");
});

it("omits unsafe files without following state or log symlinks", () => {
  const f = fixture();
  const outside = path.join(f.root, "outside");
  fs.writeFileSync(outside, privateBody);
  fs.symlinkSync(outside, path.join(f.state, "state/openclaw.sqlite"));
  fs.symlinkSync(f.root, path.join(f.state, "session-sqlite-migration-runs"));
  fs.writeFileSync(path.join(f.root, "baseline-gateway.log"), privateBody);
  fs.symlinkSync(f.root, path.join(f.artifacts, "missing-load-path"));
  fs.symlinkSync(outside, path.join(f.artifacts, "backup-rollback-create.json"));
  fs.writeFileSync(path.join(f.artifacts, "backup-rollback.json"), "x".repeat(262145));
  const report = capture(f);
  expect(report.logs["backup-rollback-create.json"]).toBeNull();
  expect(report.omissions["backup-rollback-create.json"]).toBe("missing or unsafe file");
  expect(report.logs["backup-rollback.json"]).toBeNull();
  expect(report.omissions["backup-rollback.json"]).toBe("input exceeds cap; omitted whole");
  for (const section of ["sessions", "archives", "sibling", "doctor"]) {
    expect(report.migration[section].availability).toBe("unavailable");
  }
  for (const name of baselineGatewayLogs) {
    expect(report.logs[name]).toBeNull();
    expect(report.omissions[name]).toBe("missing or unsafe file");
  }
});

it("does not reuse sibling or startup observations when an attempt fails before fixture seeding", () => {
  const f = fixture();
  const turnLogs = ["baseline", "candidate"].flatMap((stage) =>
    ["out", "err"].map((extension) => `legacy-operator-${stage}-turn.${extension}`),
  );
  const logs = [
    "update-noop.json",
    "update-noop.err",
    ...turnLogs,
    ...cronCliLogs,
    "doctor-lint.json",
    "doctor-lint.err",
    ...nativeRecoveryLogs,
    "native-assignment-inventory-after-first-hop.json",
    "native-assignment-inventory-before-recovery.json",
    "native-assignment-inventory-after-recovery.json",
    "native-assignment-inventory-live-final.json",
    ...baselineGatewayLogs,
    "sibling-refusal-update.json",
    "sibling-refusal-status.json",
    "sibling-refusal-worker.json",
    "sibling-refusal-child.json",
    "sibling-refusal-cleanup.json",
    "legacy-operator-restored-index.json",
    "restored-index-post-update.json",
    "restored-index-candidate-import.json",
    "restored-index-rollback.json",
    "backup-rollback.json",
    "backup-rollback-create.json",
    "backup-rollback-create.json.err",
    "backup-rollback-restore.json",
    "backup-rollback-restore.json.err",
  ];
  for (const name of logs) {
    fs.mkdirSync(path.dirname(path.join(f.artifacts, name)), { recursive: true });
    fs.writeFileSync(path.join(f.artifacts, name), "previous attempt failure");
  }
  fs.writeFileSync(
    path.join(f.artifacts, "sibling-registrations.jsonl"),
    JSON.stringify({
      surface: "doctor-contract",
      stateDir: f.state,
      source: "file:///previous-attempt",
      sharedSource: "file:///previous-attempt",
      argv: [],
      sourceSha256: "a".repeat(64),
    }) + "\n",
  );
  const unsafeArtifacts = path.join(f.root, "unsafe-artifacts");
  const outsideLogs = path.join(f.root, "outside-logs");
  fs.mkdirSync(unsafeArtifacts);
  fs.mkdirSync(outsideLogs);
  fs.symlinkSync(outsideLogs, path.join(unsafeArtifacts, "missing-load-path"));
  for (const name of baselineGatewayLogs) {
    fs.writeFileSync(path.join(outsideLogs, path.basename(name)), "outside capture ownership");
  }
  const prepared = spawnSync(
    "bash",
    [
      "-c",
      [
        'source "$1"',
        "prepare_diagnostics_capture",
        'printf "owned-ready:%s\n" "${diagnostics_ready:-0}"',
        'ARTIFACT_DIR="$2"',
        "diagnostics_ready=0",
        "prepare_diagnostics_capture",
        'printf "symlink-ready:%s\n" "$diagnostics_ready"',
      ].join("; "),
      "capture-test",
      path.resolve("scripts/lib/upgrade-survivor-diagnostics.sh"),
      unsafeArtifacts,
    ],
    {
      env: { ...f.env, ARTIFACT_DIR: f.artifacts },
      encoding: "utf8",
      timeout: 10_000,
    },
  );
  expect(prepared.status, prepared.stderr).toBe(0);
  for (const name of baselineGatewayLogs) {
    expect(fs.readFileSync(path.join(outsideLogs, path.basename(name)), "utf8")).toBe(
      "outside capture ownership",
    );
  }
  expect(prepared.stdout).toBe("owned-ready:1\nsymlink-ready:0\n");
  expect(prepared.stderr).toContain("private capture setup failed");
  const report = capture(f);
  expect(report.migration.sibling.availability).toBe("unavailable");
  for (const name of logs) {
    expect(report.logs[name]).toBeNull();
  }
});

it.each([false, true])(
  "preserves the WAL database family with existing sidecars: %s",
  (sidecars) => {
    const f = fixture();
    const dbPath = path.join(f.state, "state/openclaw.sqlite");
    const database = new DatabaseSync(dbPath);
    try {
      database.exec(
        "PRAGMA journal_mode=WAL; CREATE TABLE migration_runs(id TEXT, status TEXT, report_json TEXT); CREATE TABLE migration_sources(migration_kind TEXT, source_path TEXT, source_sha256 TEXT, status TEXT, removed_source INTEGER, report_json TEXT);",
      );
      if (sidecars) {
        database.exec("PRAGMA wal_checkpoint(FULL);");
      } else {
        database.close();
      }
      expect(fs.readFileSync(dbPath)[18]).toBe(2);
      const suffixes = ["-wal", "-shm", "-journal"];
      if (!sidecars) {
        for (const suffix of suffixes) {
          expect(fs.existsSync(dbPath + suffix)).toBe(false);
        }
      }
      const files = sidecars ? [dbPath, dbPath + "-wal", dbPath + "-shm"] : [dbPath];
      const before = files.map(hash);
      const report = capture(f);
      expect(report.migration.sessions.availability).toBe("unavailable");
      expect(files.map(hash)).toEqual(before);
      if (sidecars) {
        expect(report.omissions["migration-sessions"]).toContain("omitted before native open");
      } else {
        expect(report.pluginIdentity.availability).toBe("unknown");
        for (const suffix of suffixes) {
          expect(fs.existsSync(dbPath + suffix), suffix).toBe(false);
        }
      }
      expect(fs.existsSync(dbPath + "-journal")).toBe(false);
    } finally {
      if (database.isOpen) {
        database.close();
      }
    }
  },
);
