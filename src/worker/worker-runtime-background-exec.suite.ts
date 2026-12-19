import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, realpathSync } from "node:fs";
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  WorkerLiveEventParams,
  WorkerTranscriptCommitParams,
  WorkerTranscriptMessage,
} from "../../packages/gateway-protocol/src/schema/worker-admission.js";
import type { WorkerInferenceStartParams } from "../../packages/gateway-protocol/src/schema/worker-inference.js";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../test/helpers/promise.js";
import { stopChildProcess } from "../../test/helpers/stop-child-process.js";
import {
  deleteSession,
  listRunningSessions,
  markBackgrounded,
  waitForExecScope,
} from "../agents/bash-process-registry.js";
import { OUTPUT_LIMIT_WITHOUT_ANSWER_TEXT } from "../agents/embedded-agent-runner/run/incomplete-turn-resolution.js";
import {
  MISSING_REPLY_NOTICE_TEXT,
  MISSING_REPLY_SIDE_EFFECT_NOTICE_TEXT,
} from "../agents/reply-completion.js";
import { resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import { NodeWorkerJournalWorker } from "../node-host/node-worker-journal-worker.js";
import {
  NodeWorkerLaunchStore,
  type NodeWorkerLaunchReceipt,
} from "../node-host/node-worker-launch-store.js";
import {
  inspectNodeWorkerProcessIdentity,
  requireNodeWorkerProcessIdentity,
  type NodeWorkerProcessIdentity,
} from "../node-host/node-worker-process-identity.js";
import { createNodeWorkerSupervisor } from "../node-host/node-worker-supervisor.js";
import { NodeWorkerTurnStore } from "../node-host/node-worker-turn-store.js";
import { prepareCompiledSdkHost } from "../plugins/compiled-sdk-host.test-support.js";
import { getProcessSupervisor } from "../process/supervisor/index.js";
import { readGlobalSingleton } from "../shared/global-singleton.js";
import type { WorkerLaunchDescriptor } from "./launch-descriptor.js";
import type { NodeWorkerLaunchInput } from "./node-supervisor-protocol.js";
import { runWorkerCommand } from "./worker-command.runtime.js";
import { parseWorkerProcessMessage, type WorkerProcessResult } from "./worker-process-protocol.js";
import { workerBackgroundExecEntrypoints } from "./worker-runtime-background-exec-entrypoints.test-support.js";

const workerProcessUrl = resolveRuntimeWorkerUrl(workerBackgroundExecEntrypoints.worker);
const supervisorUrl = resolveRuntimeWorkerUrl(workerBackgroundExecEntrypoints.supervisor);
const moduleLoaderUrl = resolveRuntimeWorkerUrl(workerBackgroundExecEntrypoints.moduleLoader);
const thinkingUrl = resolveRuntimeWorkerUrl(workerBackgroundExecEntrypoints.thinking);
const sdkEntrypoints = [
  workerBackgroundExecEntrypoints.providerModelMetadata,
  workerBackgroundExecEntrypoints.stringCoerceRuntime,
] as const;

type WorkerCrashFixture = {
  setup: (options: {
    inferencePlans: Array<"background-tool" | "text">;
    backgroundCommand?: string;
  }) => Promise<{
    gateway: { acceptedTranscriptRequests: WorkerTranscriptCommitParams[] };
    launch: WorkerLaunchDescriptor;
    workspaceDir: string;
  }>;
  waitForFast: (
    callback: () => void | Promise<void>,
    options?: { timeout?: number; interval?: number },
  ) => Promise<void>;
  bundleHash: string;
  sessionId: string;
  inferenceStartTimeoutMs: number;
};

export function registerWorkerBackgroundExecLifecycleTests({
  setup,
  waitForFast,
  bundleHash: BUNDLE_HASH,
  sessionId: SESSION_ID,
  inferenceStartTimeoutMs: WORKER_INFERENCE_START_TIMEOUT_MS,
}: WorkerCrashFixture) {
  let transcriptListenersBefore = 0;
  const transcriptListenerCount = () => {
    const listeners = readGlobalSingleton(
      Symbol.for("openclaw.internalSessionTranscriptListeners"),
    );
    return listeners instanceof Set ? listeners.size : 0;
  };
  beforeEach(() => {
    transcriptListenersBefore = transcriptListenerCount();
  });
  afterEach(() => {
    expect.soft(transcriptListenerCount()).toBe(transcriptListenersBefore);
  });

  it
    .runIf(process.platform === "linux" || process.platform === "darwin")
    .for(["worker", "anchor", "node-host", "environment-stop"] as const)(
    "stops registered background execs after %s",
    { timeout: 120_000 },
    async (crashed, { signal }) => {
      const { gateway, launch, workspaceDir } = await setup({
        inferencePlans: ["background-tool", "text"],
        backgroundCommand: `exec '${process.execPath.replaceAll("'", "'\\''")}' heartbeat.cjs`,
      });
      await writeFile(
        path.join(workspaceDir, "heartbeat.cjs"),
        [
          'const fs = require("node:fs");',
          'process.on("SIGTERM", () => {});',
          'fs.writeFileSync("exec.pid", String(process.pid));',
          'setInterval(() => fs.appendFileSync("heartbeat.txt", "tick\\n"), 25);',
        ].join("\n"),
      );
      const sdkHost = prepareCompiledSdkHost(sdkEntrypoints, { mode: "link" })((prefix) => {
        const directory = path.join(workspaceDir, prefix);
        mkdirSync(directory);
        return directory;
      });
      if (sdkHost) {
        expect(realpathSync(path.join(sdkHost, "dist"))).toBe(
          realpathSync(path.dirname(path.dirname(fileURLToPath(workerProcessUrl)))),
        );
      }
      const sdkWitness = path.join(workspaceDir, "native-sdk.json");
      const expectedSdkModules = sdkEntrypoints.map((entry) =>
        realpathSync(fileURLToPath(resolveRuntimeWorkerUrl(entry))),
      );
      const root = path.join(workspaceDir, "node-host");
      const bundle = path.join(root, "worker-lifetime", "bundles", BUNDLE_HASH);
      const home = path.join(workspaceDir, "home");
      await mkdir(bundle, { recursive: true });
      await mkdir(home);
      await writeFile(
        path.join(bundle, "worker.mjs"),
        [
          'import { writeFileSync } from "node:fs";',
          'import { createRequire } from "node:module";',
          "globalThis.WORKER_DEPLOY_BUILD = true;",
          ...(sdkHost
            ? [
                `process.env.OPENCLAW_DEV_SOURCE_ROOT = ${JSON.stringify(sdkHost)};`,
                `process.env.OPENCLAW_BUNDLED_PLUGINS_DIR = ${JSON.stringify(path.resolve("extensions"))};`,
              ]
            : []),
          ...(workerProcessUrl.pathname.endsWith(".ts")
            ? [
                `await import(${JSON.stringify(new URL("../../scripts/tsx.mjs", import.meta.url).href)});`,
              ]
            : []),
          `const { runWorkerProcess } = await import(${JSON.stringify(workerProcessUrl.href)});`,
          `const { getPluginModuleLoaderStats } = await import(${JSON.stringify(moduleLoaderUrl.href)});`,
          `const { resolveThinkingDefaultForModel } = await import(${JSON.stringify(thinkingUrl.href)});`,
          "const nativeRequire = createRequire(import.meta.url);",
          `const sdkTargets = new Set(${JSON.stringify(expectedSdkModules)});`,
          "const readSdkWitness = () => ({",
          "  policyTargets: getPluginModuleLoaderStats().topSourceTransformTargets.map(({ target }) => target),",
          "  sdkModules: Object.keys(nativeRequire.cache).filter((file) => sdkTargets.has(file)),",
          "});",
          "const write = process.stdout.write.bind(process.stdout);",
          "process.stdout.write = (chunk, ...args) => {",
          "  let frame;",
          "  try { frame = JSON.parse(chunk.toString()); } catch {}",
          '  if (frame?.type === "result") {',
          "    const preparedTurn = readSdkWitness();",
          `    resolveThinkingDefaultForModel(${JSON.stringify({
            provider: launch.assignment.modelRef.provider,
            model: launch.assignment.modelRef.model,
            catalog: [
              {
                provider: launch.assignment.modelRef.provider,
                id: launch.assignment.modelRef.model,
                api: "openai-responses",
                reasoning: false,
              },
            ],
          })});`,
          `    writeFileSync(${JSON.stringify(sdkWitness)}, JSON.stringify({`,
          "      preparedTurn,",
          "      ...readSdkWitness(),",
          "    }));",
          "  }",
          "  return write(chunk, ...args);",
          "};",
          `writeFileSync(${JSON.stringify(path.join(workspaceDir, "runtime.pid"))}, String(process.pid));`,
          ...(crashed === "anchor"
            ? [
                'process.on("exit", () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0));',
              ]
            : []),
          "await runWorkerProcess({ internalWorkerIpc: true, managed: true });",
        ].join("\n"),
      );
      const { connectionEndpoint, ...plan } = launch;
      const input = {
        environmentSession: 1,
        launchId: launch.assignment.turnId,
        gatewayNamespace: "worker-lifetime",
        expectedBundleHash: BUNDLE_HASH,
        descriptor: plan,
        placementGeneration: 1,
      } satisfies NodeWorkerLaunchInput;
      let capacity = { total: 1, available: 0 };
      const censusBin = path.join(workspaceDir, "census-bin");
      const censusStalled = path.join(workspaceDir, "census-stalled");
      await mkdir(censusBin);
      await writeFile(
        path.join(censusBin, "ps"),
        [
          "#!/bin/sh",
          `if [ -e '${censusStalled}' ]; then trap '' TERM; sleep 12; fi`,
          'exec /bin/ps "$@"',
        ].join("\n"),
      );
      await chmod(path.join(censusBin, "ps"), 0o755);
      const supervisorOptions = {
        bundleRoot: root,
        env: {
          PATH: `${censusBin}${path.delimiter}${process.env.PATH ?? ""}`,
          HOME: home,
          OPENCLAW_STATE_DIR: path.join(workspaceDir, "node-state"),
        },
        capacity: 1,
      };
      const supervisor = createNodeWorkerSupervisor({
        ...supervisorOptions,
        onCapacityChanged: (next) => {
          capacity = next;
        },
      });
      const launches = new NodeWorkerLaunchStore(
        new NodeWorkerJournalWorker({ env: supervisorOptions.env }),
      );
      let command: NodeWorkerProcessIdentity | undefined;
      let runtime: NodeWorkerProcessIdentity | undefined;
      let runtimeStopped = false;
      let pendingCleanupObserved = false;
      let nativeAnchorLoss = false;
      let nodeHost: ChildProcess | undefined;
      let caseFailure: { error: unknown } | undefined;
      try {
        let running: NodeWorkerLaunchReceipt;
        if (crashed !== "node-host") {
          running = await supervisor.launch(input, connectionEndpoint);
        } else {
          const entry = path.join(workspaceDir, "node-supervisor.mjs");
          await writeFile(
            entry,
            [
              ...(supervisorUrl.pathname.endsWith(".ts")
                ? [
                    `await import(${JSON.stringify(new URL("../../scripts/tsx.mjs", import.meta.url).href)});`,
                  ]
                : []),
              `const { createNodeWorkerSupervisor } = await import(${JSON.stringify(supervisorUrl.href)});`,
              `const supervisor = createNodeWorkerSupervisor({ ...${JSON.stringify(supervisorOptions)}, onCapacityChanged: (capacity) => process.send?.({ type: "capacity", capacity }) });`,
              'process.once("SIGTERM", () => { void supervisor.close().then(() => process.exit(0)); });',
              `const receipt = await supervisor.launch(${JSON.stringify(input)}, ${JSON.stringify(connectionEndpoint)});`,
              'process.send?.({ type: "receipt", receipt });',
              "setInterval(() => {}, 1000);",
            ].join("\n"),
          );
          nodeHost = spawn(process.execPath, [entry], {
            env: supervisorOptions.env,
            stdio: ["ignore", "ignore", "pipe", "ipc"],
          });
          const admitted = createDeferred<NodeWorkerLaunchReceipt>();
          nodeHost.once("error", admitted.reject);
          nodeHost.on("message", (message: unknown) => {
            if (!isRecord(message)) {
              return;
            }
            if (message.type === "capacity" && isRecord(message.capacity)) {
              expect(message.capacity).toMatchObject({ total: 1 });
              capacity = { total: 1, available: Number(message.capacity.available) };
            } else if (message.type === "receipt") {
              // SAFETY: the owned fixture sends its canonical supervisor.launch result over IPC.
              admitted.resolve(message.receipt as NodeWorkerLaunchReceipt);
            }
          });
          running = await withinTest(
            awaitGateBeforeSettlement(
              admitted.promise,
              once(nodeHost, "close"),
              "node supervisor did not admit the registered-exec fixture",
            ),
            signal,
          );
        }
        expect(running.state).toBe("running");
        const worker = running.worker!;
        await waitForFast(
          async () => {
            runtime = requireNodeWorkerProcessIdentity(
              Number(await readFile(path.join(workspaceDir, "runtime.pid"), "utf8")),
            );
            command = requireNodeWorkerProcessIdentity(
              Number(await readFile(path.join(workspaceDir, "exec.pid"), "utf8")),
            );
            expect(await readFile(path.join(workspaceDir, "heartbeat.txt"), "utf8")).toContain(
              "tick\n",
            );
            const turn =
              crashed !== "node-host"
                ? await supervisor.status(input.launchId)
                : await new NodeWorkerTurnStore(
                    new NodeWorkerJournalWorker({ env: supervisorOptions.env }),
                  ).get(input.launchId);
            expect(turn?.state).toBe("completed");
          },
          { timeout: WORKER_INFERENCE_START_TIMEOUT_MS },
        );
        expect(
          gateway.acceptedTranscriptRequests
            .flatMap((request) => request.messages)
            .filter((message) => message.role === "toolResult" && message.toolName === "exec"),
        ).toHaveLength(1);
        expect(capacity).toEqual({ total: 1, available: 0 });
        expect(JSON.parse(await readFile(sdkWitness, "utf8"))).toMatchObject({
          preparedTurn: { policyTargets: [], sdkModules: [] },
          policyTargets: expect.arrayContaining([
            path.resolve("extensions/openai/provider-policy-api.ts"),
          ]),
          sdkModules: expect.arrayContaining(expectedSdkModules),
        });
        expect(inspectNodeWorkerProcessIdentity(command!)).toBe("live");

        if (crashed === "environment-stop") {
          await supervisor.stopEnvironment({
            gatewayNamespace: input.gatewayNamespace,
            environmentId: plan.admission.environmentId,
            sessionId: plan.admission.sessionId,
            ownerEpoch: plan.admission.ownerEpoch,
          });
        } else if (nodeHost) {
          const exited = once(nodeHost, "exit");
          nodeHost.kill("SIGKILL");
          await exited;
          await supervisor.initialize();
        } else {
          if (crashed === "anchor") {
            await writeFile(censusStalled, "");
            process.kill(runtime!.pid, "SIGSTOP");
            runtimeStopped = true;
          }
          process.kill(crashed === "anchor" ? worker.pid : runtime!.pid, "SIGKILL");
          nativeAnchorLoss =
            crashed === "anchor" && running.workerCleanupMode === "linux-subreaper";
        }
        await waitForFast(
          async () => {
            if (crashed === "anchor") {
              try {
                await supervisor.status(input.launchId);
              } catch (error) {
                expect(String(error)).toContain("cleanup remains unconfirmed");
                expect(capacity.available).toBe(0);
                if (!pendingCleanupObserved) {
                  expect(inspectNodeWorkerProcessIdentity(command!)).toBe("live");
                  pendingCleanupObserved = true;
                  process.kill(runtime!.pid, "SIGCONT");
                  runtimeStopped = false;
                }
              }
            }
            expect({ available: capacity.available, pendingCleanupObserved }).toEqual({
              available: nativeAnchorLoss ? 0 : 1,
              pendingCleanupObserved: crashed === "anchor",
            });
            if (nativeAnchorLoss) {
              expect(inspectNodeWorkerProcessIdentity(runtime!)).toBe("dead");
              expect(inspectNodeWorkerProcessIdentity(command!)).toBe("dead");
            }
          },
          { timeout: 10_000 },
        );
        expect({
          worker: inspectNodeWorkerProcessIdentity(worker),
          runtime: inspectNodeWorkerProcessIdentity(runtime!),
          command: inspectNodeWorkerProcessIdentity(command!),
        }).toEqual({ worker: "dead", runtime: "dead", command: "dead" });
        if (nativeAnchorLoss) {
          await expect(launches.get(input.launchId)).resolves.toMatchObject({
            state: "running",
            workerCleanupMode: "linux-subreaper",
            workerDescendantsReaped: false,
          });
          await expect(launches.nonterminalCount()).resolves.toBe(1);
        }
      } catch (error) {
        caseFailure = { error };
      } finally {
        try {
          if (runtimeStopped && runtime && inspectNodeWorkerProcessIdentity(runtime) === "live") {
            process.kill(runtime.pid, "SIGCONT");
          }
          if (runtime && inspectNodeWorkerProcessIdentity(runtime) === "live") {
            process.kill(runtime.pid, "SIGKILL");
          }
          if (nodeHost) {
            await stopChildProcess(nodeHost, 5_000);
          }
          if (command) {
            if (inspectNodeWorkerProcessIdentity(command) === "live") {
              process.kill(command.pid, "SIGKILL");
            }
            await waitForFast(() =>
              expect(inspectNodeWorkerProcessIdentity(command!)).toBe("dead"),
            );
          }
          const stopEnvironment = () =>
            supervisor.stopEnvironment({
              gatewayNamespace: input.gatewayNamespace,
              environmentId: plan.admission.environmentId,
              sessionId: plan.admission.sessionId,
              ownerEpoch: plan.admission.ownerEpoch,
            });
          try {
            if (nativeAnchorLoss) {
              await expect(stopEnvironment()).rejects.toThrow("cleanup remains unconfirmed");
            } else {
              await waitForFast(stopEnvironment, { timeout: 10_000 });
            }
          } finally {
            if (nativeAnchorLoss) {
              await expect(supervisor.close()).rejects.toThrow("cleanup remains unconfirmed");
              expect(capacity.available).toBe(0);
              await expect(launches.nonterminalCount()).resolves.toBe(1);
            } else {
              await supervisor.close();
            }
          }
        } catch (cleanupError) {
          caseFailure = {
            error: caseFailure
              ? new AggregateError(
                  [caseFailure.error, cleanupError],
                  "registered worker fault and cleanup failed",
                  { cause: cleanupError },
                )
              : cleanupError,
          };
        }
      }
      if (caseFailure) {
        throw caseFailure.error;
      }
    },
  );

  it("joins retained background processes before closing the managed owner on EOF", async () => {
    const { launch } = await setup({ inferencePlans: ["background-tool", "text"] });
    const input = new PassThrough();
    const output = new PassThrough();
    const result = createDeferred<WorkerProcessResult>();
    output.on("data", (chunk: Buffer) => {
      const parsed = parseWorkerProcessMessage(JSON.parse(chunk.toString("utf8")));
      if (parsed?.type === "result") {
        result.resolve(parsed);
      }
    });
    const command = runWorkerCommand({ managed: true, input, output });
    const scopeKey = `worker:${SESSION_ID}`;
    const supervisor = getProcessSupervisor();
    try {
      input.write(
        `${JSON.stringify({ type: "turn", turnId: launch.assignment.turnId, descriptor: launch })}\n`,
      );
      await expect(result.promise).resolves.toMatchObject({ retainWorker: true });
      const running = listRunningSessions().filter((session) => session.scopeKey === scopeKey);
      expect(running).toHaveLength(1);
      const pid = running[0]!.pid!;
      expect(pid).toBeGreaterThan(0);
      input.end();
      await command;
      expect(() => process.kill(pid, 0)).toThrow();
      expect(listRunningSessions().filter((session) => session.scopeKey === scopeKey)).toHaveLength(
        0,
      );
    } finally {
      input.end();
      try {
        await command;
      } finally {
        supervisor.cancelScope(scopeKey, "manual-cancel");
        await waitForExecScope(scopeKey);
      }
    }
  });
}

type WorkerManagedExecGateway = {
  messages: WorkerTranscriptMessage[];
  inferenceRequests: WorkerInferenceStartParams[];
  liveEventRequests: WorkerLiveEventParams[];
  connectionCount: number;
};

type WorkerManagedExecFixture<Gateway extends WorkerManagedExecGateway> = {
  setup: (options: {
    inferencePlans: Array<
      | "background-tool"
      | "empty-terminal"
      | "empty-length"
      | "overflow-length"
      | "invalid-exec"
      | "failing-read"
      | "length"
      | "media-text"
      | "voice-media-text"
      | "voice-tag-text"
      | "silent-text"
      | "text"
      | "hold"
      | "process-poll"
      | "process-kill"
    >;
    backgroundCommand?: string;
    backgroundYieldMs?: number;
  }) => Promise<{ gateway: Gateway; launch: WorkerLaunchDescriptor; workspaceDir: string }>;
  managedCommand: () => {
    observe: ReturnType<
      typeof import("./worker-managed-command.test-support.js").createManagedWorkerCommandForTest
    >["observe"];
    send(
      this: void,
      launch: WorkerLaunchDescriptor,
      idleRetention?: boolean,
      peer?: "current" | "legacy",
    ): string;
    cancel(this: void, turnId: string): void;
    waitResults(this: void, count: number): Promise<void>;
    results: WorkerProcessResult[];
    settled: () => void;
    scopeKey: string;
    close(this: void): Promise<void>;
  };
  nextTurn: (
    launch: WorkerLaunchDescriptor,
    gateway: Gateway,
    index: number,
  ) => WorkerLaunchDescriptor;
  workerSessions: typeof listRunningSessions;
  waitForFast: WorkerCrashFixture["waitForFast"];
};

export function registerWorkerManagedExecLifecycleTests<Gateway extends WorkerManagedExecGateway>({
  setup,
  managedCommand,
  nextTurn,
  workerSessions,
  waitForFast,
}: WorkerManagedExecFixture<Gateway>) {
  it.each(["running", "completed", "cancelled", "ordinary-yield"] as const)(
    "owns completed-turn commands across the next managed turn (%s)",
    async (scenario) => {
      const processState = scenario === "ordinary-yield" ? "running" : scenario;
      const { gateway, launch, workspaceDir } = await setup({
        inferencePlans: [
          "background-tool",
          "text",
          ...(processState === "cancelled" ? ["hold" as const] : []),
          "process-poll",
          ...(processState === "completed" ? [] : ["process-kill" as const]),
          "text",
        ],
        ...(processState === "completed"
          ? { backgroundCommand: `${JSON.stringify(process.execPath)} finish-on-release.cjs` }
          : {}),
        ...(scenario === "ordinary-yield" ? { backgroundYieldMs: 10 } : {}),
      });
      const releaseBackground = createDeferred();
      let completionServer: Server | undefined;
      if (processState === "completed") {
        completionServer = createServer((_request, response) => {
          void releaseBackground.promise.then(() => response.end("background-finished"));
        });
        const listening = once(completionServer, "listening");
        completionServer.listen(0, "127.0.0.1");
        await listening;
        const address = completionServer.address();
        if (!address || typeof address === "string") {
          throw new Error("background completion server did not allocate a TCP port");
        }
        await writeFile(
          path.join(workspaceDir, "finish-on-release.cjs"),
          `require('node:http').get('http://127.0.0.1:${address.port}', response => response.pipe(process.stdout));`,
        );
      }
      const { send, cancel, waitResults, results, settled, scopeKey, close } = managedCommand();

      try {
        send(launch);
        await waitResults(1);
        expect(results[0]).toMatchObject({
          turnId: launch.assignment.turnId,
          result: { status: "completed" },
          retainWorker: true,
        });
        const running = workerSessions();
        expect(running).toHaveLength(1);
        const sessionId = running[0]!.id;
        expect(gateway.messages.at(-1)).toMatchObject({
          role: "assistant",
          content: [{ type: "text", text: "worker reply" }],
        });
        expect(gateway.inferenceRequests).toHaveLength(2);
        expect(
          gateway.liveEventRequests.findLast(({ event }) => event.kind === "assistant"),
        ).toMatchObject({ event: { payload: { text: "worker reply" } } });
        expect(settled).not.toHaveBeenCalled();
        if (processState === "completed") {
          releaseBackground.resolve();
          await waitForExecScope(scopeKey);
          await waitForFast(() => expect(workerSessions()).toHaveLength(0));
          expect(settled).not.toHaveBeenCalled();
        }

        const nextTurnId = send(nextTurn(launch, gateway, 2));
        if (processState === "cancelled") {
          await waitForFast(() => expect(gateway.inferenceRequests).toHaveLength(3), {
            timeout: 30_000,
          });
          cancel(nextTurnId);
        }
        await waitResults(2);
        expect(gateway.connectionCount).toBe(2);
        if (processState === "cancelled") {
          expect(results[1]).toMatchObject({
            result: { status: "failed", reason: "turn-failed" },
            retainWorker: false,
          });
          expect(results[1]?.result).not.toHaveProperty("toolFailure");
          await close();
          expect(workerSessions()).toHaveLength(0);
          return;
        }
        const processResults = gateway.messages.filter(
          (message) => message.role === "toolResult" && message.toolName === "process",
        );
        if (processState !== "completed") {
          expect(processResults).toMatchObject([
            { details: { status: "running", sessionId } },
            { details: { status: "completed" } },
          ]);
        } else {
          expect(processResults).toMatchObject([
            {
              content: [{ type: "text", text: expect.stringContaining("background-finished") }],
              details: { status: "completed", exitCode: 0 },
            },
          ]);
          expect(results[1]?.retainWorker).toBe(false);
        }
      } finally {
        releaseBackground.resolve();
        try {
          await close();
        } finally {
          if (completionServer) {
            await new Promise<void>((resolve, reject) => {
              completionServer.close((error) => (error ? reject(error) : resolve()));
            });
          }
        }
      }
      expect(workerSessions()).toHaveLength(0);
    },
  );
  it("finalizes an empty stop after a background command and keeps the command", async () => {
    const { gateway, launch } = await setup({
      inferencePlans: ["background-tool", "empty-terminal", "text"],
    });
    const { send, waitResults, results, settled, close } = managedCommand();
    try {
      send(launch);
      await waitResults(1);
      expect(results[0]).toMatchObject({ result: { status: "completed" }, retainWorker: true });
      expect(workerSessions()).toHaveLength(1);
      expect(gateway.inferenceRequests).toHaveLength(3);
      expect(gateway.inferenceRequests[2]?.context.tools ?? []).toEqual([]);
      expect(gateway.messages.at(-1)).toMatchObject({
        role: "assistant",
        content: [{ type: "text", text: "worker reply" }],
      });
      expect(settled).not.toHaveBeenCalled();
    } finally {
      await close();
    }
    expect(workerSessions()).toHaveLength(0);
  });
  it.each([
    ["empty-length", 3, undefined],
    ["length", 2, "partial"],
  ] as const)(
    "keeps the answer after a %s stop following a background command",
    async (plan, requests, cutoffOutcome) => {
      const { gateway, launch } = await setup({
        inferencePlans: ["background-tool", plan, "text"],
      });
      const { send, waitResults, results, close } = managedCommand();
      try {
        send(launch);
        await waitResults(1);
        expect(results[0]).toMatchObject({ result: { status: "completed" }, retainWorker: true });
        // A clean output-limit resume stays clean; a cut-off reply reports its partial answer.
        if (cutoffOutcome) {
          expect(results[0]?.result).toMatchObject({ cutoffOutcome });
        } else {
          expect(results[0]?.result).not.toHaveProperty("cutoffOutcome");
        }
        expect(gateway.inferenceRequests).toHaveLength(requests);
        if (requests === 3) {
          // Like the local owner, the output-limit continuation keeps tools before any finalizer.
          expect(gateway.inferenceRequests[2]?.context.tools?.length).toBeGreaterThan(0);
          expect(JSON.stringify(gateway.inferenceRequests[2]?.context.messages.at(-1))).toContain(
            "max_output_tokens",
          );
        }
        expect(gateway.messages.at(-1)).toMatchObject({
          role: "assistant",
          content: [{ type: "text", text: "worker reply" }],
        });
      } finally {
        await close();
      }
      expect(workerSessions()).toHaveLength(0);
    },
  );
  it.each([
    [["invalid-exec", "empty-terminal"], "missing", true],
    [["background-tool", "invalid-exec", "empty-terminal"], "missing-after-side-effects", true],
    [["background-tool", "empty-terminal", "empty-terminal"], "missing-after-side-effects", false],
    [["background-tool", "empty-length", "empty-length"], "missing-after-side-effects", false],
    [["empty-length", "empty-length"], "output-limit", false],
  ] as const)(
    "reports the shared resolver's missing answer once recovery is spent (%j)",
    async (plans, missingAnswer, toolFailure) => {
      const { gateway, launch } = await setup({ inferencePlans: [...plans, "text"] });
      const { send, waitResults, results, close } = managedCommand();
      try {
        send(launch);
        await waitResults(1);
        expect(results[0]?.result).toMatchObject({
          status: "failed",
          reason: "turn-failed",
          missingAnswer,
        });
        if (toolFailure) {
          expect(results[0]?.result).toMatchObject({
            toolFailure: { toolName: "exec", validationErrorSummary: expect.any(String) },
          });
        } else {
          expect(results[0]?.result).not.toHaveProperty("toolFailure");
        }
        // A rejected call is not retried; each recovery runs at most once.
        expect(gateway.inferenceRequests).toHaveLength(plans.length);
        expect(
          gateway.liveEventRequests.findLast(({ event }) => event.kind === "lifecycle"),
        ).toMatchObject({
          event: {
            kind: "lifecycle",
            payload: {
              phase: "finishing",
              error: {
                missing: MISSING_REPLY_NOTICE_TEXT,
                "missing-after-side-effects": MISSING_REPLY_SIDE_EFFECT_NOTICE_TEXT,
                "output-limit": OUTPUT_LIMIT_WITHOUT_ANSWER_TEXT,
              }[missingAnswer],
            },
          },
        });
      } finally {
        await close();
      }
    },
  );
  it.each([
    [["background-tool", "length", "text"], "completed"],
    [["background-tool", "invalid-exec", "empty-terminal", "text"], "failed"],
  ] as const)(
    "keeps the legacy result shape for a supervisor without terminal evidence (%j)",
    async (plans, status) => {
      const { launch } = await setup({ inferencePlans: [...plans] });
      const { send, waitResults, results, close } = managedCommand();
      try {
        send(launch, false, "legacy");
        await waitResults(1);
        expect(results[0]?.result.status).toBe(status);
        expect(results[0]?.result).not.toHaveProperty("cutoffOutcome");
        expect(results[0]?.result).not.toHaveProperty("toolFailure");
        expect(results[0]?.result).not.toHaveProperty("missingAnswer");
      } finally {
        await close();
      }
    },
  );
  it.each([
    ["text", "worker reply"],
    ["silent-text", "NO_REPLY"],
  ] as const)("keeps the %s answer written after a rejected tool", async (plan, text) => {
    const { gateway, launch } = await setup({
      inferencePlans: ["background-tool", "invalid-exec", plan, "text"],
    });
    const { send, waitResults, results, close } = managedCommand();
    try {
      send(launch);
      await waitResults(1);
      expect(results[0]).toMatchObject({ result: { status: "completed" }, retainWorker: true });
      expect(results[0]?.result).not.toHaveProperty("cutoffOutcome");
      // Silence leaves the failure unanswered; the Gateway applies the trigger's warning rule.
      if (plan === "silent-text") {
        expect(results[0]?.result).toMatchObject({
          toolFailure: { toolName: "exec", validationErrorSummary: expect.any(String) },
        });
      } else {
        expect(results[0]?.result).not.toHaveProperty("toolFailure");
      }
      expect(gateway.inferenceRequests).toHaveLength(3);
      expect(gateway.messages.at(-1)).toMatchObject({
        role: "assistant",
        content: [{ type: "text", text }],
      });
    } finally {
      await close();
    }
  });
  it("does not resume a length stop that exhausted the context window", async () => {
    const { gateway, launch } = await setup({
      inferencePlans: ["background-tool", "overflow-length", "text"],
    });
    const { send, waitResults, results, close } = managedCommand();
    try {
      send(launch);
      await waitResults(1);
      expect(gateway.inferenceRequests).toHaveLength(3);
      expect(JSON.stringify(gateway.inferenceRequests[2]?.context.messages)).not.toContain(
        "max_output_tokens",
      );
      expect(gateway.inferenceRequests[2]?.context.tools ?? []).toEqual([]);
      // The tool-free summary of a cut-off turn is labelled like the Gateway host's.
      expect(results[0]?.result).toMatchObject({ status: "completed", cutoffOutcome: "summary" });
    } finally {
      await close();
    }
  });
  it("keeps a media-only answer from the tool-free follow-up", async () => {
    const { gateway, launch } = await setup({
      inferencePlans: ["background-tool", "empty-terminal", "media-text", "text"],
    });
    const { send, waitResults, results, close } = managedCommand();
    try {
      send(launch);
      await waitResults(1);
      expect(results[0]).toMatchObject({ result: { status: "completed" }, retainWorker: true });
      expect(gateway.inferenceRequests).toHaveLength(3);
      expect(gateway.inferenceRequests[2]?.context.tools ?? []).toEqual([]);
      expect(
        gateway.messages.filter(
          (message) =>
            message.role === "assistant" &&
            JSON.stringify(message.content).includes("MEDIA:./reply.txt"),
        ),
      ).toHaveLength(1);
      expect(gateway.messages.at(-1)).toMatchObject({
        role: "assistant",
        content: [{ type: "text", text: "MEDIA:./reply.txt" }],
      });
    } finally {
      await close();
    }
    expect(workerSessions()).toHaveLength(0);
  });
  it("keeps a failed tool when the tool-free follow-up answers NO_REPLY", async () => {
    const { gateway, launch } = await setup({
      inferencePlans: ["failing-read", "empty-terminal", "silent-text", "text"],
    });
    const { send, waitResults, results, close } = managedCommand();
    try {
      send(launch);
      await waitResults(1);
      // The Gateway presents the failed tool's warning, as the local finalizer does.
      expect(results[0]?.result).toMatchObject({
        status: "failed",
        reason: "turn-failed",
        toolFailure: { toolName: "read" },
      });
      expect(results[0]?.result).not.toHaveProperty("missingAnswer");
      expect(gateway.inferenceRequests).toHaveLength(3);
      expect(gateway.inferenceRequests[2]?.context.tools ?? []).toEqual([]);
    } finally {
      await close();
    }
  });
  it("completes with the silent answer from the tool-free follow-up", async () => {
    const { gateway, launch } = await setup({
      inferencePlans: ["background-tool", "empty-terminal", "silent-text", "text"],
    });
    const { send, waitResults, results, close } = managedCommand();
    try {
      send(launch);
      await waitResults(1);
      // The Gateway applies the turn's reply expectation to the silent answer.
      expect(results[0]).toMatchObject({ result: { status: "completed" }, retainWorker: true });
      expect(results[0]?.result).not.toHaveProperty("cutoffOutcome");
      expect(gateway.inferenceRequests).toHaveLength(3);
      expect(gateway.messages.at(-1)).toMatchObject({
        role: "assistant",
        content: [{ type: "text", text: "NO_REPLY" }],
      });
    } finally {
      await close();
    }
    expect(workerSessions()).toHaveLength(0);
  });
  it("finalizes a voice tag without media after a background command", async () => {
    const { gateway, launch } = await setup({
      inferencePlans: ["background-tool", "voice-tag-text", "text"],
    });
    const { send, waitResults, results, close } = managedCommand();
    try {
      send(launch);
      await waitResults(1);
      expect(results[0]).toMatchObject({ result: { status: "completed" }, retainWorker: true });
      expect(gateway.inferenceRequests).toHaveLength(3);
      expect(gateway.inferenceRequests[2]?.context.tools ?? []).toEqual([]);
      expect(gateway.messages.at(-1)).toMatchObject({
        role: "assistant",
        content: [{ type: "text", text: "worker reply" }],
      });
    } finally {
      await close();
    }
    expect(workerSessions()).toHaveLength(0);
  });
  it.each(["media-text", "voice-media-text"] as const)(
    "keeps a media-only final (%s) after a background command without a follow-up",
    async (plan) => {
      const { gateway, launch, workspaceDir } = await setup({
        inferencePlans: ["background-tool", plan, "text"],
      });
      const replyFile = path.join(workspaceDir, "reply.txt");
      await writeFile(replyFile, "media reply attachment");
      const { send, waitResults, results, close } = managedCommand();
      try {
        send(launch);
        await waitResults(1);
        expect(results[0]).toMatchObject({ result: { status: "completed" }, retainWorker: true });
        expect(workerSessions()).toHaveLength(1);
        expect(gateway.inferenceRequests).toHaveLength(2);
        expect(gateway.messages.at(-1)).toMatchObject({
          role: "assistant",
          content: [{ type: "text", text: "MEDIA:./reply.txt" }],
        });
        expect(await readFile(replyFile, "utf8")).toBe("media reply attachment");
      } finally {
        await close();
      }
      expect(workerSessions()).toHaveLength(0);
    },
  );
  it("fences retained requester Stop by the original session incarnation", async ({ signal }) => {
    const { gateway, launch, workspaceDir } = await setup({
      inferencePlans: [
        "background-tool",
        "text",
        "background-tool",
        "text",
        "background-tool",
        "text",
        "background-tool",
        "text",
        "background-tool",
        "text",
      ],
      backgroundCommand: `${JSON.stringify(process.execPath)} incarnation-effect.cjs`,
    });
    await writeFile(
      path.join(workspaceDir, "incarnation-effect.cjs"),
      `const fs=require('node:fs');const label=fs.readFileSync('current-requester','utf8');fs.writeFileSync(label+'.started','1');const timer=setInterval(()=>{if(fs.existsSync('release-incarnations')){clearInterval(timer);fs.writeFileSync(label+'.effect','1')}},10);`,
    );
    const managed = managedCommand();
    const labels = ["old", "new", "other", "unknown", "anonymous"] as const;
    const runs = new Map<string, string>();
    const sendTurn = async (index: number) => {
      const label = labels[index]!;
      await writeFile(path.join(workspaceDir, "current-requester"), label);
      const turn = index === 0 ? structuredClone(launch) : nextTurn(launch, gateway, index + 1);
      turn.assignment.requester =
        label === "anonymous"
          ? undefined
          : {
              profileId: label === "other" ? "other" : "person",
              ...(label === "unknown"
                ? {}
                : { sessionLifecycleRevision: label === "new" ? "next" : "old" }),
              sessionWrite: { scopes: ["operator.write"], admittedSend: true },
            };
      runs.set(label, turn.assignment.runId);
      managed.send(turn);
      await managed.waitResults(index + 1);
      await waitForFast(async () =>
        expect(await readFile(path.join(workspaceDir, label + ".started"), "utf8")).toBe("1"),
      );
    };
    try {
      await sendTurn(0);
      await sendTurn(1);
      await sendTurn(2);
      const requester = { profileId: "person" };
      const old = await managed.observe(launch, {
        action: "list-requesters",
        requester,
        expectedLifecycleRevision: "old",
      });
      expect(old).toMatchObject({
        result: {
          requesters: [{ runId: runs.get("old"), requester: { sessionLifecycleRevision: "old" } }],
        },
      });
      expect(
        await withinTest(
          managed.observe(launch, {
            action: "stop-requester",
            requester,
            expectedLifecycleRevision: "old",
          }),
          signal,
        ),
      ).toMatchObject({ result: { requested: true } });
      await sendTurn(3);
      // An old, unmarked owner cannot be silently treated as a confirmed Stop.
      expect(
        await managed.observe(launch, {
          action: "stop-requester",
          requester,
          expectedLifecycleRevision: "next",
        }),
      ).toMatchObject({ error: expect.stringContaining("incarnation is unavailable") });
      await sendTurn(4);
      expect(
        await managed.observe(launch, {
          action: "list-requesters",
          requester,
          expectedLifecycleRevision: "next",
        }),
      ).toMatchObject({ error: expect.stringContaining("identity is unavailable") });
      await writeFile(path.join(workspaceDir, "release-incarnations"), "1");
      for (const label of ["new", "other", "unknown", "anonymous"]) {
        await waitForFast(async () =>
          expect(await readFile(path.join(workspaceDir, label + ".effect"), "utf8")).toBe("1"),
        );
      }
      await expect(stat(path.join(workspaceDir, "old.effect"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await writeFile(path.join(workspaceDir, "release-incarnations"), "1");
      await managed.close();
    }
  });

  it("stops only a completed turn's retained requester processes in one worker", async ({
    signal,
  }) => {
    const { gateway, launch, workspaceDir } = await setup({
      inferencePlans: [
        "background-tool",
        "text",
        "background-tool",
        "text",
        "background-tool",
        "text",
      ],
      backgroundCommand: `${JSON.stringify(process.execPath)} requester-effect.cjs`,
    });
    await writeFile(
      path.join(workspaceDir, "requester-effect.cjs"),
      `const fs=require('node:fs');const label=fs.readFileSync('current-requester','utf8');fs.writeFileSync(label+'.started','1');const timer=setInterval(()=>{if(fs.existsSync('release-requesters')){clearInterval(timer);fs.writeFileSync(label+'.effect','1')}},10);`,
    );
    const managed = managedCommand();
    try {
      const runs = new Map<string, string>();
      for (const [index, label] of ["selected", "retained", "unrelated"].entries()) {
        await writeFile(path.join(workspaceDir, "current-requester"), label);
        const turn = index === 0 ? structuredClone(launch) : nextTurn(launch, gateway, index + 1);
        turn.assignment.requester = {
          profileId: label === "unrelated" ? label : "selected",
          sessionWrite: { scopes: ["operator.write"], admittedSend: true },
        };
        runs.set(label, turn.assignment.runId);
        managed.send(turn);
        await managed.waitResults(index + 1);
        await waitForFast(async () =>
          expect(await readFile(path.join(workspaceDir, label + ".started"), "utf8")).toBe("1"),
        );
      }
      const sources = await managed.observe(launch, {
        action: "list-requesters",
        requester: { profileId: "selected" },
      });
      expect(sources).toMatchObject({
        result: {
          requesters: expect.arrayContaining([
            {
              runId: runs.get("selected"),
              requester: expect.objectContaining({ profileId: "selected" }),
            },
            {
              runId: runs.get("retained"),
              requester: expect.objectContaining({ profileId: "selected" }),
            },
          ]),
        },
      });
      const stopped = await withinTest(
        managed.observe(launch, {
          action: "stop-requester",
          requester: { profileId: "selected" },
          runId: runs.get("selected"),
        }),
        signal,
      );
      expect(stopped).toMatchObject({ result: { requested: true } });
      await writeFile(path.join(workspaceDir, "release-requesters"), "1");
      await waitForFast(async () =>
        expect(await readFile(path.join(workspaceDir, "unrelated.effect"), "utf8")).toBe("1"),
      );
      await waitForFast(async () =>
        expect(await readFile(path.join(workspaceDir, "retained.effect"), "utf8")).toBe("1"),
      );
      await expect(stat(path.join(workspaceDir, "selected.effect"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await writeFile(path.join(workspaceDir, "release-requesters"), "1");
      await managed.close();
    }
  });
}

export function registerWorkerExecEnvironmentFinalizationTests({
  runExecProcess,
  createWorkerRuntimeEnvironment,
}: {
  runExecProcess: typeof import("../agents/bash-tools.exec-runtime.js").runExecProcess;
  createWorkerRuntimeEnvironment: typeof import("./worker.runtime.js").createWorkerRuntimeEnvironment;
}) {
  it.each(["foreground", "hidden-background"] as const)(
    "keeps environment state until %s exec finalization and task settlement finish",
    async (visibility) => {
      const sessionId = `worker-finalizer-${visibility}`;
      const scopeKey = `worker:${sessionId}`;
      const environment = await createWorkerRuntimeEnvironment(sessionId);
      const finalizing = createDeferred();
      const releaseFinalizer = createDeferred();
      const settling = createDeferred();
      const releaseSettlement = createDeferred();
      const settledStateDirs: Array<string | undefined> = [];
      const closeSettled = vi.fn();
      let run: Awaited<ReturnType<typeof runExecProcess>> | undefined;
      try {
        run = await runExecProcess({
          command: "worker-finalizer-fixture",
          workdir: environment.stateDir,
          env: {},
          sandbox: {
            containerName: "worker-finalizer-fixture",
            workspaceDir: environment.stateDir,
            containerWorkdir: environment.stateDir,
            buildExecSpec: async () => ({
              argv: [process.execPath, "-e", "process.stdout.write('worker-finalizer-output')"],
              env: {},
              stdinMode: "pipe-closed",
            }),
            finalizeExec: async () => {
              finalizing.resolve();
              await releaseFinalizer.promise;
            },
          },
          usePty: false,
          warnings: [],
          maxOutput: 1000,
          pendingMaxOutput: 1000,
          notifyOnExit: false,
          scopeKey,
          timeoutSec: null,
          onSettledBeforeNotify: async () => {
            settling.resolve();
            await releaseSettlement.promise;
            settledStateDirs.push(process.env.OPENCLAW_STATE_DIR);
          },
        });
        if (visibility === "hidden-background") {
          markBackgrounded(run.session);
          deleteSession(run.session.id);
        }
        await finalizing.promise;
        const closing = environment.close();
        void closing.then(closeSettled, closeSettled);
        await Promise.resolve();

        expect(process.env.OPENCLAW_STATE_DIR).toBe(environment.stateDir);
        await expect(stat(environment.stateDir)).resolves.toBeDefined();
        releaseFinalizer.resolve();
        await settling.promise;
        expect(run.session.finalizing).toBe(true);
        expect(run.session.exited).toBe(false);
        expect(closeSettled).not.toHaveBeenCalled();
        expect(process.env.OPENCLAW_STATE_DIR).toBe(environment.stateDir);
        expect(process.env.OPENCLAW_CONFIG_PATH).toBe(
          path.join(environment.stateDir, "openclaw.json"),
        );
        await expect(stat(environment.stateDir)).resolves.toBeDefined();
        releaseSettlement.resolve();
        await run.promise;
        await closing;
        expect(closeSettled).toHaveBeenCalledOnce();
        expect(settledStateDirs).toEqual([environment.stateDir]);
        await expect(stat(environment.stateDir)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        releaseFinalizer.resolve();
        releaseSettlement.resolve();
        await run?.promise;
        await environment.close();
      }
    },
  );
}
