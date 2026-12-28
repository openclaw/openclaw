import { afterEach, expect, vi } from "vitest";
import { createTestOperatorAuthority } from "../agents/admitted-run-context.test-support.js";
import { addSession, markExited } from "../agents/bash-process-registry.js";
import { createProcessSessionFixture } from "../agents/bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "../agents/bash-process-registry.test-support.js";
import { createExecRequestOwner } from "../infra/exec-request-context.js";
import { stateTest } from "../plugin-state/plugin-state-fixtures.test-support.js";
import { stopWorkStartedBy } from "./chat-abort-stop-work.js";
import { createOpenClawIdRemovalEffects } from "./openclaw-id/removal-effects.js";
import type { GatewayRequestContext } from "./server-methods/types.js";

afterEach(() => {
  resetProcessRegistryForTests();
});

const it = stateTest("stop-removed-member");

it("asks a removed person's restored commands to stop even while another command won't", async ({
  state,
}) => {
  state.applyEnv();
  const service = (id: string, extra: object) => {
    const session = createProcessSessionFixture({ id, backgrounded: true });
    const cancel = vi.fn(async () => {});
    // SAFETY: stopping reads only the requester and the durable cancel function.
    Object.assign(session, { durable: { cancel }, ...extra });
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
  for (const { session } of [stuck, removed]) {
    markExited(session, null, "SIGTERM", "killed");
  }
  await stopping;
  expect(other.cancel).not.toHaveBeenCalled();
  // Lowering a role doesn't touch restored commands.
  await stopWorkStartedBy(context, { profileId: "someone-else", stopReason: "access-reduced" });
  expect(other.cancel).not.toHaveBeenCalled();
});
