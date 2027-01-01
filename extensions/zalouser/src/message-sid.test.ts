import { describe, expect, it } from "vitest";
import {
  formatZalouserMessageSidFull,
  resolveZalouserMessageSid,
  resolveZalouserReactionMessageIds,
} from "./message-sid.js";

describe("zalouser message sid helpers", () => {
  it("resolves reaction ids from explicit params first", () => {
    expect(
      resolveZalouserReactionMessageIds({
        messageId: "m-1",
        cliMsgId: "c-1",
        currentMessageId: "x:y",
      }),
    ).toEqual({
      msgId: "m-1",
      cliMsgId: "c-1",
    });
  });

  it("resolves reaction ids from current message sid full", () => {
    expect(
      resolveZalouserReactionMessageIds({
        currentMessageId: "m-2:c-2",
      }),
    ).toEqual({
      msgId: "m-2",
      cliMsgId: "c-2",
    });
  });

  it.each([
    [{ messageId: "m-1" }, null],
    [{ cliMsgId: "c-1" }, null],
    [{ messageId: "m-2" }, { msgId: "m-2", cliMsgId: "c-2" }],
    [{ cliMsgId: "c-2" }, { msgId: "m-2", cliMsgId: "c-2" }],
  ] as const)(
    "only completes an explicit reaction identity from the same message: %j",
    (explicit, expected) => {
      expect(
        resolveZalouserReactionMessageIds({ ...explicit, currentMessageId: "m-2:c-2" }),
      ).toEqual(expected);
    },
  );

  it("falls back to duplicated current id when no pair is available", () => {
    expect(
      resolveZalouserReactionMessageIds({
        currentMessageId: "solo",
      }),
    ).toEqual({
      msgId: "solo",
      cliMsgId: "solo",
    });
  });

  it.each(["m-2:c-2", "solo", undefined])(
    "resolves an explicit combined identity independently of current context %s",
    (currentMessageId) => {
      expect(resolveZalouserReactionMessageIds({ messageId: "m-2:c-2", currentMessageId })).toEqual(
        { msgId: "m-2", cliMsgId: "c-2" },
      );
      expect(resolveZalouserReactionMessageIds({ messageId: "m-1:c-1", currentMessageId })).toEqual(
        { msgId: "m-1", cliMsgId: "c-1" },
      );
    },
  );

  it("formats message sid fields for context payload", () => {
    expect(formatZalouserMessageSidFull({ msgId: "1", cliMsgId: "2" })).toBe("1:2");
    expect(formatZalouserMessageSidFull({ msgId: "1" })).toBe("1");
    expect(formatZalouserMessageSidFull({ cliMsgId: "2" })).toBe("2");
    expect(formatZalouserMessageSidFull({})).toBeUndefined();
  });

  it("resolves primary message sid with fallback timestamp", () => {
    expect(resolveZalouserMessageSid({ msgId: "1", cliMsgId: "2", fallback: "t" })).toBe("1");
    expect(resolveZalouserMessageSid({ cliMsgId: "2", fallback: "t" })).toBe("2");
    expect(resolveZalouserMessageSid({ fallback: "t" })).toBe("t");
  });
});
