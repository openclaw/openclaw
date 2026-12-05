import { expect, it, vi } from "vitest";
import { registerAgentSessionLoopTestLifecycle } from "../../agents/sessions/agent-session-loop-correctness.test-support.js";
import { appendTranscriptMessage } from "../../config/sessions/session-accessor.js";
import { runSessionColdStorageMaintenance } from "../../config/sessions/session-cold-storage.js";
import { dispatchInboundMessageMock, installGatewayTestHooks } from "../test-helpers.js";
import { useBrowserFollowupFixture } from "./chat-send-pending-inputs.test-support.js";

installGatewayTestHooks();
registerAgentSessionLoopTestLifecycle();
const createBrowserFollowupFixture = useBrowserFollowupFixture();

it.each(["current-leaf", "obsolete-leaf"])(
  "checks the displayed leaf %s when resuming an archived transcript",
  async (expectedLeafEntryId) => {
    await using fixture = await createBrowserFollowupFixture({
      active: false,
      persistDuringDispatch: true,
    });
    await appendTranscriptMessage(fixture.scope, {
      eventId: "current-leaf",
      message: { role: "assistant", content: "A reply to keep.", timestamp: 2 },
    });
    const cfg = fixture.context.getRuntimeConfig();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31 * 24 * 60 * 60 * 1000);
    try {
      const archived = await runSessionColdStorageMaintenance({
        config: {
          ...cfg,
          session: {
            ...cfg.session,
            store: fixture.scope.storePath,
            maintenance: { coldStorage: { enabled: true, afterDays: 30 } },
          },
        },
      });
      expect(archived.archivedTranscripts).toBe(1);
    } finally {
      clock.mockRestore();
    }

    fixture.params.expectedLeafEntryId = expectedLeafEntryId;
    const response = await fixture.send();
    const reply = response.mock.calls[0];
    const refusal = reply?.[2]?.message;
    if (expectedLeafEntryId === "obsolete-leaf") {
      expect(reply?.[2], refusal).toMatchObject({
        code: "INVALID_REQUEST",
        details: { reason: "active-leaf-changed" },
      });
      expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
      return;
    }
    expect(reply, refusal).toMatchObject({ 0: true, 1: { status: "started" } });
    await fixture.finishDispatch();
    expect(fixture.readTranscript()).toContainEqual(
      expect.objectContaining({ id: "current-leaf" }),
    );
    expect((await fixture.send()).mock.calls[0]?.[0]).toBe(true);
    expect(dispatchInboundMessageMock).toHaveBeenCalledOnce();
  },
);
