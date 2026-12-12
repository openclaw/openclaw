/**
 * Opt-in companion to worker-launch.perf.test.ts, including Gateway turn preparation.
 * Build the portable worker with scripts/perf/worker-launch-build.ts first, then:
 * OPENCLAW_VITEST_RUNTIME=node OPENCLAW_WORKER_LAUNCH_BENCH_ROOT=/absolute/proof \
 * pnpm test src/worker/worker-turn-handoff.perf.test.ts --maxWorkers=1
 * Uses <root>/baseline/bundles/<64 a's>; only the provider and node wire are loopback fixtures.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { cp, mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { loadavg } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { NodeWorkerSupervisorTransport } from "../gateway/node-registry-private.js";
import type { WorkerSessionPlacementRecord } from "../gateway/worker-environments/placement-record.js";

const root = process.env.OPENCLAW_WORKER_LAUNCH_BENCH_ROOT;
const bundleHash = "a".repeat(64);
const executeFile = promisify(execFile);
const tempDirs = useAutoCleanupTempDirTracker((cleanup) => afterEach(cleanup));
let clearRuntime: (() => void) | undefined;
afterEach(() => {
  vi.restoreAllMocks();
  clearRuntime?.();
  clearRuntime = undefined;
});

it.skipIf(!root || process.platform === "win32")(
  "measures activation through queued turn preparation and owned worker exec",
  async ({ signal }) => {
    assert(root);
    const [
      { closeHttpServer, listenLoopback },
      { createOperationalRunInstanceRef, prepareAgentRunAdmission },
      runtime,
      { setRuntimeConfigSnapshot, clearRuntimeConfigSnapshot },
      { createNodeWorkerLaunchAdapter },
      { createNodeWorkerBundleTestNode },
      { nodeWorkerGatewayNamespace },
      { createNodeWorkerTunnelManager },
      { createNodeWorkspaceTransferService },
      { reportPlacementTransition },
      { coordinate },
      { createWorkerSessionTurnPlacementProvider },
      model,
      prompt,
      context,
      { createWorkerWorkspaceOperationCoordinator },
      { registerAgentRunContext },
      { NODE_WORKER_SUPERVISOR_LAUNCH_COMMAND },
      { invokeNodeWorkerSupervisorCommand },
      { createNodeWorkerSupervisor },
      { NodeWorkerWorkspaceRuntime },
      relay,
      { ComposedGatewayHarness, ENVIRONMENT_ID, SESSION_ID, SESSION_KEY },
    ] = await Promise.all([
      import("../../test/helpers/gateway-integration-fixtures.js"),
      import("../agents/admitted-run-context.js"),
      import("../agents/prepared-model-runtime.js"),
      import("../config/io.js"),
      import("../gateway/worker-environments/node-launch-adapter.js"),
      import("../gateway/worker-environments/node-worker-bundle.test-support.js"),
      import("../gateway/worker-environments/node-worker-gateway-namespace.js"),
      import("../gateway/worker-environments/node-worker-tunnel.js"),
      import("../gateway/worker-environments/node-workspace-transfer-service.js"),
      import("../gateway/worker-environments/placement-record.js"),
      import("../gateway/worker-environments/placement-dispatch-coordinator.test-support.js"),
      import("../gateway/worker-environments/worker-turn-launcher.js"),
      import("../gateway/worker-environments/worker-turn-model.js"),
      import("../gateway/worker-environments/worker-turn-prompt.js"),
      import("../gateway/worker-environments/worker-turn-user-message.js"),
      import("../gateway/worker-environments/workspace-operation-coordinator.js"),
      import("../infra/agent-run-registry.js"),
      import("../infra/node-commands.js"),
      import("../node-host/node-worker-supervisor-commands.js"),
      import("../node-host/node-worker-supervisor.js"),
      import("../node-host/node-worker-workspace.js"),
      import("../process/supervisor/service-child-relay-host.js"),
      import("./worker-fault-injection.test-support.js"),
    ]);
    clearRuntime = clearRuntimeConfigSnapshot;
    const gatewayDeviceId = "worker-handoff-bench";
    const bundleDirectory = path.join(root, nodeWorkerGatewayNamespace(gatewayDeviceId));
    await cp(path.join(root, "baseline"), bundleDirectory, { recursive: true });
    const rows: Array<Record<string, number>> = [];
    const capabilityReads = new Set<number>();
    const samples = process.env.OPENCLAW_WORKER_HANDOFF_COLD_ONLY === "1" ? 0 : 5;
    for (let sample = -1; sample < samples; sample++) {
      const home = tempDirs.make("oc-handoff-");
      const temp = path.join(home, "tmp");
      await mkdir(temp);
      const times: Record<string, number> = {};
      const spans: Record<string, number> = {};
      const observe = async <T>(name: string, run: () => Promise<T>) => {
        const started = performance.now();
        try {
          return await run();
        } finally {
          spans[name] = performance.now() - started;
        }
      };
      let requests = 0;
      const provider = createServer((_request, response) => {
        requests++;
        times.fetch = performance.now();
        response.writeHead(200, { "content-type": "text/event-stream" });
        const chunk = {
          id: "synthetic",
          object: "chat.completion.chunk",
          created: 1,
          model: "handoff-model",
        };
        response.end(
          [
            `data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: "recorded answer" }, finish_reason: null }] })}\n\n`,
            `data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`,
            "data: [DONE]\n\n",
          ].join(""),
        );
      });
      const providerUrl = await listenLoopback(provider);
      const owner = await ComposedGatewayHarness.create(path.join(home, "gw"), undefined, "node-1");
      const cfg = Object.assign(owner.cfg, {
        plugins: { allow: ["openai"], slots: { memory: "none" } },
        models: {
          providers: {
            openai: {
              api: "openai-completions" as const,
              baseUrl: providerUrl,
              apiKey: "synthetic-handoff-key",
              models: [
                {
                  id: "handoff-model",
                  name: "Handoff model",
                  contextWindow: 128000,
                  maxTokens: 1024,
                  reasoning: false,
                  input: ["text" as const],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                },
              ],
            },
          },
        },
        agents: {
          defaults: {
            userTimezone: "UTC",
            models: { "openai/handoff-model": { agentRuntime: { id: "openclaw" } } },
          },
        },
      });
      setRuntimeConfigSnapshot(cfg);
      const env = {
        PATH: process.env.PATH,
        HOME: home,
        TMPDIR: temp,
        NODE_COMPILE_CACHE: path.join(root, "compile-cache"),
        OPENCLAW_NO_RESPAWN: "1",
      };
      const workspace = new NodeWorkerWorkspaceRuntime({ root, env });
      const supervisor = createNodeWorkerSupervisor({
        bundleRoot: root,
        env,
        workspace,
        capacity: 1,
      });
      const node = createNodeWorkerBundleTestNode({
        workerHost: {
          enabled: true,
          environmentSession: 1,
          capturedExecPolicy: true,
          promptContext: 1,
          statusWait: 1,
        },
      });
      await owner.start("tcp");
      const endpoint = owner.connectionEndpoint;
      assert(endpoint.kind === "websocket");
      const gatewayUrl = new URL(endpoint.url).origin;
      const activation =
        createDeferred<Extract<WorkerSessionPlacementRecord, { state: "active" }>>();
      const dispatchStarted = createDeferred();
      const pickedUp = createDeferred();
      const coordinator = coordinate({
        dispatch: async (_request, onTransition) => {
          const starting = owner.placementStore.get(SESSION_ID);
          assert(starting);
          reportPlacementTransition(onTransition, starting);
          dispatchStarted.resolve();
          const active = await activation.promise;
          reportPlacementTransition(onTransition, active);
          return active;
        },
      });
      let nodeReads = 0;
      let capabilityNodeReads = 0;
      const transport: NodeWorkerSupervisorTransport = {
        getCurrentNode: async () => {
          nodeReads++;
          return node;
        },
        listCurrentNodes: async () => [node],
        hasCurrentRunner: () => true,
        isCurrent: () => true,
        invoke: async (request) => {
          assert(request.isDispatchAuthorized());
          request.onDispatchReady?.("loopback-invoke");
          const invoke = () =>
            invokeNodeWorkerSupervisorCommand({
              command: request.command,
              paramsJSON: JSON.stringify(request.params),
              supervisor,
              workspace,
              gatewayUrl,
              signal: request.signal,
            });
          const result =
            request.command === NODE_WORKER_SUPERVISOR_LAUNCH_COMMAND
              ? await observe("nodeLaunch", () => {
                  times.nodeLaunch = performance.now();
                  return invoke();
                })
              : await invoke();
          assert(result.handled);
          return result.ok
            ? { ok: true, payloadJSON: JSON.stringify(result.payload) }
            : { ok: false, error: { code: result.code, message: result.message } };
        },
      };
      const adapter = createNodeWorkerLaunchAdapter({ getTransport: () => transport });
      const service = owner.serviceValue;
      const environment = owner.store.get(ENVIRONMENT_ID);
      assert(environment?.bootstrapReceipt);
      const startRequest = {
        environmentId: ENVIRONMENT_ID,
        ownerEpoch: owner.epoch,
        deviceId: node.nodeId,
        sessionId: SESSION_ID,
        executionMode: "worker-turn" as const,
        expectedBuild: environment.bootstrapReceipt,
      };
      const tunnels = createNodeWorkerTunnelManager({
        gatewayDeviceId,
        getEnvironment: (id) => owner.store.get(id),
        listEnvironments: () => [environment],
        getTransport: () => transport,
        validateWorkerTurn: (claim) => owner.placementStore.validateTurnClaim(claim),
        launchNodeWorker: (request) => {
          times.launchRpc = performance.now();
          capabilityNodeReads = nodeReads;
          return adapter.launch(request);
        },
        workspaceTransfer: createNodeWorkspaceTransferService({
          temporaryRoot: path.join(home, "transfer"),
          getOwner: () => undefined,
        }),
      });
      const launcher = createWorkerSessionTurnPlacementProvider({
        placements: owner.placementStore,
        environments: {
          ...service,
          acquireTurnCredential: (...args) =>
            observe("credential", () => service.acquireTurnCredential(...args)),
          startTunnel: () => observe("tunnel", () => tunnels.start(startRequest)),
          createGatewayTools: async ({ prepareTools }) => prepareTools?.([]) ?? [],
        },
        resolveWorkspace: async () => {
          times.workspaceResolved = performance.now();
          return { kind: "device-folder", deviceId: node.nodeId, path: home };
        },
        workspaceOperations: createWorkerWorkspaceOperationCoordinator(),
        waitForInitialPlacement: async (...args) => {
          pickedUp.resolve();
          const active = await coordinator.waitForInitialPlacement(...args);
          times.pickedUp = performance.now();
          return active;
        },
        reconcileActivePlacement: async () => {
          throw new Error("unexpected runtime refresh");
        },
        redispatchPlacement: async () => {
          throw new Error("unexpected redispatch");
        },
        waitForAdmissionNode: async () => {},
      });
      const modelPreparation = model.prepareWorkerTurnModel;
      const runtimePreparation = runtime.acquireAgentRunPreparedModelRuntime;
      vi.spyOn(runtime, "acquireAgentRunPreparedModelRuntime").mockImplementation(
        async (...args) => {
          times.runtimePreparation = performance.now();
          const prepared = await runtimePreparation(...args);
          times.runtimePrepared = performance.now();
          return prepared;
        },
      );
      const contextPreparation = context.readWorkerTurnInputContext;
      const promptPreparation = prompt.prepareWorkerTurnPrompt;
      vi.spyOn(model, "prepareWorkerTurnModel").mockImplementation((params) =>
        observe("model", () => modelPreparation(params)),
      );
      vi.spyOn(context, "readWorkerTurnInputContext").mockImplementation((params) =>
        observe("context", () => contextPreparation(params)),
      );
      vi.spyOn(prompt, "prepareWorkerTurnPrompt").mockImplementation((params) =>
        observe("prompt", () => promptPreparation(params)),
      );
      const createRelay = relay.createServiceChildRelayAdapter;
      vi.spyOn(relay, "createServiceChildRelayAdapter").mockImplementation(async (params) => {
        const result = await createRelay(params);
        void result.ready.then(() => {
          times.relayReady = performance.now();
        });
        return result;
      });
      const spawning = channel("child_process");
      const onSpawn = () => {
        if (times.nodeLaunch !== undefined) {
          times.wrapperSpawn ??= performance.now();
        }
      };
      spawning.subscribe(onSpawn);
      const runId = "handoff-run";
      registerAgentRunContext(runId, { ...owner.sessionTarget });
      const admission = prepareAgentRunAdmission({
        cfg,
        operationalRunInstance: createOperationalRunInstanceRef(runId),
        facts: {
          runId,
          agentId: "main",
          ingress: { kind: "worker", boundary: "test.handoff", state: "present" },
        },
      });
      let running: Promise<unknown> | undefined;
      let setup: Promise<unknown> | undefined;
      try {
        let starting = await owner.placementStore.startDispatch({ ...owner.sessionTarget });
        for (const step of [
          { to: "provisioning", patch: { environmentId: ENVIRONMENT_ID } },
          { to: "syncing", patch: { workerBundleHash: bundleHash } },
          {
            to: "starting",
            patch: {
              remoteWorkspaceDir: home,
              workspaceBaseManifestRef: `sha256:${"c".repeat(64)}`,
            },
          },
        ] as const) {
          starting = await owner.placementStore.transition({
            sessionId: SESSION_ID,
            from: starting.state,
            expectedGeneration: starting.generation,
            ...step,
          });
        }
        setup = coordinator.dispatch(
          { ...owner.sessionTarget, profileId: "development", executionMode: "worker-turn" },
          (placement) => {
            if (placement.state === "active") {
              times.active = performance.now();
            }
          },
        );
        await withinTest(
          awaitGateBeforeSettlement(dispatchStarted.promise, setup, "dispatch ended before setup"),
          signal,
        );
        times.queued = performance.now();
        running = launcher.executeTurn(
          { ...owner.sessionTarget, runId },
          {
            ...owner.sessionTarget,
            sessionFile: SESSION_KEY,
            sessionTarget: owner.sessionTarget,
            preparedRunAdmission: admission,
            workspaceDir: home,
            permissionMode: "workspace",
            sessionRoot: home,
            prompt: "Say recorded answer.",
            timeoutMs: 30_000,
            runId,
            provider: "openai",
            model: "handoff-model",
            config: cfg,
            abortSignal: signal,
            onExecutionPhase: (event) => {
              times[event.phase] = performance.now();
            },
          },
          async () => {
            throw new Error("unexpected local execution");
          },
        );
        void running.catch(() => {});
        await withinTest(
          awaitGateBeforeSettlement(pickedUp.promise, running, "turn ended before placement wait"),
          signal,
        );
        // The enrolled node and installer finish this work before placement becomes active.
        await supervisor.initialize();
        await tunnels.start(startRequest);
        nodeReads = 0;
        await executeFile(
          process.execPath,
          [
            path.join(bundleDirectory, "bundles", bundleHash, "worker.mjs"),
            "--internal-worker-prewarm",
          ],
          { env, signal },
        );
        const active = await owner.placementStore.transition({
          sessionId: SESSION_ID,
          from: "starting",
          to: "active",
          expectedGeneration: starting.generation,
          patch: { activeOwnerEpoch: owner.epoch },
        });
        assert(active.state === "active");
        activation.resolve(active);
        await running;
        assert(times.fetch);
        expect(requests).toBe(1);
        expect(owner.liveDeltas.join("")).toContain("recorded answer");
        const entry =
          Number(await readFile(path.join(temp, "worker-launch-entry"), "utf8")) -
          performance.timeOrigin;
        const boundaries = {
          active: times.active,
          pickedUp: times.pickedUp,
          workspaceResolved: times.workspaceResolved,
          runtimePreparation: times.runtimePreparation,
          runtimePrepared: times.runtimePrepared,
          runner: times.runner_entered,
          launchRpc: times.launchRpc,
          nodeLaunch: times.nodeLaunch,
          wrapperSpawn: times.wrapperSpawn,
          relayReady: times.relayReady,
          workerEntry: entry,
          fetch: times.fetch,
        };
        const intervals: Record<string, number> = {};
        const entries = Object.entries(boundaries);
        for (const [name, at] of entries) {
          assert(Number.isFinite(at), `Missing ${name} timing`);
        }
        for (let index = 1; index < entries.length; index++) {
          const [name, at] = entries[index]!;
          intervals[`${entries[index - 1]![0]}To${name}`] = at! - entries[index - 1]![1]!;
        }
        const row = {
          sample,
          capabilityNodeReads,
          queuedToActive: times.active! - times.queued!,
          queuedToEntry: entry - times.queued!,
          queuedToFetch: times.fetch - times.queued!,
          activeToWrapper: times.wrapperSpawn! - times.active!,
          activeToEntry: entry - times.active!,
          activeToFetch: times.fetch - times.active!,
          ...intervals,
          ...spans,
        };
        console.log(JSON.stringify({ workerHandoff: row, load: loadavg() }));
        capabilityReads.add(capabilityNodeReads);
        if (sample >= 0) {
          rows.push(row);
        }
        expect(owner.requests.some((request) => request.method === "worker.turn.admit")).toBe(true);
      } finally {
        activation.reject(new Error("handoff benchmark ended"));
        await setup?.catch(() => {});
        spawning.unsubscribe(onSpawn);
        await tunnels.stopAll();
        await supervisor.close();
        await running?.catch(() => {});
        admission.close();
        vi.restoreAllMocks();
        await owner.close();
        await closeHttpServer(provider);
      }
    }
    if (rows.length > 0) {
      console.log(
        JSON.stringify({
          summary: Object.fromEntries(
            [
              "activeToWrapper",
              "activeToEntry",
              "activeToFetch",
              "queuedToActive",
              "queuedToEntry",
              "queuedToFetch",
            ].map((key) => {
              const values = rows.map((row) => row[key]!).toSorted((a, b) => a - b);
              return [key, { median: values[2], p95: values[4], min: values[0], max: values[4] }];
            }),
          ),
        }),
      );
    }
    expect([...capabilityReads]).toEqual([1]);
  },
);
