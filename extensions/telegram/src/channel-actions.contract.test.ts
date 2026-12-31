import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import { describe, expect, it } from "vitest";
import { telegramPlugin } from "../api.js";

const telegramConfig = (
  telegram: NonNullable<NonNullable<OpenClawConfig["channels"]>["telegram"]>,
): OpenClawConfig => ({ channels: { telegram } });
type PreparedSend = Parameters<
  NonNullable<NonNullable<typeof telegramPlugin.actions>["prepareSendPayload"]>
>[0];
function prepareSend(
  params: PreparedSend["ctx"]["params"],
  payload: PreparedSend["payload"],
  to = "123456",
) {
  return telegramPlugin.actions?.prepareSendPayload?.({
    ctx: { channel: "telegram", action: "send", cfg: {}, params },
    to,
    payload,
  });
}
const presentation = { blocks: [{ type: "text" as const, text: "Quoted chart" }] };
const effectId = "5104841245755180586";
const presented = { text: "Chart", presentation };
const nonPrivateTargets = ["-1001", "-1001:topic:42", "@somechannel"];
const { actions: pluginActions, agentPrompt } = telegramPlugin;
function describeActions(cfg: OpenClawConfig, accountId?: string) {
  return pluginActions?.describeMessageTool?.({ cfg, accountId });
}
function expectActions(
  cfg: OpenClawConfig,
  accountId: string | undefined,
  included: string[],
  excluded: string[],
) {
  const actions = describeActions(cfg, accountId)?.actions;
  expect(actions).toEqual(expect.arrayContaining(included));
  for (const action of excluded) {
    expect(actions).not.toContain(action);
  }
}

describe("telegram actions contract", () => {
  it("scopes confirmed forum addresses to the selected endpoint across bots", () => {
    const project = (botToken: string, apiRoot?: string) =>
      telegramPlugin.threading?.resolveConfirmedThread?.({
        cfg: telegramConfig({
          accounts: { default: { botToken: "123456:fixture" }, work: { botToken, apiRoot } },
        }),
        accountId: "work",
        action: "topic-create",
        params: { to: "-1001" },
        result: { ok: true, chatId: "-1001", topicId: 7 },
      });
    const proxy = project("654321:work-fixture", "https://PROXY.example:443/api/");
    expect(proxy).toMatchObject({
      id: "-1001:topic:7",
      threadOwnerId: sha256Hex("https://proxy.example/api/").slice(0, 32),
    });
    expect(project("123456:replacement", "https://proxy.example/api")).toEqual(proxy);
    expect(project("654321:work-fixture", "https://proxy.example/test")).not.toEqual(proxy);
    expect(project("654321:work-fixture")).not.toHaveProperty("threadOwnerId");
  });

  it("scopes confirmed private addresses to the selected bot", () => {
    const project = (botToken: string, apiRoot?: string) =>
      telegramPlugin.threading?.resolveConfirmedThread?.({
        cfg: telegramConfig({
          accounts: { default: { botToken: "123456:fixture" }, work: { botToken, apiRoot } },
        }),
        accountId: "work",
        action: "topic-create",
        params: { to: "405" },
        result: { ok: true, chatId: "405", topicId: 7 },
      });
    expect(project("654321:work-fixture")).toMatchObject({
      id: "405:topic:7",
      threadOwnerId: "654321",
    });
    expect(project("654321:rotated")).toEqual(project("654321:work-fixture"));
    const proxy = project("654321:work-fixture", "https://PROXY.example:443/api/");
    const endpoint = sha256Hex("https://proxy.example/api/").slice(0, 32);
    expect(proxy?.threadOwnerId).toBe(`654321.${endpoint}`);
    expect(project("654321:rotated", "https://proxy.example/api")).toEqual(proxy);
    expect(project("654321:rotated", "https://proxy.example/test")).not.toEqual(proxy);
    expect(() => project("unknown")).toThrow(/bot identity/);
  });

  it.each([
    ["topic-create", { topicId: 7, name: "Builds" }, {}, "-1001:topic:7"],
    ["topic-edit", { messageThreadId: 7 }, {}, "-1001:topic:7"],
    ["thread-reopen", { threadId: 7 }, {}, "-1001:topic:7"],
    ["thread-hide", { threadId: 1 }, {}, "-1001:topic:1"],
    [
      "send",
      { chatId: "405", receipt: { threadId: "7" } },
      { to: "telegram:405:topic:7", threadId: "7" },
      "405:topic:7",
    ],
    [
      "send",
      { receipt: { threadId: "7" } },
      { to: "-1001:direct-topic:7" },
      "-1001:direct-topic:7",
    ],
    ["send", { receipt: { threadId: "9" } }, { to: "-1001:topic:7", threadId: 9 }, "-1001:topic:9"],
    [
      "send",
      { receipt: { threadId: "9" } },
      { to: "-1001:topic:7", threadId: 8, message_thread_id: 9 },
      "-1001:topic:9",
    ],
    [
      "send",
      { receipt: { threadId: "7" } },
      { to: "-1001:direct-topic:7", threadId: 9 },
      "-1001:direct-topic:7",
    ],
  ] as const)("projects the confirmed %s destination", (action, extra, params, id) => {
    const entry = telegramPlugin.threading?.resolveConfirmedThread?.({
      cfg: telegramConfig({ botToken: "123456:topic-test" }),
      accountId: "default",
      action,
      params,
      result: { ok: true, chatId: "-1001", ...extra },
    });
    expect(entry).toMatchObject({
      id,
      threadId: id.split(":").at(-1),
      kind: id.startsWith("-") ? "group" : "user",
    });
  });

  it.each([
    ["send", { to: "telegram:405", threadId: "7" }, { chatId: "405", receipt: { threadId: "7" } }],
    ["send", { to: "405:topic:8", threadId: "7" }, { chatId: "405", receipt: { threadId: "7" } }],
    ["send", { to: "-1001" }, { receipt: { threadId: "7" } }],
    ["send", { to: "-1001:topic:7" }, { receipt: { threadId: "9" } }],
    ["send", { to: "-1001:topic:7", threadId: 9 }, { receipt: { threadId: "7" } }],
    ["send", { to: "-1002:topic:7" }, { receipt: { threadId: "7" } }],
    ["send", { to: "-1001:topic:7" }, {}],
    ["topic-create", {}, { ok: false, topicId: 7 }],
    ["thread-delete", {}, { threadId: 7 }],
    ["topic-edit", {}, { messageThreadId: 0 }],
  ] as const)("ignores unconfirmed or deleted %s destinations", (action, params, extra) => {
    expect(
      telegramPlugin.threading?.resolveConfirmedThread?.({
        cfg: telegramConfig({ botToken: "123456:topic-test" }),
        accountId: "default",
        action,
        params,
        result: { ok: true, chatId: "-1001", ...extra },
      }),
    ).toBeUndefined();
  });

  it.each([
    ["partial_failed", "telegram", "-1001", "7"],
    ["suppressed", "telegram", "-1001", "7"],
    ["sent", "other", "-1001", "7"],
    ["sent", "telegram", "-1002", "7"],
    ["sent", "telegram", "-1001", "8"],
    ["sent", "telegram", "-1001", undefined],
  ])(
    "ignores incomplete core thread receipts (%s, %s, %s, %s)",
    (deliveryStatus, channel, id, threadId) => {
      expect(
        telegramPlugin.threading?.resolveConfirmedThread?.({
          cfg: telegramConfig({ botToken: "123456:topic-test" }),
          accountId: "default",
          action: "send",
          params: { to: "-1001:topic:7" },
          result: {
            deliveryStatus,
            channel,
            result: { target: { kind: "chat", id }, receipt: { threadId } },
          },
        }),
      ).toBeUndefined();
    },
  );

  it("keeps deletion out of model discovery and forwards confirmation to the executing Gateway", () => {
    const cfg = telegramConfig({ botToken: "tok-manager", actions: { deleteForumTopic: true } });
    expect(pluginActions?.describeOperatorThreadActions?.({ cfg, accountId: "default" })).toEqual([
      "thread-delete",
    ]);
    expect(describeActions(cfg)?.actions).not.toContain("thread-delete");
    const args = { target: "-1001:topic:77", account: "default" };
    const resolve = (extra: Record<string, unknown>) =>
      pluginActions?.resolveCliActionRequest?.({
        action: "thread-delete",
        args: { ...args, ...extra },
      });
    expect(() => resolve({ account: undefined })).toThrow(/account/);
    expect(resolve({})).toEqual({ action: "thread-delete", args });
    const copied = { confirmDelete: "other:-1001:topic:77" };
    expect(resolve(copied)).toEqual({ action: "thread-delete", args: { ...args, ...copied } });
    expect(resolve({ dryRun: true })).toMatchObject({ action: "thread-delete" });
    expect(resolve({ confirmDelete: "default:-1001:topic:77" })).toMatchObject({
      action: "thread-delete",
    });
  });

  it("leaves private confirmation to the Gateway that knows the executing bot", () => {
    const args = { target: "456:topic:77", account: "Work" };
    const confirmDelete = "work:bot:123456:456:topic:77";
    for (const request of [args, { ...args, confirmDelete }]) {
      expect(
        pluginActions?.resolveCliActionRequest?.({ action: "thread-delete", args: request }),
      ).toEqual({
        action: "thread-delete",
        args: { ...request, account: "work" },
      });
    }
  });

  it("normalizes the CLI account without rewriting a copied confirmation", () => {
    const resolve = (account: string, confirmDelete?: string) =>
      pluginActions?.resolveCliActionRequest?.({
        action: "thread-delete",
        args: { target: "-1001:topic:77", account, confirmDelete },
      });
    for (const confirmDelete of [
      undefined,
      "Work:-1001:topic:77",
      "other:-1001:topic:77",
      "work:-1001:topic:77:api:custom",
    ]) {
      expect(resolve("Work", confirmDelete)?.args).toEqual({
        target: "-1001:topic:77",
        account: "work",
        confirmDelete,
      });
    }
    expect(() => resolve("work:other", "default:-1001:topic:77")).toThrow(/--account/);
    expect(() => resolve("work:other", "work-other:-1001:topic:77")).toThrow(/--account/);
    expect(resolve("Work", "work:-1001:topic:77")?.args.account).toBe("work");
  });

  it.each(["thread-close", "thread-reopen", "thread-hide", "thread-unhide"] as const)(
    "registers native chat aliases for %s",
    (action) => {
      const target = pluginActions?.messageActionTargetAliases?.[action];
      expect(target?.aliases).toEqual(["chatId", "chat_id"]);
      for (const key of ["chatId", "chat_id"]) {
        expect(target?.resolveDeliveryTarget?.({ args: { [key]: -1001, threadId: 1 } })).toBe(
          "-1001",
        );
      }
    },
  );

  it("enables topic controls only for accounts that opt in, independently of sending", () => {
    const controls = ["thread-close", "thread-reopen", "thread-hide", "thread-unhide"];
    const cfg = telegramConfig({
      accounts: {
        ordinary: { botToken: "tok-ordinary" },
        manager: {
          botToken: "tok-manager",
          actions: { manageForumTopics: true, sendMessage: false },
        },
        disabled: {
          botToken: "tok-disabled",
          enabled: false,
          actions: { manageForumTopics: true },
        },
      },
    });
    expectActions(cfg, "ordinary", ["send"], controls);
    expectActions(cfg, "manager", controls, ["send"]);
    expect(describeActions(cfg, "disabled")?.actions ?? []).not.toContain("thread-close");
    const optedOut = telegramConfig({
      actions: { manageForumTopics: true },
      accounts: {
        ordinary: { botToken: "tok-ordinary", actions: { manageForumTopics: false } },
      },
    });
    expectActions(optedOut, "ordinary", ["send"], controls);
  });

  it("requires send and poll permission on the same discoverable account", () => {
    const cfg = telegramConfig({
      defaultAccount: "senderOnly",
      actions: { sendMessage: false, poll: false },
      accounts: {
        senderOnly: { botToken: "tok-send", actions: { sendMessage: true, poll: false } },
        pollOnly: { botToken: "tok-poll", actions: { sendMessage: false, poll: true } },
      },
    });
    for (const [accountId, sends] of [
      [undefined, true],
      ["senderOnly", true],
      ["pollOnly", false],
    ] as const) {
      const actions = describeActions(cfg, accountId)?.actions;
      expect(actions?.includes("send")).toBe(sends);
      expect(actions).not.toContain("poll");
    }
  });

  it.each([
    [true, true],
    [false, true],
    [true, false],
    [false, false],
  ])("scopes topic icon inputs to create=%s and edit=%s", (createForumTopic, editForumTopic) => {
    const cfg = telegramConfig({
      botToken: "tok-default",
      actions: { createForumTopic, editForumTopic },
    });
    const schema = describeActions(cfg, "default")?.schema;
    const entries = Array.isArray(schema) ? schema : schema ? [schema] : [];
    const colors = entries.find((entry) => Object.hasOwn(entry.properties, "iconColor"));
    const emoji = entries.find((entry) => Object.hasOwn(entry.properties, "iconCustomEmojiId"));
    expect(colors?.actions).toEqual(createForumTopic ? ["topic-create"] : undefined);
    expect(Boolean(emoji)).toBe(createForumTopic || editForumTopic);
    const icons = entries.find((entry) => Object.hasOwn(entry.properties, "topicIcons"));
    expect(icons?.actions).toEqual(createForumTopic || editForumTopic ? ["emoji-list"] : undefined);
    if (emoji) {
      expect(emoji.actions).toEqual(["topic-create", "topic-edit"]);
    }
  });

  it("requires the same account to allow both emoji discovery and topic management", () => {
    const cfg = telegramConfig({
      accounts: {
        reactionsOnly: {
          botToken: "tok-a",
          actions: { reactions: true, createForumTopic: false, editForumTopic: false },
        },
        topicsOnly: { botToken: "tok-b", actions: { reactions: false, createForumTopic: true } },
      },
    });
    const discovery = describeActions(cfg, undefined);
    expect(discovery?.actions).toEqual(expect.arrayContaining(["emoji-list", "topic-create"]));
    const schema = discovery?.schema;
    const entries = Array.isArray(schema) ? schema : schema ? [schema] : [];
    expect(entries.some((entry) => Object.hasOwn(entry.properties, "topicIcons"))).toBe(false);
  });

  it("keeps root and selected-account action gates distinct", () => {
    const cfg = telegramConfig({
      botToken: "tok-default",
      actions: { reactions: false, poll: true },
      accounts: {
        work: {
          botToken: "tok-work",
          actions: { sendMessage: false, reactions: true, poll: false, sticker: true },
        },
      },
    });
    expectActions(cfg, "default", ["send", "poll"], ["react", "emoji-list", "sticker"]);
    const workActions = ["react", "emoji-list", "sticker", "sticker-search"];
    expectActions(cfg, "work", workActions, ["send", "poll"]);
    const schema = describeActions(cfg, "default")?.schema;
    const contributions = Array.isArray(schema) ? schema : schema ? [schema] : [];
    expect(contributions.some((entry) => Object.hasOwn(entry.properties, "emoji"))).toBe(false);
    const sendFields = contributions.find((entry) => Object.hasOwn(entry.properties, "location"));
    expect(sendFields).toMatchObject({
      visibility: "all-configured",
      properties: { effectId: { type: "string" }, effect: { type: "string" }, quoteText: {} },
    });
    const workSchema = describeActions(cfg, "work")?.schema;
    const workContributions = Array.isArray(workSchema)
      ? workSchema
      : workSchema
        ? [workSchema]
        : [];
    expect(workContributions.some((entry) => Object.hasOwn(entry.properties, "effectId"))).toBe(
      false,
    );
  });

  it("discovers SecretRef actions and account-scoped reaction guidance without hiding healthy siblings", () => {
    const cfg = telegramConfig({
      defaultAccount: "carey-notifications",
      reactionLevel: "minimal",
      accounts: {
        "Carey Notifications": {
          botToken: { source: "exec", provider: "default", id: "telegram-carey" },
          reactionLevel: "extensive",
          actions: { reactions: false, poll: false },
        },
        default: {
          botToken: "tok-healthy",
          actions: { reactions: true, poll: true },
        },
      },
    });
    expectActions(cfg, "carey-notifications", ["send"], ["react", "poll"]);
    expectActions(cfg, undefined, ["send", "react", "poll"], []);
    for (const accountId of ["carey-notifications", undefined]) {
      expect(agentPrompt?.reactionGuidance?.({ cfg, accountId })?.level).toBe("extensive");
    }
  });

  it.each(["disabled", "tokenless", "unknown"] as const)(
    "hides actions and capabilities for a %s scoped account",
    (accountId) => {
      const accounts = {
        healthy: { botToken: "tok-healthy" },
        disabled: { enabled: false, botToken: "tok-disabled" },
        tokenless: {},
      };
      const rootToken = accountId === "tokenless" ? {} : { botToken: "tok-root" };
      const cfg = telegramConfig({ ...rootToken, accounts });
      expect(describeActions(cfg, accountId)).toEqual({
        actions: [],
        capabilities: [],
        schema: null,
      });
    },
  );

  it("owns one formatting contract, chosen by the delivering account's richMessages", () => {
    const cfg = telegramConfig({
      accounts: {
        rich: { botToken: "tok-rich", richMessages: true },
        plain: { botToken: "tok-plain" },
      },
    });
    const rich = agentPrompt?.inboundFormattingHints?.({ cfg, accountId: "rich" });
    const plain = agentPrompt?.inboundFormattingHints?.({ cfg, accountId: "plain" });

    expect(rich?.text_markup).toBe("markdown_telegram_rich");
    expect(rich?.rules.join("\n")).toContain("<details>");
    expect(rich?.rules.join("\n")).toContain("Lists, checklists, and inline formatting: Markdown");
    expect(rich?.rules.join("\n")).not.toContain("<ul>");
    expect(plain?.text_markup).toBe("markdown");
    expect(plain?.rules[0]).toMatch(/^Telegram rich OFF\./);
    for (const accountId of ["rich", "plain"]) {
      const capabilities = agentPrompt?.messageToolCapabilities?.({ cfg, accountId });
      expect(capabilities).not.toContain("markdownDetails");
    }
  });

  it.each(["-1001:topic:23", "123:topic:77", "-1001:direct-topic:9"])(
    "sends thread replies through the existing topic target %s",
    (target) => {
      expect(telegramPlugin.threading?.operations?.reply?.resolveTarget({ target })).toEqual({
        target,
      });
    },
  );

  it("rejects a legacy group parent for topic edits", () => {
    expect(() =>
      pluginActions?.resolveCliActionRequest?.({
        action: "topic-edit",
        args: { target: "group:123", threadName: "New title" },
      }),
    ).toThrow("topic target");
  });

  it.each(["group:123", "-1001", "-1001:topic:0", "-1001:topic:invalid"])(
    "rejects thread reply target %s before a parent send",
    (target) => {
      expect(() => telegramPlugin.threading?.operations?.reply?.resolveTarget({ target })).toThrow(
        "topic target",
      );
    },
  );

  it("declares the same thread operations that the CLI routes", () => {
    expect(telegramPlugin.threading?.operations).toEqual({
      create: "topic-create",
      list: "thread-list",
      edit: "topic-edit",
      reply: { action: "send", resolveTarget: expect.any(Function) },
    });
  });

  it("embeds an explicit topic once and rejects conflicting or incomplete addresses", () => {
    const reply = telegramPlugin.threading?.operations?.reply;
    expect(reply?.resolveTarget({ target: "-1001", threadId: "23" })).toEqual({
      target: "-1001:topic:23",
    });
    expect(reply?.resolveTarget({ target: "456", threadId: "9" })).toEqual({
      target: "456:topic:9",
    });
    expect(reply?.resolveTarget({ target: "-1001:direct-topic:9", threadId: "9" })).toEqual({
      target: "-1001:direct-topic:9",
    });
    for (const threadId of ["0", "-1", "3a", "42"]) {
      expect(() => reply?.resolveTarget({ target: "-1001:topic:23", threadId })).toThrow(
        /matching/,
      );
    }
    expect(() => reply?.resolveTarget({ target: "-1001:topic:0", threadId: "23" })).toThrow(
      /parent/,
    );
  });

  it("explains the Telegram parent target for guild-only CLI lists", () => {
    expect(() =>
      pluginActions?.resolveCliActionRequest?.({ action: "thread-list", args: { guildId: "123" } }),
    ).toThrow(/--target/);
  });

  it("routes listing by chat without exposing a delivery action", () => {
    const list = (target: string) =>
      pluginActions?.resolveCliActionRequest?.({
        action: "thread-list",
        args: { target },
      });
    expect(list("telegram:-1001")).toMatchObject({
      action: "thread-list",
      args: { target: "-1001" },
    });
    expect(() => list("-1001:topic:23")).toThrow(/parent/);
    expect(() => list("123:topic:2")).toThrow(/parent/);
    expect(telegramPlugin.threading?.discovery).toEqual({ source: "known", scope: "parent" });
    const action = telegramPlugin.threading?.operations?.list;
    expect(action).toBe("thread-list");
    const cfg = telegramConfig({
      accounts: {
        reader: { botToken: "tok-reader", actions: { sendMessage: false } },
        disabled: { botToken: "tok-disabled", enabled: false },
      },
    });
    expect(describeActions(cfg, "reader")?.actions).toContain(action);
    expect(describeActions(cfg, "disabled")?.actions ?? []).not.toContain(action);
    expect(describeActions(telegramConfig({ botToken: "tok" }))?.actions).toContain("thread-list");
    expect(pluginActions?.isToolDeliveryAction?.({ args: { action: "thread-list" } })).toBe(false);
  });

  it("requires a forum or bot DM address before a CLI edit", () => {
    const edit = (target: string) =>
      pluginActions?.resolveCliActionRequest?.({
        action: "topic-edit",
        args: { target, iconCustomEmojiId: "" },
      });
    for (const target of ["-1001", "-1001:topic:0", "-1001:direct-topic:77"]) {
      expect(() => edit(target)).toThrow("topic target");
    }
    expect(edit("-1001:topic:77")).toEqual({
      action: "topic-edit",
      args: { target: "-1001:topic:77", threadId: 77, iconCustomEmojiId: "" },
    });
  });

  it("exposes Telegram thread create CLI remapping through the exported plugin", () => {
    const args = { channel: "telegram", target: "-1003894873578", message: "hello" };
    const request = pluginActions?.resolveCliActionRequest?.({
      action: "thread-create",
      args: { ...args, threadName: "Build Updates" },
    });

    expect(request).toEqual({
      action: "topic-create",
      args: { ...args, name: "Build Updates" },
    });
  });

  it.each([
    { key: "quoteText", quote: "  original message\n  ", telegram: { parseMode: "MarkdownV2" } },
    { key: "quote_text", quote: " \nsnake case quote  ", telegram: {} },
  ])("preserves $key on durable presentation delivery", async ({ key, quote, telegram }) => {
    const payload = {
      ...presented,
      ...(key === "quoteText" ? { channelData: { telegram } } : {}),
    };
    expect(await prepareSend({ [key]: quote, effectId }, payload)).toEqual({
      ...payload,
      channelData: { telegram: { ...telegram, quoteText: quote, messageEffectId: effectId } },
    });
  });

  it.each(nonPrivateTargets)("omits prepared effects without blocking %s", async (to) => {
    const sending = prepareSend({ effectId }, presented, to);
    await expect(sending).resolves.toEqual(presented);
  });

  it("omits non-numeric effect names without blocking delivery", async () => {
    await expect(prepareSend({ effect: "confetti" }, presented)).resolves.toEqual(presented);
  });

  it("leaves legacy delivery to the legacy owner", async () => {
    const legacy = prepareSend({ quoteText: "original", effectId }, { text: "legacy send" });
    await expect(legacy).resolves.toBeNull();
  });

  it("rejects retired native buttons before prepared presentation delivery", async () => {
    const native = { buttons: '[[{"text":"Yes","callback_data":"yes"}]]' };
    const error = /native "buttons" is unsupported.*Use presentation/;
    await expect(prepareSend(native, presented)).rejects.toThrow(error);
  });
});
