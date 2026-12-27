import { afterEach, expect, vi } from "vitest";
import { createTestOperatorAuthority } from "../agents/admitted-run-context.test-support.js";
import { addSession, listRunningSessions, markExited } from "../agents/bash-process-registry.js";
import { createProcessSessionFixture } from "../agents/bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "../agents/bash-process-registry.test-support.js";
import { createExecTool } from "../agents/bash-tools.exec-run.js";
import { createExecRequestOwner, withExecRequestTurn } from "../infra/exec-request-context.js";
import { stateTest } from "../plugin-state/plugin-state-fixtures.test-support.js";
import { getProcessSupervisor } from "../process/supervisor/index.js";
import { stopWorkStartedBy } from "./chat-abort-stop-work.js";
import type { GatewayRequestContext } from "./server-methods/types.js";

const it = stateTest("stop-removed-device");

afterEach(() => {
  for (const session of listRunningSessions()) {
    getProcessSupervisor().cancel(session.id, "manual-cancel");
  }
  resetProcessRegistryForTests();
});

async function start(name: string, peerKey?: string) {
  const sessionKey = `agent:main:${name}`;
  const identity = { runId: name, sessionKey, sessionId: name, agentId: "main" };
  const result = await withExecRequestTurn(
    {
      identity: {
        ...identity,
        initiatingPersonalOperator: createTestOperatorAuthority({
          profileId: "same-person",
          scopes: ["operator.admin"],
          ...(peerKey ? { openclawIdPrincipal: { kind: "owner", peerKey } } : {}),
        }),
      },
    },
    () =>
      createExecTool({
        host: "gateway",
        mode: "full",
        ask: "off",
        allowBackground: true,
        notifyOnExit: false,
        scopeKey: name,
        ...identity,
      }).execute(name, { command: "exec sleep 60", background: true }),
  );
  expect(result.details).toMatchObject({ status: "running" });
}

/** Restored services have no scope, so they show as empty names. */
const running = () =>
  listRunningSessions()
    .map((session) => session.scopeKey ?? "")
    .toSorted((a, b) => a.localeCompare(b));

it("stops commands that outlived their reply only for the removed devices", async ({ state }) => {
  state.applyEnv();
  await start("removed", "removed-peer");
  await start("approved-by-removed", "approved-peer");
  await start("other-device", "other-peer");
  await start("this-computer");
  const restored = (["removed-peer", "other-peer"] as const).map((peerKey) => {
    const cancel = vi.fn(async () => markExited(session, null, "SIGTERM", "killed"));
    const session = createProcessSessionFixture({ id: `restored-${peerKey}`, backgrounded: true });
    // SAFETY: stopping reads only the saved principal and the durable cancel function.
    Object.assign(session, {
      durable: { cancel },
      operatorSource: {
        kind: "gateway",
        snapshot: { openclawIdPrincipal: { kind: "owner", peerKey } },
      },
    });
    addSession(session);
    return cancel;
  });
  expect(running()).toEqual([
    "",
    "",
    "approved-by-removed",
    "other-device",
    "removed",
    "this-computer",
  ]);
  const listAsync = vi.fn();
  // SAFETY: a stop with no active reply reads only these members of the Gateway context.
  const context = {
    resolveGatewayContext: () => undefined,
    logGateway: { warn: vi.fn(), info: vi.fn() },
    workerSessionPlacementService: { listAsync },
  } as unknown as GatewayRequestContext;
  expect(
    await stopWorkStartedBy(context, {
      openclawIdPeerKeys: new Set(["removed-peer", "approved-peer"]),
      stopReason: "access-removed",
    }),
  ).toEqual({ status: "stopped" });
  expect(running()).toEqual(["", "other-device", "this-computer"]);
  expect(restored.map((cancel) => cancel.mock.calls.length)).toEqual([1, 0]);
  // Cloud workers can't tell a person's devices apart, so they aren't asked.
  expect(listAsync).not.toHaveBeenCalled();
});

it("asks restored services to stop even while another command won't", async ({ state }) => {
  state.applyEnv();
  const service = (id: string, extra: object) => {
    const session = createProcessSessionFixture({ id, backgrounded: true });
    const cancel = vi.fn(async () => {});
    // SAFETY: stopping reads only the requester and the durable cancel function.
    Object.assign(session, { durable: { cancel }, ...extra });
    addSession(session);
    return { cancel, session };
  };
  const live = service("live-stuck", {
    accessLossOwners: [
      createExecRequestOwner({
        initiatingPersonalOperator: createTestOperatorAuthority({
          profileId: "same-person",
          scopes: [],
          openclawIdPrincipal: { kind: "owner", peerKey: "removed-peer" },
        }),
      }),
    ],
  });
  const restored = service("restored", {
    operatorSource: {
      kind: "gateway",
      snapshot: { openclawIdPrincipal: { kind: "owner", peerKey: "removed-peer" } },
    },
  });
  // SAFETY: a stop with no active reply reads only these members of the Gateway context.
  const context = {
    resolveGatewayContext: () => undefined,
    logGateway: { warn: vi.fn(), info: vi.fn() },
  } as unknown as GatewayRequestContext;
  const stopping = stopWorkStartedBy(context, {
    openclawIdPeerKeys: new Set(["removed-peer"]),
    stopReason: "access-removed",
  });
  await vi.waitFor(() => expect(restored.cancel).toHaveBeenCalledOnce());
  for (const { session } of [live, restored]) {
    markExited(session, null, "SIGTERM", "killed");
  }
  await stopping;
});
