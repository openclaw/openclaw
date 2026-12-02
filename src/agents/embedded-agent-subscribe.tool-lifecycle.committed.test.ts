import { expect, it, onTestFinished, vi } from "vitest";
import { diagnosticLogger } from "../logging/diagnostic-runtime.js";
import { createSubscribedSessionHarness } from "./embedded-agent-subscribe.e2e-harness.js";
import { SessionManagerAppend } from "./sessions/session-manager-append.js";
import { withSessionState } from "./sessions/session-manager-fixtures.test-support.js";
import { SessionManager } from "./sessions/session-manager.js";
import { jsonResult } from "./tools/common.js";

it("still ends the call when the owner's committed activity row cannot be adopted", () =>
  withSessionState("recording-committed", async ({ state, scope }) => {
    const manager = await SessionManager.openAsync(scope, state.workspaceDir);
    // The row commits; only adopting its view fails, so the append owner raises its own
    // committed error (session-manager-append.ts), not a hand-made one.
    vi.spyOn(
      SessionManagerAppend.prototype as unknown as {
        adoptWorkerCommittedEntry: () => Promise<never>;
      },
      "adoptWorkerCommittedEntry",
    ).mockRejectedValue(new Error("view adoption failed"));
    const error = vi.spyOn(diagnosticLogger, "error").mockImplementation(() => {});
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const h = createSubscribedSessionHarness({ runId: "recording-committed" });
    onTestFinished(() => h.subscription.unsubscribe());
    await expect(
      h.subscription.runToolLifecycle({
        toolName: "message",
        toolCallId: "nested-call",
        args: {},
        execute: async (started) => {
          started();
          return jsonResult({ sent: true });
        },
        onTerminal: async () => {
          await manager.appendMessageAsync({ role: "user", content: "row", timestamp: 1 });
        },
      }),
    ).rejects.toThrow("Session entry committed, but its view could not be adopted");
    expect(error).not.toHaveBeenCalled();
  }));
