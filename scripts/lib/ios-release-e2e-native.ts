import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { DevicePairSetupCodeResult } from "../../packages/gateway-protocol/src/schema/devices.js";
import { stripInboundMetadata } from "../../src/auto-reply/reply/strip-inbound-meta.js";
import { isGatewayTransportError } from "../../src/gateway/transport-error.js";
import type { OpenClawTestInstance } from "../../test/helpers/openclaw-test-instance.js";
import { applyMockOpenAiModelConfig } from "../e2e/lib/fixtures/mock-openai-config.mjs";
import { readMockUserText } from "../e2e/lib/mock-inference-facts.js";
import {
  gatewayEnv,
  IOS_RELEASE_TEST_FAILURE_LOCATION,
  IOS_RELEASE_TESTS,
  MODEL_REF,
  OperationError,
  operationError,
  summarizeXcodeFailure,
  testRunnerEnv,
  type Mode,
  type Operation,
  type TrialDependencies,
} from "../ios-release-e2e.js";
import { markIosResourcePhase } from "../ios-resource-timeline.mjs";
import {
  collectGatewayProcessDiagnostics,
  parseIOSSimulatorTiming,
  summarizeGatewayLanes,
  summarizeGatewayLogs,
  summarizeIOSBuildTiming,
} from "./ios-release-e2e-diagnostics.js";
import { prepareIOSReleaseGateway } from "./ios-release-gateway.js";
import {
  IOS_SIMULATOR_CAPABILITY_SUITE,
  IOS_SIMULATOR_CAPABILITY_TESTS,
} from "./ios-simulator-capabilities.js";
import { waitForIOSSimulatorHeadroom } from "./ios-simulator-headroom.js";
import { summarizeTestResultShape } from "./ios-test-results.mjs";
import { hasUnjoinedWork, runManagedCommand } from "./managed-child-process.mjs";

const DEVICE_TYPE = "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro";
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const CONNECTION_MARKERS = [
  ["connect attempt epochMs=", "node-attempt"],
  ["gateway connected host=", "node-connected"],
  ["gateway connect error:", "node-error"],
  ["gateway disconnected reason:", "node-disconnected"],
  ["operator gateway connected host=", "operator-connected"],
  ["operator gateway connect error:", "operator-error"],
  ["operator gateway disconnected reason=", "operator-disconnected"],
  ["Gateway credential handoff missing roles:", "handoff-incomplete"],
  ["Gateway credential handoff persistence failed", "handoff-persistence-failed"],
] as const;

function setupCompletion(value: unknown, setupId: string | undefined) {
  if (!setupId || !isRecord(value)) {
    return "unavailable";
  }
  if (isRecord(value.completion) && value.completion.setupId === setupId) {
    return "confirmed";
  }
  if (isRecord(value.deliveryUncertain) && value.deliveryUncertain.setupId === setupId) {
    return "delivery-uncertain";
  }
  return Object.keys(value).length === 0 ? "not-recorded" : "unavailable";
}

const CHAT_MARKERS = [
  ["first", "OPENCLAW_E2E_FIRST"],
  ["second", "OPENCLAW_E2E_SECOND"],
  ["relaunch", "OPENCLAW_E2E_RELAUNCH"],
] as const;

// Keep only fixed categories: raw RPC messages may contain private data.
const UNAVAILABLE_SEND_PREFIXES = [
  ["chat.send unavailable during gateway startup", "startup"],
  ["chat.send unavailable during gateway shutdown", "shutdown"],
  ["chat.send unavailable during gateway restart", "restart"],
  ["Gateway is restarting; retry after reconnecting", "restart"],
  ["chat.send unavailable during gateway suspension", "suspension"],
  ["Chat history is rebuilding.", "history-rebuilding"],
  ["Chat input is being admitted;", "admission-pending"],
  ["OpenClaw is busy saving your conversation.", "storage-busy"],
  ["OpenClaw's storage worker ran out of memory.", "storage-memory"],
  ["The database connection was lost.", "storage-connection"],
  ["Gateway access policy is unavailable;", "operator-policy"],
  [
    "Gateway access policy is unavailable. The operation may have completed; check its status before retrying.",
    "operator-policy-outcome-unknown",
  ],
  ["Agent main has not completed startup inspection and preparation.", "agent-startup"],
  ["database locked by another process", "agent-locked"],
  ["StateDatabaseAccessError: Schema lock", "schema-lock"],
  ["StateDatabaseAccessError: Offline maintenance", "offline-maintenance"],
  ["OpenClaw couldn't save your conversation because the disk is full.", "storage-full"],
  ["OpenClaw doesn't have permission to save your conversation.", "storage-permission"],
  ["OpenClaw couldn't save your conversation. Check the storage", "storage-io"],
  ["This conversation changed while OpenClaw was working.", "writer-fenced"],
  ["OpenClaw couldn't confirm the last update to this conversation.", "session-reconciliation"],
  ["agent returned an error payload", "agent-error"],
] as const;

function collectUnavailableSendFacts(log: string, facts: Set<string>) {
  const marker = "] chat.send failed error=chat.send: [UNAVAILABLE] ";
  for (const line of log.split("\n")) {
    const index = line.indexOf(marker);
    if (index === -1) {
      continue;
    }
    const message = line.slice(index + marker.length);
    const match = UNAVAILABLE_SEND_PREFIXES.find(([prefix]) => message.startsWith(prefix));
    facts.add(`app-send-unavailable:${match?.[1] ?? "other"}`);
  }
}

export async function createNativeDependencies(options: {
  mode: Mode;
  targetSha: string;
  candidateRoot?: string;
  harnessSha?: string;
  clientRoot?: string;
  clientSha?: string;
  clientReleaseTag?: string;
  signal: AbortSignal;
  proof: Record<string, unknown>;
  buildDir?: string;
  gatewaySelectionDir?: string;
  buildOnly?: boolean;
  gatewayOnly?: boolean;
  capabilitySuite?: true;
  onProgress?: () => Promise<void>;
}): Promise<{
  dependencies: TrialDependencies;
  assertCurrentSource: () => Promise<void>;
  cleanup: () => Promise<void>;
}> {
  if (options.capabilitySuite && (options.gatewayOnly || options.buildOnly)) {
    throw new OperationError("native-test", "unsupported");
  }
  const cwd = process.cwd();
  const candidateRoot = path.resolve(options.candidateRoot ?? cwd);
  const harnessSha = options.harnessSha ?? options.targetSha;
  const clientRoot = options.clientRoot ? path.resolve(options.clientRoot) : cwd;
  const clientSha = options.clientSha ?? options.targetSha;
  if (options.clientRoot) {
    options.proof.client = {
      kind: "stable-release-source-rebuild",
      clientSha,
      releaseTag: options.clientReleaseTag,
    };
  }
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    throw new Error("macos-arm64-required");
  }
  let retainRoot = false;
  const preserveResources = () => {
    if (!retainRoot) {
      console.error("iOS E2E resources retained: owned cleanup could not be confirmed.");
    }
    retainRoot = true;
    options.proof.resourcesPreserved = true;
  };
  const phases: {
    operation: Operation;
    trial?: number;
    status: "running" | "passed" | "failed";
    ms: number;
    checkpoint?: string;
    preparationTimings?: NonNullable<ReturnType<typeof parseIOSSimulatorTiming>>[];
  }[] = [];
  options.proof.phases = phases;
  let currentTrial: number | undefined;
  let currentTest: "live-chat" | "reader" | "capabilities" | undefined;
  const phase = async <T>(operation: Operation, action: () => Promise<T>): Promise<T> => {
    const entry: (typeof phases)[number] = {
      operation,
      ...(currentTrial ? { trial: currentTrial } : {}),
      status: "running",
      ms: 0,
    };
    if (operation === "simulator-measure") {
      return action();
    }
    markIosResourcePhase(`qualification-${operation === "native-test" ? currentTest : operation}`);
    phases.push(entry);
    await options.onProgress?.();
    const started = performance.now();
    console.error(`iOS qualification: ${operation} started`);
    try {
      const value = await action();
      entry.status = "passed";
      return value;
    } catch (error) {
      entry.status = "failed";
      throw error;
    } finally {
      entry.ms = Math.round(performance.now() - started);
      console.error(`iOS qualification: ${operation} ${entry.status} (${entry.ms} ms)`);
      await options.onProgress?.();
    }
  };
  const command = async (
    operation: Operation,
    bin: string,
    args: string[],
    config: {
      cwd?: string;
      env?: NodeJS.ProcessEnv;
      timeoutMs?: number;
      cleanup?: boolean;
      captureChatFailure?: () => Promise<string[]>;
      signal?: AbortSignal;
    } = {},
  ) =>
    phase(operation, async () => {
      let stdout = "";
      let stderr = "";
      let timingTail = "";
      const preparationPhase = operation === "simulator-slim" ? phases.at(-1) : undefined;
      if (preparationPhase) {
        preparationPhase.preparationTimings = [];
      }
      const preparationTimings = preparationPhase?.preparationTimings;
      const started = performance.now();
      let failureContext: Promise<string[]> | undefined;
      const observeChatFailure = () => {
        const capture = config.captureChatFailure;
        if (
          !failureContext &&
          capture &&
          !`${stdout}\n${stderr}`.matchAll(IOS_RELEASE_TEST_FAILURE_LOCATION).next().done
        ) {
          const timing = `failure-evidence-at-ms:${Math.round(performance.now() - started)}`;
          failureContext = Promise.resolve()
            .then(capture)
            .then(
              (context) => [timing, ...context],
              () => [timing, "chat-evidence-unavailable"],
            );
        }
      };
      let code: number;
      try {
        code = await runManagedCommand({
          bin,
          args,
          cwd: config.cwd ?? cwd,
          env: { ...process.env, ...config.env },
          stdio: ["ignore", "pipe", "pipe"],
          timeoutMs: config.timeoutMs ?? 120_000,
          requireProcessTreeExit: true,
          signal: config.cleanup ? undefined : (config.signal ?? options.signal),
          onReady(child) {
            child.stdout?.on("data", (chunk: Buffer) => {
              stdout = (stdout + chunk.toString()).slice(-16 * 1024 * 1024);
              observeChatFailure();
              if (operation === "native-test") {
                const checkpoint = [
                  ...stdout.matchAll(
                    /IOS_RELEASE_CHECKPOINT (paired|first|second|relaunched|relaunch|overview)\b/gu,
                  ),
                ].at(-1)?.[1];
                const activePhase = phases.findLast((entry) => entry.operation === "native-test");
                if (checkpoint && activePhase && activePhase.checkpoint !== checkpoint) {
                  activePhase.checkpoint = checkpoint;
                  void options.onProgress?.().catch(() => {});
                }
              }
            });
            child.stderr?.on("data", (chunk: Buffer) => {
              stderr = (stderr + chunk.toString()).slice(-4096);
              if (preparationTimings) {
                const lines = (timingTail + chunk.toString()).split("\n");
                timingTail = lines.pop()!.slice(-256);
                for (const line of lines) {
                  const timing = parseIOSSimulatorTiming(line);
                  if (timing && preparationTimings.length < 4) {
                    preparationTimings.push(timing);
                  }
                }
              }
              observeChatFailure();
            });
          },
        });
      } catch (error) {
        if (hasUnjoinedWork(error)) {
          preserveResources();
        }
        const failure = operationError(operation, error, `${stderr}\n${stdout}`);
        if (options.capabilitySuite && operation === "native-test") {
          failure.diagnostic.context.push(...summarizeXcodeFailure(`${stderr}\n${stdout}`));
        }
        failure.diagnostic.context.push(...((await failureContext) ?? []));
        throw failure;
      }
      const context = (await failureContext) ?? [];
      if (code !== 0) {
        const failure = new OperationError(operation, "exit", code, `${stderr}\n${stdout}`);
        if (options.capabilitySuite && operation === "native-test") {
          failure.diagnostic.context.push(...summarizeXcodeFailure(`${stderr}\n${stdout}`));
        }
        failure.diagnostic.context.push(...context);
        throw failure;
      }
      if (operation === "native-build") {
        options.proof.buildTimings = summarizeIOSBuildTiming(stdout);
      }
      return stdout.trim();
    });
  const assertCurrentSource = async () => {
    if (options.clientRoot) {
      if (
        clientRoot === path.resolve(cwd) ||
        (await command("source-head", "git", ["rev-parse", "--show-toplevel"], {
          cwd: clientRoot,
        })) !== clientRoot ||
        (await command(
          "source-head",
          "git",
          ["rev-parse", `${options.clientReleaseTag}^{commit}`],
          { cwd: clientRoot },
        )) !== clientSha
      ) {
        throw new OperationError("source-head", "identity-mismatch");
      }
    }
    const sources = [{ root: cwd, sha: harnessSha }];
    if (options.clientRoot) {
      sources.push({ root: clientRoot, sha: clientSha });
    }
    for (const source of sources) {
      const head = await command("source-head", "git", ["rev-parse", "HEAD"], { cwd: source.root });
      if (head !== source.sha) {
        throw new OperationError("source-head", "identity-mismatch");
      }
      if (
        await command(
          "source-status",
          "git",
          ["status", "--porcelain=v1", "--untracked-files=all"],
          { cwd: source.root },
        )
      ) {
        throw new OperationError("source-status", "dirty-source");
      }
    }
  };
  await assertCurrentSource();
  options.proof.harnessSha = harnessSha;
  const xcodeVersion = await command("xcode-version", "xcodebuild", ["-version"]);
  const xcode = /^Xcode ([0-9.]+)\r?\nBuild version ([A-Za-z0-9]+)$/u.exec(xcodeVersion);
  if (!xcode) {
    throw new OperationError("xcode-version", "failed");
  }
  const binary = process.env.OPENCLAW_CI_SIMSLIM_BINARY;
  if (options.mode === "compare" && (!binary || !path.isAbsolute(binary))) {
    throw new OperationError("simslim-version", "not-found");
  }
  if (binary && (await command("simslim-version", binary, ["--version"])) !== "simslim 0.11.0") {
    throw new OperationError("simslim-version", "identity-mismatch");
  }
  const runtimes: {
    runtimes: {
      isAvailable: boolean;
      version: string;
      identifier: string;
      supportedArchitectures: string[];
      supportedDeviceTypes: { identifier: string }[];
    }[];
  } = JSON.parse(
    await command("simulator-runtime", "xcrun", ["simctl", "list", "runtimes", "--json"]),
  );
  const runtime = runtimes.runtimes
    .filter(
      (item) =>
        item.isAvailable &&
        item.identifier.startsWith("com.apple.CoreSimulator.SimRuntime.iOS-") &&
        item.supportedArchitectures.includes(process.arch) &&
        item.supportedDeviceTypes.some((device) => device.identifier === DEVICE_TYPE),
    )
    .toSorted(
      (left, right) =>
        right.version.localeCompare(left.version, "en", { numeric: true }) ||
        left.identifier.localeCompare(right.identifier),
    )[0];
  if (!runtime) {
    throw new OperationError("simulator-runtime", "not-found");
  }
  Object.assign(options.proof, {
    xcode: xcode[1],
    xcodeBuild: xcode[2],
    runtime: runtime.version,
    runtimeIdentifier: runtime.identifier,
    deviceType: DEVICE_TYPE,
    simslim: binary ? "0.11.0" : null,
  });
  const root = await mkdtemp(path.join(os.tmpdir(), "openclaw-ios-release-e2e-"));
  let disposeGateway: (() => Promise<void>) | undefined;
  const cleanup = async () => {
    await disposeGateway?.();
    if (retainRoot) {
      throw new OperationError("cleanup", "cleanup-unconfirmed");
    }
    await rm(root, { recursive: true, force: true });
  };
  try {
    const gatewayTools = options.capabilitySuite
      ? undefined
      : {
          createOpenClawTestInstance: (await import("../../test/helpers/openclaw-test-instance.js"))
            .createOpenClawTestInstance,
          callGateway: (await import("../../src/gateway/call.js")).callGateway,
        };
    let gateway: Awaited<ReturnType<typeof prepareIOSReleaseGateway>> | undefined;
    if (options.capabilitySuite) {
      options.proof.gateway = { kind: "not-required", reason: "functional-capability-suite" };
    }
    if (!options.buildOnly && gatewayTools) {
      const installStarted = performance.now();
      gateway = await phase("gateway-install", async () => {
        if (!options.clientRoot && !options.gatewaySelectionDir) {
          throw new OperationError("gateway-install", "not-found");
        }
        try {
          return await prepareIOSReleaseGateway({
            ...(options.clientRoot
              ? { candidateDir: candidateRoot }
              : { selectionDir: options.gatewaySelectionDir! }),
            installDir: path.join(root, "gateway"),
            targetSha: options.targetSha,
            signal: options.signal,
          });
        } catch (error) {
          if (hasUnjoinedWork(error)) {
            preserveResources();
          }
          throw operationError("gateway-install", error);
        }
      });
      disposeGateway = gateway.dispose;
      options.proof.gateway = gateway.identity;
      options.proof.gatewayInstallMs = performance.now() - installStarted;
      const installedGateway = gateway;
      await phase("gateway-preflight", async () => {
        let preflight: OpenClawTestInstance | undefined;
        let failure: OperationError | undefined;
        try {
          preflight = await gatewayTools.createOpenClawTestInstance({
            name: "ios-release-e2e-preflight",
            cwd: installedGateway.cwd,
            entrypoint: installedGateway.entrypoint,
            config: { gateway: { controlUi: { enabled: false } } },
            env: gatewayEnv,
            signal: options.signal,
          });
          await preflight.startGateway();
          await gatewayTools.callGateway({
            config: {},
            configPath: preflight.configPath,
            url: preflight.url,
            token: preflight.gatewayToken,
            ignoreEnvUrlOverride: true,
            deviceIdentity: null,
            sharedStateMode: "read-only",
            method: "device.pair.setupStatus",
            params: { setupId: randomUUID() },
            requiredMethods: ["chat.send", "chat.history"],
            timeoutMs: 30_000,
            signal: options.signal,
          });
        } catch (error) {
          if (hasUnjoinedWork(error)) {
            preserveResources();
          }
          failure = operationError("gateway-preflight", error);
        }
        try {
          await preflight?.cleanup();
        } catch {
          preserveResources();
          failure = new OperationError("cleanup", "cleanup-unconfirmed");
        }
        if (failure) {
          throw failure;
        }
      });
    }
    const nativeStarted = performance.now();
    const buildArgs = [
      "-project",
      "apps/ios/OpenClaw.xcodeproj",
      "-scheme",
      "OpenClawUITests",
      "-configuration",
      "Debug",
      "-showBuildTimingSummary",
      `ARCHS=${process.arch}`,
      "COMPILER_INDEX_STORE_ENABLE=NO",
      "CODE_SIGNING_ALLOWED=YES",
      "CODE_SIGN_IDENTITY=-",
      "CODE_SIGN_STYLE=Manual",
      "PROVISIONING_PROFILE=",
      "PROVISIONING_PROFILE_SPECIFIER=",
      "-parallel-testing-enabled",
      "NO",
    ];
    let derivedDataPath = "";
    let xctestrunPath = "";
    if (!options.gatewayOnly) {
      const { prepareIOSReleaseNativeBuild } = await import("./ios-release-e2e-build.js");
      const sdkVersion = await command("xcode-version", "xcrun", [
        "--sdk",
        "iphonesimulator",
        "--show-sdk-build-version",
      ]);
      const developerDir = await realpath(
        await command("xcode-version", "xcode-select", ["--print-path"]),
      );
      const selectors = options.capabilitySuite
        ? [`-only-testing:${IOS_SIMULATOR_CAPABILITY_SUITE}`]
        : IOS_RELEASE_TESTS.map((test) => `-only-testing:${test}`);
      const prepareBuild = () =>
        prepareIOSReleaseNativeBuild({
          buildDir: options.capabilitySuite
            ? path.join(root, "capability-build")
            : (options.buildDir ?? path.join(root, "native-build")),
          identity: {
            sourceSha: clientSha,
            checkoutPath: clientRoot,
            xcodeVersion,
            sdkVersion,
            nodeVersion: process.version,
            platform: process.platform,
            arch: process.arch,
            developerDir,
            buildArgs: options.capabilitySuite ? [...buildArgs, ...selectors] : buildArgs,
            generatorArgs: ["ios:gen"],
          },
          assertCurrentSource,
          build: async (destination) => {
            await command("native-generate", "pnpm", ["ios:gen"], { cwd: clientRoot });
            await command(
              "native-build",
              "xcodebuild",
              [
                ...buildArgs,
                "-derivedDataPath",
                destination,
                "-destination",
                "generic/platform=iOS Simulator",
                ...selectors,
                "build-for-testing",
              ],
              { cwd: clientRoot, timeoutMs: 1_800_000 },
            );
          },
        });
      const build = options.capabilitySuite
        ? await prepareBuild().catch((error: unknown) => {
            throw error instanceof OperationError ? error : operationError("native-build", error);
          })
        : await phase("native-build-reuse", prepareBuild);
      derivedDataPath = build.derivedDataPath;
      xctestrunPath = build.xctestrunPath;
      if (options.capabilitySuite) {
        options.proof.nativeBuildKind = "uncached-capabilities";
      } else {
        options.proof.nativeBuildReused = build.reused;
      }
      options.proof.nativeBuildMs = performance.now() - nativeStarted;
    }
    return {
      assertCurrentSource,
      cleanup,
      dependencies: {
        signal: options.signal,
        now: () => performance.now(),
        wait: async (ms, signal) => {
          await sleep(ms, undefined, { signal });
        },
        measure: Boolean(binary),
        async create(arm, index) {
          if (!gateway && !options.capabilitySuite) {
            throw new OperationError("gateway-install", "not-found");
          }
          currentTrial = index;
          const fixtureEvidence: Record<string, unknown> = { trial: index };
          const fixtures = (options.proof.fixtures ??= []) as Record<string, unknown>[];
          fixtures.push(fixtureEvidence);
          let udid: string | undefined;
          let instance: OpenClawTestInstance | undefined;
          let setupCode = "";
          let mockHealthUrl = "";
          let setupId: string | undefined;
          const mockAbort = new AbortController();
          let mockDone: Promise<void> | undefined;
          let mockFailed = false;
          let closingFixture = false;
          let gatewayExited = false;
          const fixtureAbort = new AbortController();
          const fixtureSignal = AbortSignal.any([options.signal, fixtureAbort.signal]);
          const gatewayExit = () => {
            if (!closingFixture) {
              gatewayExited = true;
              fixtureEvidence.gatewayExited = true;
              fixtureAbort.abort();
            }
          };
          const requireLiveFixture = () => {
            if (
              gatewayExited ||
              (instance?.child &&
                (instance.child.exitCode !== null || instance.child.signalCode !== null))
            ) {
              throw new OperationError(
                "gateway-start",
                "exit",
                instance?.child?.exitCode ?? undefined,
              );
            }
            if (mockFailed) {
              throw new OperationError("fixture-server", "failed");
            }
          };
          const requestLog = path.join(root, `requests-${index}.jsonl`);
          const captureSetupDiagnostics = async (stage: string, sample = false) => {
            const active = instance;
            const child = active?.child;
            const live = child && child.exitCode === null && child.signalCode === null;
            const [resources, lanes] = await Promise.allSettled([
              collectGatewayProcessDiagnostics(live ? child.pid : undefined, { sample }),
              sample && live && active && gatewayTools
                ? gatewayTools.callGateway<unknown>({
                    config: {},
                    configPath: active.configPath,
                    url: active.url,
                    token: active.gatewayToken,
                    ignoreEnvUrlOverride: true,
                    deviceIdentity: null,
                    sharedStateMode: "read-only",
                    method: "diagnostics.lanes",
                    params: {},
                    timeoutMs: 3_000,
                    signal: options.signal,
                  })
                : Promise.resolve(undefined),
            ]);
            const snapshots = (fixtureEvidence.setupDiagnostics ??= []) as unknown[];
            snapshots.push({
              stage,
              resources: resources.status === "fulfilled" ? resources.value : { unavailable: true },
              lanes:
                lanes.status === "fulfilled"
                  ? summarizeGatewayLanes(lanes.value)
                  : { error: operationError("setup-code", lanes.reason).diagnostic.code },
              gatewayExited: Boolean(child && !live),
              events: summarizeGatewayLogs(active?.logs() ?? ""),
            });
            await options.onProgress?.();
          };
          let fixtureCleanup: Promise<void> | undefined;
          const releaseFixture = () =>
            (fixtureCleanup ??= (async () => {
              closingFixture = true;
              instance?.child?.off("exit", gatewayExit);
              const results = await Promise.allSettled([
                instance?.cleanup(),
                (async () => {
                  mockAbort.abort();
                  await mockDone;
                })(),
              ]);
              const failure = results.find((entry) => entry.status === "rejected");
              if (failure?.status === "rejected") {
                fixtureEvidence.cleanupFailures = results.flatMap((entry, ownerIndex) =>
                  entry.status === "rejected"
                    ? [
                        {
                          source: ownerIndex === 0 ? "gateway" : "mock",
                          code: operationError("cleanup", entry.reason).diagnostic.code,
                          events: summarizeGatewayLogs(
                            `${instance?.logs() ?? ""}\n${entry.reason instanceof Error ? entry.reason.message : ""}`,
                          ),
                        },
                      ]
                    : [],
                );
                preserveResources();
                fixtureEvidence.cleanupConfirmed = false;
                throw new OperationError("cleanup", "cleanup-unconfirmed");
              }
              fixtureEvidence.cleanupConfirmed = true;
            })());
          const release = async () => {
            const results = await Promise.allSettled([
              releaseFixture(),
              udid
                ? command("simulator-delete", "xcrun", ["simctl", "delete", udid], {
                    cleanup: true,
                  })
                : Promise.resolve(),
            ]);
            const failure = results.find((result) => result.status === "rejected");
            if (failure?.status === "rejected") {
              preserveResources();
              throw failure.reason instanceof OperationError
                ? failure.reason
                : new OperationError("cleanup", "cleanup-unconfirmed");
            }
            if (retainRoot) {
              throw new OperationError("cleanup", "cleanup-unconfirmed");
            }
          };
          const prepareSimulator = async () => {
            try {
              if (!options.gatewayOnly) {
                udid = await command("simulator-create", "xcrun", [
                  "simctl",
                  "create",
                  `openclaw-ios-e2e-${index}`,
                  DEVICE_TYPE,
                  runtime.identifier,
                ]);
                if (!UUID.test(udid)) {
                  udid = undefined;
                  preserveResources();
                  throw new OperationError("simulator-create", "failed");
                }
                requireLiveFixture();
                if (arm === "simslim") {
                  await command(
                    "simulator-slim",
                    "/bin/bash",
                    ["scripts/ios-simulator-prepare.sh", udid],
                    {
                      env: { CI: "true", OPENCLAW_CI_SIMSLIM_BINARY: binary },
                      timeoutMs: 900_000,
                      signal: fixtureSignal,
                    },
                  );
                } else {
                  await command("simulator-boot", "xcrun", ["simctl", "boot", udid], {
                    signal: fixtureSignal,
                  });
                  await command("simulator-ready", "xcrun", ["simctl", "bootstatus", udid, "-b"], {
                    timeoutMs: 600_000,
                    signal: fixtureSignal,
                  });
                }
                if (options.capabilitySuite) {
                  fixtureEvidence.simulatorHeadroom = {
                    status: "not-required",
                    reason: "functional-capability-suite",
                  };
                } else {
                  await phase("simulator-headroom", async () => {
                    const readiness = await waitForIOSSimulatorHeadroom(fixtureSignal).catch(
                      (error: unknown) => {
                        throw operationError("simulator-headroom", error);
                      },
                    );
                    fixtureEvidence.simulatorHeadroom = readiness;
                    if (readiness.status !== "ready") {
                      throw new OperationError("simulator-headroom", "timeout");
                    }
                  });
                }
              }
            } catch (error) {
              if (!options.signal.aborted) {
                requireLiveFixture();
              }
              throw error;
            }
          };
          return {
            async prepare() {
              let resolvePort!: (port: number) => void;
              let rejectPort!: (error: Error) => void;
              const portReady = new Promise<number>((resolve, reject) => {
                resolvePort = resolve;
                rejectPort = reject;
              });
              let output = "";
              mockDone = runManagedCommand({
                bin: process.execPath,
                args: ["scripts/e2e/mock-openai-server.mjs"],
                cwd,
                env: {
                  ...process.env,
                  MOCK_PORT: "0",
                  MOCK_BIND_HOST: "127.0.0.1",
                  MOCK_REQUEST_LOG: requestLog,
                },
                stdio: ["ignore", "pipe", "pipe"],
                requireProcessTreeExit: true,
                signal: AbortSignal.any([options.signal, mockAbort.signal]),
                onReady(child) {
                  child.stdout?.on("data", (chunk: Buffer) => {
                    output = (output + chunk.toString()).slice(-4096);
                    const match = /mock-openai listening on (\d+)/u.exec(output);
                    if (match) {
                      resolvePort(Number(match[1]));
                    }
                  });
                  child.stderr?.resume();
                },
              }).then(
                () => {
                  mockFailed = true;
                  if (!closingFixture) {
                    fixtureAbort.abort();
                  }
                  rejectPort(new Error("mock-exited"));
                },
                (error: unknown) => {
                  mockFailed = true;
                  if (!closingFixture) {
                    fixtureAbort.abort();
                  }
                  rejectPort(operationError("fixture-server", error));
                  if (hasUnjoinedWork(error)) {
                    preserveResources();
                    throw operationError("fixture-server", error);
                  }
                  if (
                    !(mockAbort.signal.aborted || options.signal.aborted) ||
                    (error as { code?: string }).code !== "ABORT_ERR"
                  ) {
                    throw operationError("fixture-server", error);
                  }
                },
              );
              void mockDone.catch(() => {});
              const readinessAbort = new AbortController();
              let port: number;
              try {
                port = await Promise.race([
                  portReady,
                  sleep(30_000, undefined, { signal: readinessAbort.signal }).then(() => {
                    throw new OperationError("fixture-server", "timeout");
                  }),
                ]);
              } finally {
                readinessAbort.abort();
              }
              mockHealthUrl = `http://127.0.0.1:${port}/health`;
              if (options.capabilitySuite) {
                requireLiveFixture();
                await captureSetupDiagnostics("before-simulator");
                await prepareSimulator();
                await captureSetupDiagnostics("after-simulator");
                return;
              }
              if (!gateway || !gatewayTools) {
                throw new OperationError("gateway-install", "not-found");
              }
              const installedGateway = gateway;
              const { createOpenClawTestInstance, callGateway } = gatewayTools;
              const config = { gateway: { controlUi: { enabled: false } } };
              applyMockOpenAiModelConfig(config, {
                mockPort: port,
                modelRef: MODEL_REF,
                utilityModelRef: "openai/ios-e2e-utility",
              });
              try {
                instance = await createOpenClawTestInstance({
                  name: `ios-release-e2e-${index}`,
                  cwd: installedGateway.cwd,
                  entrypoint: installedGateway.entrypoint,
                  config,
                  env: gatewayEnv,
                });
                await phase("gateway-start", () => instance!.startGateway());
                instance.child?.once("exit", gatewayExit);
                requireLiveFixture();
              } catch (error) {
                if (hasUnjoinedWork(error)) {
                  preserveResources();
                }
                throw operationError("gateway-start", error);
              } finally {
                fixtureEvidence.readiness = instance?.readiness?.slice(-2).map((entry) => ({
                  outcome: entry.outcome,
                  elapsedMs: entry.elapsedMs,
                  attempts: entry.attempts,
                  childExitCode: entry.child.exitCode,
                  probes: entry.probes
                    .slice(-4)
                    .map(({ phase: probePhase, elapsedMs, status, ready, error }) => ({
                      phase: probePhase,
                      elapsedMs,
                      status,
                      ready,
                      error,
                    })),
                }));
              }
              const readyInstance = instance;
              const callSetupRpc = async <T>(
                operation: "setup-status" | "setup-code",
                params: Record<string, unknown>,
              ): Promise<T> => {
                const timings: {
                  authenticatedMs?: number;
                  dispatchEnteredMs?: number;
                  responseReceivedMs?: number;
                  elapsedMs?: number;
                } = {};
                const rpcEvidence = {
                  authenticated: false,
                  dispatchEntered: false,
                  responseReceived: false,
                  attempts: 0,
                  timings,
                };
                fixtureEvidence[operation === "setup-status" ? "setupStatusRpc" : "setupRpc"] =
                  rpcEvidence;
                try {
                  requireLiveFixture();
                  const result = await phase(operation, async () => {
                    const started = performance.now();
                    const elapsed = () => Math.round(performance.now() - started);
                    let slowDiagnostics: Promise<void> | undefined;
                    const slowTimer =
                      operation === "setup-code"
                        ? setTimeout(() => {
                            slowDiagnostics = captureSetupDiagnostics(
                              "setup-code-slow",
                              true,
                            ).catch(() => {});
                          }, 10_000)
                        : undefined;
                    try {
                      for (;;) {
                        rpcEvidence.attempts++;
                        rpcEvidence.authenticated = false;
                        rpcEvidence.dispatchEntered = false;
                        try {
                          const response = await callGateway<T>({
                            config: {},
                            configPath: readyInstance.configPath,
                            url: readyInstance.url,
                            token: readyInstance.gatewayToken,
                            ignoreEnvUrlOverride: true,
                            deviceIdentity: null,
                            sharedStateMode: "read-only",
                            method:
                              operation === "setup-status"
                                ? "device.pair.setupStatus"
                                : "device.pair.setupCode",
                            params,
                            timeoutMs: operation === "setup-code" ? 60_000 : 30_000,
                            signal: fixtureSignal,
                            onHelloOk: () => {
                              rpcEvidence.authenticated = true;
                              timings.authenticatedMs ??= elapsed();
                            },
                            assertDispatchCurrent: () => {
                              requireLiveFixture();
                              rpcEvidence.dispatchEntered = true;
                              timings.dispatchEnteredMs ??= elapsed();
                            },
                          });
                          rpcEvidence.responseReceived = true;
                          timings.responseReceivedMs = elapsed();
                          return response;
                        } catch (error) {
                          if (
                            operation !== "setup-code" ||
                            rpcEvidence.attempts >= 3 ||
                            fixtureSignal.aborted ||
                            hasUnjoinedWork(error) ||
                            !isGatewayTransportError(error) ||
                            error.requestDispatched !== false ||
                            rpcEvidence.dispatchEntered
                          ) {
                            throw error;
                          }
                          requireLiveFixture();
                          console.error(
                            `iOS qualification: ${operation} attempt ${rpcEvidence.attempts} ${error.kind} before dispatch; retrying`,
                          );
                        }
                      }
                    } finally {
                      timings.elapsedMs = elapsed();
                      clearTimeout(slowTimer);
                      await slowDiagnostics;
                    }
                  });
                  requireLiveFixture();
                  return result;
                } catch (error) {
                  await captureSetupDiagnostics(operation, true);
                  if (hasUnjoinedWork(error)) {
                    preserveResources();
                  }
                  if (!options.signal.aborted) {
                    requireLiveFixture();
                  }
                  if (isGatewayTransportError(error)) {
                    const failure = new OperationError(
                      operation,
                      error.kind === "timeout" ? "timeout" : "failed",
                    );
                    failure.diagnostic.context.push(
                      `rpc-attempts:${rpcEvidence.attempts}`,
                      `rpc-transport-kind:${error.kind}`,
                      `rpc-authenticated:${rpcEvidence.authenticated}`,
                      `rpc-dispatch-entered:${rpcEvidence.dispatchEntered}`,
                    );
                    if (typeof error.requestDispatched === "boolean") {
                      failure.diagnostic.context.push(
                        `rpc-request-dispatched:${error.requestDispatched}`,
                      );
                    }
                    if (error.kind === "closed") {
                      failure.diagnostic.context.push(
                        `rpc-close-code:${error.code ?? "unknown"}`,
                        `rpc-close-reason:${error.reason === "invalid-handshake" ? error.reason : "withheld"}`,
                      );
                    }
                    throw failure;
                  }
                  throw operationError(operation, error);
                }
              };
              await callSetupRpc("setup-status", { setupId: randomUUID() });
              await captureSetupDiagnostics("before-simulator");
              await prepareSimulator();
              await captureSetupDiagnostics("after-simulator");
              const setup = await callSetupRpc<DevicePairSetupCodeResult>("setup-code", {
                publicUrl: readyInstance.url,
                includeQr: false,
              });
              setupCode = setup.setupCode;
              setupId = setup.setupId;
              if (!setupCode.trim()) {
                throw new OperationError("setup-code", "failed");
              }
            },
            async testCapabilities() {
              if (!options.capabilitySuite || !udid || !mockHealthUrl) {
                throw new Error("capability-trial-not-prepared");
              }
              currentTest = "capabilities";
              requireLiveFixture();
              const resultBundle = path.join(root, `trial-${index}-capabilities.xcresult`);
              const readResults = async () =>
                JSON.parse(
                  await command("test-results", "xcrun", [
                    "xcresulttool",
                    "get",
                    "test-results",
                    "tests",
                    "--path",
                    resultBundle,
                    "--compact",
                  ]),
                );
              try {
                await command(
                  "native-test",
                  "xcodebuild",
                  [
                    "-xctestrun",
                    xctestrunPath,
                    "-parallel-testing-enabled",
                    "NO",
                    "-destination",
                    `platform=iOS Simulator,id=${udid}`,
                    "-resultBundlePath",
                    resultBundle,
                    "-collect-test-diagnostics",
                    "never",
                    `-only-testing:${IOS_SIMULATOR_CAPABILITY_SUITE}`,
                    "test-without-building",
                  ],
                  {
                    cwd: clientRoot,
                    env: {
                      TEST_RUNNER_OPENCLAW_SIMULATOR_FIDELITY: "1",
                      TEST_RUNNER_OPENCLAW_FIDELITY_LOOPBACK_URL: mockHealthUrl,
                    },
                    timeoutMs: 600_000,
                    signal: fixtureSignal,
                  },
                );
              } catch (error) {
                if (error instanceof OperationError && error.diagnostic.code === "exit") {
                  try {
                    fixtureEvidence.capabilityResults = summarizeTestResultShape(
                      await readResults(),
                      IOS_SIMULATOR_CAPABILITY_TESTS,
                    );
                  } catch {
                    fixtureEvidence.capabilityResultsUnavailable = true;
                  }
                }
                throw error;
              }
              requireLiveFixture();
              return readResults();
            },
            async test(test) {
              currentTest = test === IOS_RELEASE_TESTS[0] ? "live-chat" : "reader";
              if (!instance || !udid || !setupCode || !gatewayTools) {
                throw new Error("trial-not-prepared");
              }
              if (test === IOS_RELEASE_TESTS[1]) {
                requireLiveFixture();
                await phase("cleanup", releaseFixture);
              }
              const resultBundle = path.join(
                root,
                `trial-${index}-${IOS_RELEASE_TESTS.indexOf(test)}.xcresult`,
              );
              const fixture = instance;
              const fixtureGateway = gatewayTools;
              if (test === IOS_RELEASE_TESTS[0]) {
                requireLiveFixture();
              }
              try {
                await command(
                  "native-test",
                  "xcodebuild",
                  [
                    "-xctestrun",
                    xctestrunPath,
                    "-parallel-testing-enabled",
                    "NO",
                    "-destination",
                    `platform=iOS Simulator,id=${udid}`,
                    "-resultBundlePath",
                    resultBundle,
                    "-collect-test-diagnostics",
                    "never",
                    `-only-testing:${test}`,
                    "test-without-building",
                  ],
                  {
                    cwd: clientRoot,
                    env:
                      test === IOS_RELEASE_TESTS[0]
                        ? testRunnerEnv(setupCode.trim())
                        : {
                            TEST_RUNNER_OPENCLAW_IOS_LIVE_GATEWAY: "0",
                            TEST_RUNNER_OPENCLAW_IOS_LIVE_SETUP_CODE: "",
                          },
                    timeoutMs: 600_000,
                    signal: test === IOS_RELEASE_TESTS[0] ? fixtureSignal : options.signal,
                    captureChatFailure:
                      test === IOS_RELEASE_TESTS[0]
                        ? async () => {
                            const facts = new Set<string>();
                            const logs = fixture.logs();
                            for (const stage of ["start", "first_event", "completed", "error"]) {
                              if (logs.includes(`[responses] ${stage} `)) {
                                facts.add(`model-any-request-stage:${stage}`);
                              }
                            }
                            const readOnly = {
                              config: {},
                              configPath: fixture.configPath,
                              url: fixture.url,
                              token: fixture.gatewayToken,
                              ignoreEnvUrlOverride: true,
                              deviceIdentity: null,
                              sharedStateMode: "read-only",
                              timeoutMs: 5_000,
                              signal: options.signal,
                            } as const;
                            const [requests, history, status, appLog] = await Promise.allSettled([
                              readFile(requestLog, "utf8"),
                              fixtureGateway.callGateway<unknown>({
                                ...readOnly,
                                method: "chat.history",
                                params: { sessionKey: "main", limit: 20, maxBytes: 50_000 },
                              }),
                              setupId
                                ? fixtureGateway.callGateway<unknown>({
                                    ...readOnly,
                                    method: "device.pair.setupStatus",
                                    params: { setupId },
                                  })
                                : undefined,
                              (async () => {
                                const bundleID = await command(
                                  "app-diagnostics",
                                  "/usr/bin/plutil",
                                  [
                                    "-extract",
                                    "CFBundleIdentifier",
                                    "raw",
                                    "-o",
                                    "-",
                                    path.join(
                                      derivedDataPath,
                                      "Build/Products/Debug-iphonesimulator/OpenClaw.app/Info.plist",
                                    ),
                                  ],
                                  { timeoutMs: 5_000 },
                                );
                                const container = await command(
                                  "app-diagnostics",
                                  "xcrun",
                                  ["simctl", "get_app_container", udid!, bundleID, "data"],
                                  { timeoutMs: 5_000 },
                                );
                                return readFile(
                                  path.join(container, "Library/Caches/openclaw-gateway.log"),
                                  "utf8",
                                );
                              })(),
                            ]);
                            facts.add(
                              `setup-completion:${setupCompletion(status.status === "fulfilled" ? status.value : undefined, setupId)}`,
                            );
                            if (appLog.status === "fulfilled") {
                              for (const line of appLog.value.split("\n")) {
                                const entry = line.replace(/^\[[0-9T:.Z-]+\] /u, "");
                                if (entry !== line) {
                                  const marker = CONNECTION_MARKERS.find(([prefix]) =>
                                    entry.startsWith(prefix),
                                  );
                                  if (marker) {
                                    facts.add(`app-connection:${marker[1]}`);
                                  }
                                }
                              }
                              if (
                                appLog.value.includes(
                                  "] chat.send skipped before dispatch: route changed",
                                )
                              ) {
                                facts.add("app-send-stage:dispatch-route-changed");
                              }
                              for (const [event, stage] of [
                                ["send invoked", "invoked"],
                                ["send ignored", "ignored"],
                                ["send queued offline", "offline-outbox"],
                                ["send routed behind outbox", "ordered-outbox"],
                                ["send queued sessionKey=", "optimistic-message"],
                                ["transport send start", "transport-start"],
                                ["transport send accepted", "transport-accepted"],
                                ["send delivery unconfirmed", "delivery-unconfirmed"],
                                ["send queued after route change", "route-changed"],
                                ["send failed", "failed"],
                              ]) {
                                if (appLog.value.includes(`] chat.ui ${event}`)) {
                                  facts.add(`app-send-stage:${stage}`);
                                }
                              }
                              for (const code of [
                                "INVALID_REQUEST",
                                "FORBIDDEN",
                                "NOT_PAIRED",
                                "UNAVAILABLE",
                              ]) {
                                if (
                                  appLog.value.includes(
                                    `] chat.send failed error=chat.send: [${code}] `,
                                  )
                                ) {
                                  facts.add(`app-send-rpc-error:${code}`);
                                }
                              }
                              collectUnavailableSendFacts(appLog.value, facts);
                              facts.add("app-evidence-read");
                            } else {
                              facts.add("app-evidence-unavailable");
                            }
                            try {
                              if (requests.status !== "fulfilled") {
                                throw new Error("request-log-unavailable");
                              }
                              const lastMarker = (text: string) =>
                                [
                                  ...text.matchAll(/\bOPENCLAW_E2E_[A-Z0-9]+(?:_[A-Z0-9]+)*\b/gu),
                                ].at(-1)?.[0];
                              const markerStage = (marker: string | undefined) =>
                                CHAT_MARKERS.find(([, prefix]) =>
                                  marker?.startsWith(prefix),
                                )?.[0] ?? "other";
                              for (const line of requests.value.trim().split("\n").slice(-20)) {
                                const request: unknown = JSON.parse(line);
                                if (
                                  !isRecord(request) ||
                                  request.path !== "/v1/responses" ||
                                  typeof request.body !== "string"
                                ) {
                                  continue;
                                }
                                const body: unknown = JSON.parse(request.body);
                                if (!isRecord(body) || body.model !== "ios-e2e") {
                                  continue;
                                }
                                const input = Array.isArray(body.input) ? body.input : [];
                                const user = input
                                  .map(readMockUserText)
                                  .findLast((text) => text !== undefined);
                                const userMarker = lastMarker(user ?? "");
                                const tailMarker = lastMarker(request.body);
                                facts.add(`provider-latest-user:${markerStage(userMarker)}`);
                                facts.add(`provider-body-tail:${markerStage(tailMarker)}`);
                                facts.add(
                                  `provider-marker-match:${userMarker !== undefined && userMarker === tailMarker}`,
                                );
                              }
                              facts.add("provider-evidence-read");
                            } catch {
                              facts.add("provider-evidence-unavailable");
                              if (requests.status === "fulfilled") {
                                facts.add("provider-log:invalid");
                              } else {
                                const reason: unknown = requests.reason;
                                facts.add(
                                  isRecord(reason) && reason.code === "ENOENT"
                                    ? "provider-log:missing"
                                    : "provider-log:unreadable",
                                );
                              }
                            }
                            if (
                              history.status === "fulfilled" &&
                              isRecord(history.value) &&
                              Array.isArray(history.value.messages)
                            ) {
                              for (const message of history.value.messages) {
                                if (
                                  !isRecord(message) ||
                                  (message.role !== "user" && message.role !== "assistant")
                                ) {
                                  continue;
                                }
                                const content = JSON.stringify(message.content) ?? "";
                                for (const [stage, marker] of CHAT_MARKERS) {
                                  if (content.includes(marker)) {
                                    facts.add(`history-${message.role}:${stage}`);
                                  }
                                }
                              }
                              facts.add("history-evidence-read");
                            } else {
                              facts.add("history-evidence-unavailable");
                            }
                            return [...facts];
                          }
                        : undefined,
                  },
                );
              } catch (error) {
                if (test === IOS_RELEASE_TESTS[0]) {
                  requireLiveFixture();
                }
                throw error;
              }
              if (test === IOS_RELEASE_TESTS[0]) {
                requireLiveFixture();
              }
              if (test === IOS_RELEASE_TESTS[0]) {
                await phase("provider-rpc", async () => {
                  const requests = (await readFile(requestLog, "utf8")).trim().split("\n");
                  const received: (string | undefined)[] = [];
                  for (const line of requests) {
                    const request: unknown = JSON.parse(line);
                    if (
                      !isRecord(request) ||
                      request.path !== "/v1/responses" ||
                      typeof request.body !== "string"
                    ) {
                      continue;
                    }
                    const body: unknown = JSON.parse(request.body);
                    if (!isRecord(body) || body.model !== "ios-e2e") {
                      continue;
                    }
                    const latestUser = Array.isArray(body.input)
                      ? body.input.map(readMockUserText).findLast((text) => text !== undefined)
                      : undefined;
                    const userText =
                      latestUser === undefined ? undefined : stripInboundMetadata(latestUser);
                    received.push(
                      CHAT_MARKERS.find(
                        ([, marker]) =>
                          userText === `Reply exactly with ${marker} and no other text.`,
                      )?.[0],
                    );
                  }
                  fixtureEvidence.providerRequestCount = received.length;
                  fixtureEvidence.providerMessages = CHAT_MARKERS.map(([stage]) => ({
                    stage,
                    received: received.includes(stage),
                  }));
                  if (
                    received.length !== CHAT_MARKERS.length ||
                    CHAT_MARKERS.some(([stage], requestIndex) => received[requestIndex] !== stage)
                  ) {
                    throw new OperationError("provider-rpc", "failed");
                  }
                });
              }
              return JSON.parse(
                await command("test-results", "xcrun", [
                  "xcresulttool",
                  "get",
                  "test-results",
                  "tests",
                  "--path",
                  resultBundle,
                ]),
              );
            },
            measure: () =>
              command("simulator-measure", binary!, ["measure", udid!, "--json"], {
                timeoutMs: 5_000,
              }).then((text) => JSON.parse(text)),
            cleanup: release,
          };
        },
      },
    };
  } catch (error) {
    if (!retainRoot) {
      await cleanup();
    }
    throw error;
  }
}
