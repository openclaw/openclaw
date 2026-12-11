import { expect, it, vi } from "vitest";
import { onDiagnosticEvent, waitForDiagnosticEventsDrained } from "./diagnostic-events.js";
import { createFirstVisibleReplyTimer } from "./first-visible-reply.js";

it("records the first publication per inbound, not subsequent frames or silent turns", async () => {
  const samples: [string, number][] = [];
  const stop = onDiagnosticEvent((event) => {
    if (event.type === "message.first_visible_reply") {
      samples.push([event.channel, event.durationMs]);
    }
  });
  const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
  try {
    const first = createFirstVisibleReplyTimer("webchat");
    const second = createFirstVisibleReplyTimer("telegram", 980);
    createFirstVisibleReplyTimer("silent");
    now.mockReturnValue(1_020);
    second();
    now.mockReturnValue(1_030);
    first();
    second();
    first();
    await waitForDiagnosticEventsDrained();
    expect(samples).toEqual([
      ["telegram", 40],
      ["webchat", 30],
    ]);
  } finally {
    now.mockRestore();
    stop();
  }
});
