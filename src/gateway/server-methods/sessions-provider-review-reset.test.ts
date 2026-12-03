import { afterEach, expect, it } from "vitest";
import { captureRuntimeConfigAsyncReader } from "../../config/io.runtime.js";
import { compareSessionProviderReview } from "../../config/sessions/provider-review-store.js";
import type { SessionProviderReview } from "../../config/sessions/provider-review.types.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { performGatewaySessionReset } from "../session-reset-service.js";

afterEach(() => resetPluginRuntimeStateForTest());

// #210847: the reviewed native thread cannot be resumed, so acknowledgment fails.
// The owner must still be able to reset the session to a fresh lifecycle.
it("lets an owner reset a session paused on a provider review", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    setActivePluginRegistry(createEmptyPluginRegistry());
    const cfg = {
      agents: { entries: { main: { workspace: state.workspaceDir } } },
      session: { maintenance: { mode: "warn" as const } },
    };
    await state.writeConfig(cfg);
    await captureRuntimeConfigAsyncReader()();
    const sessionKey = "agent:main:main";
    const target = {
      agentId: "main",
      sessionKey,
      sessionId: "paused-session",
      lifecycleRevision: "before-reset",
    };
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey },
      { sessionId: target.sessionId, updatedAt: 1, lifecycleRevision: target.lifecycleRevision },
    );
    const review: SessionProviderReview = {
      id: "review-1",
      sessionId: target.sessionId,
      runId: "refused-run",
      provider: "openai",
      model: "gpt-test",
      runtimeId: "codex",
      api: "openai-responses",
      nativeThreadId: "reviewed-thread",
      nativeTurnId: "failed-turn",
      review: { explanation: "Needs review.", continuation: { message: "continue" } },
    };
    const paused = await compareSessionProviderReview(target, {
      expectedReview: undefined,
      nextReview: review,
      assertCurrent: () => {},
    });
    expect(paused.providerReview?.id).toBe("review-1");

    const reset = await performGatewaySessionReset({
      key: sessionKey,
      agentId: "main",
      reason: "reset",
      commandSource: "test",
      operatorRoleActor: { kind: "system" },
      workerPlacementContext: {},
    });

    expect(reset.ok ? undefined : reset.error.message).toBeUndefined();
    expect(reset).toMatchObject({ ok: true });
  });
});
