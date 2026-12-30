import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { readChannelAllowFromStore } from "../plugin-sdk/conversation-runtime.js";

vi.mock("./pairing-store.read.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readChannelAllowFromStore: async () => ["PAIRED"],
}));

afterEach(clearRuntimeConfigSnapshot);

describe("directSenderAllowFrom", () => {
  const list = { dmPolicy: "pairing", directSenderAllowFrom: ["M1"] };
  const other = { dmPolicy: "pairing", directSenderAllowFrom: ["M2"] };
  it.each<[Record<string, unknown>, string, string | undefined, string[]]>([
    [list, "qqbot", undefined, ["M1"]],
    [list, "qqbot", "default", ["M1"]],
    [list, "telegram", undefined, []],
    [{ ...list, dmPolicy: "allowlist" }, "qqbot", undefined, []],
    [{ directSenderAllowFrom: ["M1"] }, "qqbot", undefined, []],
    [{ ...list, directSenderAllowFrom: "M1" }, "qqbot", undefined, []],
    [{ ...list, directSenderAllowFrom: ["*", "qqbot:*", "M1"] }, "qqbot", undefined, ["M1"]],
    [{ ...list, directSenderAllowFrom: ["accessGroup:team"] }, "qqbot", undefined, ["M3"]],
    [{ ...list, directSenderAllowFrom: ["accessGroup:gone"] }, "qqbot", undefined, []],
    [{ ...list, accounts: { work: {} } }, "qqbot", "work", []],
    [{ ...list, accounts: { Work: other } }, "qqbot", "Work", ["M2"]],
    [{ ...list, accounts: { Work: other, work: list } }, "qqbot", "Work", ["M2"]],
    [{ ...list, accounts: { Work: other, work: list } }, "qqbot", "work", ["M1"]],
    [{ ...list, accounts: { Default: other } }, "qqbot", "Default", ["M2"]],
    [
      { ...list, directSenderAllowFrom: [["M4"], { id: "M5" }, null, 7] },
      "qqbot",
      undefined,
      ["7"],
    ],
  ])("with %j, %s account %s also reads %j", async (settings, channel, accountId, people) => {
    setRuntimeConfigSnapshot({
      accessGroups: {
        team: { type: "message.senders", members: { qqbot: ["M3", "*"], telegram: ["T1"] } },
      },
      channels: { qqbot: settings, telegram: settings },
    } as OpenClawConfig);
    expect(await readChannelAllowFromStore(channel, undefined, accountId)).toEqual([
      "PAIRED",
      ...people,
    ]);
  });
});
