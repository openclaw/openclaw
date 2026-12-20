import { describe, expect, it } from "vitest";
import { renderGroupHistoryBody, restoreGroupHistory } from "./inbound-context.js";

describe("restoreGroupHistory", () => {
  it("restores the forwarded marker of a checkpointed batch of forwarded texts", () => {
    const [row] = restoreGroupHistory({
      entries: [
        {
          senderIds: ["15550002222@s.whatsapp.net"],
          sender: "Alice (+15550002222)",
          timestamp: 2,
          parts: [
            { id: "fwd-1", timestamp: 1, body: "first", forwarded: true },
            { id: "fwd-2", timestamp: 2, body: "second", forwarded: true },
          ],
        },
      ],
    });

    expect(row?.forwarded).toBe(true);
    expect(renderGroupHistoryBody(row!)).toBe(
      "[Forwarded message, original sender unknown]\nfirst\nsecond",
    );
  });

  it("leaves an ordinary checkpointed batch unmarked", () => {
    const [row] = restoreGroupHistory({
      entries: [
        {
          senderIds: ["15550002222@s.whatsapp.net"],
          sender: "Alice (+15550002222)",
          parts: [{ id: "direct-1", body: "first" }],
        },
      ],
    });

    expect(row?.forwarded).toBeUndefined();
    expect(renderGroupHistoryBody(row!)).toBe("first");
  });
});
