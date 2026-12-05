import { afterEach, expect, it } from "vitest";
import { captureRuntimeConfigAsyncReader } from "../../config/io.runtime.js";
import { resolveDefaultSessionStorePath } from "../../config/sessions/paths.js";
import { compareSessionProviderReview } from "../../config/sessions/provider-review-store.js";
import {
  loadSessionEntry,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { testing } from "../../sessions/session-controller.test-support.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { admitReplyTurn } from "./reply-turn-admission.js";

afterEach(() => {
  testing.resetSessionControllerForTest();
  resetPluginRuntimeStateForTest();
});

// A typed channel /reset or /new reaches reply-turn admission before session
// initialization replaces the lifecycle. Admission must apply the same
// lifecycle-reset exemption, or the paused chat has no channel way out.
async function withPausedSession(
  run: (scope: {
    agentId: string;
    storePath: string;
    sessionKey: string;
    sessionId: string;
  }) => Promise<void>,
) {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    setActivePluginRegistry(createEmptyPluginRegistry());
    await state.writeConfig({ agents: { entries: { main: { workspace: state.workspaceDir } } } });
    await captureRuntimeConfigAsyncReader()();
    const sessionKey = "agent:main:main";
    const sessionId = "paused-session";
    const storePath = resolveDefaultSessionStorePath("main");
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey },
      { sessionId, updatedAt: 1, lifecycleRevision: "before-reset" },
    );
    await compareSessionProviderReview(
      { agentId: "main", sessionKey, sessionId, lifecycleRevision: "before-reset" },
      {
        expectedReview: undefined,
        nextReview: {
          id: "review-1",
          sessionId,
          runId: "refused-run",
          provider: "openai",
          model: "gpt-test",
          runtimeId: "openclaw",
        },
        assertCurrent: () => {},
      },
    );
    expect(loadSessionEntry({ storePath, sessionKey })?.providerReview?.id).toBe("review-1");
    await run({ agentId: "main", storePath, sessionKey, sessionId });
  });
}

it("keeps an ordinary channel turn paused on a provider review", async () => {
  await withPausedSession(async (scope) => {
    await expect(
      admitReplyTurn({ ...scope, kind: "visible", resetTriggered: false }),
    ).rejects.toThrow(/paused as a precaution/);
  });
});

it("admits an authorized typed reset on a session paused by a provider review", async () => {
  await withPausedSession(async (scope) => {
    const admitted = await admitReplyTurn({ ...scope, kind: "visible", resetTriggered: true });
    try {
      expect(admitted.status).toBe("owned");
    } finally {
      if (admitted.status === "owned") {
        admitted.operation.complete();
      }
    }
  });
});
