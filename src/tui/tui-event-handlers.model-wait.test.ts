import { afterEach, expect, it, vi } from "vitest";
import { createTuiEventHandlersHarness } from "./tui-event-handlers-test-support.js";

afterEach(() => vi.useRealTimers());
const cancellationNotice = "Cancellation requested; the local model may still be finishing.";

function createHarness(modelWait = false, sideQuestion = false) {
  vi.useFakeTimers();
  const h = createTuiEventHandlersHarness(
    modelWait ? { sessionInfo: { verboseLevel: "off" } } : {},
  );
  if (!modelWait) {
    h.loadHistory.mockResolvedValue({ loaded: false });
    h.status.mockImplementation((value) => {
      h.state.activityStatus = value;
    });
  }
  if (sideQuestion) {
    h.noteLocalBtwRunId("side-run");
  }
  const abort = () => h.handleChatEvent({ state: "aborted", localModelMayStillBeFinishing: true });
  const sendPhase = (phase: string, reason?: "slot" | "response") =>
    h.agent(h.runId, { phase, reason }, { stream: "run_status" });
  const expectStatus = (value: string) => expect(h.status).toHaveBeenLastCalledWith(value);
  return { ...h, abort, sendPhase, expectStatus };
}

it("renders local model waits with verbosity off and clears each wait", () => {
  const h = createHarness(true);
  h.sendPhase("waiting_for_model", "slot");
  h.expectStatus("Waiting for a free model slot");
  h.sendPhase("starting_model");
  h.expectStatus("running");
  h.sendPhase("waiting_for_model", "response");
  h.expectStatus("Waiting for the local model to respond");
  h.handleChatEvent({ state: "delta", message: { role: "assistant", content: "First response" } });
  h.expectStatus("streaming");
  h.sendPhase("waiting_for_model", "slot");
  h.handleChatEvent({ state: "aborted" });
  h.expectStatus("aborted");
});

it.each(["replayed abort", "side question", "session idle"] as const)(
  "preserves the cancellation caveat and its deadline through %s",
  (event) => {
    const h = createHarness(false, event === "side question");
    h.abort();
    expect(h.state.activeChatRunId).toBeNull();
    h.expectStatus(cancellationNotice);
    expect(h.log.addSystem).toHaveBeenCalledExactlyOnceWith("run aborted");
    const elapsed = event === "session idle" ? 0 : 4_000;
    vi.advanceTimersByTime(elapsed);
    if (event === "replayed abort") {
      h.abort();
    } else if (event === "side question") {
      h.handleChatEvent({ runId: "side-run", state: "final" });
    } else {
      h.sendPhase("starting_model");
      h.handleAgentEvent({
        runId: "run-1",
        stream: "lifecycle",
        data: { phase: "end", status: "cancelled", aborted: true },
      });
      h.handleSessionsChangedEvent({
        sessionId: h.state.currentSessionId ?? undefined,
        reason: "agent.input.settled",
        activeRunIds: [],
      });
    }
    h.expectStatus(cancellationNotice);
    expect(h.state.activityStatus).toBe(cancellationNotice);
    vi.advanceTimersByTime(5_000 - elapsed);
    h.expectStatus("aborted");
    expect(h.state.activityStatus).toBe("aborted");
  },
);

it.each(["new run", "pending run", "session change", "dispose"] as const)(
  "clears the cancellation notice on %s without overwriting later activity",
  (change) => {
    const h = createHarness();
    h.abort();
    if (change === "new run") {
      h.handleChatEvent({
        runId: "run-2",
        state: "delta",
        message: { role: "assistant", content: "New answer" },
      });
    } else if (change === "pending run") {
      h.state.pendingSubmit = { phase: "sending", runId: "run-2", draftText: "Next question" };
      h.status("sending");
    } else if (change === "session change") {
      h.state.currentSessionKey = "agent:main:other";
      h.handleChatEvent({ runId: "other", sessionKey: "old-session", state: "aborted" });
    } else {
      h.dispose();
    }
    h.expectStatus(
      change === "new run" ? "streaming" : change === "pending run" ? "sending" : "idle",
    );
    h.status.mockClear();
    vi.advanceTimersByTime(5_000);
    expect(h.status).not.toHaveBeenCalled();
  },
);
