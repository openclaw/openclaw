import { describe, expect, it } from "vitest";
import {
  groupHistoryScope,
  renderGroupHistoryBody,
  restoreGroupHistory,
  type GroupHistoryEntry,
} from "./inbound-context.js";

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

describe("groupHistoryScope readNewerCaption", () => {
  const jid = "15550002222@s.whatsapp.net";

  function newerCaption(parts: GroupHistoryEntry["batchedMessages"], forwarded: boolean) {
    const row: GroupHistoryEntry = {
      sender: "Alice (+15550002222)",
      senderJid: jid,
      id: "B",
      body: "",
      batchedMessages: parts,
      ...(forwarded ? { forwarded: true as const } : {}),
    };
    const history = { sender: row.sender, body: "" };
    const scope = groupHistoryScope(
      new Map(),
      "group",
      undefined,
      [history],
      [{ entry: row, senderIds: [jid] }],
      { id: "B", body: "second", sender: { jid } } as never,
    );
    row.batchedMessages = row.batchedMessages!.filter((part) => part.id !== "B");
    return scope.replyTarget!.readNewerCaption()!;
  }

  it("keeps the forwarded marker on the surviving forwarded texts after the quoted one is withdrawn", () => {
    const edit = newerCaption(
      [
        { id: "A", body: "first", forwarded: true },
        { id: "B", body: "second", forwarded: true },
      ],
      true,
    );

    expect(edit.historyWithoutCaption).toBe("[Forwarded message, original sender unknown]\nfirst");
  });

  it("leaves an ordinary surviving text unmarked", () => {
    const edit = newerCaption(
      [
        { id: "A", body: "first" },
        { id: "B", body: "second", forwarded: true },
      ],
      false,
    );

    expect(edit.historyWithoutCaption).toBe("first");
  });
});
