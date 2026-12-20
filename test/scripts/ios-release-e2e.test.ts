import { spawnSync, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import {
  armPlan,
  gatewayEnv,
  IOS_RELEASE_TESTS,
  OperationError,
  parseMeasurement,
  runTrials,
  summarizeXcodeFailure,
  summarizeMeasurements,
  type TestIdentity,
  type Trial,
  type TrialDependencies,
} from "../../scripts/ios-release-e2e.js";
import { createNativeDependencies } from "../../scripts/lib/ios-release-e2e-native.js";
import { ensureGatewaySupportsRequiredFeatures } from "../../src/gateway/call-required-features.js";
import { GatewayTransportError } from "../../src/gateway/transport-error.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { evaluateWorkflow, requiredWorkflowStep } from "./ci-workflow.test-support.js";

const nativeMocks = vi.hoisted(() => ({
  command: vi.fn(),
  build: vi.fn(),
  install: vi.fn(),
  gateway: vi.fn(),
  rpc: vi.fn(),
  headroom: vi.fn(),
}));
const commandsWith = (argument: string) =>
  nativeMocks.command.mock.calls
    .map(([options]) => options)
    .filter(({ args }) => args.includes(argument));
const matching = (value: Record<string, unknown>) => expect.objectContaining(value);
const containing = (value: unknown[]) => expect.arrayContaining(value);
function expectBefore(events: string[], pairs: [string, string][]) {
  for (const [before, after] of pairs) {
    expect(events.indexOf(before)).toBeLessThan(events.indexOf(after));
  }
}
const prompt = (marker: string) => `Reply exactly with ${marker} and no other text.`;

function rpcTimeout(timeoutMs: number, requestDispatched?: boolean) {
  return new GatewayTransportError({
    kind: "timeout",
    message: "private RPC timeout",
    connectionDetails: { url: "ws://private", urlSource: "private", message: "private" },
    timeoutMs,
    ...(requestDispatched === undefined ? {} : { requestDispatched }),
  });
}
function commandFailure(code: "ETIMEDOUT" | "ABORT_ERR", processTreeState?: "live" | "unknown") {
  return Object.assign(new Error("private command failure"), {
    code,
    ...(processTreeState ? { processTreeState } : {}),
  });
}

function runtimeFixture(
  version = "26.5",
  options: {
    available?: boolean;
    os?: string;
    arch?: string;
    device?: string;
  } = {},
) {
  return {
    isAvailable: options.available ?? true,
    version,
    identifier: `com.apple.CoreSimulator.SimRuntime.${options.os ?? "iOS"}-${version.replaceAll(".", "-")}`,
    supportedArchitectures: [options.arch ?? "arm64"],
    supportedDeviceTypes:
      options.device === "none"
        ? []
        : [
            {
              identifier: `com.apple.CoreSimulator.SimDeviceType.${options.device ?? "iPhone-17-Pro"}`,
            },
          ],
  };
}

const userInput = (text: string) => ({ role: "user", content: [{ type: "input_text", text }] });
const setupPlans: Record<
  string,
  readonly [number, "success" | "timeout" | "failure" | "cancel", boolean?]
> = {
  "setup-code-rpc-timeout": [60_000, "timeout"],
  "setup-code-fast-success": [1_000, "success"],
  "setup-code-slow-success": [35_000, "success"],
  "setup-code-join-success": [11_000, "success"],
  "setup-code-join-observer-failure-success": [11_000, "success"],
  "setup-code-join-failure": [11_000, "failure"],
  "setup-code-join-cancel": [11_000, "cancel"],
  "setup-code-auth-timeout": [60_000, "timeout", false],
};
vi.mock("../../scripts/lib/managed-child-process.mjs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../scripts/lib/managed-child-process.mjs")>()),
  runManagedCommand: nativeMocks.command,
}));
vi.mock("../../scripts/lib/ios-release-e2e-build.js", () => ({
  prepareIOSReleaseNativeBuild: nativeMocks.build,
}));
vi.mock("../../scripts/lib/ios-release-gateway.js", () => ({
  prepareIOSReleaseGateway: nativeMocks.install,
}));
vi.mock("../../scripts/lib/ios-simulator-headroom.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../scripts/lib/ios-simulator-headroom.js")>()),
  waitForIOSSimulatorHeadroom: nativeMocks.headroom,
}));
vi.mock("../helpers/openclaw-test-instance.js", () => ({
  createOpenClawTestInstance: nativeMocks.gateway,
}));
vi.mock("../../src/gateway/call.js", () => ({ callGateway: nativeMocks.rpc }));

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  Object.values(nativeMocks).forEach((mock) => mock.mockReset());
});

function result(
  test: string = IOS_RELEASE_TESTS[0],
  overrides: Record<string, unknown> = {},
  bundleOverrides: Record<string, unknown> = {},
) {
  const testCase = {
    nodeType: "Test Case",
    nodeIdentifier: `${test.split("/").slice(1).join("/")}()`,
    result: "Passed",
    ...overrides,
  };
  const suite = { nodeType: "Test Suite", children: [testCase] };
  const bundle = {
    nodeType: "UI test bundle",
    name: test.split("/")[0],
    children: [suite],
    ...bundleOverrides,
  };
  return { testNodes: [{ nodeType: "Test Plan", children: [bundle] }] };
}

function expectFailedTrial(
  report: Awaited<ReturnType<typeof runTrials>>,
  error: string,
  diagnostics?: Partial<Trial["diagnostics"][number]>[],
  statuses: ("passed" | "failed")[] = [],
) {
  const tests = statuses.map((status, index) => ({ test: IOS_RELEASE_TESTS[index], status }));
  expectTrial(report, {
    status: "failed",
    errors: [error],
    tests,
    ...(diagnostics ? { diagnostics } : {}),
  });
}
function expectTrial(
  report: Awaited<ReturnType<typeof runTrials>>,
  fields: Record<string, unknown>,
) {
  expect(report.trials).toMatchObject([fields]);
}

const fixtureEvidence = (fields: Record<string, unknown>) => [matching(fields)];
const expectFixtures = (proof: Record<string, unknown>, fields: Record<string, unknown>) =>
  expect(proof.fixtures).toEqual(fixtureEvidence(fields));
const rpcEvidence = (responseReceived: boolean) =>
  matching({
    attempts: 1,
    authenticated: true,
    dispatchEntered: true,
    responseReceived,
    timings: matching({
      authenticatedMs: expect.any(Number),
      dispatchEnteredMs: expect.any(Number),
      ...(responseReceived ? { responseReceivedMs: expect.any(Number) } : {}),
      elapsedMs: expect.any(Number),
    }),
  });

type Diagnostic = Trial["diagnostics"][number];
const diagnostic = (
  operation: Diagnostic["operation"],
  code: Diagnostic["code"],
  extra: Partial<Diagnostic> = {},
) => ({ operation, code, ...extra });
function preparationFailure(
  operation: Diagnostic["operation"],
  code: Diagnostic["code"],
  extra: Partial<Diagnostic> = {},
) {
  return {
    status: "failed",
    tests: [],
    errors: [
      code === "timeout"
        ? "preparation-timeout"
        : code === "cancelled"
          ? "cancelled"
          : "preparation-failed",
    ],
    diagnostics: [diagnostic(operation, code, extra)],
  };
}

it.each([false, true])(
  "writes a failure proof for an impossible target with client source=%s",
  (compatibility) => {
    const output = path.join(tempDirs.make("ios-release-e2e-cli-"), "proof.json");
    const targetSha = "0".repeat(40);
    const child = spawnSync(
      process.execPath,
      [
        "--import",
        "./scripts/tsx.mjs",
        "scripts/ios-release-e2e.ts",
        "--mode",
        "stock",
        "--target-sha",
        targetSha,
        "--output",
        output,
        ...(compatibility
          ? [
              "--candidate-root",
              ".openclaw/tmp/missing-candidate",
              "--harness-sha",
              "1".repeat(40),
              "--client-root",
              ".",
              "--client-sha",
              "2".repeat(40),
              "--client-release-tag",
              "v2026.11.1",
            ]
          : []),
      ],
      { encoding: "utf8", timeout: 15_000 },
    );
    expect([child.error, child.signal, child.status], child.stderr).toEqual([undefined, null, 1]);
    const proof = JSON.parse(readFileSync(output, "utf8"));
    expect(proof).toMatchObject({
      targetSha,
      mode: "stock",
      status: "failed",
      trials: [],
      errors: ["gate-setup-failed"],
    });
    expect([proof.gatewayInstallMs, proof.nativeBuildMs]).toEqual([undefined, undefined]);
    expect(proof.client).toEqual(
      compatibility
        ? {
            kind: "stable-release-source-rebuild",
            clientSha: "2".repeat(40),
            releaseTag: "v2026.11.1",
          }
        : undefined,
    );
  },
);

it.each([
  ["candidate root without compatibility", ["--candidate-root", "."]],
  ["harness SHA without compatibility", ["--harness-sha", "1".repeat(40)]],
  ["root only", ["--client-root", "."]],
  ["SHA only", ["--client-sha", "2".repeat(40)]],
  ["tag only", ["--client-release-tag", "v2026.11.1"]],
  ["missing tag", ["--client-root", ".", "--client-sha", "2".repeat(40)]],
  [
    "short SHA",
    ["--client-root", ".", "--client-sha", "123", "--client-release-tag", "v2026.11.1"],
  ],
  [
    "branch tag",
    ["--client-root", ".", "--client-sha", "2".repeat(40), "--client-release-tag", "main"],
  ],
  [
    "prerelease tag",
    [
      "--client-root",
      ".",
      "--client-sha",
      "2".repeat(40),
      "--client-release-tag",
      "v2026.11.1-beta.1",
    ],
  ],
])("rejects invalid client CLI identity: %s", (_name, args) => {
  const output = path.join(tempDirs.make("ios-release-e2e-client-cli-"), "proof.json");
  const child = spawnSync(
    process.execPath,
    [
      "--import",
      "./scripts/tsx.mjs",
      "scripts/ios-release-e2e.ts",
      "--target-sha",
      "0".repeat(40),
      "--output",
      output,
      ...args,
    ],
    { encoding: "utf8", timeout: 15_000 },
  );
  expect([child.error, child.signal, child.status], child.stderr).toEqual([undefined, null, 1]);
  expect(existsSync(output)).toBe(false);
});

describe("sampled simulator-tree footprint", () => {
  const sample = { processes: 80, bytes: 1024, cpu: 1.5 };
  it("keeps only public measurement fields and reports a sampled maximum", () => {
    expect(parseMeasurement({ ...sample, udid: "private" })).toEqual(sample);
    expect(
      summarizeMeasurements(
        [
          { ...sample, atMs: 0 },
          { ...sample, bytes: 2048, atMs: 1000 },
        ],
        0,
        1800,
      ),
    ).toMatchObject({
      complete: true,
      peakBytes: 2048,
      metric: "simulator-tree-phys-footprint",
      window: "boot-complete-test",
    });
  });
  it.each([{}])("rejects invalid samples %j", (value) => {
    expect(() => parseMeasurement(value)).toThrow();
  });
  it("fails missing samples, errors, and uncovered beginning/end gaps", () => {
    const samples = [
      { ...sample, atMs: 0 },
      { ...sample, atMs: 1000 },
    ];
    expect(summarizeMeasurements([], 0, 1000).complete).toBe(false);
    expect(summarizeMeasurements(samples, 1, 1000).complete).toBe(false);
    expect(summarizeMeasurements(samples, 0, 5000)).toMatchObject({ complete: false, gapCount: 1 });
    expect(
      summarizeMeasurements(
        samples.map((row) => Object.assign({}, row, { atMs: row.atMs + 4000 })),
        0,
        5000,
      ).complete,
    ).toBe(false);
  });
});

function fixture(
  options: {
    fail?: "test" | "cleanup";
    measure?: boolean;
    invalidMeasurement?: boolean;
    cancel?: boolean;
    firstMeasurement?: { ms: number; error?: "ETIMEDOUT" | "ABORT_ERR" };
  } = {},
) {
  let time = 0;
  const abort = new AbortController();
  const trace: string[] = [];
  let wake: (() => void) | undefined;
  const deps: TrialDependencies = {
    signal: abort.signal,
    now: () => time,
    measure: options.measure ?? false,
    wait: (_ms, signal) =>
      new Promise<void>((resolve, reject) => {
        wake = () => {
          time += 1000;
          resolve();
        };
        signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
      }),
    create: vi.fn(async (arm, index) => {
      trace.push(`create:${index}:${arm}`);
      return {
        prepare: async () => {
          trace.push(`prepare:${index}`);
          time += 100;
        },
        test: async (test: TestIdentity) => {
          trace.push(`test:${index}:${test}`);
          if (options.measure && !options.invalidMeasurement) {
            wake?.();
            await new Promise<void>((resolve) => {
              setImmediate(resolve);
            });
          }
          time += 10;
          if (options.cancel) {
            abort.abort();
          }
          if (index === 1 && options.fail === "test") {
            throw Object.assign(new Error("private timeout diagnostics"), { code: "ETIMEDOUT" });
          }
          return result(test);
        },
        measure: async () => {
          if (options.firstMeasurement && !trace.includes(`measure:${index}`)) {
            time += options.firstMeasurement.ms;
            trace.push(`measure:${index}`);
            if (options.firstMeasurement.error) {
              throw commandFailure(options.firstMeasurement.error);
            }
          } else {
            trace.push(`measure:${index}`);
          }
          return options.invalidMeasurement ? {} : { processes: 80, bytes: 1024, cpu: 1 };
        },
        cleanup: async () => {
          trace.push(`cleanup:${index}`);
          time += 5;
          if (options.fail === "cleanup") {
            throw new Error("private cleanup diagnostics");
          }
        },
      };
    }),
  };
  return { deps, trace };
}

describe("fresh trial ownership", () => {
  it("runs live pairing and the independent reader test on one prepared simulator", async () => {
    const { deps, trace } = fixture();
    const report = await runTrials("stock", deps);
    expect(report.complete).toBe(true);
    expect(report.trials).toEqual(
      fixtureEvidence({
        status: "passed",
        tests: IOS_RELEASE_TESTS.map((test) => ({ test, status: "passed", ms: 10 })),
        preparationMs: 100,
        testMs: 20,
        totalMs: 125,
      }),
    );
    expect(deps.create).toHaveBeenCalledExactlyOnceWith("stock", 1);
    expect(trace).toEqual([
      "create:1:stock",
      "prepare:1",
      ...IOS_RELEASE_TESTS.map((test) => `test:1:${test}`),
      "cleanup:1",
    ]);
  });
  it("retains all eight fresh arms in fixed AB BA AB BA order after a failed arm", async () => {
    const { deps, trace } = fixture({ fail: "test", measure: true });
    const report = await runTrials("compare", deps);
    const order = ["stock", "simslim", "simslim", "stock", "stock", "simslim", "simslim", "stock"];
    expect(armPlan("compare").map(({ arm }) => arm)).toEqual(order);
    expect(report.trials.map(({ arm }) => arm)).toEqual(order);
    expect(deps.create).toHaveBeenCalledTimes(8);
    expect(report.trials[0]).toMatchObject({
      status: "failed",
      errors: ["test-timeout"],
      tests: [{ test: IOS_RELEASE_TESTS[0], status: "failed" }],
    });
    expect(
      report.trials
        .slice(1)
        .every((trial) => trial.status === "passed" && trial.tests.length === 2),
    ).toBe(true);
    expect(trace.filter((entry) => entry.startsWith("cleanup:"))).toHaveLength(8);
    for (let index = 1; index < 8; index++) {
      expect(trace.indexOf(`cleanup:${index}`)).toBeLessThan(trace.indexOf(`prepare:${index + 1}`));
    }
    expect(JSON.stringify(report)).not.toContain("private");
  });
  it("refuses comparison without a meter", async () => {
    const { deps } = fixture();
    await expect(runTrials("compare", deps)).rejects.toThrow("comparison-meter-required");
    expect(deps.create).not.toHaveBeenCalled();
  });
  it("joins the collector and fails incomplete measurement without discarding the trial", async () => {
    const { deps, trace } = fixture({ measure: true, invalidMeasurement: true });
    const report = await runTrials("stock", deps);
    expect(report.trials[0]).toMatchObject({
      status: "failed",
      measurement: { errors: 1, complete: false },
    });
    expect(trace.indexOf("prepare:1")).toBeLessThan(trace.indexOf("measure:1"));
    expect(trace.indexOf("measure:1")).toBeLessThan(trace.indexOf("cleanup:1"));
  });
  it.each([
    { ms: 4250, error: undefined },
    { ms: 5000, error: "ETIMEDOUT" as const },
    { ms: 5000, error: "ABORT_ERR" as const },
  ])(
    "records delayed and failed measurement calls without changing the gap gate: %j",
    async (firstMeasurement) => {
      const { deps } = fixture({ measure: true, firstMeasurement });
      const { trials } = await runTrials("stock", deps);
      const trial = trials[0];
      if (!trial) {
        throw new Error("Expected the measured stock trial");
      }
      expect(trial.timing?.measurements[0]).toEqual({
        scheduledAtMs: 0,
        startedAtMs: 0,
        endedAtMs: firstMeasurement.ms,
        outcome: firstMeasurement.error ? "failed" : "passed",
        ...(firstMeasurement.error
          ? { code: firstMeasurement.error === "ETIMEDOUT" ? "timeout" : "cancelled" }
          : {}),
      });
      expect(trial.timing?.measurements[1]).toMatchObject({
        scheduledAtMs: 1000,
        startedAtMs: firstMeasurement.ms + 1000,
      });
      expect(trial.timing?.tests).toEqual([
        {
          test: IOS_RELEASE_TESTS[0],
          startedAtMs: firstMeasurement.ms,
          endedAtMs: firstMeasurement.ms + 1010,
        },
        {
          test: IOS_RELEASE_TESTS[1],
          startedAtMs: firstMeasurement.ms + 1010,
          endedAtMs: firstMeasurement.ms + 2020,
        },
      ]);
      expect(trial.measurement).toMatchObject({
        errors: firstMeasurement.error ? 1 : 0,
        gapCount: 1,
        complete: false,
      });
      expect(trial.errors).toEqual(["incomplete-measurement"]);
      expect(JSON.stringify(trial.timing)).not.toContain("private");
    },
  );
  it("bounds call diagnostics while keeping serial sampling and joining cancellation", async () => {
    let now = 0;
    let calls = 0;
    let active = 0;
    let maxActive = 0;
    let cleaned = false;
    const abort = new AbortController();
    const report = await runTrials("stock", {
      measure: true,
      signal: abort.signal,
      now: () => now,
      wait: async (ms) => {
        now += ms;
      },
      create: async () => ({
        prepare: async () => {},
        test: async (test) => {
          await new Promise<void>((resolve) => {
            abort.signal.addEventListener("abort", () => resolve(), { once: true });
          });
          return result(test);
        },
        measure: async () => {
          active++;
          maxActive = Math.max(maxActive, active);
          await Promise.resolve();
          if (++calls === 4100) {
            abort.abort();
          }
          active--;
          return { processes: 1, bytes: 1024, cpu: 0 };
        },
        cleanup: async () => {
          cleaned = active === 0;
        },
      }),
    });
    const trial = report.trials[0];
    if (!trial) {
      throw new Error("Expected the cancelled stock trial");
    }
    expect(trial.timing?.measurements).toHaveLength(4096);
    expect(trial.timing?.droppedMeasurements).toBe(4);
    expect(trial.measurement?.samples).toHaveLength(4100);
    expect(maxActive).toBe(1);
    expect(cleaned).toBe(true);
    expect(report.complete).toBe(false);
  });
  it("stops after unconfirmed cleanup or cancellation, retaining the failed run", async () => {
    for (const options of [{ fail: "cleanup" as const }, { cancel: true }]) {
      const { deps, trace } = fixture(options);
      const report = await runTrials("stock", deps);
      expect(report.complete).toBe(false);
      expect(report.trials).toHaveLength(1);
      expect(report.trials[0]?.status).toBe("failed");
      expect(trace).toContain("cleanup:1");
      if ("cancel" in options && options.cancel) {
        expect(trace.filter((entry) => entry.startsWith("test:"))).toEqual([
          `test:1:${IOS_RELEASE_TESTS[0]}`,
        ]);
      }
    }
  });
});

describe("release qualification workflow authority", () => {
  const workflow = parse(readFileSync(".github/workflows/ios-release-e2e.yml", "utf8"));
  const release = parse(readFileSync(".github/workflows/ios-store-release.yml", "utf8"));
  const gatewayPreparation = parse(
    readFileSync(".github/actions/prepare-mobile-release-gateway/action.yml", "utf8"),
  );
  describe.each(["ios", "android"])("%s stable Gateway selection", (platform) => {
    const selectionArtifact = {
      id: 456,
      name: `${platform}-release-gateway-selection-123`,
      expired: false,
      workflow_run: { id: 123, head_sha: "a".repeat(40) },
    };
    const pin = (run: Partial<typeof selectionArtifact.workflow_run>) => ({
      ...selectionArtifact,
      workflow_run: { ...selectionArtifact.workflow_run, ...run },
    });
    const reuseSelection = { create: "false", "artifact-id": "456" };
    const invalidPin = "expired or belongs to another source/run";
    async function findGatewaySelection(
      attempt: number,
      artifacts: (typeof selectionArtifact)[],
      outputs: Map<string, string>,
      apiFailure?: Error,
    ) {
      const { runInNewContext } = await import("node:vm");
      const step = gatewayPreparation.runs.steps.find(
        (candidate: { id?: string }) => candidate.id === "gateway-selection",
      );
      const listWorkflowRunArtifacts = vi.fn();
      const paginate = apiFailure
        ? vi.fn().mockRejectedValue(apiFailure)
        : vi.fn().mockResolvedValue(artifacts);
      const execution: unknown = runInNewContext(`(async () => { ${step.with.script} })()`, {
        github: { rest: { actions: { listWorkflowRunArtifacts } }, paginate },
        context: { repo: { owner: "openclaw", repo: "openclaw" }, runId: 123 },
        core: { setOutput: (name: string, value: string) => outputs.set(name, value) },
        process: {
          env: {
            GITHUB_RUN_ATTEMPT: String(attempt),
            TARGET_SHA: selectionArtifact.workflow_run.head_sha,
            SELECTION_ARTIFACT_NAME: selectionArtifact.name,
          },
        },
      });
      await execution;
      expect(paginate).toHaveBeenCalledWith(listWorkflowRunArtifacts, {
        owner: "openclaw",
        repo: "openclaw",
        run_id: 123,
        name: selectionArtifact.name,
        per_page: 100,
      });
    }
    it.each([
      ["new workflow run", 1, [], { create: "true", "artifact-id": "" }],
      ["existing first-attempt selection", 1, [selectionArtifact], reuseSelection],
      ["workflow rerun", 2, [selectionArtifact], reuseSelection],
    ])("preserves the Gateway selection for %s", async (_name, attempt, artifacts, expected) => {
      const outputs = new Map<string, string>();
      await findGatewaySelection(attempt, artifacts, outputs);
      expect(Object.fromEntries(outputs)).toEqual(expected);
    });
    it.each([
      ["missing rerun pin", [], "no saved stable Gateway selection"],
      ["expired pin", [{ ...selectionArtifact, expired: true }], invalidPin],
      [
        "duplicate pins",
        [selectionArtifact, selectionArtifact],
        "Multiple stable Gateway selections",
      ],
      ["different source", [pin({ head_sha: "b".repeat(40) })], invalidPin],
      ["different run", [pin({ id: 124 })], invalidPin],
    ])("rejects %s without authorizing a new selection", async (_name, artifacts, error) => {
      const outputs = new Map<string, string>();
      await expect(findGatewaySelection(2, artifacts, outputs)).rejects.toThrow(error);
      expect(outputs.size).toBe(0);
    });
    it("fails artifact lookup errors without treating the pin as missing", async () => {
      const outputs = new Map<string, string>();
      await expect(
        findGatewaySelection(1, [], outputs, new Error("artifact API unavailable")),
      ).rejects.toThrow("artifact API unavailable");
      expect(outputs.size).toBe(0);
    });
  });
  it("preserves platform selection identity and the installation-clock boundary", () => {
    const steps = gatewayPreparation.runs.steps;
    expect(gatewayPreparation.runs.using).toBe("composite");
    expect(gatewayPreparation.inputs["artifact-name"].required).toBe(true);
    expect(gatewayPreparation.inputs["record-install-clock"].default).toBe("false");
    expect(gatewayPreparation.outputs["install-start-epoch"].value).toBe(
      "${{ steps.install-start.outputs.epoch }}",
    );
    const [find, restore, clock, setup, prepare, save] = steps;
    expect(find.uses).toBe("actions/github-script@3a2844b7e9c422d3c10d287c895573f7108da1b3");
    expect(find.env.SELECTION_ARTIFACT_NAME).toBe("${{ inputs.artifact-name }}");
    expect(restore.uses).toBe("actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333");
    expect(restore.if).toBe("steps.gateway-selection.outputs.artifact-id != ''");
    expect(restore.with).toEqual({
      "artifact-ids": "${{ steps.gateway-selection.outputs.artifact-id }}",
      "github-token": "${{ github.token }}",
      "run-id": "${{ github.run_id }}",
      path: "${{ env.GATEWAY_SELECTION_DIR }}",
      "digest-mismatch": "error",
    });
    expect(clock).toMatchObject({
      id: "install-start",
      if: "inputs.record-install-clock == 'true'",
      shell: "bash",
    });
    expect(setup).toMatchObject({
      uses: "./.github/actions/setup-node-env",
      with: { "node-version": "24.24.0", "install-bun": "false", "cache-mode": "off" },
    });
    expect(prepare.env).toEqual({
      GH_TOKEN: "${{ github.token }}",
      RESTORED_SELECTION: "${{ steps.gateway-selection.outputs.artifact-id != '' }}",
    });
    expect(prepare.shell).toBe("bash");
    for (const filename of ["selection.json", "package.json", "package-lock.json"]) {
      expect(prepare.run).toContain(`test -f "$GATEWAY_SELECTION_DIR/${filename}"`);
    }
    expect(prepare.run).toContain(
      '--target-sha "$TARGET_SHA" --selection-dir "$GATEWAY_SELECTION_DIR"',
    );
    expect(save.uses).toBe("actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9");
    expect(save.if).toBe("steps.gateway-selection.outputs.create == 'true'");
    expect(save.with).toEqual({
      name: "${{ inputs.artifact-name }}",
      path:
        ["selection.json", "package.json", "package-lock.json"]
          .map((filename) => `\${{ env.GATEWAY_SELECTION_DIR }}/${filename}`)
          .join("\n") + "\n",
      "if-no-files-found": "error",
      "retention-days": 30,
    });
    for (const platform of ["ios", "android"]) {
      const selected = parse(readFileSync(`.github/workflows/${platform}-release-e2e.yml`, "utf8"));
      const call = requiredWorkflowStep(
        selected.jobs.qualify.steps,
        "Prepare stable Gateway selection",
      );
      expect(call.id).toBe("gateway-preparation");
      expect(call.uses).toBe("./.github/actions/prepare-mobile-release-gateway");
      expect(call.with).toEqual({
        "artifact-name": `${platform}-release-gateway-selection-\${{ github.run_id }}`,
        ...(platform === "ios" ? { "record-install-clock": "true" } : {}),
      });
      if (platform === "ios") {
        expect(call.if).toBe("inputs.client_sha == '' && inputs.capability_fidelity != true");
        const capabilityNode = requiredWorkflowStep(
          selected.jobs.qualify.steps,
          "Prepare capability Node environment",
        );
        expect(capabilityNode.if).toBe("inputs.capability_fidelity");
        expect(capabilityNode.uses).toBe("./.github/actions/setup-node-env");
        expect(capabilityNode.with).toEqual({
          "node-version": "24.24.0",
          "install-bun": "false",
          "cache-mode": "off",
        });
      }
    }
    const finish = requiredWorkflowStep(
      workflow.jobs.qualify.steps,
      "Complete sanitized timing proof",
    );
    expect(finish.env.INSTALL_START).toBe(
      "${{ steps.gateway-preparation.outputs.install-start-epoch }}",
    );
    expect(finish.env.INSTALL_END).toBe("${{ steps.install-end.outputs.epoch }}");
    expect(
      requiredWorkflowStep(
        workflow.jobs.qualify.steps,
        "Finish shared toolchain installation clock",
      ).if,
    ).toBeUndefined();
  });
  it.each([
    ["manual current revision", {}, true],
    ["manual arbitrary target", { target: "b".repeat(40) }, false],
    ["invalid SHA", { target: "main" }, false],
    ["invalid mode", { mode: "unknown" }, false],
    ["functional pair", { capabilities: true, mode: "compare" }, true],
    ["non-manual functional pair", { capabilities: true, mode: "compare", event: "push" }, false],
    [
      "functional pair with a stable client",
      { capabilities: true, mode: "compare", client: "b".repeat(40) },
      false,
    ],
  ])("checks %s before checkout", (_name, options, admitted) => {
    const root = tempDirs.make("ios-e2e-workflow-authority-");
    const output = path.join(root, "outputs");
    const sha = "a".repeat(40);
    const target = "target" in options ? options.target : sha;
    const repository = "openclaw/openclaw";
    const ref = "refs/heads/main";
    const first = workflow.jobs.qualify.steps[0];
    expect(first.id).toBe("start");
    const execution = spawnSync("/bin/bash", ["-c", first.run], {
      encoding: "utf8",
      env: {
        ...process.env,
        RUNNER_TEMP: root,
        GITHUB_ENV: path.join(root, "env"),
        GITHUB_OUTPUT: output,
        GITHUB_SHA: sha,
        GITHUB_REPOSITORY: repository,
        GITHUB_REF: ref,
        GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/ios-release-e2e.yml@${ref}`,
        GITHUB_EVENT_NAME: "event" in options ? options.event : "workflow_dispatch",
        TARGET_SHA: target,
        CLIENT_SHA: "client" in options ? options.client : "",
        CLIENT_RELEASE_TAG: "client" in options ? "v2026.12.1" : "",
        E2E_MODE: "mode" in options ? options.mode : "stock",
        CAPABILITY_FIDELITY: "capabilities" in options && options.capabilities ? "1" : "0",
      },
    });
    expect(execution.status === 0).toBe(admitted);
    const clocks = Object.fromEntries(
      readFileSync(output, "utf8")
        .trim()
        .split("\n")
        .map((line) => line.split("=")),
    );
    expect(Number(clocks["capability-deadline-ms"]) - Number(clocks.epoch) * 1000).toBe(
      75 * 60_000,
    );
    expect(workflow.on.workflow_call.inputs.capability_fidelity).toBeUndefined();
    expect(readFileSync(path.join(root, "env"), "utf8")).toContain(
      `GATEWAY_SELECTION_DIR=${root}/ios-release-gateway-selection\n`,
    );
    const proof = JSON.parse(readFileSync(path.join(root, "ios-release-e2e-proof.json"), "utf8"));
    expect(proof).toMatchObject({ status: "failed", trials: [] });
  });
  it("bounds capability setup and finalization within the workflow deadline", () => {
    const context = { inputs: { capability_fidelity: true, client_sha: "", mode: "compare" } };
    let setupMinutes = 0;
    for (const step of workflow.jobs.qualify.steps) {
      if (step.name === "Run native qualification") {
        break;
      }
      const admitted =
        !step.if ||
        evaluateWorkflow(step.if.startsWith("${{") ? step.if : `\${{ ${step.if} }}`, context);
      if (!admitted) {
        continue;
      }
      const limit =
        typeof step["timeout-minutes"] === "number"
          ? step["timeout-minutes"]
          : evaluateWorkflow(step["timeout-minutes"], context);
      expect(Number.isInteger(limit) && limit > 0 && limit <= 20, step.name).toBe(true);
      setupMinutes += limit;
    }
    expect(setupMinutes).toBeLessThanOrEqual(70);
    for (const name of ["Complete sanitized timing proof", "Upload sanitized proof only"]) {
      const step = requiredWorkflowStep(workflow.jobs.qualify.steps, name);
      expect(evaluateWorkflow(step["timeout-minutes"], context)).toBeLessThanOrEqual(5);
    }
  });

  it("isolates App Store qualification from the release checkout before accessing signing assets", () => {
    const releaseJob = release.jobs.release;
    const qualification = release.jobs[releaseJob.needs];
    expect(qualification).toMatchObject({
      uses: "./.github/workflows/ios-release-e2e.yml",
      permissions: { actions: "read", contents: "read" },
      with: { target_sha: "${{ github.sha }}", mode: "stock" },
    });
    expect(qualification.secrets).toBeUndefined();
    expect(qualification["continue-on-error"]).toBeUndefined();
    expect(releaseJob["continue-on-error"]).toBeUndefined();

    const steps = releaseJob.steps;
    expect(
      steps.some((step: { run?: string }) => step.run?.includes("scripts/ios-release-e2e.ts")),
    ).toBe(false);
    const signingStep = requiredWorkflowStep(steps, "Create apps-signing read token");
    const uploadStep = requiredWorkflowStep(steps, "Prepare and upload iOS release");
    const signing = steps.indexOf(signingStep);
    const upload = steps.indexOf(uploadStep);
    expect(signing).toBeGreaterThan(-1);
    expect(upload).toBeGreaterThan(signing);
    for (const step of [steps[signing], steps[upload]]) {
      expect(step.if).toBeUndefined();
      expect(step["continue-on-error"]).toBeUndefined();
    }
    const recovery = requiredWorkflowStep(steps, "Retain release plan and notes");
    for (const outcome of ["skipped", "success", "failure", "cancelled"] as const) {
      expect(
        evaluateWorkflow(`\${{ ${recovery.if} }}`, {
          eventName: "workflow_dispatch",
          failed: true,
          steps: { [steps[upload].id]: { outputs: {}, outcome } },
        }),
      ).toBe(outcome !== "skipped");
    }
    expect(recovery.with["if-no-files-found"]).toBe("error");
    expect(workflow.permissions).toEqual({ actions: "read", contents: "read" });
    expect(workflow.jobs.qualify["runs-on"]).toBe("xcode-27-xlarge");
    expect(workflow.jobs.qualify.environment).toBeUndefined();
    expect(workflow.on.workflow_dispatch.inputs.target_sha).toMatchObject({
      type: "string",
      default: "",
    });
    expect(workflow.jobs.qualify.env.TARGET_SHA).toBe("${{ inputs.target_sha || github.sha }}");
  });
  it("provisions exact candidate Node before cache-free toolchain verification", () => {
    const steps = workflow.jobs.qualify.steps;
    const prepare = requiredWorkflowStep(steps, "Prepare candidate Gateway toolchain");
    const candidate = "inputs.client_sha != ''";
    expect(steps[steps.indexOf(prepare) - 1]).toMatchObject({
      if: candidate,
      uses: "actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1",
      with: { "node-version": "24.24.0", "package-manager-cache": false },
    });
    expect(prepare).toMatchObject({
      if: candidate,
      uses: "./.github/actions/setup-node-env",
      with: { "node-version": "24.24.0", "install-bun": "false", "cache-mode": "off" },
    });
  });
  it("fails missing target harnesses and uses a step-scoped compare binary", () => {
    const steps = workflow.jobs.qualify.steps;
    const checkout = steps.find((step: { uses?: string }) =>
      step.uses?.startsWith("actions/checkout@"),
    );
    expect(checkout.with.ref).toBe("${{ github.sha }}");
    expect(checkout.with["persist-credentials"]).toBe(false);
    const verify = steps.find((step: { name: string }) => step.name.startsWith("Verify target"));
    expect(verify.run).toContain('[[ "$(git rev-parse HEAD)" == "$GITHUB_SHA" ]]');
    expect(verify.run).toContain("test -f scripts/ios-release-e2e.ts");
    expect(verify.if).toBeUndefined();
    expect(workflow.jobs.qualify.env.OPENCLAW_CI_SIMSLIM_BINARY).toBeUndefined();
    const upload = requiredWorkflowStep(steps, "Upload sanitized proof only");
    expect(upload.if).toBe("always()");
    expect(upload.with.path.trim().split(/\r?\n/u)).toEqual([
      "${{ runner.temp }}/ios-release-e2e-proof.json",
      "${{ runner.temp }}/ios-resource-timeline.jsonl",
    ]);
    expect(upload.with.name).toBe(
      "${{ inputs.capability_fidelity && 'ios-simulator-capabilities' || format('ios-release-e2e-{0}', inputs.mode) }}-${{ github.run_id }}-${{ github.run_attempt }}",
    );
  });
  it.each([
    { flow: "qualification", enabled: true },
    { flow: "qualification", enabled: false },
    { flow: "qualification", enabled: false, capabilities: true },
    { flow: "screenshots", enabled: true },
    { flow: "screenshots", enabled: false },
    { flow: "screenshots", enabled: false, startupProbe: true },
  ])(
    "runs $flow with optional resource diagnostics=$enabled without masking failure",
    ({ flow, enabled, startupProbe = false, capabilities = false }) => {
      const diagnostics = enabled || startupProbe;
      const selected = flow === "qualification" ? workflow : release;
      expect(selected.on.workflow_dispatch.inputs.resource_diagnostics).toMatchObject({
        type: "boolean",
        default: true,
      });
      expect(workflow.on.workflow_call.inputs.resource_diagnostics).toMatchObject({
        type: "boolean",
        default: true,
      });
      const step = requiredWorkflowStep(
        flow === "qualification" ? workflow.jobs.qualify.steps : release.jobs.screenshots.steps,
        flow === "qualification"
          ? "Run native qualification"
          : "Capture iPhone, iPad, and Watch screenshots",
      );
      const root = tempDirs.make("ios-workflow-resource-diagnostics-");
      const scripts = path.join(root, "scripts");
      const bin = path.join(root, "bin");
      mkdirSync(scripts);
      mkdirSync(bin);
      writeFileSync(
        path.join(scripts, "ios-resource-timeline.mjs"),
        readFileSync("scripts/ios-resource-timeline.mjs"),
      );
      writeFileSync(path.join(scripts, "tsx.mjs"), "export {};\n");
      const workload = path.join(
        scripts,
        capabilities ? "ios-simulator-capabilities.ts" : "ios-release-e2e.ts",
      );
      writeFileSync(
        workload,
        `
const fs = require("node:fs");
fs.writeFileSync(process.env.FIXTURE_RECORD, JSON.stringify({
  pid: process.pid,
  stepPid: Number(process.env.FIXTURE_STEP_PID),
  args: process.argv.slice(2),
  diagnostics: process.env.OPENCLAW_IOS_RESOURCE_DIAGNOSTICS,
  snapshots: process.env.OPENCLAW_SNAPSHOT_DIAGNOSTICS,
  startupProbe: process.env.OPENCLAW_SNAPSHOT_STARTUP_PROBE,
  deviceFamily: process.env.OPENCLAW_SNAPSHOT_DEVICE_FAMILY,
  skipWatch: process.env.OPENCLAW_SNAPSHOT_SKIP_WATCH,
  phasePath: process.env.OPENCLAW_IOS_RESOURCE_PHASE_PATH,
}));
process.exitCode = 23;
`,
      );
      const pnpm = path.join(bin, "pnpm");
      writeFileSync(pnpm, '#!/bin/sh\nexec "$FIXTURE_NODE" "$FIXTURE_WORKLOAD" "$@"\n');
      chmodSync(pnpm, 0o755);
      const stepEnv = Object.fromEntries(
        Object.entries(step.env as Record<string, string>).map(([key, value]) => [
          key,
          value.startsWith("${{")
            ? String(
                evaluateWorkflow(value, {
                  eventName: "workflow_dispatch",
                  inputs: { resource_diagnostics: enabled, startup_probe: startupProbe },
                  steps: {
                    simslim: { outputs: { binary: "" } },
                    start: { outputs: { "capability-deadline-ms": "1800000000000" } },
                  },
                }),
              )
            : value,
        ]),
      );
      const record = path.join(root, "observed.json");
      const proof = path.join(root, "proof.json");
      const gateway = path.join(root, "gateway");
      const target = "a".repeat(40);
      const execution = spawnSync("/bin/bash", ["-c", `export FIXTURE_STEP_PID=$$\n${step.run}`], {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          ...stepEnv,
          PATH: `${bin}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}`,
          FIXTURE_NODE: process.execPath,
          FIXTURE_WORKLOAD: workload,
          FIXTURE_RECORD: record,
          RUNNER_TEMP: root,
          PROOF_PATH: proof,
          GATEWAY_SELECTION_DIR: gateway,
          TARGET_SHA: target,
          E2E_MODE: "stock",
          CAPABILITY_FIDELITY: capabilities ? "1" : "0",
          CAPABILITY_DEADLINE_MS: "1800000000000",
        },
      });
      expect(execution.status, execution.stderr).toBe(23);
      const observed = JSON.parse(readFileSync(record, "utf8"));
      if (capabilities) {
        expect(observed.pid).toBe(observed.stepPid);
      }
      expect(observed.diagnostics).toBe(diagnostics ? "1" : "0");
      expect(Boolean(observed.phasePath)).toBe(capabilities ? false : diagnostics);
      expect(readdirSync(root).includes("ios-resource-timeline.jsonl")).toBe(
        capabilities ? false : diagnostics,
      );
      expect(observed.args).toEqual(
        capabilities
          ? ["--target-sha", target, "--output", proof, "--deadline-ms", "1800000000000"]
          : flow === "qualification"
            ? [
                "--mode",
                "stock",
                "--target-sha",
                target,
                "--output",
                proof,
                "--gateway-selection",
                gateway,
              ]
            : ["ios:screenshots"],
      );
      if (flow === "screenshots") {
        const hostPreparation = requiredWorkflowStep(
          release.jobs.screenshots.steps,
          "Reserve host CPU for screenshots",
        );
        expect(
          evaluateWorkflow(hostPreparation.if ?? "${{ true }}", {
            inputs: { startup_probe: startupProbe },
          }),
        ).toBe(!startupProbe);
        expect(observed.snapshots).toBe("1");
        expect(observed.startupProbe).toBe(startupProbe ? "1" : "0");
        expect(observed.deviceFamily).toBe(startupProbe ? "iphone" : "");
        expect(observed.skipWatch).toBe(startupProbe ? "1" : "0");
      }
    },
  );
});

it("ignores unknown activity fields in native chat failure markers", () => {
  const error = new OperationError(
    "native-test",
    "failed",
    1,
    "IOS_RELEASE_CHAT_FAILURE second reply draft=true keyboard=true reply=false typing=false jump=true foreground=true input=true transcript=true send=false",
  );
  expect(error.diagnostic.context).toEqual([]);
});

it("distinguishes XCTest assertion and lookup failures without retaining private messages", () => {
  const location = "/private/build/OpenClawSnapshotUITests+Helpers.swift:350: error: ";
  const error = new OperationError(
    "native-test",
    "exit",
    65,
    [
      `${location}private XCTest: XCTAssertTrue failed`,
      `${location}Failed to get matching snapshot: Multiple matching elements found for private`,
      "unrelated log: application crashed",
    ].join("\n"),
  );
  expect(error.diagnostic.context).toEqual([
    "xctest-location:OpenClawSnapshotUITests+Helpers.swift:350",
    "xctest-reason:assert-true",
    "xctest-reason:multiple-matches",
    "xctest-reason:snapshot-failed",
  ]);
});

it("retains bounded Swift build locations without paths or diagnostic contents", () => {
  const error = new OperationError(
    "native-build",
    "exit",
    65,
    "/private/build/project/apps/ios/Tests/Example.swift:42:8: error: private compiler details\n" +
      "/private/build/project/apps/ios/Tests/Example.swift:42:8: error: duplicate\n** BUILD FAILED **",
  );
  expect(error.diagnostic).toEqual({
    operation: "native-build",
    code: "exit",
    exitCode: 65,
    context: ["build-failed", "swift-compiler-error"],
  });
});

it("retains only fixed tags for arbitrary native diagnostics", () => {
  const arbitrary = [
    "xcodebuild: error: private-host.internal 2001:db8::19",
    "secret=opaque-credential https://example.com/private user@example.com",
    "arbitrary prose and an unknown identifier",
    ...Array.from({ length: 20 }, (_, index) => `error: private-${index}`),
  ].join("\n");
  expect(new OperationError("native-build", "exit", 65, arbitrary).diagnostic.context).toEqual([
    "xcode-output-unclassified",
  ]);
  expect(summarizeXcodeFailure(arbitrary)).toEqual(["xcode-output-unclassified"]);
  expect(
    new OperationError(
      "native-build",
      "exit",
      65,
      "/private/private-host.internal.swift:42:1: error: secret",
    ).diagnostic.context,
  ).toEqual(["swift-compiler-error"]);
  expect(new OperationError("native-build", "exit", 65).diagnostic.context).toEqual([
    "xcode-output-empty",
  ]);
});

it("preserves exact capability phases without retaining surrounding native text", () => {
  for (const phase of [
    "initial-settings",
    "initial-state-unexpected",
    "schedule-control-timeout",
    "schedule-control-rejected",
    "schedule-delivered-control-timeout",
    "schedule-delivered-control-rejected",
    "schedule-delivery-timeout",
    "schedule-delivery-rejected",
  ]) {
    expect(
      summarizeXcodeFailure(
        `private-host.internal: OPENCLAW_CAPABILITY_RESULT notifications failed:${phase} 2001:db8::19`,
      ),
    ).toEqual([`xcode-message:OPENCLAW_CAPABILITY_RESULT notifications failed:${phase}`]);
  }
  expect(
    summarizeXcodeFailure("OPENCLAW_CAPABILITY_RESULT notifications failed:private-value"),
  ).toEqual([]);
  expect(
    summarizeXcodeFailure("OPENCLAW_CAPABILITY_RESULT notifications failed:delivery secret"),
  ).toEqual(["xcode-message:OPENCLAW_CAPABILITY_RESULT notifications failed:delivery"]);
  expect(
    summarizeXcodeFailure(
      "** BUILD FAILED ** private-host.internal\n** BUILD FAILED ** 2001:db8::19",
    ),
  ).toEqual(["xcode-message:build-failed"]);
});

it.each([
  ["expired", "1", "timeout"],
  ["malformed", "not-a-time", "unsupported"],
])(
  "rejects a %s capability deadline before native setup and still writes proof",
  (_name, deadline, code) => {
    const output = path.join(tempDirs.make("ios-capability-deadline-"), "proof.json");
    const child = spawnSync(
      process.execPath,
      [
        "--import",
        "./scripts/tsx.mjs",
        "scripts/ios-simulator-capabilities.ts",
        "--target-sha",
        "0".repeat(40),
        "--output",
        output,
        "--deadline-ms",
        deadline,
      ],
      { encoding: "utf8", timeout: 15_000 },
    );
    expect([child.error, child.signal, child.status], child.stderr).toEqual([undefined, null, 1]);
    const proof = JSON.parse(readFileSync(output, "utf8"));
    expect(proof).toMatchObject({ status: "failed", trials: [], errors: [`native-test:${code}`] });
    expect(proof.nativeBuildMs).toBeUndefined();
    expect(proof.xcode).toBeUndefined();
  },
);

it.each(
  ["none", "source", "cleanup", "cancel", "write", "rename"].filter(
    (failure) => failure !== "cancel" || process.platform !== "win32",
  ),
)("finalizes capability completion after %s failure", (failure) => {
  const root = tempDirs.make("ios-capability-finalization-");
  const output = path.join(root, "proof.json");
  const hook = path.join(root, "native-hook.mjs");
  const ownedMarker = path.join(root, "owned-resource");
  const fsHook = path.join(root, "fs-hook.mjs");
  const cliUrl = pathToFileURL(path.resolve("scripts/ios-simulator-capabilities.ts")).href;
  const nativeUrl = pathToFileURL(path.resolve("scripts/lib/ios-release-e2e-native.ts")).href;
  const nativeSource = `
      import { writeFile, rm } from "node:fs/promises";
      export async function createNativeDependencies(options) {
        return {
          dependencies: {
            signal: options.signal,
            create: async () => {
              await writeFile(${JSON.stringify(ownedMarker)}, "owned");
              await options.onProgress();
              return {
              prepare: async () => {},
              testCapabilities: async () => ({ testNodes: [{
                nodeType: "UI test bundle",
                name: "OpenClawUITests",
                children: ["testNetworkPathAndLoopback", "testNotificationCenterDeliveryAndRemoval"]
                  .map(name => ({ nodeType: "Test Case",
                    nodeIdentifier: "SimulatorCapabilityFidelityUITests/" + name + "()",
                    result: "Passed" }))
              }] }),
              cleanup: async () => {
                await options.onProgress();
                await rm(${JSON.stringify(ownedMarker)});
              }
              };
            }
          },
          assertCurrentSource: async () => {
            if (${JSON.stringify(failure)} === "source") throw new Error("source changed");
          },
          cleanup: async () => {
            if (${JSON.stringify(failure)} === "cleanup") throw new Error("cleanup failed");
            if (${JSON.stringify(failure)} === "cancel") {
              const cancelled = new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error("signal not received")), 1_000);
                process.once("SIGTERM", () => { clearTimeout(timer); resolve(); });
              });
              process.kill(process.pid, "SIGTERM");
              await cancelled;
            }
          }
        };
      }
    `;
  writeFileSync(
    fsHook,
    `import * as fs from "node:fs/promises";
     import {existsSync} from "node:fs";
     let failed=false;
     function fail(operation) {
       if (!failed && operation === ${JSON.stringify(failure)} && existsSync(${JSON.stringify(ownedMarker)})) {
         failed=true;
         throw new Error("receipt write unavailable");
       }
     }
     export const mkdir=fs.mkdir;
     export async function writeFile(...args) { fail("write"); return fs.writeFile(...args); }
     export async function rename(...args) { fail("rename"); return fs.rename(...args); }`,
  );
  writeFileSync(
    hook,
    `import { registerHooks } from "node:module";
       registerHooks({ resolve(specifier, context, nextResolve) {
         return specifier === "node:fs/promises" && context.parentURL === ${JSON.stringify(cliUrl)}
           ? {url: ${JSON.stringify(pathToFileURL(fsHook).href)}, shortCircuit: true}
           : nextResolve(specifier, context);
       }, load(url, context, nextLoad) {
         return url === ${JSON.stringify(nativeUrl)}
           ? { format: "module", source: ${JSON.stringify(nativeSource)}, shortCircuit: true }
           : nextLoad(url, context);
       }});`,
  );
  const child = spawnSync(
    process.execPath,
    [
      "--import",
      "./scripts/tsx.mjs",
      "--import",
      hook,
      "scripts/ios-simulator-capabilities.ts",
      "--target-sha",
      "0".repeat(40),
      "--output",
      output,
    ],
    { encoding: "utf8", timeout: 15_000 },
  );
  const passed = failure === "none";
  expect([child.error, child.signal, child.status], child.stderr).toEqual([
    undefined,
    null,
    passed ? 0 : 1,
  ]);
  const proof = JSON.parse(readFileSync(output, "utf8"));
  expect(proof).toMatchObject({
    status: passed ? "passed" : "failed",
    complete: passed,
    trials: [
      { arm: "stock", status: "passed", cleanup: "passed" },
      { arm: "simslim", status: "passed", cleanup: "passed" },
    ],
  });
  expect(proof.errors).toHaveLength(passed ? 0 : 1);
  expect(existsSync(ownedMarker)).toBe(false);
  if (failure === "write" || failure === "rename") {
    expect(proof.errors).toEqual(["proof-write:failed"]);
  }
  if (failure === "cancel") {
    expect(proof.errors).toEqual(["native-test:cancelled"]);
  }
});

it.each(["buildOnly", "gatewayOnly"] as const)(
  "rejects capability mode combined with %s before creating resources",
  async (mode) => {
    await expect(
      createNativeDependencies({
        mode: "compare",
        targetSha: "1".repeat(40),
        signal: new AbortController().signal,
        proof: {},
        capabilitySuite: true,
        ...(mode === "buildOnly" ? { buildOnly: true } : { gatewayOnly: true }),
      }),
    ).rejects.toMatchObject({ diagnostic: { operation: "native-test", code: "unsupported" } });
    expect(nativeMocks.command).not.toHaveBeenCalled();
  },
);

it.each([
  "client-source",
  "client-source-separate-candidate",
  "client-source-wrong-head",
  "client-source-dirty",
  "client-source-late-head",
  "client-source-late-dirty",
  "dirty-tracked",
  "dirty-untracked",
  "source-late-dirty",
  "source-late-head-change",
  "invalid-xcode-output",
  "newest-compatible-runtime",
  "unavailable-runtime",
  "cleanup-failure",
  "gateway-install-failure",
  "gateway-install-unjoined",
  "gateway-preflight-failure",
  "gateway-preflight-cleanup-failure",
  "build-unjoined",
  "build-exit",
  "boot-timeout",
  "simulator-timing",
  "simulator-timing-failure",
  "headroom-timeout",
  "cancel-during-headroom",
  "capability-headroom-timeout",
  "capability-headroom-timeout-simslim",
  "capability-build-incomplete",
  "capability-test-failure",
  "capability-test-timeout",
  "capability-test-results-failure",
  "capability-mock-exit",
  "capability-cancel-during-boot",
  "gateway-start-failure",
  "setup-status-timeout",
  "setup-status-failure",
  "status-unjoined-gateway-exit",
  "gateway-exit-during-create",
  "gateway-exit-during-boot",
  "cancel-during-boot",
  "gateway-only",
  "native-build-only",
  "setup-code-timeout",
  "setup-code-handshake-retry",
  "setup-code-handshake-timeout-retry",
  "setup-code-handshake-exhausted",
  "setup-code-closed-after-dispatch",
  "setup-code-closed-unknown-dispatch",
  "setup-code-closed-cancelled",
  "setup-code-rpc-timeout",
  "setup-code-fast-success",
  "setup-code-slow-success",
  "setup-code-join-success",
  "setup-code-join-observer-failure-success",
  "setup-code-join-failure",
  "setup-code-join-cancel",
  "setup-code-auth-timeout",
  "test-unjoined",
  "test-exit",
  "reader-failure",
  "fixture-exit",
  "gateway-exit",
  "missing-relaunch",
  "provider-duplicate",
  "provider-out-of-order",
  "provider-extra",
  "test-timeout-output",
  "reply-failure-evidence",
  "reply-failure-stable-client",
  "reply-failure-history-error",
  "reply-failure-source-only",
  "reply-failure-app-log-error",
  "reply-failure-no-request-log",
])("native adapter owns admission, build, test and cleanup for %s", async (scenario) => {
  const temp = tempDirs.make("ios-release-e2e-adapter-");
  const developerDir = tempDirs.make("ios-release-e2e-developer-");
  const compatibility = scenario.startsWith("client-source");
  const separateCandidate = scenario.endsWith("separate-candidate");
  const candidateRoot = separateCandidate ? path.join(temp, "candidate") : process.cwd();
  const clientRoot = compatibility ? tempDirs.make("ios-release-e2e-client-") : "";
  vi.spyOn(os, "tmpdir").mockReturnValue(temp);
  vi.stubGlobal(
    "process",
    Object.defineProperties(Object.create(process), {
      platform: { value: "darwin" },
      arch: { value: "arm64" },
    }),
  );
  const simulatorTiming = scenario.startsWith("simulator-timing");
  const capabilitySuite = scenario.startsWith("capability-");
  vi.stubEnv(
    "OPENCLAW_CI_SIMSLIM_BINARY",
    simulatorTiming || capabilitySuite ? "/fixture/simslim" : "",
  );
  const instances: { cleanup: ReturnType<typeof vi.fn> }[] = [];
  const lifecycle: string[] = [];
  const setupPlan = setupPlans[scenario];
  let setupBegan: () => void = () => {};
  const setupStarted = new Promise<void>((resolve) => {
    setupBegan = resolve;
  });
  let diagnosticCalls = 0;
  let setupCodeAttempts = 0;
  const gatewayIdentity = {
    version: "2026.9.29",
    integrity: "sha512-YQ==",
    sourceSha: "2".repeat(40),
    lockSha256: "3".repeat(64),
    nodeVersion: process.version,
    npmVersion: "11.6.2",
  };
  const isolatedGateway = {
    cwd: process.cwd(),
    entrypoint: [path.join(process.cwd(), "scripts/lib/native-candidate-entrypoint.mjs")],
    identity: { kind: "candidate-source", targetSha: "3".repeat(40), sourceSha: "3".repeat(40) },
    dispose: vi.fn(async () => {}),
  };
  let installedGatewayPath = "";
  nativeMocks.install.mockImplementation(async (options) => {
    lifecycle.push("gateway-install");
    if (scenario.startsWith("gateway-install-")) {
      throw Object.assign(
        new Error("private package installation failure"),
        scenario === "gateway-install-unjoined"
          ? { code: "ETIMEDOUT", processTreeState: "live" }
          : {},
      );
    }
    if (separateCandidate) {
      installedGatewayPath = isolatedGateway.cwd;
      return isolatedGateway;
    }
    installedGatewayPath = path.join(options.installDir, "node_modules/openclaw");
    return { cwd: installedGatewayPath, entrypoint: ["openclaw.mjs"], identity: gatewayIdentity };
  });
  const preflightCleanup = vi.fn(async () => {
    lifecycle.push("gateway-preflight-cleanup");
    if (scenario === "gateway-preflight-cleanup-failure") {
      throw new Error("private preflight cleanup failure");
    }
  });
  const fixtureRpcCalls = () =>
    nativeMocks.rpc.mock.calls.filter(
      ([options]) =>
        options.configPath !== "/private/preflight/config.json" &&
        options.method !== "diagnostics.lanes",
    );
  let simulatorReady = false;
  let sourceChanged = false;
  let exitMock: (() => void) | undefined;
  let requestLog = "";
  let xctestrunPath = "";
  nativeMocks.build.mockImplementation(async (options) => {
    if (scenario === "capability-build-incomplete") {
      throw new Error("native-build-products-incomplete");
    }
    const derivedDataPath = path.join(options.buildDir, "DerivedData");
    xctestrunPath = path.join(derivedDataPath, "Build/Products/OpenClawUITests.xctestrun");
    await options.build(derivedDataPath);
    return { derivedDataPath, xctestrunPath, reused: false };
  });
  const gatewayChild: EventEmitter & {
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
  } = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
  const exitGateway = (code: number) => {
    gatewayChild.exitCode = code;
    gatewayChild.emit("exit", code, null);
  };
  let nativeCommandActive = false;
  let historyReadBeforeCommandExit = false;
  nativeMocks.rpc.mockImplementation(async (options) => {
    if (options.method === "diagnostics.lanes") {
      expect(lifecycle).not.toContain("gateway-cleanup");
      diagnosticCalls++;
      if (setupPlan && diagnosticCalls === 1) {
        lifecycle.push("setup-observer-start");
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 3_000);
        });
        lifecycle.push("setup-observer-settled");
        if (scenario === "setup-code-join-failure") {
          throw new Error("private diagnostic failure");
        }
      }
      return {
        workerCount: 3,
        workerPoolCount: 1,
        lanes: [{ lane: "private-session", activeCount: 1, queuedCount: 2, maxConcurrent: 1 }],
        token: "private-credential",
      };
    }
    if (options.configPath === "/private/preflight/config.json") {
      expect(options).toMatchObject({ method: "device.pair.setupStatus" });
      lifecycle.push("gateway-preflight-rpc");
      expect(nativeMocks.build).not.toHaveBeenCalled();
      ensureGatewaySupportsRequiredFeatures({
        required: options.requiredMethods,
        supported: scenario === "gateway-preflight-failure" ? [] : ["chat.send", "chat.history"],
        kind: "method",
        attemptedMethod: options.method,
      });
      return {};
    }
    if (options.method === "device.pair.setupStatus" && simulatorReady) {
      expect(options).toMatchObject({
        params: { setupId: "private-setup" },
        sharedStateMode: "read-only",
      });
      const record = { setupId: "private-setup", deviceId: "private-device" };
      if (scenario === "reply-failure-source-only") {
        return {};
      }
      if (scenario === "reply-failure-history-error") {
        throw new Error("private status failure");
      }
      if (scenario === "reply-failure-app-log-error") {
        return { completion: { ...record, setupId: "private-other" } };
      }
      return scenario === "reply-failure-stable-client"
        ? { deliveryUncertain: record }
        : { completion: record };
    }
    if (options.method === "chat.history") {
      historyReadBeforeCommandExit = nativeCommandActive;
      if (scenario === "reply-failure-history-error") {
        throw new Error("private history failure");
      }
      return {
        messages: [
          { role: "user", content: [{ type: "text", text: "OPENCLAW_E2E_RELAUNCH" }] },
          { role: "assistant", content: [{ type: "text", text: "OPENCLAW_E2E_FIRST" }] },
        ],
      };
    }
    if (setupPlan && options.method === "device.pair.setupCode") {
      lifecycle.push("setup-code");
      return await new Promise((resolve, reject) => {
        const timers: ReturnType<typeof setTimeout>[] = [];
        const finish = (error?: Error) => {
          timers.forEach(clearTimeout);
          options.signal.removeEventListener("abort", cancel);
          lifecycle.push("setup-rpc-settled");
          if (error) {
            reject(error);
          } else {
            resolve({ setupCode: `synthetic-code-${instances.length}` });
          }
        };
        const cancel = () => finish(commandFailure("ABORT_ERR"));
        options.signal.addEventListener("abort", cancel, { once: true });
        if (setupPlan[2] !== false) {
          timers.push(setTimeout(() => options.onHelloOk?.(), 25));
          timers.push(setTimeout(() => options.assertDispatchCurrent?.(), 50));
        }
        timers.push(setTimeout(() => finish(rpcTimeout(options.timeoutMs)), options.timeoutMs));
        if (setupPlan[1] !== "timeout") {
          timers.push(
            setTimeout(() => {
              if (setupPlan[1] === "cancel") {
                abort.abort();
              } else {
                finish(setupPlan[1] === "failure" ? new Error("private setup failure") : undefined);
              }
            }, setupPlan[0]),
          );
        }
        setupBegan();
      });
    }
    if (options.method === "device.pair.setupCode") {
      setupCodeAttempts++;
      if (
        scenario === "setup-code-handshake-exhausted" ||
        scenario === "setup-code-closed-unknown-dispatch" ||
        scenario === "setup-code-closed-cancelled" ||
        (scenario.startsWith("setup-code-handshake-") && setupCodeAttempts === 1)
      ) {
        if (scenario === "setup-code-closed-cancelled") {
          abort.abort();
        }
        throw new GatewayTransportError({
          kind: scenario === "setup-code-handshake-timeout-retry" ? "timeout" : "closed",
          message: "private handshake failure",
          connectionDetails: { url: "ws://private", urlSource: "private", message: "private" },
          code: 1008,
          reason:
            scenario === "setup-code-closed-unknown-dispatch" ? "private" : "invalid-handshake",
          ...(scenario === "setup-code-closed-unknown-dispatch"
            ? {}
            : { requestDispatched: false }),
        });
      }
    }
    options.onHelloOk?.();
    options.assertDispatchCurrent?.();
    if (options.method === "device.pair.setupStatus") {
      expect(simulatorReady).toBe(false);
      lifecycle.push("setup-status");
      if (scenario === "status-unjoined-gateway-exit") {
        exitGateway(17);
        throw commandFailure("ETIMEDOUT", "unknown");
      }
      if (scenario === "setup-status-timeout") {
        throw rpcTimeout(30_000, true);
      }
      if (scenario === "setup-status-failure") {
        throw new Error("private status preparation failure");
      }
      lifecycle.push("setup-status-ready");
      return {};
    }
    expect(options.method).toBe("device.pair.setupCode");
    expect(simulatorReady).toBe(scenario !== "gateway-only");
    lifecycle.push("setup-code");
    if (scenario === "setup-code-closed-after-dispatch") {
      throw new GatewayTransportError({
        kind: "closed",
        message: "private transport failure",
        connectionDetails: { url: "ws://private", urlSource: "private", message: "private" },
        code: 1011,
        reason: "private",
        requestDispatched: true,
      });
    }
    if (scenario === "setup-code-timeout") {
      throw new Error("private fixture command failed", {
        cause: Object.assign(new Error("private setup code and path"), { code: "ETIMEDOUT" }),
      });
    }
    return { setupCode: `synthetic-code-${instances.length}`, setupId: "private-setup" };
  });
  nativeMocks.gateway.mockImplementation(async (options) => {
    expect(options).toMatchObject({
      cwd: installedGatewayPath,
      entrypoint: separateCandidate ? isolatedGateway.entrypoint : ["openclaw.mjs"],
    });
    if (options.name === "ios-release-e2e-preflight") {
      lifecycle.push("gateway-preflight-create");
      return {
        url: "ws://127.0.0.1:19999",
        gatewayToken: "synthetic-preflight-token",
        configPath: "/private/preflight/config.json",
        startGateway: vi.fn(async () => {
          lifecycle.push("gateway-preflight-start");
        }),
        cleanup: preflightCleanup,
      };
    }
    expect(options.config.agents.defaults.utilityModel).toBe("openai/ios-e2e-utility");
    expect(options.config.agents.defaults.model.primary).toBe("openai/ios-e2e");
    expect(simulatorReady).toBe(false);
    lifecycle.push("gateway-create");
    const index = instances.length + 1;
    const instance = {
      url: `ws://127.0.0.1:${20000 + index}`,
      gatewayToken: `synthetic-token-${index}`,
      configPath: `/private/fixture-${index}/config.json`,
      child: gatewayChild,
      startGateway: vi.fn(async () => {
        lifecycle.push("gateway-start");
        if (scenario === "gateway-start-failure") {
          throw new Error("private Gateway startup failure");
        }
      }),
      logs: () => "private log\n[responses] start private\n[responses] completed private\n",
      cleanup: vi.fn(async () => {
        lifecycle.push("gateway-cleanup");
        exitGateway(0);
        if (scenario === "cleanup-failure") {
          throw new Error("private cleanup failure");
        }
      }),
    };
    instances.push(instance);
    return instance;
  });
  let created = 0;
  let appContainer = "";
  let selectedTest: string = IOS_RELEASE_TESTS[0];
  let joinedMocks = 0;
  nativeMocks.command.mockImplementation(async (options) => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    options.onReady?.({ stdout, stderr } as unknown as ChildProcess);
    const args = options.args as string[];
    if (args.includes("scripts/e2e/mock-openai-server.mjs")) {
      expect(simulatorReady).toBe(false);
      if (scenario !== "gateway-only") {
        expect(lifecycle).toContain("native-build-complete");
      }
      lifecycle.push("mock-start");
      requestLog = options.env.MOCK_REQUEST_LOG;
      stdout.write("mock-openai listening on 20001\n");
      if (scenario === "capability-mock-exit") {
        joinedMocks++;
        lifecycle.push("mock-exit");
        return 0;
      }
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          joinedMocks++;
          lifecycle.push("mock-cleanup");
          reject(commandFailure("ABORT_ERR"));
        };
        exitMock = () => {
          options.signal.removeEventListener("abort", onAbort);
          joinedMocks++;
          lifecycle.push("mock-exit");
          resolve();
        };
        options.signal.addEventListener("abort", onAbort, { once: true });
      });
    } else if (options.bin === "git" && options.cwd === clientRoot) {
      if (args[1] === "--show-toplevel") {
        stdout.write(clientRoot);
      } else if (args[1] === "v2026.11.1^{commit}") {
        stdout.write("2".repeat(40));
      } else if (args[0] === "status") {
        if (
          scenario === "client-source-dirty" ||
          (scenario === "client-source-late-dirty" && sourceChanged)
        ) {
          stdout.write(" M apps/ios/Sources/App.swift\n");
        }
      } else {
        stdout.write(
          (scenario === "client-source-wrong-head" ||
          (scenario === "client-source-late-head" && sourceChanged)
            ? "3"
            : "2"
          ).repeat(40),
        );
      }
    } else if (args[0] === "status") {
      expect(args).toEqual(["status", "--porcelain=v1", "--untracked-files=all"]);
      if (scenario === "dirty-tracked" || (scenario === "source-late-dirty" && sourceChanged)) {
        stdout.write(" M scripts/ios-release-e2e.ts\n");
      } else if (scenario === "dirty-untracked") {
        stdout.write("?? untracked-source.ts\n");
      }
    } else if (options.bin === "git") {
      stdout.write(
        (scenario === "source-late-head-change" && sourceChanged ? "2" : "1").repeat(40),
      );
    } else if (args.includes("--version")) {
      stdout.write("simslim 0.11.0");
    } else if (args.includes("scripts/ios-simulator-prepare.sh")) {
      stderr.write("private simulator output\nOPENCLAW_SIMULATOR_TIM");
      stderr.write("ING phase=cold-boot seconds=1.250 exit=0\n");
      stderr.write(
        `OPENCLAW_SIMULATOR_TIMING phase=configure seconds=2.500 exit=${scenario === "simulator-timing-failure" ? 23 : 0}\n`,
      );
      if (scenario === "simulator-timing-failure") {
        return 23;
      }
      stderr.write("OPENCLAW_SIMULATOR_TIMING phase=ready seconds=3.000 exit=0\n");
      stderr.write("OPENCLAW_SIMULATOR_TIMING phase=verify seconds=0.125 exit=0\n");
      stderr.write("private simulator output".repeat(1000));
      simulatorReady = true;
    } else if (args.includes("-version")) {
      stdout.write(
        scenario === "invalid-xcode-output"
          ? "unrecognized toolchain\n"
          : "Xcode 27.0\nBuild version 27A266a\n",
      );
    } else if (args.includes("--print-path")) {
      stdout.write(`${developerDir}\n`);
    } else if (args.includes("--show-sdk-build-version")) {
      stdout.write("27.0\n");
    } else if (args.includes("runtimes")) {
      const runtime = runtimeFixture("26.5", {
        available: scenario !== "unavailable-runtime",
      });
      stdout.write(
        JSON.stringify({
          runtimes:
            scenario === "newest-compatible-runtime"
              ? [
                  runtimeFixture("26.9"),
                  runtimeFixture("28.0", { available: false }),
                  runtimeFixture("29.0", { os: "watchOS" }),
                  runtimeFixture("30.0", { device: "none" }),
                  runtimeFixture("31.0", { arch: "x86_64" }),
                  runtime,
                  runtimeFixture("26.10"),
                ]
              : [runtime],
        }),
      );
    } else if (args.includes("create")) {
      expect(lifecycle).toContain(capabilitySuite ? "mock-start" : "setup-status-ready");
      lifecycle.push("simulator-create");
      expect(args.at(-1)).toBe(
        scenario === "newest-compatible-runtime"
          ? "com.apple.CoreSimulator.SimRuntime.iOS-26-10"
          : "com.apple.CoreSimulator.SimRuntime.iOS-26-5",
      );
      if (scenario === "gateway-exit-during-create") {
        exitGateway(17);
        expect(options.signal.aborted).toBe(false);
      }
      stdout.write(`11111111-2222-3333-4444-${String(++created).padStart(12, "0")}`);
    } else if (args.includes("bootstatus")) {
      lifecycle.push("boot-wait");
      await Promise.resolve();
      if (scenario === "boot-timeout") {
        throw commandFailure("ETIMEDOUT");
      }
      if (
        scenario === "gateway-exit-during-boot" ||
        scenario === "cancel-during-boot" ||
        scenario === "capability-cancel-during-boot"
      ) {
        if (scenario === "gateway-exit-during-boot") {
          exitGateway(17);
        } else {
          abort.abort();
        }
        expect(options.signal.aborted).toBe(true);
        throw commandFailure("ABORT_ERR");
      }
      simulatorReady = true;
      lifecycle.push("boot-ready");
    } else if (args.includes("delete")) {
      lifecycle.push("simulator-delete");
    } else if (args.includes("build-for-testing")) {
      if (scenario !== "native-build-only" && !capabilitySuite) {
        expect(preflightCleanup).toHaveBeenCalledOnce();
        expect(lifecycle).toContain("gateway-preflight-rpc");
      }
      appContainer = path.join(
        path.dirname(args[args.indexOf("-derivedDataPath") + 1]!),
        "app-container",
      );
      if (scenario === "build-unjoined") {
        throw commandFailure("ETIMEDOUT", "live");
      }
      if (scenario === "build-exit") {
        stderr.write("BUILD FAILED: private setup code and private path\n");
        return 65;
      }
      if (capabilitySuite) {
        const products = path.join(args[args.indexOf("-derivedDataPath") + 1]!, "Build/Products");
        mkdirSync(products, { recursive: true });
        writeFileSync(path.join(products, "OpenClawUITests.xctestrun"), "synthetic test run");
      }
      lifecycle.push("native-build-complete");
    } else if (args.includes("test-without-building")) {
      const testArgument = args.find((arg) => arg.startsWith("-only-testing:"));
      if (!testArgument) {
        throw new Error("native test selection missing");
      }
      selectedTest = testArgument.slice("-only-testing:".length);
      if (scenario.startsWith("capability-test-")) {
        stdout.write(
          "SimulatorCapabilityFidelityUITests.swift:15: Expectation failed: synthetic check\n" +
            "OPENCLAW_CAPABILITY_RESULT notifications failed:schedule-control\n",
        );
        stderr.write("fatal: Authorization: Bearer private-native-token\n");
        if (scenario === "capability-test-timeout") {
          throw commandFailure("ETIMEDOUT");
        }
        return 65;
      }
      const reader = selectedTest === IOS_RELEASE_TESTS[1];
      lifecycle.push(reader ? "reader-test" : "live-test");
      if (!reader && scenario !== "test-exit") {
        stdout.write("IOS_RELEASE_CHECKPOINT paired\nIOS_RELEASE_CHECKPOINT private-credential\n");
      }
      if (reader) {
        expect(instances[0]?.cleanup).toHaveBeenCalledOnce();
        expect(joinedMocks).toBe(1);
        expect(options.env.TEST_RUNNER_OPENCLAW_IOS_LIVE_SETUP_CODE).toBe("");
        expect(options.env.TEST_RUNNER_OPENCLAW_IOS_LIVE_GATEWAY).not.toBe("1");
        if (scenario === "reader-failure") {
          return 65;
        }
      } else if (scenario !== "reply-failure-no-request-log") {
        const stages =
          scenario === "provider-duplicate"
            ? ["first", "first", "second", "relaunch"]
            : scenario === "provider-out-of-order"
              ? ["second", "first", "relaunch"]
              : [
                  "first",
                  "second",
                  "relaunch",
                  ...(scenario === "provider-extra" ? ["unexpected"] : []),
                ];
        const requests = scenario.startsWith("reply-failure-")
          ? [
              {
                model: "ios-e2e",
                input: [
                  {
                    role: "user",
                    content: prompt("OPENCLAW_E2E_RELAUNCH"),
                  },
                ],
                metadata: { title: "OPENCLAW_E2E_FIRST" },
              },
              { model: "ios-e2e" },
            ]
          : stages.map((stage) => {
              const marker = `OPENCLAW_E2E_${stage.toUpperCase()}`;
              const missing = scenario === `missing-${stage}`;
              return {
                model: "ios-e2e",
                input: [
                  { role: "user", content: prompt(marker) },
                  { role: "assistant", content: marker },
                  userInput(
                    "[Sun 2026-09-27 21:02 CDT] " +
                      "Conversation info: ⟦openclaw:ctx⟧\n```json\n" +
                      JSON.stringify({ sender: { id: "fixture-owner", name: marker } }) +
                      "\n```\n\n" +
                      (missing ? "No requested marker here." : prompt(marker)),
                  ),
                  userInput(
                    "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\n" +
                      "OPENCLAW_E2E_FIRST\n<<<END_OPENCLAW_INTERNAL_CONTEXT>>>",
                  ),
                ],
                metadata: { title: marker },
              };
            });
        requests.push({
          model: "ios-e2e-utility",
          input: [{ role: "user", content: "Synthetic utility request" }],
          metadata: { title: "Synthetic utility request" },
        });
        writeFileSync(
          requestLog,
          requests
            .map((body) => JSON.stringify({ path: "/v1/responses", body: JSON.stringify(body) }))
            .join("\n") + "\n",
        );
      }
      if (scenario === "gateway-exit") {
        exitGateway(17);
        expect(options.signal.aborted).toBe(true);
        throw commandFailure("ABORT_ERR");
      }
      if (scenario === "fixture-exit") {
        exitMock?.();
        await Promise.resolve();
      }
      if (
        scenario.startsWith("reply-failure-") &&
        args.includes(`-only-testing:${IOS_RELEASE_TESTS[0]}`)
      ) {
        nativeCommandActive = true;
        const failureMessage =
          scenario === "reply-failure-source-only"
            ? ""
            : scenario === "reply-failure-stable-client"
              ? "IOS_RELEASE_CHAT_FAILURE second reply draft=true keyboard=true reply=false working=false jump=true foreground=true input=true transcript=true send=false"
              : "IOS_RELEASE_CHAT_FAILURE relaunch reply draft=false keyboard=true reply=false writing=false jump=true foreground=true input=true transcript=true send=false";
        stdout.write(
          "Test Case '-[OpenClawUITests.OpenClawSnapshotUITests testLiveGatewayPairChatAndRelaunch]' started.\n" +
            (failureMessage
              ? `/private/checkout/OpenClawSnapshotUITests+Chat.swift:1913: error: private ${failureMessage}\n`
              : "/private/checkout/OpenClawSnapshotUITests+Helpers.swift:350: error: private\n") +
            "Test Case '-[OpenClawUITests.OpenClawSnapshotUITests testLiveGatewayPairChatAndRelaunch]' failed (99 seconds).\n",
        );
        await Promise.resolve();
        nativeCommandActive = false;
        throw commandFailure("ETIMEDOUT");
      }
      if (scenario === "test-timeout-output") {
        stdout.write(
          "Test Case '-[OpenClawUITests.OpenClawSnapshotUITests testLiveGatewayPairChatAndRelaunch]' started.\n" +
            "/private/checkout/OpenClawSnapshotUITests.swift:1904: error: private assertion details\n" +
            "/private/checkout/OpenClawSnapshotUITests.swift:1904: error: repeated private details\n" +
            "/private/Other.swift:42: error: private details\n" +
            "Test Case '-[OpenClawUITests.OpenClawSnapshotUITests testLiveGatewayPairChatAndRelaunch]' failed (39.615 seconds).\n",
        );
        throw commandFailure("ETIMEDOUT");
      }
      if (scenario === "test-unjoined") {
        throw commandFailure("ETIMEDOUT", "unknown");
      }
      if (scenario === "test-exit") {
        stdout.write("IOS_RELEASE_CHECKPOINT paired\n");
        stdout.write("IOS_RELEASE_CHECKPOINT first\n");
        stdout.write("IOS_RELEASE_CHECKPOINT second\n");
        stdout.write("IOS_RELEASE_CHECKPOINT private-credential\n");
        nativeCommandActive = true;
        stdout.write(
          "/private/checkout/OpenClawSnapshotUITests+Helpers.swift:401: error: private assertion details\n" +
            "/private/checkout/OpenClawSnapshotUITests+Helpers.swift:401: error: repeated private details\n" +
            "/private/checkout/OpenClawSnapshotUITests+Private.swift:42: error: private details\n" +
            "private teardown details\n".repeat(256),
        );
        stderr.write("TEST FAILED: private setup code and private path\n");
        await Promise.resolve();
        nativeCommandActive = false;
        return 65;
      }
      if (!reader) {
        stdout.write("IOS_RELEASE_CHECKPOINT overview\n");
      }
    } else if (options.bin === "/usr/bin/plutil") {
      stdout.write("ai.synthetic.private\n");
    } else if (args.includes("get_app_container")) {
      expect(args).toEqual([
        "simctl",
        "get_app_container",
        "11111111-2222-3333-4444-000000000001",
        "ai.synthetic.private",
        "data",
      ]);
      expect(options.timeoutMs).toBe(5_000);
      if (scenario === "reply-failure-app-log-error") {
        throw new Error("private app container failure");
      }
      mkdirSync(path.join(appContainer, "Library/Caches"), { recursive: true });
      writeFileSync(
        path.join(appContainer, "Library/Caches/openclaw-gateway.log"),
        "[2026-09-26T00:00:00.000Z] connect attempt epochMs=123 url=private\n" +
          "[2026-09-26T00:00:00.000Z] gateway connect error: private ] gateway disconnected reason: private\n" +
          "[2026-09-26T00:00:00.000Z] operator gateway connected host=private scheme=private\n" +
          "[2026-09-26T00:00:00Z] chat.ui send invoked sessionKey=private inputLen=100\n" +
          "[2026-09-26T00:00:00Z] chat.ui send queued sessionKey=private localRunId=private\n" +
          "[2026-09-26T00:00:00Z] chat.ui transport send start sessionKey=private\n" +
          "[2026-09-26T00:00:00Z] chat.send failed error=chat.send: [INVALID_REQUEST] private\n" +
          "[2026-09-26T00:00:00Z] chat.send failed error=chat.send: [UNAVAILABLE] Chat history is rebuilding. private\n" +
          "[2026-09-26T00:00:00Z] chat.send failed error=chat.send: [UNAVAILABLE] private chat.send unavailable during gateway startup\n" +
          "[2026-09-26T00:00:00Z] chat.send failed error=chat.send: [UNAVAILABLE] Gateway access policy is unavailable; private\n" +
          "[2026-09-26T00:00:00Z] chat.send failed error=chat.send: [UNAVAILABLE] Gateway access policy is unavailable. The operation may have completed; check its status before retrying. private\n" +
          "[2026-09-26T00:00:00Z] chat.send failed error=chat.send: [UNAVAILABLE] Agent main has not completed startup inspection and preparation. private\n" +
          "[2026-09-26T00:00:00Z] chat.send failed error=chat.send: [UNAVAILABLE] OpenClaw couldn't confirm the last update to this conversation. private\n" +
          "[2026-09-26T00:00:00Z] chat.send failed error=chat.send: [UNKNOWN_CODE] private\n" +
          "[2026-09-26T00:00:00Z] chat.send failed error=chat.send: [private] private\n" +
          "[2026-09-26T00:00:00Z] chat.ui send failed sessionKey=private error=private\n" +
          "[2026-09-26T00:00:00Z] chat.send skipped before dispatch: route changed\n" +
          "[2026-09-26T00:00:00Z] unknown event private credential\n",
      );
      stdout.write(appContainer);
    } else if (args.includes("xcresulttool")) {
      if (scenario === "capability-test-results-failure") {
        throw new Error("private result read failure");
      }
      stdout.write(JSON.stringify(result(selectedTest)));
    }
    return 0;
  });
  const proof: Record<string, unknown> = {};
  const progressSnapshots: string[] = [];
  let rejectedSlowProgress = false;
  const abort = new AbortController();
  nativeMocks.headroom.mockImplementation(async () => {
    if (scenario === "cancel-during-headroom") {
      abort.abort();
      throw Object.assign(new Error("cancelled"), { code: "ABORT_ERR" });
    }
    if (scenario !== "headroom-timeout" && !capabilitySuite) {
      lifecycle.push("headroom-ready");
    }
    return {
      status: scenario === "headroom-timeout" || capabilitySuite ? "timeout" : "ready",
      elapsedMs: scenario === "headroom-timeout" ? 300_000 : 10_000,
      samples: scenario === "headroom-timeout" ? 150 : 5,
      idlePercent: scenario === "headroom-timeout" ? 0 : 80,
    };
  });
  const admission = createNativeDependencies({
    mode: capabilitySuite ? "compare" : "stock",
    ...(capabilitySuite ? { capabilitySuite: true as const } : {}),
    targetSha: (separateCandidate ? "3" : "1").repeat(40),
    ...(separateCandidate ? { candidateRoot, harnessSha: "1".repeat(40) } : {}),
    signal: abort.signal,
    gatewayOnly: scenario === "gateway-only",
    buildOnly: scenario === "native-build-only",
    ...(compatibility
      ? { clientRoot, clientSha: "2".repeat(40), clientReleaseTag: "v2026.11.1" }
      : { gatewaySelectionDir: path.join(temp, "selection") }),
    proof,
    onProgress: async () => {
      progressSnapshots.push(JSON.stringify(proof));
      if (
        scenario === "setup-code-join-observer-failure-success" &&
        !rejectedSlowProgress &&
        (proof.fixtures as { setupDiagnostics?: { stage: string }[] }[] | undefined)?.some(
          (evidence) => evidence.setupDiagnostics?.some(({ stage }) => stage === "setup-code-slow"),
        )
      ) {
        rejectedSlowProgress = true;
        throw new Error("private diagnostic progress failure");
      }
    },
  });
  if (scenario === "client-source-wrong-head" || scenario === "client-source-dirty") {
    await expect(admission).rejects.toMatchObject({
      diagnostic:
        scenario === "client-source-dirty"
          ? { operation: "source-status", code: "dirty-source" }
          : { operation: "source-head", code: "identity-mismatch" },
    });
    expect(nativeMocks.build).not.toHaveBeenCalled();
    expect(nativeMocks.install).not.toHaveBeenCalled();
    return;
  }
  const dirtySource = scenario.startsWith("dirty-");
  const invalidRuntime = ["unavailable-runtime", "invalid-xcode-output"].includes(scenario);
  const failedBuild = scenario.startsWith("build-");
  const failedInstall = scenario.startsWith("gateway-install-");
  const failedPreflight = scenario.startsWith("gateway-preflight-");
  const admissionFailures: [boolean, Partial<Diagnostic>][] = [
    [dirtySource, diagnostic("source-status", "dirty-source")],
    [scenario === "capability-build-incomplete", diagnostic("native-build", "failed")],
    [scenario === "invalid-xcode-output", diagnostic("xcode-version", "failed")],
    [invalidRuntime, diagnostic("simulator-runtime", "not-found")],
    [
      scenario === "build-unjoined",
      diagnostic("native-build", "timeout", { errorCode: "ETIMEDOUT" }),
    ],
    [
      scenario === "build-exit",
      diagnostic("native-build", "exit", { exitCode: 65, context: ["build-failed"] }),
    ],
    [
      failedInstall,
      diagnostic("gateway-install", scenario === "gateway-install-unjoined" ? "timeout" : "failed"),
    ],
    [
      scenario === "gateway-preflight-cleanup-failure",
      diagnostic("cleanup", "cleanup-unconfirmed"),
    ],
    [failedPreflight, diagnostic("gateway-preflight", "failed")],
  ];
  const rejected = admissionFailures.find(([matches]) => matches)?.[1];
  if (rejected) {
    await expect(admission).rejects.toMatchObject({ diagnostic: rejected });
    const unjoined = scenario.endsWith("-unjoined");
    const preserved = unjoined || scenario === "gateway-preflight-cleanup-failure";
    expect(readdirSync(temp)).toHaveLength(preserved ? 1 : 0);
    if (dirtySource) {
      expect(nativeMocks.command.mock.calls).toHaveLength(2);
    }
    if (invalidRuntime) {
      expect(commandsWith("build-for-testing")).toHaveLength(0);
    }
    if (failedInstall || failedPreflight) {
      expect(nativeMocks.build).not.toHaveBeenCalled();
    }
    if (failedBuild || failedInstall) {
      expect(proof.resourcesPreserved).toBe(unjoined ? true : undefined);
    }
    if (failedInstall) {
      expect(nativeMocks.gateway).not.toHaveBeenCalled();
    }
    if (scenario === "capability-build-incomplete") {
      expect(nativeMocks.build).toHaveBeenCalledOnce();
      expect(created).toBe(0);
      expect(lifecycle).not.toContain("mock-start");
    }
    if (failedPreflight) {
      expect(preflightCleanup).toHaveBeenCalledOnce();
      expect(instances).toEqual([]);
      expect(created).toBe(0);
      expect(lifecycle).not.toContain("mock-start");
    }
    return;
  }
  const native = await admission;
  expect(proof).toMatchObject({
    xcode: "27.0",
    xcodeBuild: "27A266a",
    runtime: scenario === "newest-compatible-runtime" ? "26.10" : "26.5",
    runtimeIdentifier:
      scenario === "newest-compatible-runtime"
        ? "com.apple.CoreSimulator.SimRuntime.iOS-26-10"
        : "com.apple.CoreSimulator.SimRuntime.iOS-26-5",
  });
  try {
    if (capabilitySuite) {
      const arm = scenario.endsWith("-simslim") ? "simslim" : "stock";
      const resources = await native.dependencies.create(arm, 1);
      try {
        const interrupted =
          scenario === "capability-mock-exit" || scenario === "capability-cancel-during-boot";
        if (interrupted) {
          await expect(resources.prepare()).rejects.toMatchObject({
            diagnostic:
              scenario === "capability-mock-exit"
                ? { operation: "fixture-server", code: "failed" }
                : { operation: "simulator-ready", code: "cancelled" },
          });
        } else {
          await resources.prepare();
        }
        expect(nativeMocks.install).not.toHaveBeenCalled();
        expect(nativeMocks.gateway).not.toHaveBeenCalled();
        expect(nativeMocks.rpc).not.toHaveBeenCalled();
        expect(nativeMocks.headroom).not.toHaveBeenCalled();
        expect(nativeMocks.build).toHaveBeenCalledOnce();
        expect(nativeMocks.build.mock.calls[0]?.[0].buildDir).toMatch(/capability-build$/u);
        expect(nativeMocks.build.mock.calls[0]?.[0].identity.buildArgs).toContain(
          "-only-testing:OpenClawUITests/SimulatorCapabilityFidelityUITests",
        );
        expect(proof.nativeBuildKind).toBe("uncached-capabilities");
        expect(proof.gateway).toEqual({
          kind: "not-required",
          reason: "functional-capability-suite",
        });
        expect(
          commandsWith("build-for-testing")[0]?.args.filter((arg: string) =>
            arg.startsWith("-only-testing:"),
          ),
        ).toEqual(["-only-testing:OpenClawUITests/SimulatorCapabilityFidelityUITests"]);
        const build = commandsWith("build-for-testing")[0];
        expect(build?.args[build.args.indexOf("-scheme") + 1]).toBe("OpenClawUITests");
        if (!interrupted) {
          expect(proof.fixtures).toEqual(
            containing([
              matching({
                simulatorHeadroom: {
                  status: "not-required",
                  reason: "functional-capability-suite",
                },
              }),
            ]),
          );
        }
        expect(proof.phases).not.toEqual(
          containing([matching({ operation: "simulator-headroom" })]),
        );
        if (scenario !== "capability-mock-exit") {
          expectBefore(lifecycle, [["mock-start", "simulator-create"]]);
        }
        if (arm === "stock" && !interrupted) {
          expect(lifecycle).toContain("boot-ready");
        }
        if (scenario !== "capability-mock-exit") {
          expect(
            commandsWith(arm === "stock" ? "bootstatus" : "scripts/ios-simulator-prepare.sh"),
          ).toHaveLength(1);
        }
        if (scenario.startsWith("capability-test-")) {
          const failure = await resources.testCapabilities!().catch((error: unknown) => error);
          expect(failure).toMatchObject({
            diagnostic: {
              operation: "native-test",
              code: scenario === "capability-test-timeout" ? "timeout" : "exit",
              ...(scenario === "capability-test-timeout" ? {} : { exitCode: 65 }),
              context: containing([
                "xcode-output-unclassified",
                "xcode-message:OPENCLAW_CAPABILITY_RESULT notifications failed:schedule-control",
              ]),
            },
          });
          expect(JSON.stringify(failure)).not.toMatch(/private-native-token|synthetic check/);
          if (scenario === "capability-test-timeout") {
            expect(commandsWith("xcresulttool")).toHaveLength(0);
            const [capabilityFixture] = proof.fixtures as Record<string, unknown>[];
            expect(capabilityFixture).not.toHaveProperty("capabilityResults");
            expect(capabilityFixture).not.toHaveProperty("capabilityResultsUnavailable");
          } else {
            expect(commandsWith("xcresulttool")).toHaveLength(1);
            expectFixtures(
              proof,
              scenario === "capability-test-results-failure"
                ? { capabilityResultsUnavailable: true }
                : { capabilityResults: matching({ results: ["Passed"] }) },
            );
          }
        }
      } finally {
        await resources.cleanup();
      }
      if (scenario !== "capability-mock-exit") {
        expect(lifecycle.at(-1)).toBe("simulator-delete");
      }
      expect(created).toBe(scenario === "capability-mock-exit" ? 0 : 1);
      expect(joinedMocks).toBe(1);
      expect(instances).toEqual([]);
      expectFixtures(proof, { cleanupConfirmed: true });
      return;
    }
    if (simulatorTiming) {
      const resources = await native.dependencies.create("simslim", 1);
      try {
        if (scenario === "simulator-timing-failure") {
          await expect(resources.prepare()).rejects.toMatchObject({
            diagnostic: { operation: "simulator-slim", code: "exit", exitCode: 23 },
          });
        } else {
          await resources.prepare();
        }
        expect(proof.phases).toEqual(
          containing([
            matching({
              operation: "simulator-slim",
              status: scenario === "simulator-timing-failure" ? "failed" : "passed",
              preparationTimings: [
                { phase: "cold-boot", seconds: 1.25, exitCode: 0 },
                {
                  phase: "configure",
                  seconds: 2.5,
                  exitCode: scenario === "simulator-timing-failure" ? 23 : 0,
                },
                ...(scenario === "simulator-timing-failure"
                  ? []
                  : [
                      { phase: "ready", seconds: 3, exitCode: 0 },
                      { phase: "verify", seconds: 0.125, exitCode: 0 },
                    ]),
              ],
            }),
          ]),
        );
        expect(JSON.stringify(proof.phases)).not.toContain("private simulator output");
      } finally {
        await resources.cleanup();
      }
      return;
    }
    if (scenario === "native-build-only") {
      expect(nativeMocks.build).toHaveBeenCalledOnce();
      expect(nativeMocks.install).not.toHaveBeenCalled();
      expect(nativeMocks.gateway).not.toHaveBeenCalled();
      expect(nativeMocks.rpc).not.toHaveBeenCalled();
      expect(created).toBe(0);
      expect(proof.gateway).toBeUndefined();
      expect(proof.gatewayInstallMs).toBeUndefined();
      return;
    }
    expect(nativeMocks.install).toHaveBeenCalledExactlyOnceWith({
      ...(compatibility
        ? { candidateDir: candidateRoot }
        : { selectionDir: path.join(temp, "selection") }),
      installDir: expect.stringMatching(/\/openclaw-ios-release-e2e-[^/]+\/gateway$/u),
      targetSha: (separateCandidate ? "3" : "1").repeat(40),
      signal: abort.signal,
    });
    expect(proof.gateway).toEqual(
      separateCandidate
        ? { kind: "candidate-source", targetSha: "3".repeat(40), sourceSha: "3".repeat(40) }
        : gatewayIdentity,
    );
    expect(proof.gatewayInstallMs).toEqual(expect.any(Number));
    if (scenario === "gateway-only") {
      const gatewayProbe = await native.dependencies.create("stock", 1);
      try {
        await gatewayProbe.prepare();
      } finally {
        await gatewayProbe.cleanup();
      }
      expect(lifecycle).toEqual([
        "gateway-install",
        "gateway-preflight-create",
        "gateway-preflight-start",
        "gateway-preflight-rpc",
        "gateway-preflight-cleanup",
        "mock-start",
        "gateway-create",
        "gateway-start",
        "setup-status",
        "setup-status-ready",
        "setup-code",
        "gateway-cleanup",
        "mock-cleanup",
      ]);
      expect(nativeMocks.build).not.toHaveBeenCalled();
      expect(created).toBe(0);
      expect(joinedMocks).toBe(1);
      expect(fixtureRpcCalls().map(([options]) => options.method)).toEqual([
        "device.pair.setupStatus",
        "device.pair.setupCode",
      ]);
      expectFixtures(proof, { cleanupConfirmed: true });
      return;
    }
    if (setupPlan) {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    }
    let diagnosticsBeforeThreshold = 0;
    let diagnosticsAtThreshold = 0;
    let settledAtThirtySeconds = false;
    let joinedObserverBeforeContinuing = false;
    const reportPending = runTrials("stock", native.dependencies);
    if (setupPlan) {
      await setupStarted;
      if (scenario === "setup-code-fast-success") {
        await vi.advanceTimersByTimeAsync(1_000);
      } else {
        await vi.advanceTimersByTimeAsync(9_999);
        diagnosticsBeforeThreshold = diagnosticCalls;
        await vi.advanceTimersByTimeAsync(1);
        diagnosticsAtThreshold = diagnosticCalls;
        if (scenario.startsWith("setup-code-join-")) {
          await vi.advanceTimersByTimeAsync(1_000);
          joinedObserverBeforeContinuing =
            lifecycle.includes("setup-rpc-settled") &&
            !lifecycle.includes("setup-observer-settled") &&
            !lifecycle.includes("gateway-cleanup") &&
            !lifecycle.includes("live-test");
          await vi.advanceTimersByTimeAsync(2_000);
        } else {
          await vi.advanceTimersByTimeAsync(20_000);
          settledAtThirtySeconds = lifecycle.includes("setup-rpc-settled");
          await vi.advanceTimersByTimeAsync(
            scenario === "setup-code-slow-success" ? 5_000 : 30_000,
          );
        }
      }
    }
    const report = await reportPending;
    expect(instances).toHaveLength(1);
    expect(instances[0]?.cleanup).toHaveBeenCalledOnce();
    expect(JSON.stringify(report)).not.toContain("private");
    if (scenario.includes("handshake-") || scenario.startsWith("setup-code-closed-")) {
      const recovered = scenario.endsWith("-retry");
      const exhausted = scenario === "setup-code-handshake-exhausted";
      const cancelled = scenario === "setup-code-closed-cancelled";
      const dispatched = scenario === "setup-code-closed-after-dispatch";
      const attempts = recovered ? 2 : exhausted ? 3 : 1;
      expect(setupCodeAttempts).toBe(attempts);
      expectFixtures(proof, {
        cleanupConfirmed: true,
        setupRpc: matching({
          attempts,
          authenticated: recovered || dispatched,
          dispatchEntered: recovered || dispatched,
          responseReceived: recovered,
        }),
      });
      expectTrial(report, { status: recovered ? "passed" : "failed" });
      if (!recovered && !cancelled) {
        expect(report.trials[0]?.diagnostics[0]?.context).toEqual(
          containing([
            `rpc-attempts:${attempts}`,
            "rpc-transport-kind:closed",
            `rpc-dispatch-entered:${dispatched}`,
            `rpc-close-code:${dispatched ? 1011 : 1008}`,
            `rpc-close-reason:${exhausted ? "invalid-handshake" : "withheld"}`,
          ]),
        );
      }
      expect(JSON.stringify(proof)).not.toMatch(/private|synthetic/);
      return;
    }
    if (setupPlan) {
      if (scenario !== "setup-code-fast-success") {
        expect(diagnosticsBeforeThreshold).toBe(0);
        expect(diagnosticsAtThreshold).toBe(1);
        if (scenario.startsWith("setup-code-join-")) {
          expect(joinedObserverBeforeContinuing).toBe(true);
        } else {
          expect(settledAtThirtySeconds).toBe(false);
        }
      }
      const [duration, outcome, auth] = setupPlan;
      const success = outcome === "success";
      const authenticated = auth !== false;
      expectFixtures(proof, {
        setupRpc: {
          attempts: 1,
          authenticated,
          dispatchEntered: authenticated,
          responseReceived: success,
          timings: {
            ...(authenticated ? { authenticatedMs: 25, dispatchEnteredMs: 50 } : {}),
            ...(success ? { responseReceivedMs: duration } : {}),
            elapsedMs: duration,
          },
        },
      });
      const setupEvidence = (proof.fixtures as { setupDiagnostics: { stage: string }[] }[])[0];
      if (!setupEvidence) {
        throw new Error("Expected setup fixture evidence");
      }
      expect(
        setupEvidence.setupDiagnostics.filter(({ stage }) => stage === "setup-code-slow"),
      ).toHaveLength(scenario === "setup-code-fast-success" ? 0 : 1);
      const observations = diagnosticCalls;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(diagnosticCalls).toBe(observations);
      expect(vi.getTimerCount()).toBe(0);
      expect(
        fixtureRpcCalls().filter(([options]) => options.method === "device.pair.setupCode"),
      ).toHaveLength(1);
      if (scenario.startsWith("setup-code-join-")) {
        expectBefore(lifecycle, [["setup-observer-settled", "gateway-cleanup"]]);
      }
      if (scenario === "setup-code-join-observer-failure-success") {
        expect(rejectedSlowProgress).toBe(true);
      }
      if (!success) {
        expectFailedTrial(
          report,
          scenario === "setup-code-join-cancel"
            ? "cancelled"
            : scenario === "setup-code-join-failure"
              ? "preparation-failed"
              : "preparation-timeout",
        );
        expect(setupEvidence.setupDiagnostics).toEqual(
          containing([matching({ stage: "setup-code" })]),
        );
      }
    }
    expect(JSON.stringify(proof)).not.toMatch(/private|synthetic|OPENCLAW_E2E_|metadata/);
    expect(progressSnapshots.length).toBeGreaterThan(0);
    expect(progressSnapshots.join("\n")).not.toMatch(/private|synthetic|OPENCLAW_E2E_|metadata/);
    if (
      scenario === "setup-code-join-failure" ||
      scenario === "setup-code-join-cancel" ||
      scenario === "setup-code-auth-timeout"
    ) {
      return;
    }
    if (scenario.startsWith("reply-failure-")) {
      expect(report.complete).toBe(true);
      expectTrial(report, {
        status: "failed",
        errors: ["test-timeout"],
        diagnostics: [{ operation: "native-test", code: "timeout", errorCode: "ETIMEDOUT" }],
      });
      const context = report.trials[0]?.diagnostics[0]?.context;
      expect(context).toEqual(
        containing([
          ...(scenario === "reply-failure-source-only"
            ? ["xctest-location:OpenClawSnapshotUITests+Helpers.swift:350"]
            : [
                scenario === "reply-failure-stable-client"
                  ? "chat-stage:second"
                  : "chat-stage:relaunch",
                "chat-checkpoint:reply",
                scenario === "reply-failure-stable-client"
                  ? "chat-draft-retained:true"
                  : "chat-draft-retained:false",
                "chat-keyboard:true",
                "chat-reply-present:false",
                "chat-writing:false",
                "chat-jump:true",
                "chat-app-foreground:true",
                "chat-input-present:true",
                "chat-transcript-present:true",
                "chat-send-present:false",
              ]),
          ...(scenario === "reply-failure-no-request-log"
            ? ["provider-evidence-unavailable", "provider-log:missing"]
            : [
                "provider-latest-user:relaunch",
                "provider-body-tail:first",
                "provider-marker-match:false",
              ]),
          "model-any-request-stage:start",
          "model-any-request-stage:completed",
          expect.stringMatching(/^failure-evidence-at-ms:\d+$/),
          ...(scenario === "reply-failure-app-log-error"
            ? ["app-evidence-unavailable"]
            : [
                "app-evidence-read",
                "app-connection:node-attempt",
                "app-connection:node-error",
                "app-connection:operator-connected",
                "app-send-stage:invoked",
                "app-send-stage:optimistic-message",
                "app-send-stage:transport-start",
                "app-send-stage:failed",
                "app-send-rpc-error:UNAVAILABLE",
                "app-send-unavailable:history-rebuilding",
                "app-send-unavailable:operator-policy",
                "app-send-unavailable:operator-policy-outcome-unknown",
                "app-send-unavailable:agent-startup",
                "app-send-unavailable:session-reconciliation",
                "app-send-unavailable:other",
                "app-send-rpc-error:INVALID_REQUEST",
                "app-send-stage:dispatch-route-changed",
              ]),
          ...(scenario === "reply-failure-history-error"
            ? ["history-evidence-unavailable"]
            : ["history-user:relaunch", "history-assistant:first"]),
        ]),
      );
      const setupStatus: Record<string, string> = {
        "reply-failure-source-only": "not-recorded",
        "reply-failure-history-error": "unavailable",
        "reply-failure-app-log-error": "unavailable",
        "reply-failure-stable-client": "delivery-uncertain",
      };
      expect(context).toContain(`setup-completion:${setupStatus[scenario] ?? "confirmed"}`);
      expect(context).not.toContain("app-connection:node-disconnected");
      expect(context).not.toContain("provider-marker-match:true");
      expect(context).not.toContain("app-send-stage:transport-accepted");
      expect(context).not.toContain("app-send-unavailable:startup");
      expect(context).not.toContain("app-send-rpc-error:UNKNOWN_CODE");
      expect(historyReadBeforeCommandExit).toBe(true);
      expect(JSON.stringify(report)).not.toMatch(/private|OPENCLAW_E2E_|metadata/);
      return;
    }
    if (scenario === "test-timeout-output") {
      expect(report.complete).toBe(true);
      expectFailedTrial(
        report,
        "test-timeout",
        [
          diagnostic("native-test", "timeout", {
            errorCode: "ETIMEDOUT",
            context: containing([
              "xctest-started",
              "xctest-failed",
              "xctest-location:OpenClawSnapshotUITests.swift:1904",
            ]),
          }),
        ],
        ["failed"],
      );
      return;
    }
    const gatewayExit = preparationFailure("gateway-start", "exit", {
      exitCode: 17,
    });
    const preparationFailures: Record<string, ReturnType<typeof preparationFailure>> = {
      "boot-timeout": preparationFailure("simulator-ready", "timeout"),
      "headroom-timeout": preparationFailure("simulator-headroom", "timeout"),
      "cancel-during-headroom": preparationFailure("simulator-headroom", "cancelled"),
      "gateway-start-failure": preparationFailure("gateway-start", "failed"),
      "setup-status-timeout": preparationFailure("setup-status", "timeout", {
        context: [
          "rpc-attempts:1",
          "rpc-transport-kind:timeout",
          "rpc-authenticated:true",
          "rpc-dispatch-entered:true",
          "rpc-request-dispatched:true",
        ],
      }),
      "setup-status-failure": preparationFailure("setup-status", "failed", {
        context: [],
      }),
      "status-unjoined-gateway-exit": {
        ...gatewayExit,
        errors: ["preparation-failed", "cleanup-failed"],
        diagnostics: [
          ...gatewayExit.diagnostics,
          { operation: "cleanup", code: "cleanup-unconfirmed" },
        ],
      },
      "gateway-exit-during-create": gatewayExit,
      "gateway-exit-during-boot": gatewayExit,
      "cancel-during-boot": preparationFailure("simulator-ready", "cancelled"),
    };
    const preparation = preparationFailures[scenario];
    if (preparation) {
      expect(report.trials).toMatchObject([preparation]);
      expect(lifecycle).not.toContain("live-test");
      expect(lifecycle).not.toContain("setup-code");
      expect(joinedMocks).toBe(1);
      if (scenario === "boot-timeout") {
        expect(lifecycle).toContain("setup-status-ready");
        expect(lifecycle.at(-1)).toBe("simulator-delete");
      } else if (scenario === "gateway-start-failure") {
        expect(created).toBe(0);
        expect(fixtureRpcCalls()).toHaveLength(0);
      }
      if (scenario.startsWith("setup-status-") || scenario === "status-unjoined-gateway-exit") {
        expect(fixtureRpcCalls()).toHaveLength(1);
        expect(created).toBe(0);
        if (scenario === "status-unjoined-gateway-exit") {
          expect(report.complete).toBe(false);
          expect(proof.resourcesPreserved).toBe(true);
        } else {
          expectFixtures(proof, { cleanupConfirmed: true, setupStatusRpc: rpcEvidence(false) });
        }
      }
      if (scenario.includes("during-")) {
        expect(lifecycle.at(-1)).toBe("simulator-delete");
        expect(gatewayChild.listenerCount("exit")).toBe(0);
      }
      return;
    }
    if (
      scenario.startsWith("missing-") ||
      scenario.startsWith("provider-") ||
      scenario === "fixture-exit" ||
      scenario === "gateway-exit"
    ) {
      const failure =
        scenario === "fixture-exit"
          ? diagnostic("fixture-server", "failed")
          : scenario === "gateway-exit"
            ? diagnostic("gateway-start", "exit", { exitCode: 17 })
            : diagnostic("provider-rpc", "failed");
      expectFailedTrial(report, "test-failed", [failure], ["failed"]);
      expect(lifecycle.filter((event) => event === "live-test")).toHaveLength(1);
      expect(lifecycle).not.toContain("reader-test");
      expect(joinedMocks).toBe(1);
      return;
    }
    if (scenario === "reader-failure") {
      expectFailedTrial(
        report,
        "test-failed",
        [diagnostic("native-test", "exit", { exitCode: 65 })],
        ["passed", "failed"],
      );
      expect(lifecycle.filter((event) => event.endsWith("-test"))).toEqual([
        "live-test",
        "reader-test",
      ]);
      expectBefore(lifecycle, [
        ["gateway-cleanup", "reader-test"],
        ["mock-cleanup", "reader-test"],
      ]);
      return;
    }
    if (scenario === "setup-code-timeout" || scenario === "setup-code-rpc-timeout") {
      expect(report.complete).toBe(true);
      expectFailedTrial(report, "preparation-timeout", [
        diagnostic("setup-code", "timeout", {
          ...(scenario === "setup-code-timeout" ? { errorCode: "ETIMEDOUT" } : {}),
          context:
            scenario === "setup-code-rpc-timeout"
              ? [
                  "rpc-attempts:1",
                  "rpc-transport-kind:timeout",
                  "rpc-authenticated:true",
                  "rpc-dispatch-entered:true",
                ]
              : [],
        }),
      ]);
      expectFixtures(proof, {
        trial: 1,
        setupRpc: rpcEvidence(false),
        setupDiagnostics: containing([
          matching({ stage: "before-simulator" }),
          matching({ stage: "after-simulator" }),
          matching({ stage: "setup-code", gatewayExited: false }),
        ]),
      });
      expect(commandsWith("test-without-building")).toHaveLength(0);
      return;
    }
    if (scenario === "cleanup-failure" || scenario === "test-unjoined") {
      expect(report.complete).toBe(false);
      expect(report.trials).toHaveLength(1);
      expect(report.trials[0]?.errors).toContain("cleanup-failed");
      expect(proof.resourcesPreserved).toBe(true);
      if (scenario === "cleanup-failure") {
        expectFixtures(proof, {
          cleanupFailures: [matching({ source: "gateway", code: "failed" })],
        });
      }
      return;
    }
    if (scenario === "test-exit") {
      expect(report.trials.map((trial) => trial.status)).toEqual(["failed"]);
      expect(report.trials[0]?.diagnostics).toEqual([
        {
          operation: "native-test",
          code: "exit",
          exitCode: 65,
          context: containing([
            "test-failed",
            "xctest-location:OpenClawSnapshotUITests+Helpers.swift:401",
            expect.stringMatching(/^failure-evidence-at-ms:\d+$/),
          ]),
        },
      ]);
      const context = report.trials[0]?.diagnostics[0]?.context ?? [];
      expect(context.filter((fact) => fact.startsWith("xctest-location:"))).toEqual([
        "xctest-location:OpenClawSnapshotUITests+Helpers.swift:401",
      ]);
      expect(proof.phases).toEqual(
        containing([matching({ operation: "native-test", checkpoint: "second" })]),
      );
      expect(progressSnapshots.some((snapshot) => snapshot.includes('"checkpoint":"first"'))).toBe(
        true,
      );
      expect(historyReadBeforeCommandExit).toBe(true);
      expect(JSON.stringify(report)).not.toMatch(/private|OPENCLAW_E2E_|metadata/);
      return;
    }
    if (
      [
        "source-late-dirty",
        "source-late-head-change",
        "client-source-late-head",
        "client-source-late-dirty",
      ].includes(scenario)
    ) {
      expect(report.trials.map((trial) => trial.status)).toEqual(["passed"]);
      expect(report.trials[0]?.tests).toHaveLength(2);
      sourceChanged = true;
      await expect(native.assertCurrentSource()).rejects.toMatchObject({
        diagnostic: scenario.endsWith("dirty")
          ? { operation: "source-status", code: "dirty-source" }
          : { operation: "source-head", code: "identity-mismatch" },
      });
      expect(lifecycle.filter((entry) => entry.endsWith("-test"))).toEqual([
        "live-test",
        "reader-test",
      ]);
      return;
    }
    expect(report.trials.map((trial) => trial.status)).toEqual(["passed"]);
    expect(report.trials[0]?.tests.map(({ test, status }) => ({ test, status }))).toEqual(
      IOS_RELEASE_TESTS.map((test) => ({ test, status: "passed" })),
    );
    expectBefore(lifecycle, [
      ["mock-start", "boot-ready"],
      ["gateway-start", "boot-ready"],
      ["gateway-start", "setup-status"],
      ["setup-status-ready", "simulator-create"],
      ["boot-ready", "headroom-ready"],
      ["headroom-ready", "setup-code"],
      ["setup-code", "live-test"],
      ["gateway-cleanup", "reader-test"],
      ["mock-cleanup", "reader-test"],
    ]);
    expect(lifecycle.at(-1)).toBe("simulator-delete");
    expect(created).toBe(1);
    expect(joinedMocks).toBe(1);
    for (const index of instances.keys()) {
      expect(fixtureRpcCalls()).toHaveLength(2);
      expect(fixtureRpcCalls()[0]?.[0]).toEqual(
        matching({
          method: "device.pair.setupStatus",
          params: {
            setupId: expect.stringMatching(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u),
          },
          timeoutMs: 30_000,
          sharedStateMode: "read-only",
          token: `synthetic-token-${index + 1}`,
          url: `ws://127.0.0.1:${20001 + index}`,
        }),
      );
      expect(fixtureRpcCalls()[1]?.[0]).toEqual({
        config: {},
        configPath: `/private/fixture-${index + 1}/config.json`,
        url: `ws://127.0.0.1:${20001 + index}`,
        token: `synthetic-token-${index + 1}`,
        ignoreEnvUrlOverride: true,
        deviceIdentity: null,
        sharedStateMode: "read-only",
        method: "device.pair.setupCode",
        params: { publicUrl: `ws://127.0.0.1:${20001 + index}`, includeQr: false },
        timeoutMs: 60_000,
        signal: expect.any(AbortSignal),
        onHelloOk: expect.any(Function),
        assertDispatchCurrent: expect.any(Function),
      });
    }
    expectFixtures(proof, {
      trial: 1,
      cleanupConfirmed: true,
      setupStatusRpc: rpcEvidence(true),
      setupRpc: rpcEvidence(true),
      providerMessages: [
        { stage: "first", received: true },
        { stage: "second", received: true },
        { stage: "relaunch", received: true },
      ],
    });
    expect(proof.fixtures).not.toEqual(containing([matching({ gatewayExited: true })]));
    expect(gatewayChild.listenerCount("exit")).toBe(0);
    expect(proof.phases).toEqual(
      containing([
        matching({
          operation: "native-test",
          trial: 1,
          status: "passed",
          checkpoint: "overview",
        }),
      ]),
    );
    const builds = commandsWith("build-for-testing");
    expect(builds).toHaveLength(1);
    const [nativeBuild] = builds;
    expect(nativeBuild.args).toEqual(
      containing([
        "-configuration",
        "Debug",
        "ARCHS=arm64",
        "COMPILER_INDEX_STORE_ENABLE=NO",
        "CODE_SIGNING_ALLOWED=YES",
        "CODE_SIGN_IDENTITY=-",
        "CODE_SIGN_STYLE=Manual",
        "PROVISIONING_PROFILE=",
        "PROVISIONING_PROFILE_SPECIFIER=",
      ]),
    );
    expect(nativeBuild.args).not.toContain("-allowProvisioningUpdates");
    expect(nativeMocks.build).toHaveBeenCalledOnce();
    expect(nativeMocks.build.mock.calls[0]?.[0].identity).toMatchObject({
      sourceSha: (compatibility ? "2" : "1").repeat(40),
      checkoutPath: compatibility ? clientRoot : process.cwd(),
      sdkVersion: "27.0",
      platform: "darwin",
      arch: "arm64",
    });
    if (compatibility) {
      expect(proof).toMatchObject({
        harnessSha: "1".repeat(40),
        client: {
          kind: "stable-release-source-rebuild",
          clientSha: "2".repeat(40),
          releaseTag: "v2026.11.1",
        },
      });
      for (const command of [
        ...commandsWith("ios:gen"),
        ...builds,
        ...commandsWith("test-without-building"),
      ]) {
        expect(command.cwd).toBe(clientRoot);
      }
      expect(commandsWith("scripts/e2e/mock-openai-server.mjs")[0]?.cwd).toBe(process.cwd());
    }
    const tests = commandsWith("test-without-building");
    expect(tests.map(({ env }) => env.TEST_RUNNER_OPENCLAW_IOS_LIVE_SETUP_CODE)).toEqual([
      "synthetic-code-1",
      "",
    ]);
    for (const { args: testArgs } of tests) {
      expect(testArgs).toContain("platform=iOS Simulator,id=11111111-2222-3333-4444-000000000001");
      expect(
        testArgs.slice(testArgs.indexOf("-xctestrun"), testArgs.indexOf("-xctestrun") + 2),
      ).toEqual(["-xctestrun", xctestrunPath]);
      expect(testArgs.some((argument: string) => argument.startsWith("CODE_SIGN"))).toBe(false);
      const diagnosticsIndex = testArgs.indexOf("-collect-test-diagnostics");
      expect(testArgs.slice(diagnosticsIndex, diagnosticsIndex + 2)).toEqual([
        "-collect-test-diagnostics",
        "never",
      ]);
      for (const excluded of [
        "-project",
        "-derivedDataPath",
        "-test-iterations",
        "-retry-tests-on-failure",
        "-run-tests-until-failure",
      ]) {
        expect(testArgs).not.toContain(excluded);
      }
    }
    expect(commandsWith("xcresulttool").map(({ args }) => args.slice(0, 4))).toEqual([
      ["xcresulttool", "get", "test-results", "tests"],
      ["xcresulttool", "get", "test-results", "tests"],
    ]);
    expect(commandsWith("delete").map(({ args }) => args.at(-1))).toEqual([
      "11111111-2222-3333-4444-000000000001",
    ]);
    expect(nativeMocks.gateway.mock.calls[1]?.[0]).toMatchObject({
      config: {
        gateway: { controlUi: { enabled: false } },
        agents: { defaults: { model: { primary: "openai/ios-e2e" } } },
      },
      env: gatewayEnv,
    });
  } finally {
    if (
      scenario === "cleanup-failure" ||
      scenario === "test-unjoined" ||
      scenario === "status-unjoined-gateway-exit"
    ) {
      await expect(native.cleanup()).rejects.toMatchObject({
        diagnostic: { operation: "cleanup", code: "cleanup-unconfirmed" },
      });
      expect(readdirSync(temp)).toHaveLength(1);
    } else {
      await native.cleanup();
      expect(readdirSync(temp)).toEqual([]);
      expect(isolatedGateway.dispose).toHaveBeenCalledTimes(separateCandidate ? 1 : 0);
    }
  }
});
