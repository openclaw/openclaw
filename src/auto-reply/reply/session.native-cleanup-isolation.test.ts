import { assert, expect, it } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import { registerAgentHarness } from "../../agents/harness/registry.js";
import { loadSessionEntry } from "../../config/sessions/session-accessor.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { withPluginRuntimeRegistryScope } from "../../plugins/runtime/gateway-request-scope.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { finalizeInboundContext } from "./inbound-context.js";
import { initSessionState } from "./session.js";

it("keeps unrelated initialization usable while a reset retains pending cleanup", async ({
  signal,
}) => {
  await withOpenClawTestState({ label: "native-reset-isolation" }, async (state) => {
    const storePath = state.path("sessions.json");
    const cfg = { session: { store: storePath } };
    const firstKey = "agent:main:dashboard:reset";
    const otherKey = "agent:main:dashboard:other";
    const init = (sessionKey: string, body: string, abortSignal?: AbortSignal) =>
      initSessionState({
        cfg,
        commandAuthorized: true,
        ctx: finalizeInboundContext({ Body: body, SessionKey: sessionKey }),
        signal: abortSignal,
      });
    await withinTest(init(firstKey, "seed the prior session", signal), signal);
    const previous = loadSessionEntry({ storePath, sessionKey: firstKey });
    assert(previous);
    const entered = createDeferred();
    const release = createDeferred();
    const registry = createEmptyPluginRegistry();
    await withPluginRuntimeRegistryScope(registry, async () => {
      registerAgentHarness({
        id: "pending-cleanup",
        label: "Pending cleanup",
        supports: () => ({ supported: false }),
        runAttempt: async () => {
          throw new Error("not used");
        },
        reset: async () => {
          entered.resolve();
          await release.promise;
        },
      });
      const stop = new AbortController();
      let resetSettled = false;
      const reset = init(firstKey, "/new", AbortSignal.any([stop.signal, signal])).finally(() => {
        resetSettled = true;
      });
      void reset.catch(() => {});
      let other: ReturnType<typeof init> | undefined;
      try {
        await withinTest(
          awaitGateBeforeSettlement(entered.promise, reset, "reset settled before cleanup"),
          signal,
        );
        other = init(otherKey, "independent session", signal);
        await withinTest(other, signal);
        expect(resetSettled).toBe(false);
        expect(loadSessionEntry({ storePath, sessionKey: firstKey })).toMatchObject({
          sessionId: previous.sessionId,
          lifecycleRevision: previous.lifecycleRevision,
        });
        expect(loadSessionEntry({ storePath, sessionKey: otherKey })?.sessionId).toBeDefined();
        release.resolve();
        const completed = await withinTest(reset, signal);
        expect(completed.isNewSession).toBe(true);
        expect(completed.sessionEntry.lifecycleRevision).not.toBe(previous.lifecycleRevision);
      } finally {
        stop.abort();
        release.resolve();
        await Promise.allSettled([reset, other]);
      }
    });
  });
});
