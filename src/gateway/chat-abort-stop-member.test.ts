import { afterEach, expect, vi } from "vitest";
import { createTestOperatorAuthority } from "../agents/admitted-run-context.test-support.js";
import {
  failRestoringServices,
  finishRestoringServices,
  resetRestoredServices,
} from "../agents/bash-process-control.js";
import { addSession, markExited } from "../agents/bash-process-registry.js";
import { createProcessSessionFixture } from "../agents/bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "../agents/bash-process-registry.test-support.js";
import { createExecRequestOwner } from "../infra/exec-request-context.js";
import { stateTest } from "../plugin-state/plugin-state-fixtures.test-support.js";
import {
  ensureCanonicalUserProfileForEmail,
  mergeCanonicalUserProfiles,
} from "../state/user-profile-writes.js";
import { useUserProfileCatalogForTest } from "../test-utils/user-profile-catalog.js";
import { stopWorkStartedBy } from "./chat-abort-stop-work.js";
import { createOpenClawIdRemovalEffects } from "./openclaw-id/removal-effects.js";
import type { GatewayRequestContext } from "./server-methods/types.js";

const prepareProfiles = useUserProfileCatalogForTest();

afterEach(() => {
  resetProcessRegistryForTests();
  resetRestoredServices();
});

const it = stateTest("stop-removed-member");

it("asks a removed person's restored commands to stop even while another command won't", async ({
  state,
}) => {
  state.applyEnv();
  await prepareProfiles();
  const service = (id: string, extra: object) => {
    const session = createProcessSessionFixture({ id, backgrounded: true });
    const cancel = vi.fn(async () => {});
    // SAFETY: stopping reads only the requester and the durable cancel function.
    Object.assign(session, { durable: { cancel, observe: async () => {} }, ...extra });
    addSession(session);
    return { cancel, session };
  };
  const restored = (id: string, profileId: string) =>
    service(id, { operatorSource: { kind: "gateway", snapshot: { profileId } } });
  const stuck = service("stuck", {
    accessLossOwners: [
      createExecRequestOwner({
        initiatingPersonalOperator: createTestOperatorAuthority({
          profileId: "removed-person",
          scopes: [],
        }),
      }),
    ],
  });
  const removed = restored("removed", "removed-person");
  const other = restored("other", "someone-else");
  const unknown = service("secret-name", {
    command: "secret-command",
    unitWithoutRequester: "openclaw-proc-unknown.service",
  });
  finishRestoringServices();
  // SAFETY: a stop with no active reply reads only these members of the Gateway context.
  const context = {
    resolveGatewayContext: () => undefined,
    logGateway: { warn: vi.fn(), info: vi.fn() },
  } as unknown as GatewayRequestContext;
  const effects = createOpenClawIdRemovalEffects({
    clients: () => [],
    context: () => context,
    log: { warn: vi.fn() },
  });
  const stopping = effects.stopRemovedMember!("removed-person");
  await vi.waitFor(() => expect(removed.cancel).toHaveBeenCalledOnce());
  // Logged while the stops are still waiting, so one that fails can't hide it.
  await vi.waitFor(() => expect(context.logGateway.warn).toHaveBeenCalledOnce());
  for (const { session } of [stuck, removed]) {
    markExited(session, null, "SIGTERM", "killed");
  }
  await stopping;
  expect(other.cancel).not.toHaveBeenCalled();
  // A command that names nobody keeps running, and the log says how to find it, not what it runs.
  expect(unknown.cancel).not.toHaveBeenCalled();
  const warnings = vi.mocked(context.logGateway.warn).mock.calls.map(([text]) => text);
  expect(warnings).toEqual([expect.stringContaining("openclaw-proc-unknown.service")]);
  expect(warnings[0]).toContain("1 background command(s)");
  expect(warnings[0]).not.toContain("secret");
  // Lowering a role doesn't touch restored commands.
  await stopWorkStartedBy(context, { profileId: "someone-else", stopReason: "access-reduced" });
  expect(other.cancel).not.toHaveBeenCalled();
});

it("asks every computer to stop a removed person's commands even while one is slow", async () => {
  finishRestoringServices();
  const placement = (sessionId: string) => ({
    state: "active",
    executionMode: "worker-turn",
    agentId: "main",
    sessionKey: `agent:main:${sessionId}`,
    sessionId,
    environmentId: `computer-${sessionId}`,
    activeOwnerEpoch: 1,
    generation: 1,
  });
  const placements = [placement("slow"), placement("quick")];
  const asked: string[] = [];
  // SAFETY: a stop with no active reply reads only these members of the Gateway context.
  const context = {
    resolveGatewayContext: () => undefined,
    logGateway: { warn: vi.fn(), info: vi.fn() },
    workerSessionPlacementService: {
      listAsync: async () => placements,
      prepareRuntimeRefresh: async (sessionId: string) => ({
        placement: placements.find((each) => each.sessionId === sessionId),
        assertCurrent: () => {},
        release: () => {},
      }),
    },
    workerEnvironmentService: {
      observeProcesses: ({ environmentId }: { environmentId: string }) => {
        asked.push(environmentId);
        return new Promise(() => {});
      },
    },
  } as unknown as GatewayRequestContext;
  void stopWorkStartedBy(context, { profileId: "removed-person", stopReason: "access-removed" });
  await vi.waitFor(() => expect(asked).toEqual(["computer-slow", "computer-quick"]));
});

it("ends a removal's cleanup with an error when background commands can't be restored", async ({
  state,
}) => {
  state.applyEnv();
  await prepareProfiles();
  // SAFETY: a stop with no active reply reads only these members of the Gateway context.
  const context = {
    resolveGatewayContext: () => undefined,
    logGateway: { warn: vi.fn(), info: vi.fn() },
  } as unknown as GatewayRequestContext;
  const effects = createOpenClawIdRemovalEffects({
    clients: () => [],
    context: () => context,
    log: { warn: vi.fn() },
  });
  // Another command that never stops doesn't hide the failure.
  addSession(
    Object.assign(createProcessSessionFixture({ id: "stuck", backgrounded: true }), {
      durable: { cancel: () => new Promise<void>(() => {}), observe: async () => {} },
      accessLossOwners: [
        createExecRequestOwner({
          initiatingPersonalOperator: createTestOperatorAuthority({
            profileId: "removed-person",
            scopes: [],
          }),
        }),
      ],
    }),
  );
  const waiting = effects.stopRemovedMember!("removed-person");
  failRestoringServices(new Error("unreadable"));
  await expect(waiting).rejects.toThrow("unreadable");
  resetRestoredServices();
  const closing = effects.stopRemovedMember!("removed-person");
  resetRestoredServices();
  await expect(closing).rejects.toThrow("The Gateway closed");
});

it("stops a restored command of someone whose profile was merged after they started it", async ({
  state,
}) => {
  state.applyEnv();
  const before = await ensureCanonicalUserProfileForEmail("before@example.test");
  const after = await ensureCanonicalUserProfileForEmail("after@example.test");
  await mergeCanonicalUserProfiles(before.id, after.id);
  const session = createProcessSessionFixture({ id: "merged", backgrounded: true });
  const cancel = vi.fn(async () => markExited(session, null, "SIGTERM", "killed"));
  // SAFETY: stopping reads only the requester and these durable functions.
  Object.assign(session, {
    durable: { cancel, observe: async () => {} },
    operatorSource: { kind: "gateway", snapshot: { profileId: before.id } },
  });
  addSession(session);
  finishRestoringServices();
  // SAFETY: a stop with no active reply reads only these members of the Gateway context.
  const context = {
    resolveGatewayContext: () => undefined,
    logGateway: { warn: vi.fn(), info: vi.fn() },
  } as unknown as GatewayRequestContext;
  const effects = createOpenClawIdRemovalEffects({
    clients: () => [],
    context: () => context,
    log: { warn: vi.fn() },
  });
  await effects.stopRemovedMember!(after.id);
  expect(cancel).toHaveBeenCalledOnce();
});
