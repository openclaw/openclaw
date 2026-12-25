import { writeFileSync } from "node:fs";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  GATEWAY_CLIENT_CAPS,
  GATEWAY_CLIENT_IDS,
  GATEWAY_CLIENT_MODES,
} from "../../packages/gateway-protocol/src/client-info.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { heartbeatNotifications } from "../infra/heartbeat-events.js";
import {
  resetGatewayWorkAdmission,
  runWithGatewayShutdownCleanupAdmission,
} from "../process/gateway-work-admission.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import {
  assertAgentDatabaseAdmitted,
  recordAgentDatabaseAdmissions,
} from "../state/agent-database-admission.js";
import {
  getAgentDatabaseStartupAdmission,
  withAgentDatabaseStartupAdmission,
} from "../state/agent-database-startup.js";
import * as deletionJournal from "../state/agent-deletion-journal.read.js";
import * as userProfileCatalog from "../state/user-profile-list.js";
import { linkEmail } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { captureGatewayDeviceRevocation } from "./device-revocation.js";
import { prepareGatewayRecipientProfile } from "./expected-profile.js";
import { createGatewayBroadcaster } from "./server-broadcast.js";
import { handleGatewayRequest } from "./server-methods.js";
import type { GatewayRequestContext, GatewayRequestHandler } from "./server-methods/types.js";
import { createGatewayRequestContext } from "./server-request-context.js";
import {
  makeContextParams,
  makeCronState,
  makeDeviceClient,
  makeGatewayClient,
} from "./server-request-context.test-support.js";
import { startGatewayEventSubscriptions } from "./server-runtime-subscriptions.js";
import { createSubscriptionTestParams } from "./server-runtime-subscriptions.params.test-support.js";
import { gatewayProfile, dispatchProfile } from "./server/client-fixtures.test-support.js";
import { GatewayClientRegistry } from "./server/client-registry.js";
import type { GatewayWsClient } from "./server/ws-types.js";

vi.mock("./server/health-state.js", () => ({
  getHealthCache: vi.fn(() => null),
  getHealthVersion: vi.fn(() => 1),
  incrementPresenceVersion: vi.fn(() => 1),
}));

describe("createGatewayRequestContext", () => {
  it("keeps startup observation bound to copied contexts after transport context loss", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      vi.useFakeTimers();
      const pathname = state.statePath("pending-agent.sqlite");
      writeFileSync(pathname, "synthetic identity; native preparation is separate proof");
      const journal = vi
        .spyOn(deletionJournal, "readAgentDeletionJournalStatusInWorker")
        .mockResolvedValue("absent");
      const preparation = createDeferredCore();
      try {
        await withAgentDatabaseStartupAdmission(async (admission) => {
          recordAgentDatabaseAdmissions(
            admission.defer({
              env: state.env,
              inspections: [
                {
                  target: { agentId: "main", path: pathname },
                  result: Promise.resolve({ incompatible: [], indeterminate: [] }),
                },
              ],
              reason: "synthetic transport startup inspection",
            }),
            { env: state.env, source: "startup" },
          );
          const owner = admission.adopt();
          admission.activate({
            isCurrent: () => true,
            preparationReady: preparation.promise,
            openAgent: async () => {},
            migrateAgent: async () => {},
            publishAgent: async () => {},
          });
          const config = { agents: { entries: { main: {} } } };
          const context = createGatewayRequestContext(makeContextParams());
          context.getRuntimeConfig = () => config;
          const respond = vi.fn();
          const handler = vi.fn<GatewayRequestHandler>(({ respond: reply }) => {
            assertAgentDatabaseAdmitted("main", { env: state.env });
            reply(true, { sessions: [] });
          });
          let request: Promise<void> | undefined;
          try {
            request = runInDetachedAsyncContext(() => {
              expect(getAgentDatabaseStartupAdmission()).toBeUndefined();
              expect(() => assertAgentDatabaseAdmitted("main", { env: state.env })).toThrow(
                "synthetic transport startup inspection",
              );
              return handleGatewayRequest({
                req: {
                  type: "req",
                  id: "detached-startup-read",
                  method: "sessions.list",
                  params: { agentId: "main" },
                },
                context: { ...context },
                client: makeGatewayClient({
                  connId: "detached-reader",
                  clientId: GATEWAY_CLIENT_IDS.CONTROL_UI,
                  scopes: ["operator.admin"],
                }),
                respond,
                isWebchatConnect: () => false,
                extraHandlers: { "sessions.list": handler },
              });
            });
            await vi.advanceTimersByTimeAsync(0);
            expect(handler).not.toHaveBeenCalled();
            expect(respond).not.toHaveBeenCalled();
            expect(() => assertAgentDatabaseAdmitted("main", { env: state.env })).toThrow(
              "synthetic transport startup inspection",
            );
            preparation.resolve();
            await request;
            expect(handler).toHaveBeenCalledOnce();
            expect(respond).toHaveBeenCalledExactlyOnceWith(true, { sessions: [] });
          } finally {
            const requestSettled = request?.catch(() => {});
            preparation.resolve();
            await owner.stop();
            await requestSettled;
            recordAgentDatabaseAdmissions([], { env: state.env, source: "startup" });
          }
        });
      } finally {
        journal.mockRestore();
        vi.useRealTimers();
      }
    });
  });

  it("tracks shutdown cleanup chain executions into the caller scope after connection work drains", async () => {
    const connectionWork = new AsyncWorkScope();
    await connectionWork.drain();
    const context = createGatewayRequestContext(
      makeContextParams({
        connectionWork: { track: (run) => connectionWork.track(run) },
      }),
    );
    await expect(context.trackExecution(() => Promise.resolve("external"))).rejects.toThrow(
      "Async work scope is closed",
    );
    try {
      await expect(
        runWithGatewayShutdownCleanupAdmission(() =>
          context.trackExecution(() => Promise.resolve("cleanup")),
        ),
      ).resolves.toBe("cleanup");
    } finally {
      resetGatewayWorkAdmission();
    }
  });

  it("prepares every recipient before the real merge's first notification and contains resolution failure", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot({});
      const source = ensureProfileForEmail("event-source@example.test");
      const target = ensureProfileForEmail("event-target@example.test");
      const third = ensureProfileForEmail("event-third@example.test");
      using _ = {
        [Symbol.dispose]: (await userProfileCatalog.prepareUserProfileCatalog()).release,
      };
      const frames: Array<{ connId: string; event: string; recipientProfileId?: string }> = [];
      const clients = new GatewayClientRegistry();
      for (const [index, profile] of [source, target, third].entries()) {
        clients.add({
          ...makeGatewayClient({
            connId: `event-${index}`,
            clientId: GATEWAY_CLIENT_IDS.CONTROL_UI,
            scopes: ["operator.admin"],
          }),
          usesSharedGatewayAuth: false,
          presenceKey: `event-${index}`,
          authenticatedUserProfile: dispatchProfile(profile.id, { updatedAt: profile.updatedAt }),
          socket: {
            readyState: 1,
            bufferedAmount: 0,
            close: vi.fn(),
            send: (
              wire: string | Buffer,
              options?: { binary: false } | (() => void),
              done?: () => void,
            ) => {
              frames.push({ connId: `event-${index}`, ...JSON.parse(String(wire)) });
              (typeof options === "function" ? options : done)?.();
            },
          } as unknown as GatewayWsClient["socket"],
        });
      }
      const peers = [...clients];
      const profiles = await userProfileCatalog.prepareUserProfileCatalog();
      onTestFinished(profiles.release);
      const broadcaster = createGatewayBroadcaster({
        clients,
        preparePresenceProjection: (presence) => () => presence,
      });
      const params = makeContextParams({ clients, ...broadcaster });
      const context = createGatewayRequestContext(params);
      for (const peer of peers) {
        prepareGatewayRecipientProfile(peer);
      }
      const subscriptionParams = {
        ...createSubscriptionTestParams(params.log),
        ...broadcaster,
        refreshConnectedUserProfiles: () => context.refreshConnectedUserProfile?.(),
      };
      for (const peer of peers) {
        subscriptionParams.sessionEventSubscribers.subscribe(peer.connId);
      }
      const subscriptions = startGatewayEventSubscriptions(subscriptionParams);
      try {
        linkEmail("event-source@example.test", target.id);
        for (const [index, profileId] of [target.id, target.id, third.id].entries()) {
          const first = frames.find((frame) => frame.connId === `event-${index}`);
          expect(first).toMatchObject({ recipientProfileId: profileId });
          expect(
            frames
              .filter((frame) => frame.connId === `event-${index}`)
              .every((frame) => frame.recipientProfileId === profileId),
          ).toBe(true);
        }
        expect(frames.some((frame) => frame.event === "sessions.changed")).toBe(true);
        const authenticated = peers.map((peer) => peer.authenticatedUserProfile);
        const resolve = vi
          .spyOn(userProfileCatalog, "readResidentUserProfileIdentity")
          .mockImplementationOnce(() => {
            throw new Error("fixture storage unavailable");
          });
        try {
          context.refreshConnectedUserProfile?.();
          expect(peers[0]!.preparedRecipientProfileId).toBeUndefined();
          expect(peers[1]!.preparedRecipientProfileId).toBe(target.id);
          expect(peers[2]!.preparedRecipientProfileId).toBe(third.id);
          peers.forEach((peer, index) => {
            expect(peer.authenticatedUserProfile).toBe(authenticated[index]);
            expect(peer.invalidated).not.toBe(true);
          });
        } finally {
          resolve.mockRestore();
        }
      } finally {
        subscriptions.lifecycleUnsub();
        heartbeatNotifications.onEvent = () => {};
        subscriptions.transcriptUnsub();
        await subscriptions.agentUnsub();
      }
    });
  });

  it("reuses the canonical connection liveness predicate", () => {
    const isConnectionActive = vi.fn(() => true);
    const params = makeContextParams();
    Object.assign(params.runtime, { isConnectionActive });

    const context = createGatewayRequestContext(params);

    expect(context.isConnectionActive).toBe(isConnectionActive);
  });

  it("reads the config again only when an account was added back", () => {
    const params = makeContextParams();
    const reconcile = vi.fn();
    Object.assign(params.runtime.runtimeState.configReloader, { reconcile });
    const mark = vi.mocked(params.runtime.markChannelRemoval);
    const context = createGatewayRequestContext(params);
    context.markChannelRemoval("discord", "default", "readded");
    mark.mockReturnValue(true);
    context.markChannelRemoval("discord", "default", "removed");
    expect(reconcile).not.toHaveBeenCalled();
    context.markChannelRemoval("discord", "default", "readded");
    expect(reconcile).toHaveBeenCalledOnce();
  });

  it("cleans connection-scoped replace-sets with the other session subscriptions", () => {
    const order: string[] = [];
    const unsubscribeAllSessionEvents = vi.fn(() => order.push("session-events"));
    const unsubscribeMessages = vi.fn(() => order.push("messages"));
    const removeObserver = vi.fn(() => order.push("observer"));
    const unsubscribePullRequests = vi.fn(() => order.push("pull-requests"));
    const unsubscribeViewerPresence = vi.fn(() => order.push("presence"));
    const params = makeContextParams();
    params.runtime.sessionEventSubscribers.unsubscribe = unsubscribeAllSessionEvents;
    params.runtime.sessionMessageSubscribers.unsubscribeAll = unsubscribeMessages;
    params.runtime.sessionObserver.removeConnection = removeObserver;
    params.runtime.runtimeState.controlUiSessionPullRequests = {
      unsubscribe: unsubscribePullRequests,
    } as never;
    params.runtime.runtimeState.sessionViewerPresence = {
      unsubscribe: unsubscribeViewerPresence,
    } as never;
    const context = createGatewayRequestContext(params);

    context.unsubscribeAllSessionEvents("conn-control-ui");

    expect(unsubscribeAllSessionEvents).toHaveBeenCalledWith("conn-control-ui");
    expect(unsubscribeMessages).toHaveBeenCalledWith("conn-control-ui");
    expect(removeObserver).toHaveBeenCalledWith("conn-control-ui");
    expect(unsubscribePullRequests).toHaveBeenCalledWith("conn-control-ui");
    expect(unsubscribeViewerPresence).toHaveBeenCalledWith("conn-control-ui");
    expect(order).toEqual(["session-events", "messages", "observer", "pull-requests", "presence"]);
  });

  it("reads the portal service after its transport becomes available", () => {
    let portalService: GatewayRequestContext["portalService"];
    const params = makeContextParams();
    params.runtime.transportBridge.getPortalService = () => portalService;
    const context = createGatewayRequestContext(params);

    expect(context.portalService).toBeUndefined();
    portalService = {
      isPermanentPort: () => false,
      open: vi.fn(async () => {
        throw new Error("unused");
      }),
      list: vi.fn(() => []),
      listClosedPermanent: vi.fn(() => []),
      listWorkerPortals: vi.fn(() => []),
      close: vi.fn(async () => {}),
      closeWorkerPortals: vi.fn(async () => {}),
      closeAll: vi.fn(async () => {}),
    };
    expect(context.portalService).toBe(portalService);
    portalService = undefined;
    expect(context.portalService).toBeUndefined();
  });

  it("reads cron state live from runtime state", () => {
    const params = makeContextParams();
    const context = createGatewayRequestContext(params);
    expect(context.cron).toBe(params.runtime.runtimeState.cronState.cron);
    expect(context.cronStorePath).toBe("/tmp/cron");
    const replacement = makeCronState({ storePath: "/tmp/cron-b" });
    params.runtime.runtimeState.cronState = replacement;
    expect(context.cron).toBe(replacement.cron);
    expect(context.cronStorePath).toBe("/tmp/cron-b");
  });

  it("reads config reload status and readiness through the live kernel bridge", () => {
    let status: "active" | "disabled" | undefined;
    let settled = true;
    const params = makeContextParams();
    params.runtime.kernel.getConfigReloaderHotReloadStatus = () => status;
    params.runtime.runtimeState.configReloader.isConfigReloadSettled = () => settled;
    const context = createGatewayRequestContext(params);

    expect(context.getConfigReloaderHotReloadStatus?.()).toBeUndefined();
    expect(context.getDeferredChannelReloads?.()).toEqual([]);

    status = "active";
    expect(context.getConfigReloaderHotReloadStatus?.()).toBe("active");
    expect(context.isConfigReloadSettled()).toBe(true);
    settled = false;
    expect(context.isConfigReloadSettled()).toBe(false);

    status = "disabled";
    expect(context.getConfigReloaderHotReloadStatus?.()).toBe("disabled");

    const deferred = [{ channel: "discord", publicationPending: true }];
    params.runtime.runtimeState.configReloader = {
      isConfigReloadSettled: () => false,
      getDeferredChannelReloads: () => deferred,
    };
    expect(context.getDeferredChannelReloads?.()).toEqual(deferred);

    params.runtime.lifecycle.closePreludeStarted = true;
    expect(context.getDeferredChannelReloads?.()).toEqual([]);
  });

  it("publishes worker services through the kernel bridge", () => {
    const workerPlacementDiskSpaceReader = { read: vi.fn(), version: vi.fn(() => 1) };
    const repositoryWorkspaceMutationService = { mutate: vi.fn(), fork: vi.fn() };
    const context = createGatewayRequestContext(
      makeContextParams({
        workerPlacementRuntime: {
          diskSpace: workerPlacementDiskSpaceReader,
          runnerAvailability: undefined,
          repositoryWorkspaceMutationService,
        },
      }),
    );

    expect(context.workerPlacementDiskSpaceReader).toBe(workerPlacementDiskSpaceReader);
    expect(context.workerRepositoryWorkspaceMutationService).toBe(
      repositoryWorkspaceMutationService,
    );
  });

  it("does not treat scoped CLI or backend callers as approval delivery routes", () => {
    const clients = new Set([
      makeGatewayClient({
        connId: "cli",
        clientId: GATEWAY_CLIENT_IDS.CLI,
        scopes: ["operator.admin"],
      }),
      makeGatewayClient({
        connId: "backend",
        clientId: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT,
        mode: GATEWAY_CLIENT_MODES.BACKEND,
        scopes: ["operator.approvals"],
      }),
    ]) as never;
    const context = createGatewayRequestContext(makeContextParams({ clients }));

    expect(context.hasExecApprovalClients?.()).toBe(false);
    expect(context.getApprovalClientConnIds?.()).toEqual(new Set());
    expect(context.getApprovalClientConnIds?.({ approvalKind: "plugin" })).toEqual(new Set());
  });

  it("preserves only clients that handle each approval kind", () => {
    const clients = new Set([
      makeGatewayClient({
        connId: "control-ui",
        clientId: GATEWAY_CLIENT_IDS.CONTROL_UI,
        mode: GATEWAY_CLIENT_MODES.WEBCHAT,
        scopes: ["operator.approvals"],
      }),
      makeGatewayClient({
        connId: "ios",
        clientId: GATEWAY_CLIENT_IDS.IOS_APP,
        mode: GATEWAY_CLIENT_MODES.UI,
        scopes: ["operator.admin"],
      }),
      makeGatewayClient({
        connId: "bridge",
        clientId: GATEWAY_CLIENT_IDS.CLI,
        scopes: ["operator.approvals"],
        caps: [GATEWAY_CLIENT_CAPS.APPROVALS],
      }),
      makeGatewayClient({
        connId: "acp",
        clientId: GATEWAY_CLIENT_IDS.CLI,
        scopes: ["operator.approvals"],
        caps: [GATEWAY_CLIENT_CAPS.EXEC_APPROVALS],
      }),
      makeGatewayClient({
        connId: "tui",
        clientId: GATEWAY_CLIENT_IDS.TUI,
        scopes: ["operator.approvals"],
      }),
      makeGatewayClient({
        connId: "plugin-bridge",
        clientId: GATEWAY_CLIENT_IDS.CLI,
        scopes: ["operator.approvals"],
        caps: [GATEWAY_CLIENT_CAPS.PLUGIN_APPROVALS],
      }),
      makeGatewayClient({
        connId: "runtime",
        clientId: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT,
        mode: GATEWAY_CLIENT_MODES.BACKEND,
        scopes: ["operator.approvals"],
        approvalRuntime: true,
      }),
      makeGatewayClient({
        connId: "invalidated-ui",
        clientId: GATEWAY_CLIENT_IDS.CONTROL_UI,
        scopes: ["operator.approvals"],
        invalidated: true,
      }),
      makeGatewayClient({
        connId: "unscoped-ui",
        clientId: GATEWAY_CLIENT_IDS.CONTROL_UI,
      }),
    ]) as never;
    const context = createGatewayRequestContext(makeContextParams({ clients }));

    expect(context.hasExecApprovalClients?.()).toBe(true);
    expect(context.getApprovalClientConnIds?.()).toEqual(
      new Set(["control-ui", "ios", "bridge", "acp", "runtime"]),
    );
    expect(context.getApprovalClientConnIds?.({ approvalKind: "plugin" })).toEqual(
      new Set(["control-ui", "bridge", "tui", "plugin-bridge", "runtime"]),
    );
    expect(context.getApprovalClientConnIds?.({ approvalKind: "system-agent" })).toEqual(
      new Set(["control-ui", "bridge", "runtime"]),
    );
    expect(context.hasExecApprovalClients?.("control-ui")).toBe(true);
    expect(
      context.getApprovalClientConnIds?.({
        excludeConnId: "control-ui",
        filter: (client) => client.connect.client.id === GATEWAY_CLIENT_IDS.IOS_APP,
      }),
    ).toEqual(new Set(["ios"]));
  });

  it("invalidateClientsForDevice sets the flag on matching clients without closing the socket", () => {
    const target = makeDeviceClient("conn-target", "device-1");
    const unrelated = makeDeviceClient("conn-unrelated", "device-2");
    const clients = new Set([target, unrelated]) as never;
    const invalidateDeviceTransports = vi.fn();
    const invalidateConnectionForPairingChange = vi.fn();

    const context = createGatewayRequestContext(
      makeContextParams({
        clients,
        watchNodeHttpRuntime: {
          invalidateSessionsForDevice: invalidateDeviceTransports,
          disconnectSessionsForDevice: vi.fn(),
        },
        nodeRegistry: { invalidateConnectionForPairingChange } as never,
      }),
    );
    const detached = captureGatewayDeviceRevocation(context, { deviceId: "device-1" }, () => true);
    onTestFinished(detached.release);
    expect(detached.isCurrent()).toBe(true);
    context.invalidateClientsForDevice?.("device-1", { reason: "device-token-rotated" });
    expect(detached.isCurrent()).toBe(false);

    expect((target as { invalidated?: boolean }).invalidated).toBe(true);
    expect((target as { invalidatedReason?: string }).invalidatedReason).toBe(
      "device-token-rotated",
    );
    expect(target.socket.close).not.toHaveBeenCalled();
    expect(invalidateConnectionForPairingChange).toHaveBeenCalledWith(
      "conn-target",
      "device-token-rotated",
    );

    expect((unrelated as { invalidated?: boolean }).invalidated).toBeUndefined();
    expect(unrelated.socket.close).not.toHaveBeenCalled();
    expect(invalidateDeviceTransports).toHaveBeenCalledWith("device-1", {
      reason: "device-token-rotated",
    });
  });

  it("disconnectClientsForDevice also marks the invalidated flag before closing", () => {
    const target = makeDeviceClient("conn-target", "device-1");
    const clients = new Set([target]) as never;
    const disconnectDeviceTransports = vi.fn();

    const context = createGatewayRequestContext(
      makeContextParams({
        clients,
        watchNodeHttpRuntime: {
          invalidateSessionsForDevice: vi.fn(),
          disconnectSessionsForDevice: disconnectDeviceTransports,
        },
      }),
    );
    const detached = captureGatewayDeviceRevocation(context, { deviceId: "device-1" }, () => true);
    onTestFinished(detached.release);
    expect(detached.isCurrent()).toBe(true);
    context.disconnectClientsForDevice?.("device-1");
    expect(detached.isCurrent()).toBe(false);

    expect((target as { invalidated?: boolean }).invalidated).toBe(true);
    expect((target as { invalidatedReason?: string }).invalidatedReason).toBe("device-removed");
    expect(target.socket.close).toHaveBeenCalledWith(4001, "device removed");
    expect(disconnectDeviceTransports).toHaveBeenCalledWith("device-1", undefined);
  });

  it.each(["live", "disconnected"])(
    "disconnects only authority for the reassigned durable profile (%s transport)",
    (transport) => {
      const target = {
        ...makeGatewayClient({
          connId: "profile-target",
          clientId: GATEWAY_CLIENT_IDS.CONTROL_UI,
          scopes: ["operator.admin"],
        }),
        authenticatedUserProfile: gatewayProfile("profile-ada", "Ada"),
      };
      const unrelated = {
        ...makeGatewayClient({
          connId: "profile-unrelated",
          clientId: GATEWAY_CLIENT_IDS.CONTROL_UI,
        }),
        authenticatedUserProfile: gatewayProfile("profile-grace", "Grace"),
      };
      const unidentified = makeGatewayClient({
        connId: "shared-secret",
        clientId: GATEWAY_CLIENT_IDS.CLI,
        scopes: ["operator.admin"],
      });
      const clients = new GatewayClientRegistry([target, unrelated, unidentified] as never);
      const releases = Array.from(clients, (peer) => clients.retainRequest(peer));
      onTestFinished(() => {
        releases.forEach((release) => release());
        expect([...clients.authorityClients]).toEqual([...clients]);
      });
      if (transport === "disconnected") {
        clients.clear();
      }
      const context = createGatewayRequestContext(makeContextParams({ clients }));
      target.socket.close.mockImplementation(() => {
        expect((target as { invalidated?: boolean }).invalidated).toBe(true);
      });

      if (transport === "disconnected") {
        expect(context.getClientConnIds?.()).toEqual(new Set());
        expect(context.hasExecApprovalClients?.()).toBe(false);
      }
      context.disconnectClientsForUserProfile?.("profile-ada");

      expect((target as { invalidated?: boolean }).invalidated).toBe(true);
      expect((target as { invalidatedReason?: string }).invalidatedReason).toBe(
        "operator-role-changed",
      );
      expect(target.socket.close).toHaveBeenCalledWith(4001, "operator role changed");
      expect(unrelated.socket.close).not.toHaveBeenCalled();
      expect(unidentified.socket.close).not.toHaveBeenCalled();
    },
  );

  it("invalidateClientsForDevice filters by role when provided", () => {
    const primary = makeDeviceClient("conn-primary", "device-1");
    const secondary = makeDeviceClient("conn-secondary", "device-1", "secondary");
    const clients = new Set([primary, secondary]) as never;

    const context = createGatewayRequestContext(makeContextParams({ clients }));
    context.invalidateClientsForDevice?.("device-1", { role: "primary" });

    expect((primary as { invalidated?: boolean }).invalidated).toBe(true);
    expect((secondary as { invalidated?: boolean }).invalidated).toBeUndefined();
  });
});
