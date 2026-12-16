import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import { describe, expect, it } from "vitest";
import { completionMessageId, encodeCompletionMessageId } from "./web-push-completion.js";

describe("completion identity encoding", () => {
  it.each([
    { key: " saved-key ", row: " saved-row ", expected: "key:saved-key" },
    { key: " ", row: " saved-row ", expected: "id:saved-row" },
    { key: undefined, row: "saved-row", expected: "id:saved-row" },
    { key: 42, row: null, expected: undefined },
  ])(
    "uses the same normalized identity for receipts and transcript rows ($expected)",
    ({ key, row, expected }) => {
      expect(encodeCompletionMessageId(key, row)).toBe(expected);
      expect(
        completionMessageId(
          readSessionMessageIdentity({
            role: "assistant",
            __openclaw: { idempotencyKey: key, id: row },
          }),
        ),
      ).toBe(expected);
    },
  );
  it("rejects user and imported transcript identities", () => {
    expect(
      completionMessageId(
        readSessionMessageIdentity({ role: "user", __openclaw: { id: "saved-row" } }),
      ),
    ).toBeUndefined();
    expect(
      completionMessageId(
        readSessionMessageIdentity({
          role: "assistant",
          __openclaw: { id: "saved-row", importedFrom: "external" },
        }),
      ),
    ).toBeUndefined();
  });
});
