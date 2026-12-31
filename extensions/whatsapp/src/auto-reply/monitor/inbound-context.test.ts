import { describe, expect, it } from "vitest";
import {
  editGroupHistory,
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

  async function captionAfterWithdrawal(
    parts: GroupHistoryEntry["batchedMessages"],
    forwarded: boolean,
  ) {
    const row: GroupHistoryEntry = {
      sender: "Alice (+15550002222)",
      senderJid: jid,
      id: "B",
      body: "",
      batchedMessages: parts,
      ...(forwarded ? { forwarded: true as const } : {}),
    };
    const histories = new Map([["group", [row]]]);
    const history = { sender: row.sender, body: "" };
    const scope = groupHistoryScope(
      histories,
      "group",
      undefined,
      [history],
      [{ entry: row, senderIds: [jid] }],
      { id: "B", rawBody: "second", body: "second", sender: { jid } },
    );
    const target = scope.replyTarget!;
    expect(target.readNewerCaption()).toBeUndefined();
    const window = new AbortController();
    scope.retainQueuedRows(() => [history, target.retainedEntry], window.signal);
    await editGroupHistory(histories, "group", { messageId: "B", sender: { jid } }, null);
    window.abort();
    return target.readNewerCaption();
  }

  it("keeps the forwarded marker on the surviving forwarded texts after the quoted one is withdrawn", async () => {
    const edit = await captionAfterWithdrawal(
      [
        { id: "A", body: "first", forwarded: true },
        { id: "B", body: "second", forwarded: true },
      ],
      true,
    );

    expect(edit).toEqual({
      body: "",
      historyWithoutCaption: "[Forwarded message, original sender unknown]\nfirst",
    });
  });

  it("leaves an ordinary surviving text unmarked", async () => {
    const edit = await captionAfterWithdrawal(
      [
        { id: "A", body: "first" },
        { id: "B", body: "second", forwarded: true },
      ],
      false,
    );

    expect(edit).toEqual({ body: "", historyWithoutCaption: "first" });
  });
});

describe("recovering a quoted text WhatsApp did not include", () => {
  const jid = "15550002222@s.whatsapp.net";
  const marked = "[Forwarded message, original sender unknown]\nsecond";

  function quoteScope(row: GroupHistoryEntry) {
    const histories = new Map([["group", [row]]]);
    const history = { sender: row.sender, body: "" };
    const scope = groupHistoryScope(
      histories,
      "group",
      undefined,
      [history],
      [{ entry: row, senderIds: [jid] }],
      {
        id: "B",
        rawBody: "[quoted message unavailable]",
        body: "[quoted message unavailable]",
        sender: { jid },
      },
    );
    return { histories, history, scope, target: scope.replyTarget! };
  }

  const single = (forwarded: boolean): GroupHistoryEntry => ({
    sender: "Alice",
    senderJid: jid,
    id: "B",
    body: "second",
    ...(forwarded ? { forwarded: true as const } : {}),
  });
  const restored = () =>
    restoreGroupHistory({
      entries: [
        {
          senderIds: [jid],
          sender: "Alice",
          parts: [
            { id: "A", body: "first" },
            { id: "B", body: "second", forwarded: true },
          ],
        },
      ],
    })[0]!;

  it.each([
    ["a single forwarded text", () => single(true), marked, ""],
    ["a forwarded part of a restored batch", restored, marked, "first"],
    ["a typed text", () => single(false), "second", ""],
  ])("labels %s by who wrote it", (_name, row, body, historyWithoutCaption) => {
    const { target } = quoteScope(row());

    expect(target.readNewerCaption()).toEqual({ body, historyWithoutCaption });
    expect(target.snapshot()?.body).toBe("second");
  });

  it("drops the label with a withdrawn forwarded text", async () => {
    const { histories, history, scope, target } = quoteScope(single(true));
    const window = new AbortController();
    scope.retainQueuedRows(() => [history, target.retainedEntry], window.signal);
    await editGroupHistory(histories, "group", { messageId: "B", sender: { jid } }, null);
    window.abort();

    expect(target.readNewerCaption()).toEqual({ body: "", historyWithoutCaption: "" });
  });
});

describe("forwarded singleton checkpoint", () => {
  const jid = "15550002222@s.whatsapp.net";
  const sender = "Alice (+15550002222)";

  function singletonScope(forwarded: boolean) {
    const row: GroupHistoryEntry = {
      sender,
      senderJid: jid,
      id: "fwd-1",
      timestamp: 1,
      body: "delivery is friday",
      ...(forwarded ? { forwarded: true as const } : {}),
    };
    const history = { sender, body: "" };
    const scope = groupHistoryScope(
      new Map(),
      "group",
      undefined,
      [history],
      [{ entry: row, senderIds: [jid] }],
    );
    return { scope, history };
  }

  it("exposes the forwarded flag of a singleton forwarded row as a raw part", () => {
    const { scope, history } = singletonScope(true);

    expect(scope.parts(history)).toEqual([
      expect.objectContaining({ id: "fwd-1", body: "delivery is friday", forwarded: true }),
    ]);
  });

  it("keeps a plain singleton row without parts", () => {
    const { scope, history } = singletonScope(false);

    expect(scope.parts(history)).toBeUndefined();
  });

  it("keeps the native album ID when its pending caption is edited", async () => {
    const album = {
      label: "WhatsApp album",
      type: "album",
      source: "whatsapp",
      payload: { id: "set" },
    };
    const row: GroupHistoryEntry = {
      sender,
      senderJid: jid,
      id: "photo",
      body: "old",
      structuredContext: [album],
    };
    await editGroupHistory(
      new Map([["group", [row]]]),
      "group",
      { messageId: "photo", sender: { jid } },
      { body: "new", structuredContext: [] },
    );
    expect(row).toMatchObject({ body: "new", structuredContext: [album] });
  });

  it("keeps the marker after checkpoint, restore and an edit of the queued text", async () => {
    const { scope, history } = singletonScope(true);
    const [row] = restoreGroupHistory({
      entries: [
        {
          senderIds: [jid],
          sender,
          timestamp: 1,
          parts: scope.parts(history)!,
        },
      ],
    });
    const histories = new Map([["group", [row!]]]);

    await editGroupHistory(
      histories,
      "group",
      { messageId: "fwd-1", sender: { jid } },
      { body: "delivery is monday", structuredContext: [] },
    );

    expect(renderGroupHistoryBody(row!)).toBe(
      "[Forwarded message, original sender unknown]\ndelivery is monday",
    );
  });
});
