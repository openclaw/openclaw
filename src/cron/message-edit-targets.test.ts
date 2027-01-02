import { describe, expect, it, vi } from "vitest";
import { authorizeScheduledMessageEdit } from "./message-edit-targets.js";

const targets = [
  { channel: "telegram", accountId: "default", target: "-1001:topic:1", messageId: "42" },
  { channel: "telegram", accountId: "default", target: "-1002:topic:1", messageId: "73" },
];

describe("scheduled exact message edits", () => {
  it("requires current job and owner authority for each of the two targets", () => {
    const assertCurrent = vi.fn();
    const assertOwnerCurrent = vi.fn();
    for (const target of targets) {
      authorizeScheduledMessageEdit({ ...target, targets, assertCurrent, assertOwnerCurrent });
    }
    expect(assertCurrent).toHaveBeenCalledTimes(2);
    expect(assertOwnerCurrent).toHaveBeenCalledTimes(2);
  });

  it.each([
    { channel: "discord" },
    { accountId: "other" },
    { target: "-1003:topic:1" },
    { target: "-1001:topic:2" },
    { target: "-1001" },
    { messageId: "99" },
    { target: "-1002:topic:1", messageId: "42" },
  ])("rejects mismatched scope %j", (mismatch) => {
    expect(() =>
      authorizeScheduledMessageEdit({
        ...targets[0]!,
        ...mismatch,
        targets,
        assertCurrent: () => {},
        assertOwnerCurrent: () => {},
      }),
    ).toThrow("outside this job's explicit messageEditTargets");
  });

  it.each(["job revoked", "run cancelled", "owner revoked"])(
    "does not replay after %s",
    (reason) => {
      let current = true;
      const assertLive = () => {
        if (!current) {
          throw new Error(reason);
        }
      };
      const request = {
        ...targets[0]!,
        targets,
        assertCurrent: reason === "owner revoked" ? () => {} : assertLive,
        assertOwnerCurrent: reason === "owner revoked" ? assertLive : () => {},
      };
      authorizeScheduledMessageEdit(request);
      current = false;
      expect(() => authorizeScheduledMessageEdit(request)).toThrow(reason);
    },
  );
});
