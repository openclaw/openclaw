import { setImmediate } from "node:timers/promises";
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
import {
  createExecRequestOwner,
  holdExecRequestOwners,
  retainExecRequestProcess,
} from "../infra/exec-request-context.js";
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
  const stopping = effects.stopRemovedMember!("removed-person", new Set(["other-grant"]));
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

it("reports at once that background commands can't be restored, and keeps waiting for the rest", async ({
  state,
}) => {
  state.applyEnv();
  await prepareProfiles();
  // SAFETY: a stop with no active reply reads only these members of the Gateway context.
  const context = {
    resolveGatewayContext: () => undefined,
    logGateway: { warn: vi.fn(), info: vi.fn() },
  } as unknown as GatewayRequestContext;
  const warn = vi.fn();
  const effects = createOpenClawIdRemovalEffects({
    clients: () => [],
    context: () => context,
    log: { warn },
  });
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
  let done = false;
  void effects.stopRemovedMember!("removed-person", new Set(["other-grant"])).then(
    () => (done = true),
  );
  failRestoringServices(new Error("unreadable"));
  await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining("unreadable")));
  expect(done).toBe(false);
  resetProcessRegistryForTests();
  resetRestoredServices();
  warn.mockClear();
  const closing = effects.stopRemovedMember!("removed-person", new Set(["other-grant"]));
  resetRestoredServices();
  await closing;
  expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("The Gateway closed"));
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
  // The same person's other account is still a member.
  const other = createProcessSessionFixture({ id: "other-account", backgrounded: true });
  const cancelOther = vi.fn(async () => {});
  // SAFETY: stopping reads only the requester and these durable functions.
  Object.assign(other, {
    durable: { cancel: cancelOther, observe: async () => {} },
    operatorSource: {
      kind: "gateway",
      snapshot: {
        profileId: after.id,
        openclawIdPrincipal: { authority: { v: 2, grantId: "other-grant" } },
      },
    },
  });
  addSession(other);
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
  await effects.stopRemovedMember!(after.id, new Set(["other-grant"]));
  expect(cancel).toHaveBeenCalledOnce();
  expect(cancelOther).not.toHaveBeenCalled();
});

it("stops nobody else's commands when the profile is merged into another one during the removal", async ({
  state,
}) => {
  state.applyEnv();
  const before = await ensureCanonicalUserProfileForEmail("before@example.test");
  const after = await ensureCanonicalUserProfileForEmail("after@example.test");
  await mergeCanonicalUserProfiles(before.id, after.id);
  const command = (id: string, profileId: string) => {
    const session = createProcessSessionFixture({ id, backgrounded: true });
    const cancel = vi.fn(async () => markExited(session, null, "SIGTERM", "killed"));
    // SAFETY: stopping reads only the requester and these durable functions.
    Object.assign(session, {
      durable: { cancel, observe: async () => {} },
      operatorSource: { kind: "gateway", snapshot: { profileId } },
    });
    addSession(session);
    return cancel;
  };
  const removed = command("removed", before.id);
  const other = command("other", after.id);
  finishRestoringServices();
  // SAFETY: a stop with no active reply reads only these members of the Gateway context.
  const context = {
    resolveGatewayContext: () => undefined,
    logGateway: { warn: vi.fn(), info: vi.fn() },
  } as unknown as GatewayRequestContext;
  const warn = vi.fn();
  const effects = createOpenClawIdRemovalEffects({
    clients: () => [],
    context: () => context,
    log: { warn },
  });
  await effects.stopRemovedMember!(before.id, new Set(["other-grant"]));
  expect(removed).toHaveBeenCalledOnce();
  expect(other).not.toHaveBeenCalled();
  expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("merged into another one"));
});

it("stops a retired claw's running work without a connection, and leaves other work alone", async () => {
  const running = (id: string, generation?: string) => {
    const session = createProcessSessionFixture({ id, backgrounded: true });
    const owner = createExecRequestOwner({
      initiatingPersonalOperator: createTestOperatorAuthority({
        profileId: "person",
        scopes: [],
        ...(generation
          ? {
              openclawIdPrincipal: {
                kind: "owner" as const,
                peerKey: `iroh:${"ab".repeat(32)}`,
                authority: { v: 2 as const, clawId: "claw", generation, grantId: "grant" },
              },
            }
          : {}),
      }),
    });
    Object.assign(session, { accessLossOwners: [owner] });
    addSession(session);
    return { session, signal: owner.signal };
  };
  const retired = running("from-a-removed-device", "g1");
  const current = running("after-the-reset", "g2");
  const local = running("on-this-computer");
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
  finishRestoringServices();
  const stopping = effects.stopPredecessorWork!({ v: 2, clawId: "claw", generation: "g1" });
  await vi.waitFor(() => expect(retired.signal.aborted).toBe(true));
  markExited(retired.session, null, "SIGTERM", "killed");
  expect((await stopping).status).toBe("stopped");
  expect(current.signal.aborted).toBe(false);
  expect(local.signal.aborted).toBe(false);
});

it.each(["known", "legacy", "unavailable"] as const)(
  "stops a retired claw's restored work and leaves unknown commands running (%s)",
  async (source) => {
    const restored = (id: string, authority?: object) => {
      const session = createProcessSessionFixture({ id, backgrounded: true });
      const cancel = vi.fn(async () => markExited(session, null, "SIGTERM", "killed"));
      // SAFETY: stopping reads only the requester and these durable functions.
      Object.assign(session, {
        durable: { cancel, observe: async () => {} },
        operatorSource: {
          kind: "gateway",
          snapshot: {
            profileId: "person",
            ...(authority ? { openclawIdPrincipal: { authority } } : {}),
          },
        },
      });
      addSession(session);
      return cancel;
    };
    const retired = restored("retired", {
      v: 2,
      clawId: "claw",
      generation: "g1",
      grantId: "grant",
    });
    const current = restored("current", {
      v: 2,
      clawId: "claw",
      generation: "g2",
      grantId: "grant",
    });
    const local = restored("local");
    const unknownCancel = vi.fn();
    const observed = Promise.withResolvers<void>();
    if (source !== "known") {
      const unknown = createProcessSessionFixture({
        id: "unattributable",
        backgrounded: true,
        command: "private-command-marker",
      });
      Object.assign(unknown, {
        unitWithoutRequester: "unattributable-unit",
        durable: { cancel: unknownCancel, observe: () => observed.promise },
        ...(source === "unavailable"
          ? { operatorSource: { kind: "unavailable", reason: "no-source" } }
          : {}),
      });
      addSession(unknown);
    }
    // SAFETY: a stop with no active reply reads only these members of the Gateway context.
    const logGateway = { warn: vi.fn(), info: vi.fn() };
    const context = {
      resolveGatewayContext: () => undefined,
      logGateway,
    } as unknown as GatewayRequestContext;
    const effects = createOpenClawIdRemovalEffects({
      clients: () => [],
      context: () => context,
      log: { warn: vi.fn() },
    });
    const stopping = effects.stopPredecessorWork!({ v: 2, clawId: "claw", generation: "g1" });
    finishRestoringServices();
    expect((await stopping).status).toBe("stopped");
    expect(retired).toHaveBeenCalledOnce();
    expect(current).not.toHaveBeenCalled();
    expect(local).not.toHaveBeenCalled();
    expect(unknownCancel).not.toHaveBeenCalled();
    expect(effects.countUnknownCommands!()).toBe(source === "known" ? 0 : 1);
    observed.resolve();
    if (source !== "known") {
      await vi.waitFor(() =>
        expect(logGateway.warn).toHaveBeenCalledWith(
          expect.stringContaining("unattributable-unit"),
        ),
      );
    }
    expect(JSON.stringify(logGateway.warn.mock.calls)).not.toContain("private-command-marker");
    expect(
      (await effects.stopPredecessorWork!({ v: 2, clawId: "claw", generation: "g1" })).status,
    ).toBe("stopped");
    expect(retired).toHaveBeenCalledOnce();
    expect(current).not.toHaveBeenCalled();
    expect(local).not.toHaveBeenCalled();
    expect(unknownCancel).not.toHaveBeenCalled();
    await setImmediate();
    expect(logGateway.warn).toHaveBeenCalledTimes(source === "known" ? 0 : 1);

    const late = restored("late", {
      v: 2,
      clawId: "claw",
      generation: "g1",
      grantId: "grant",
    });
    const lateUnknown = createProcessSessionFixture({ id: "late-unknown", backgrounded: true });
    Object.assign(lateUnknown, {
      unitWithoutRequester: "late-unknown-unit",
      durable: { cancel: unknownCancel, observe: async () => {} },
    });
    addSession(lateUnknown);
    const known = source === "known" ? 0 : 1;
    for (const _ of [1, 2]) {
      await effects.stopPredecessorWork!({ v: 2, clawId: "claw", generation: "g1" });
      await setImmediate();
      expect(late).toHaveBeenCalledOnce();
      expect(unknownCancel).not.toHaveBeenCalled();
      expect(effects.countUnknownCommands!()).toBe(known + 1);
      expect(logGateway.warn).toHaveBeenCalledTimes(known + 1);
      expect(logGateway.warn).toHaveBeenLastCalledWith(
        expect.stringContaining("late-unknown-unit"),
      );
    }
    await effects.stopPredecessorWork!({ v: 2, clawId: "claw", generation: "g3" });
    await setImmediate();
    expect(logGateway.warn).toHaveBeenCalledTimes(known + 2);
  },
);

it("reports a running command that couldn't be stopped, and stops it on the next try", async () => {
  const session = createProcessSessionFixture({ id: "refused", backgrounded: true });
  let refuse = true;
  const cancel = vi.fn(async () => {
    session.cleanupUncertain = refuse;
    if (!refuse) {
      markExited(session, null, "SIGTERM", "killed");
    }
  });
  const owner = createExecRequestOwner({
    initiatingPersonalOperator: createTestOperatorAuthority({
      profileId: "person",
      scopes: [],
      openclawIdPrincipal: {
        kind: "owner",
        peerKey: `iroh:${"ab".repeat(32)}`,
        authority: { v: 2, clawId: "claw", generation: "g1", grantId: "grant" },
      },
    }),
  });
  // SAFETY: stopping reads only the owner and these durable functions.
  Object.assign(session, {
    accessLossOwners: [owner],
    durable: { cancel, observe: async () => {} },
  });
  addSession(session);
  const exit = Promise.withResolvers<void>();
  retainExecRequestProcess([owner], exit.promise);
  const withhold = vi.fn(async () => {
    // Another stop of the same command clears this while it retries.
    session.cleanupUncertain = false;
  });
  const releaseResult = holdExecRequestOwners([owner], withhold);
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
  finishRestoringServices();
  const stop = () => effects.stopPredecessorWork!({ v: 2, clawId: "claw", generation: "g1" });
  expect((await stop()).status).toBe("unconfirmed");
  expect(withhold).toHaveBeenCalledOnce();
  refuse = false;
  exit.resolve();
  expect((await stop()).status).toBe("stopped");
  releaseResult();
});

it("doesn't hold up a reset for commands on workers", async () => {
  const listAsync = vi.fn(async () => {
    throw new Error("Worker process runner is offline; reconnect it and retry.");
  });
  // SAFETY: a stop with no active reply reads only these members of the Gateway context.
  const context = {
    resolveGatewayContext: () => undefined,
    logGateway: { warn: vi.fn(), info: vi.fn() },
    workerSessionPlacementService: { listAsync, prepareRuntimeRefresh: vi.fn() },
    workerEnvironmentService: { observeProcesses: vi.fn() },
  } as unknown as GatewayRequestContext;
  const effects = createOpenClawIdRemovalEffects({
    clients: () => [],
    context: () => context,
    log: { warn: vi.fn() },
  });
  finishRestoringServices();
  expect(await effects.stopPredecessorWork!({ v: 2, clawId: "claw", generation: "g1" })).toEqual({
    status: "stopped",
  });
});

it.each([
  ["settles when commands couldn't be restored", false, "stopped"],
  ["stays unconfirmed when the Gateway closes first", true, "unconfirmed"],
] as const)("%s", async (_name, closing, status) => {
  // SAFETY: a stop with no active reply reads only these members of the Gateway context.
  const context = {
    resolveGatewayContext: () => undefined,
    logGateway: { warn: vi.fn(), info: vi.fn() },
  } as unknown as GatewayRequestContext;
  const warn = vi.fn();
  const effects = createOpenClawIdRemovalEffects({
    clients: () => [],
    context: () => context,
    log: { warn },
  });
  failRestoringServices(new Error("unreadable"), closing);
  expect(
    (await effects.stopPredecessorWork!({ v: 2, clawId: "claw", generation: "g1" })).status,
  ).toBe(status);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("unreadable"));
  if (!closing) {
    expect(effects.countUnknownCommands!()).toBeNull();
  }
});
