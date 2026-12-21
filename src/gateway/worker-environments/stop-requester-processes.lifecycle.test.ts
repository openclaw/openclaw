import { expect, it, vi } from "vitest";
import { WORKER_REQUESTER_PROCESS_STOP_LIFECYCLE_PROTOCOL_FEATURE } from "../../../packages/gateway-protocol/src/schema/worker-admission.js";
import { chatRef } from "../../sessions/chat-ref.js";
import type { NodeWorkerProcessInput } from "../../worker/worker-process-observation.js";
import type { GatewayRequestContext } from "../server-methods/types.js";
import { createWorkerEnvironmentProcessObservation } from "./environment-access.js";
import { BUILD, environment } from "./node-worker-tunnel.test-support.js";
import { stopWorkerProcessesStartedBy } from "./stop-requester-processes.js";

vi.mock("../server-methods/chat-aborted-partial.js", () => ({
  prepareChatAbortSessionSnapshot: async () => ({
    ok: true,
    value: { entry: { sessionId: "session-1" }, readSource: { path: "/fixture/store" } },
  }),
}));

it.each(["old-bundle", "old-supervisor"] as const)(
  "reports %s as unconfirmed without an unfenced fallback",
  async (missing) => {
    const record = environment();
    const features =
      missing === "old-bundle"
        ? BUILD.protocolFeatures.filter(
            (feature) => feature !== WORKER_REQUESTER_PROCESS_STOP_LIFECYCLE_PROTOCOL_FEATURE,
          )
        : BUILD.protocolFeatures;
    const build = { ...BUILD, protocolFeatures: features };
    record.bootstrapReceipt = { ...build, installKind: "bundle" };
    const remote = vi.fn(async (_input: Omit<NodeWorkerProcessInput, "gatewayNamespace">) => {
      throw new Error("old supervisor rejected the incarnation-bound request");
    });
    const observe = createWorkerEnvironmentProcessObservation({
      store: { get: () => record },
      prepareCurrentBundle: async () => build,
      isStopping: () => false,
      getNodeTunnel: () => ({ observeProcesses: remote }),
      trackOperation: async (operation) => await operation,
    });
    const candidate = {
      state: "active" as const,
      executionMode: "worker-turn" as const,
      agentId: "main",
      sessionKey: "agent:main:topic",
      sessionId: "session-1",
      environmentId: record.environmentId,
      activeOwnerEpoch: record.ownerEpoch,
      generation: 1,
    };
    const context = {
      getRuntimeConfig: () => ({}),
      workerSessionPlacementService: {
        listAsync: async () => [candidate],
        prepareRuntimeRefresh: async () => ({
          placement: candidate,
          assertCurrent: () => {},
          release: () => {},
        }),
      },
      workerEnvironmentService: { observeProcesses: observe, get: () => record },
      logGateway: { warn: vi.fn() },
    } as unknown as GatewayRequestContext;
    const result = await stopWorkerProcessesStartedBy(context, {
      profileId: "person",
      session: {
        ...chatRef({
          agentId: "main",
          sessionKey: candidate.sessionKey,
          storePath: "/fixture/store",
        }),
        sessionId: candidate.sessionId,
      },
      sessionLifecycleFence: { lifecycleRevision: "old", assertCurrent: () => {} },
      lostWorkerWriteAccess: () => true,
    });
    expect(result).toEqual({ unconfirmed: true, workerIds: ["node-1"] });
    if (missing === "old-bundle") {
      expect(remote).not.toHaveBeenCalled();
    } else {
      expect(remote).toHaveBeenCalledOnce();
      expect(remote.mock.calls[0]?.[0]).toMatchObject({
        operation: { action: "list-requesters", expectedLifecycleRevision: "old" },
      });
    }
  },
);

it.each([false, true])(
  "rechecks the incarnation before a worker stop (reset=%s)",
  async (reset) => {
    const record = environment();
    const candidate = {
      state: "active" as const,
      executionMode: "worker-turn" as const,
      agentId: "main",
      sessionKey: "agent:main:topic",
      sessionId: "session-1",
      environmentId: record.environmentId,
      activeOwnerEpoch: record.ownerEpoch,
      generation: 1,
    };
    let current = true;
    const sent: unknown[] = [];
    const observe = vi.fn(
      async (
        input: Omit<NodeWorkerProcessInput, "gatewayNamespace" | "expectedBundleHash">,
        assertCurrent: () => void,
      ) => {
        assertCurrent();
        sent.push(input.operation);
        if (input.operation.action === "list-requesters") {
          if (reset) {
            current = false;
          }
          return {
            requesters: [
              {
                runId: "old-run",
                requester: {
                  profileId: "person",
                  sessionLifecycleRevision: "old",
                  sessionWrite: { scopes: ["operator.write"], admittedSend: true },
                },
              },
            ],
          };
        }
        return { requested: true };
      },
    );
    const context = {
      getRuntimeConfig: () => ({}),
      workerSessionPlacementService: {
        listAsync: async () => [candidate],
        prepareRuntimeRefresh: async () => ({
          placement: candidate,
          assertCurrent: () => {},
          release: () => {},
        }),
      },
      workerEnvironmentService: { observeProcesses: observe, get: () => record },
      logGateway: { warn: vi.fn() },
    } as unknown as GatewayRequestContext;
    const result = await stopWorkerProcessesStartedBy(context, {
      profileId: "person",
      session: {
        ...chatRef({
          agentId: "main",
          sessionKey: candidate.sessionKey,
          storePath: "/fixture/store",
        }),
        sessionId: candidate.sessionId,
      },
      sessionLifecycleFence: {
        lifecycleRevision: "old",
        assertCurrent: () => {
          if (!current) {
            throw new Error("session reset");
          }
        },
      },
      lostWorkerWriteAccess: () => true,
    });
    expect(result.unconfirmed).toBe(reset);
    expect(sent).toEqual(
      reset
        ? [
            {
              action: "list-requesters",
              requester: { profileId: "person" },
              expectedLifecycleRevision: "old",
            },
          ]
        : [
            {
              action: "list-requesters",
              requester: { profileId: "person" },
              expectedLifecycleRevision: "old",
            },
            {
              action: "stop-requester",
              requester: { profileId: "person" },
              runId: "old-run",
              expectedLifecycleRevision: "old",
            },
          ],
    );
  },
);
