import { describe, expect, it } from "vitest";
import { resolveMatrixReplyToEventId, resolveMatrixThreadRootId } from "../relations.js";
import { resolveMatrixThreadRouting } from "./threads.js";

describe("resolveMatrixThreadRouting", () => {
  it.each([undefined, true])(
    "does not promote a reply to the root of a malformed thread (fallback=%s)",
    (isFallingBack) => {
      const content = {
        "m.relates_to": {
          rel_type: "m.thread",
          is_falling_back: isFallingBack,
          "m.in_reply_to": { event_id: "$child" },
        },
      };
      expect(resolveMatrixThreadRootId(content)).toBeUndefined();
      expect(resolveMatrixReplyToEventId(content)).toBe(isFallingBack ? undefined : "$child");
    },
  );

  it.each([undefined, true])(
    "keeps thread placement independent from reply fallback %s",
    (isFallingBack) => {
      const content = {
        "m.relates_to": {
          rel_type: "m.thread",
          event_id: "$root",
          is_falling_back: isFallingBack,
          "m.in_reply_to": { event_id: "$selected" },
        },
      };
      expect(resolveMatrixThreadRootId(content)).toBe("$root");
      expect(resolveMatrixReplyToEventId(content)).toBe(
        isFallingBack === true ? undefined : "$selected",
      );
    },
  );

  it.each([
    {
      name: "inbound thread",
      input: {
        isDirectMessage: false,
        threadReplies: "inbound",
        messageId: "$reply1",
        threadRootId: "$root",
      },
      expected: "$root",
    },
    {
      name: "new thread",
      input: { isDirectMessage: false, threadReplies: "always", messageId: "$root" },
      expected: "$root",
    },
    {
      name: "DM override",
      input: {
        isDirectMessage: true,
        threadReplies: "always",
        dmThreadReplies: "off",
        messageId: "$reply1",
        threadRootId: "$root",
      },
      expected: undefined,
    },
  ] as const)("routes replies with $name", ({ input, expected }) => {
    expect(resolveMatrixThreadRouting(input)).toEqual({ threadId: expected });
  });
});
