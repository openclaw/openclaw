import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, stripVTControlCharacters } from "node:util";
import {
  collectNestedErrorCandidates,
  extractErrorCodeOrErrno,
} from "@openclaw/normalization-core/error-coercion";
import { requireExactTestResults } from "./lib/ios-test-results.mjs";
import { parseReleaseVersion } from "./lib/release-version.mjs";

export const IOS_RELEASE_TESTS = [
  "OpenClawUITests/OpenClawSnapshotUITests/testLiveGatewayPairChatAndRelaunch",
  "OpenClawUITests/OpenClawSnapshotUITests/testKeyboardOpenPreservesTranscriptAndFollowsLiveEdgeAfterSend",
] as const;
export const MODEL_REF = "openai/ios-e2e";
const IOS_RELEASE_CHAT_FAILURE =
  /IOS_RELEASE_CHAT_FAILURE (first|second|relaunch) (submission|reply) draft=(true|false) keyboard=(true|false) reply=(true|false) (?:working|writing)=(true|false) jump=(true|false) foreground=(true|false) input=(true|false) transcript=(true|false) send=(true|false)/u;
export const IOS_RELEASE_TEST_FAILURE_LOCATION =
  /(?:^|\/)(OpenClawSnapshotUITests(?:\+(?:Chat|Helpers))?\.swift):([1-9][0-9]{0,4})(?::[0-9]+)?: error:/gmu;
const SAMPLE_INTERVAL_MS = 1_000;
const MAX_SAMPLE_GAP_MS = 3_000;
const MAX_MEASUREMENT_TIMINGS = 4_096;
export type Mode = "stock" | "compare";
export type Arm = "stock" | "simslim";
export type TestIdentity = (typeof IOS_RELEASE_TESTS)[number];
type JsonObject = Record<string, unknown>;

export type Operation =
  | "source-head"
  | "source-status"
  | "xcode-version"
  | "simslim-version"
  | "simulator-runtime"
  | "gateway-install"
  | "gateway-preflight"
  | "native-generate"
  | "native-build"
  | "native-build-reuse"
  | "simulator-create"
  | "simulator-boot"
  | "simulator-ready"
  | "simulator-headroom"
  | "simulator-slim"
  | "simulator-delete"
  | "fixture-server"
  | "gateway-start"
  | "setup-status"
  | "setup-code"
  | "native-test"
  | "app-diagnostics"
  | "provider-rpc"
  | "test-results"
  | "simulator-measure"
  | "cleanup";
type OperationCode =
  | "failed"
  | "exit"
  | "timeout"
  | "cancelled"
  | "not-found"
  | "permission-denied"
  | "dirty-source"
  | "identity-mismatch"
  | "unsupported"
  | "cleanup-unconfirmed";
type Diagnostic = {
  operation: Operation;
  code: OperationCode;
  exitCode?: number;
  errorCode?: string;
  context: string[];
};

const XCODE_FAILURE_MARKERS: [string, string][] = [
  ["unable to find a destination", "destination-unavailable"],
  ["could not resolve package dependencies", "package-resolution-failed"],
  ["build failed", "build-failed"],
  ["test failed", "test-failed"],
  ["permission denied", "permission-denied"],
  ["no space left", "disk-full"],
  ["connection refused", "connection-refused"],
];

export function summarizeXcodeFailure(output: string): string[] {
  const lines = stripVTControlCharacters(output)
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  const capabilityResults = lines.flatMap((line) => {
    const result = line.match(
      /\bOPENCLAW_CAPABILITY_RESULT (?:network|notifications) (?:passed|unexpected|failed:(?:loopback-input|network-path|loopback-response|initial-settings|initial-state-unexpected|authorization|authorization-denied|authorization-status|schedule-control|schedule-delivery|schedule-control-timeout|schedule-control-rejected|schedule-delivered-control-timeout|schedule-delivered-control-rejected|schedule-delivery-timeout|schedule-delivery-rejected|delivery|targeted-removal|cleanup|cancelled|probe))(?=\s|$)/u,
    );
    return result ? [`xcode-message:${result[0]}`] : [];
  });
  const general = lines.filter((line) => !line.includes("OPENCLAW_CAPABILITY_RESULT")).join("\n");
  const tags = XCODE_FAILURE_MARKERS.filter(([match]) => general.toLowerCase().includes(match)).map(
    ([, tag]) => `xcode-message:${tag}`,
  );
  if (general && tags.length === 0) {
    tags.push("xcode-output-unclassified");
  }
  return [...new Set([...capabilityResults, ...tags])].slice(0, 8);
}

export class OperationError extends Error {
  diagnostic: Diagnostic;
  constructor(operation: Operation, code: OperationCode, exitCode?: number, output = "") {
    super(`${operation}:${code}`);
    this.diagnostic = {
      operation,
      code,
      ...(Number.isInteger(exitCode) && exitCode! >= 0 && exitCode! <= 255 ? { exitCode } : {}),
      context: XCODE_FAILURE_MARKERS.filter(([match]) => output.toLowerCase().includes(match)).map(
        ([, tag]) => tag,
      ),
    };
    if (operation === "native-build") {
      if (/(?:^|\n)[^\n]*\.swift:[1-9][0-9]{0,5}:(?:[0-9]+:)? error:/u.test(output)) {
        this.diagnostic.context.push("swift-compiler-error");
      }
      if (code === "exit" && this.diagnostic.context.length === 0) {
        this.diagnostic.context.push(...summarizeXcodeFailure(output));
        if (this.diagnostic.context.length === 0) {
          this.diagnostic.context.push(
            output.trim() ? "xcode-output-unclassified" : "xcode-output-empty",
          );
        }
      }
    }
    if (operation === "native-test") {
      const chatFailure = output.match(IOS_RELEASE_CHAT_FAILURE);
      if (chatFailure) {
        this.diagnostic.context.push(
          `chat-stage:${chatFailure[1]}`,
          `chat-checkpoint:${chatFailure[2]}`,
          `chat-draft-retained:${chatFailure[3]}`,
          `chat-keyboard:${chatFailure[4]}`,
          `chat-reply-present:${chatFailure[5]}`,
          `chat-writing:${chatFailure[6]}`,
          `chat-jump:${chatFailure[7]}`,
          `chat-app-foreground:${chatFailure[8]}`,
          `chat-input-present:${chatFailure[9]}`,
          `chat-transcript-present:${chatFailure[10]}`,
          `chat-send-present:${chatFailure[11]}`,
        );
      }
      for (const status of ["started", "passed", "failed"] as const) {
        if (
          IOS_RELEASE_TESTS.some((test) => {
            const [bundle, suite, name] = test.split("/");
            return output.includes(`Test Case '-[${bundle}.${suite} ${name}]' ${status}`);
          })
        ) {
          this.diagnostic.context.push(`xctest-${status}`);
        }
      }
      const failures = [...output.matchAll(IOS_RELEASE_TEST_FAILURE_LOCATION)];
      const locations = failures.map((match) => `${match[1]}:${match[2]}`);
      this.diagnostic.context.push(
        ...[...new Set(locations)].slice(0, 8).map((location) => `xctest-location:${location}`),
      );
      // XCTest can report an interaction error at the same source line as a failed assertion.
      const reasons = new Set<string>();
      for (const failure of failures.slice(0, 8)) {
        const start = failure.index + failure[0].length;
        const message = output.slice(start, start + 1024).split(/\r?\n/u, 1)[0] ?? "";
        for (const [pattern, reason] of [
          [/XCTAssertTrue failed/u, "assert-true"],
          [/multiple matching elements|multiple matches/iu, "multiple-matches"],
          [/failed to get matching snapshot/iu, "snapshot-failed"],
          [/failed to determine hittability/iu, "hittability-undetermined"],
          [/Gateway setup must close after connecting/u, "setup-dismissal-timeout"],
          [/application is not running|application crashed/iu, "app-not-running"],
        ] as const) {
          if (pattern.test(message)) {
            reasons.add(`xctest-reason:${reason}`);
          }
        }
      }
      this.diagnostic.context.push(...reasons);
    }
  }
}

export function operationError(operation: Operation, error: unknown, output = ""): OperationError {
  const code = collectNestedErrorCandidates(error)
    .map(extractErrorCodeOrErrno)
    .find(
      (candidate) =>
        candidate &&
        ["ETIMEDOUT", "ABORT_ERR", "ENOENT", "EACCES", "EPERM", "ENOSPC"].includes(candidate),
    );
  const failure = new OperationError(
    operation,
    code === "ETIMEDOUT"
      ? "timeout"
      : code === "ABORT_ERR"
        ? "cancelled"
        : code === "ENOENT"
          ? "not-found"
          : code === "EACCES"
            ? "permission-denied"
            : "failed",
    undefined,
    output,
  );
  if (code) {
    failure.diagnostic.errorCode = code;
  }
  return failure;
}

function object(value: unknown): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("invalid-json-object");
  }
  return value as JsonObject;
}

export type Measurement = { processes: number; bytes: number; cpu: number };
export function parseMeasurement(value: unknown): Measurement {
  const row = object(value);
  if (
    !Number.isSafeInteger(row.processes) ||
    (row.processes as number) <= 0 ||
    !Number.isSafeInteger(row.bytes) ||
    (row.bytes as number) <= 0 ||
    typeof row.cpu !== "number" ||
    !Number.isFinite(row.cpu) ||
    row.cpu < 0
  ) {
    throw new Error("invalid-measurement");
  }
  return { processes: row.processes as number, bytes: row.bytes as number, cpu: row.cpu };
}

export type Sample = Measurement & { atMs: number };
export function summarizeMeasurements(samples: Sample[], errors: number, durationMs: number) {
  let previous = 0;
  const gaps = [...samples.map((sample) => sample.atMs), durationMs].map((at) => {
    const gap = at - previous;
    previous = at;
    return gap;
  });
  const gapCount = gaps.filter((gap) => gap < 0 || gap > MAX_SAMPLE_GAP_MS).length;
  return {
    window: "boot-complete-test" as const,
    metric: "simulator-tree-phys-footprint" as const,
    intervalMs: SAMPLE_INTERVAL_MS,
    samples,
    errors,
    gapCount,
    maxGapMs: Math.max(0, ...gaps),
    peakBytes: Math.max(0, ...samples.map((sample) => sample.bytes)),
    complete: samples.length >= 2 && errors === 0 && gapCount === 0,
  };
}

export function armPlan(mode: Mode): { pair: number; arm: Arm }[] {
  if (mode === "stock") {
    return [{ pair: 1, arm: "stock" }];
  }
  return [
    ["stock", "simslim"],
    ["simslim", "stock"],
    ["stock", "simslim"],
    ["simslim", "stock"],
  ].flatMap((arms, index) => arms.map((arm) => ({ pair: index + 1, arm: arm as Arm })));
}

export const gatewayEnv = {
  OPENCLAW_TEST_MINIMAL_GATEWAY: "0",
  OPENCLAW_SKIP_CHANNELS: "0",
  OPENCLAW_SKIP_PROVIDERS: "0",
  OPENAI_API_KEY: "ios-e2e-synthetic-key",
  OPENCLAW_DEBUG_MODEL_TRANSPORT: "1",
};

export function testRunnerEnv(setupCode: string): NodeJS.ProcessEnv {
  return {
    TEST_RUNNER_OPENCLAW_IOS_LIVE_GATEWAY: "1",
    TEST_RUNNER_OPENCLAW_IOS_LIVE_SETUP_CODE: setupCode,
  };
}

type TrialResources = {
  prepare: () => Promise<void>;
  test: (test: TestIdentity) => Promise<unknown>;
  testCapabilities?: () => Promise<unknown>;
  measure: () => Promise<unknown>;
  cleanup: () => Promise<void>;
};
export type Trial = {
  pair: number;
  arm: Arm;
  tests: { test: TestIdentity; status: "failed" | "passed"; ms: number }[];
  status: "failed" | "passed";
  errors: string[];
  diagnostics: Diagnostic[];
  preparationMs: number;
  testMs: number;
  totalMs: number;
  measurement?: ReturnType<typeof summarizeMeasurements>;
  timing?: {
    measurements: {
      scheduledAtMs: number;
      startedAtMs: number;
      endedAtMs: number;
      outcome: "passed" | "failed";
      code?: OperationCode;
    }[];
    droppedMeasurements: number;
    tests: { test: TestIdentity; startedAtMs: number; endedAtMs: number }[];
  };
};
export type TrialDependencies = {
  create: (arm: Arm, index: number) => Promise<TrialResources>;
  now: () => number;
  wait: (ms: number, signal: AbortSignal) => Promise<void>;
  signal: AbortSignal;
  measure: boolean;
};

export async function runTrials(mode: Mode, deps: TrialDependencies) {
  if (mode === "compare" && !deps.measure) {
    throw new Error("comparison-meter-required");
  }
  const trials: Trial[] = [];
  const arms: { pair: number; arm: Arm; totalMs: number }[] = [];
  for (const planned of armPlan(mode)) {
    const armStarted = deps.now();
    if (deps.signal.aborted) {
      return { trials, arms, complete: false };
    }
    const started = deps.now();
    const trial: Trial = {
      ...planned,
      tests: [],
      status: "failed",
      errors: [],
      diagnostics: [],
      preparationMs: 0,
      testMs: 0,
      totalMs: 0,
    };
    trials.push(trial);
    let resources: TrialResources | undefined;
    let testStarted: number | undefined;
    let collector: Promise<void> | undefined;
    const stopCollection = new AbortController();
    const samples: Sample[] = [];
    let measurementErrors = 0;
    let cleanupFailed = false;
    let stage = "preparation";
    try {
      resources = await deps.create(planned.arm, trials.length);
      await resources.prepare();
      trial.preparationMs = deps.now() - started;
      deps.signal.throwIfAborted();
      stage = "test";
      testStarted = deps.now();
      if (deps.measure) {
        const timing: NonNullable<Trial["timing"]> = {
          measurements: [],
          droppedMeasurements: 0,
          tests: [],
        };
        trial.timing = timing;
        const measure = async (scheduled: number) => {
          const call: (typeof timing.measurements)[number] = {
            scheduledAtMs: scheduled - testStarted!,
            startedAtMs: deps.now() - testStarted!,
            endedAtMs: 0,
            outcome: "passed",
          };
          try {
            const measurement = parseMeasurement(await resources!.measure());
            call.endedAtMs = deps.now() - testStarted!;
            samples.push({ ...measurement, atMs: call.endedAtMs });
          } catch (error) {
            call.endedAtMs = deps.now() - testStarted!;
            call.outcome = "failed";
            call.code =
              error instanceof OperationError
                ? error.diagnostic.code
                : operationError("simulator-measure", error).diagnostic.code;
            measurementErrors++;
            if (error instanceof OperationError && trial.diagnostics.length < 8) {
              trial.diagnostics.push(error.diagnostic);
            }
          } finally {
            if (timing.measurements.length < MAX_MEASUREMENT_TIMINGS) {
              timing.measurements.push(call);
            } else {
              timing.droppedMeasurements++;
            }
          }
        };
        await measure(testStarted);
        collector = (async () => {
          let next = testStarted! + SAMPLE_INTERVAL_MS;
          while (!stopCollection.signal.aborted && !deps.signal.aborted) {
            try {
              await deps.wait(Math.max(0, next - deps.now()), stopCollection.signal);
            } catch {
              if (!stopCollection.signal.aborted && !deps.signal.aborted) {
                measurementErrors++;
              }
              break;
            }
            if (stopCollection.signal.aborted || deps.signal.aborted) {
              break;
            }
            await measure(next);
            next += SAMPLE_INTERVAL_MS;
          }
        })();
      }
      for (const test of IOS_RELEASE_TESTS) {
        const testResult: Trial["tests"][number] = { test, status: "failed", ms: 0 };
        trial.tests.push(testResult);
        const caseStarted = deps.now();
        const testTiming = { test, startedAtMs: caseStarted - testStarted, endedAtMs: 0 };
        trial.timing?.tests.push(testTiming);
        try {
          deps.signal.throwIfAborted();
          requireExactTestResults(await resources.test(test), [test]);
          testResult.status = "passed";
        } finally {
          const ended = deps.now();
          testResult.ms = ended - caseStarted;
          testTiming.endedAtMs = ended - testStarted;
        }
      }
    } catch (error) {
      if (error instanceof OperationError) {
        trial.diagnostics.push(error.diagnostic);
      }
      const resultErrors = [
        "test-skipped",
        "test-identity-or-result",
        "failed-test-child",
        "repeated-test",
      ];
      trial.errors.push(
        deps.signal.aborted
          ? "cancelled"
          : (error as { code?: string })?.code === "ETIMEDOUT" ||
              (error instanceof OperationError && error.diagnostic.code === "timeout")
            ? `${stage}-timeout`
            : error instanceof Error && resultErrors.includes(error.message)
              ? error.message
              : `${stage}-failed`,
      );
    } finally {
      stopCollection.abort();
      await collector;
      if (testStarted !== undefined) {
        trial.testMs = deps.now() - testStarted;
        if (deps.measure) {
          trial.measurement = summarizeMeasurements(samples, measurementErrors, trial.testMs);
          if (!trial.measurement.complete) {
            trial.errors.push("incomplete-measurement");
          }
        }
      } else {
        trial.preparationMs = deps.now() - started;
      }
      try {
        await resources?.cleanup();
      } catch (error) {
        if (error instanceof OperationError) {
          trial.diagnostics.push(error.diagnostic);
        }
        trial.errors.push("cleanup-failed");
        cleanupFailed = true;
      }
      trial.totalMs = deps.now() - started;
      if (deps.signal.aborted && !trial.errors.includes("cancelled")) {
        trial.errors.push("cancelled");
      }
      trial.status = trial.errors.length === 0 ? "passed" : "failed";
    }
    if (cleanupFailed) {
      return { trials, arms, complete: false };
    }
    arms.push({ ...planned, totalMs: deps.now() - armStarted });
  }
  return { trials, arms, complete: !deps.signal.aborted };
}

async function main() {
  const { values } = parseArgs({
    options: {
      mode: { type: "string", default: "stock" },
      "target-sha": { type: "string" },
      "candidate-root": { type: "string" },
      "harness-sha": { type: "string" },
      "client-root": { type: "string" },
      "client-sha": { type: "string" },
      "client-release-tag": { type: "string" },
      output: { type: "string" },
      "build-dir": { type: "string" },
      "build-only": { type: "boolean", default: false },
      "gateway-only": { type: "boolean", default: false },
      "gateway-selection": { type: "string" },
    },
  });
  const clientOptions = [values["client-root"], values["client-sha"], values["client-release-tag"]];
  const compatibility = clientOptions.some((value) => value !== undefined);
  const releaseTag = values["client-release-tag"];
  const release = releaseTag?.startsWith("v") ? parseReleaseVersion(releaseTag.slice(1)) : null;
  if (
    ((values["candidate-root"] !== undefined || values["harness-sha"] !== undefined) &&
      (!compatibility ||
        (values["candidate-root"] !== undefined && !values["candidate-root"].trim()) ||
        (values["harness-sha"] !== undefined && !/^[a-f0-9]{40}$/u.test(values["harness-sha"])))) ||
    (compatibility &&
      (!values["client-root"]?.trim() ||
        !/^[a-f0-9]{40}$/u.test(values["client-sha"] ?? "") ||
        !release ||
        release.channel !== "stable" ||
        release.patch >= 33 ||
        releaseTag !== `v${release.version}`)) ||
    (values.mode !== "stock" && values.mode !== "compare") ||
    !/^[a-f0-9]{40}$/u.test(values["target-sha"] ?? "") ||
    !values.output ||
    (values["build-only"] && !values["build-dir"]) ||
    (values["gateway-only"] && (values["build-only"] || values.mode !== "stock"))
  ) {
    throw new Error(
      "usage: --mode stock|compare --target-sha <full-sha> --output <proof.json> [--candidate-root <checkout> --harness-sha <full-sha>] [--client-root <checkout> --client-sha <full-sha> --client-release-tag <stable-tag>]",
    );
  }
  const started = performance.now();
  const abort = new AbortController();
  const cancel = () => abort.abort();
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  const proof: Record<string, unknown> = {
    schema: 2,
    targetSha: values["target-sha"],
    harnessSha: null,
    mode: values.mode,
    kind: values["gateway-only"]
      ? "gateway-probe"
      : values["build-only"]
        ? "native-build"
        : "qualification",
    model: MODEL_REF,
    status: "failed",
    trials: [],
    errors: [],
    diagnostics: [],
  };
  let cleanup: (() => Promise<void>) | undefined;
  await mkdir(path.dirname(values.output), { recursive: true });
  let pendingWrite = Promise.resolve();
  const writeProof = () => {
    const bytes = `${JSON.stringify(proof, null, 2)}\n`;
    pendingWrite = pendingWrite.then(async () => {
      const temporary = `${values.output}.tmp`;
      await writeFile(temporary, bytes, { mode: 0o600 });
      await rename(temporary, values.output!);
    });
    return pendingWrite;
  };
  try {
    const { createNativeDependencies } = await import("./lib/ios-release-e2e-native.js");
    const native = await createNativeDependencies({
      mode: values.mode,
      targetSha: values["target-sha"]!,
      signal: abort.signal,
      proof,
      buildDir: values["build-dir"],
      gatewayOnly: values["gateway-only"],
      buildOnly: values["build-only"],
      ...(compatibility
        ? {
            candidateRoot: path.resolve(values["candidate-root"] ?? process.cwd()),
            harnessSha: values["harness-sha"] ?? values["target-sha"]!,
            clientRoot: path.resolve(values["client-root"]!),
            clientSha: values["client-sha"]!,
            clientReleaseTag: values["client-release-tag"]!,
          }
        : {
            gatewaySelectionDir: path.resolve(
              values["gateway-selection"] ?? `${values.output}.gateway`,
            ),
          }),
      onProgress: writeProof,
    });
    cleanup = native.cleanup;
    let status: string;
    if (values["build-only"]) {
      status = "built";
    } else if (values["gateway-only"]) {
      const fixture = await native.dependencies.create("stock", 1);
      try {
        await fixture.prepare();
        status = "probe-passed";
      } finally {
        await fixture.cleanup();
      }
    } else {
      const result = await runTrials(values.mode, native.dependencies);
      Object.assign(proof, result);
      status =
        result.complete && result.trials.every((trial) => trial.status === "passed")
          ? "passed"
          : "failed";
    }
    await native.assertCurrentSource();
    proof.status = status;
  } catch (error) {
    proof.status = "failed";
    if (error instanceof OperationError) {
      (proof.diagnostics as Diagnostic[]).push(error.diagnostic);
    }
    (proof.errors as string[]).push(abort.signal.aborted ? "cancelled" : "gate-setup-failed");
  } finally {
    try {
      await cleanup?.();
    } catch (error) {
      if (error instanceof OperationError) {
        (proof.diagnostics as Diagnostic[]).push(error.diagnostic);
      }
      proof.status = "failed";
      (proof.errors as string[]).push("gate-cleanup-failed");
    }
    proof.harnessMs = performance.now() - started;
    proof.overallMs = proof.harnessMs;
    await writeProof();
    process.removeListener("SIGINT", cancel);
    process.removeListener("SIGTERM", cancel);
  }
  process.exitCode = ["passed", "built", "probe-passed"].includes(String(proof.status)) ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  void main().catch(() => {
    console.error("iOS E2E failed before proof could be written.");
    process.exitCode = 1;
  });
}
