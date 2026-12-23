import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ClawdbotConfig } from "../runtime-api.js";

const addReactionMock = vi.hoisted(() => vi.fn());

// mock-isolation: Observe reaction requests without an authenticated Feishu client.
vi.mock("./reactions.js", () => ({ addReactionFeishu: addReactionMock }));

import { resolveFeishuAccount } from "./accounts.js";
import { sendFeishuAckReaction } from "./ack-reaction.js";

type Overrides = Partial<Parameters<typeof sendFeishuAckReaction>[0]>;

function config(
  feishu: Record<string, unknown> = { ackReaction: "OK" },
  base: Partial<ClawdbotConfig> = {},
): ClawdbotConfig {
  return { ...base, channels: { feishu } } as ClawdbotConfig;
}

function ack(cfg: ClawdbotConfig, overrides: Overrides = {}) {
  const log = vi.fn();
  const account = resolveFeishuAccount({ cfg, accountId: overrides.accountId ?? "default" });
  sendFeishuAckReaction({
    cfg,
    accountId: account.accountId,
    accountAckReaction: account.config.ackReaction,
    messageId: "om_trigger",
    isGroup: true,
    wasMentioned: true,
    log,
    ...overrides,
  });
  return log;
}

function sentEmojiTypes() {
  return addReactionMock.mock.calls.map(([params]) => params.emojiType);
}

describe("sendFeishuAckReaction", () => {
  beforeEach(() => {
    addReactionMock.mockReset().mockResolvedValue({ reactionId: "r-ack" });
  });

  it("reacts to the triggering message with the account value before the channel value", () => {
    ack(config({ ackReaction: "OK", accounts: { work: { ackReaction: "THUMBSUP" } } }), {
      accountId: "work",
    });
    ack(config({ accounts: { "Sales.EU": { ackReaction: "DONE" } } }), { accountId: "sales-eu" });
    ack(config({ ackReaction: "OK" }, { messages: { ackReaction: "DONE" } }));

    expect(addReactionMock.mock.calls[0]![0]).toMatchObject({
      messageId: "om_trigger",
      emojiType: "THUMBSUP",
      accountId: "work",
    });
    expect(sentEmojiTypes()).toEqual(["THUMBSUP", "DONE", "OK"]);
  });

  it.each(["eyes", "OK"])("does not inherit global reaction %s on upgrade", (ackReaction) => {
    const trackTask = vi.fn();
    const cfg = config({}, { messages: { ackReaction, ackReactionScope: "all" } });
    ack(cfg, { trackTask });
    ack(cfg, { trackTask, isGroup: false, wasMentioned: false });

    expect(addReactionMock).not.toHaveBeenCalled();
    expect(trackTask).not.toHaveBeenCalled();
  });

  it("keeps unconfigured accounts and Unicode values silent", () => {
    ack(config({}));
    ack(config({}, { agents: { entries: { main: { identity: { emoji: "OK" } } } } }));
    ack(config({ ackReaction: "👍" }));

    expect(addReactionMock).not.toHaveBeenCalled();
  });

  it("honors empty channel and account values", () => {
    ack(config({ ackReaction: "" }, { messages: { ackReaction: "OK" } }));
    ack(config({ ackReaction: "OK", accounts: { quiet: { ackReaction: "" } } }), {
      accountId: "quiet",
    });
    ack(config({ ackReaction: "OK", accounts: { "Quiet.EU": { ackReaction: "" } } }), {
      accountId: "quiet-eu",
    });

    expect(addReactionMock).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, { group: false, mention: true, direct: false }],
    ["group-all", { group: true, mention: true, direct: false }],
    ["direct", { group: false, mention: false, direct: true }],
    ["all", { group: true, mention: true, direct: true }],
    ["off", { group: false, mention: false, direct: false }],
  ] as const)("applies ackReactionScope=%s", (scope, expected) => {
    const cfg = config({ ackReaction: "OK" }, { messages: { ackReactionScope: scope } });
    const sent = (overrides: Overrides) => {
      addReactionMock.mockClear();
      ack(cfg, overrides);
      return addReactionMock.mock.calls.length === 1;
    };

    expect({
      group: sent({ wasMentioned: false }),
      mention: sent({ wasMentioned: true }),
      direct: sent({ isGroup: false, wasMentioned: false }),
    }).toEqual(expected);
  });

  it("skips synthetic turns that have no inbound user message", () => {
    ack(config(), { messageId: undefined });

    expect(addReactionMock).not.toHaveBeenCalled();
  });

  it("logs a failed reaction through the tracked request without throwing", async () => {
    addReactionMock.mockRejectedValueOnce(new Error("reaction type invalid"));
    const tracked: Promise<void>[] = [];

    const log = ack(config(), { trackTask: (task) => tracked.push(task) });

    expect(tracked).toHaveLength(1);
    await expect(tracked[0]).resolves.toBeUndefined();
    expect(log.mock.calls[0]![0]).toBe(
      "feishu[default]: ack reaction failed for message om_trigger: Error: reaction type invalid",
    );
  });

  it("registers a pending reaction with the account lifecycle without waiting for it", async () => {
    let finish!: () => void;
    addReactionMock.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve({ reactionId: "r-ack" });
      }),
    );
    const tracked: Promise<void>[] = [];
    let settled = false;

    ack(config(), { trackTask: (task) => tracked.push(task) });
    void tracked[0]!.then(() => (settled = true));
    await Promise.resolve();

    expect(tracked).toHaveLength(1);
    expect(settled).toBe(false);
    finish();
    await tracked[0];
    expect(settled).toBe(true);
  });

  it("tracks nothing when no acknowledgment is sent", () => {
    const trackTask = vi.fn();

    ack(config({}), { trackTask });
    ack(config(), { trackTask, messageId: undefined });

    expect(trackTask).not.toHaveBeenCalled();
  });
});
