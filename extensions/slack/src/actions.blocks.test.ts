import type { RichTextList } from "@slack/types";
import type { WebClient } from "@slack/web-api";
import {
  createTestRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/channel-test-helpers";
import type { MarkdownTableMode } from "openclaw/plugin-sdk/config-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleSlackAction, slackActionRuntime } from "./action-runtime.js";
import { createSlackEditTestClient, createSlackSendTestClient } from "./blocks.test-helpers.js";
import { createSlackActions } from "./channel-actions.js";
import { slackSetupPlugin } from "./channel.setup.js";
import { markdownToSlackMessages } from "./format.js";

const {
  editSlackMessage,
  editSlackRenderedMessage,
  applySlackMessageEdit,
  readSlackMessages,
  sendSlackMessage,
} = await import("./actions.js");
type EditOptions = NonNullable<Parameters<typeof editSlackMessage>[3]>;
const textCell = (text: string) => ({ type: "raw_text", text });
const revenueRow = (name: string, value: number, text: string) => [
  textCell(name),
  { type: "raw_number", value, text },
];
const tableBlock = {
  type: "data_table",
  caption: "Pipeline report",
  row_header_column_index: 0,
  rows: [
    ["Account", "ARR"].map(textCell),
    revenueRow("Acme", 125000, "$125k"),
    revenueRow("Globex", 82000, "$82k"),
  ],
};
const tableSummary =
  "Pipeline report (table)\n- Account: Acme; ARR: $125k\n- Account: Globex; ARR: $82k";
const tablePlain = "Pipeline report (table)\nAccount\tARR\nAcme\t$125k\nGlobex\t$82k";
const section = (text: string, type = "mrkdwn") => ({ type: "section", text: { type, text } });
const chart = (title: string, data: Record<string, unknown>) => ({
  type: "data_visualization",
  title,
  chart: data,
});

it("uses the original action text once when a native table is rejected", async () => {
  const client = createSlackSendTestClient();
  client.chat.postMessage.mockRejectedValueOnce({ data: { error: "invalid_blocks" } });
  await sendSlackMessage("channel:C123", "Pipeline summary\n\n" + tableSummary, {
    cfg: { channels: { slack: { botToken: "xoxb-test" } } },
    token: "xoxb-test",
    client,
    blocks: [tableBlock],
    nativeDataFallbackBaseText: "Pipeline summary",
  });
  expect(client.chat.postMessage).toHaveBeenCalledTimes(2);
  const fallback = client.chat.postMessage.mock.calls[1]?.[0];
  expect(fallback).toMatchObject({ mrkdwn: false, text: "Pipeline summary\n\n" + tablePlain });
  expect(fallback?.blocks).toBeUndefined();
  expect(fallback?.text?.match(/Acme/gu)).toHaveLength(1);
});

describe("Slack edits", () => {
  let client: ReturnType<typeof createSlackEditTestClient>;
  const originalRuntime = { ...slackActionRuntime };
  beforeEach(() => {
    client = createSlackEditTestClient();
    slackActionRuntime.applySlackMessageEdit = (channelId, messageId, content, opts) =>
      applySlackMessageEdit(channelId, messageId, content, { ...opts, token: "xoxb-test", client });
    slackActionRuntime.resolveSlackConversationInfo = async () => ({
      type: "channel",
      name: "general",
    });
    setActivePluginRegistry(
      createTestRegistry([{ pluginId: "slack", source: "test", plugin: slackSetupPlugin }]),
    );
  });
  afterEach(() => {
    Object.assign(slackActionRuntime, originalRuntime);
    resetPluginRuntimeStateForTest();
  });
  function edit(text: string, opts: EditOptions = {}) {
    return editSlackMessage("C123", "171234.567", text, { token: "xoxb-test", client, ...opts });
  }
  const update = (text: string, blocks?: EditOptions["blocks"]) => ({
    channel: "C123",
    ts: "171234.567",
    text,
    ...(blocks ? { blocks } : {}),
  });
  function expectUpdate(text: string) {
    expect(client.chat.update).toHaveBeenCalledExactlyOnceWith(update(text));
  }

  it("keeps the numbers of a nested numbered list when editing", async () => {
    await edit("- Release\n  1. Stage\n  2. Deploy");
    expectUpdate("• Release\n  1. Stage\n  2. Deploy");
  });

  it("clears rejected generated list blocks while keeping the complete edit text", async () => {
    client.chat.update.mockImplementationOnce(({ blocks }) => {
      if (blocks?.length) {
        throw Object.assign(new Error("Slack rejected blocks"), {
          data: { error: "invalid_blocks" },
        });
      }
      return { ok: true };
    });
    await edit("1. **First**\n2. Second");
    const text = "1. *First*\n2. Second";
    expect(client.chat.update).toHaveBeenCalledTimes(2);
    expect(client.chat.update).toHaveBeenNthCalledWith(
      1,
      update(text, [
        {
          type: "rich_text",
          block_id: expect.stringMatching(/^openclaw_text_./),
          elements: [
            {
              type: "rich_text_list",
              style: "ordered",
              indent: 0,
              elements: [
                {
                  type: "rich_text_section",
                  elements: [{ type: "text", text: "First", style: { bold: true } }],
                },
                { type: "rich_text_section", elements: [{ type: "text", text: "Second" }] },
              ],
            },
          ],
        },
      ]),
    );
    expect(client.chat.update).toHaveBeenNthCalledWith(2, update(text, []));
  });

  it.each<{ mode?: MarkdownTableMode; expected: string }>([
    { expected: "```\n| Name | Value |\n| ---- | ----- |\n| Beta | 2     |\n```" },
    { mode: "bullets", expected: "*Beta*\n• Value: 2" },
  ])("uses the default account's $mode Markdown table mode", async ({ mode, expected }) => {
    const slack = {
      defaultAccount: "work",
      markdown: { tables: mode ? ("off" as const) : undefined },
      accounts: { work: { markdown: { tables: mode } } },
    };
    await edit(
      "**bold** and [OpenClaw](https://example.com)\n\n| Name | Value |\n| --- | --- |\n| Beta | 2 |",
      { cfg: { channels: { slack } } },
    );
    expectUpdate("*bold* and <https://example.com|OpenClaw>\n\n" + expected);
  });

  it("reports the edited Markdown although Slack flattens a list message's text", async () => {
    client.chat.update.mockImplementationOnce(({ text, blocks }) => ({
      ok: true,
      message: { text: text?.replaceAll("\n", " "), blocks },
    }));
    const markdown = "1. **Stage**\n2. Deploy";
    await expect(
      applySlackMessageEdit("C123", "171234.567", markdown, { token: "xoxb-test", client }),
    ).resolves.toBe(markdown);
  });

  it("reads a sent list with its line breaks and leaves another app's message alone", async () => {
    const [sent] = markdownToSlackMessages("7. Stage\n   - Check\n8. Deploy", 4000);
    const flattened = "7. Stage   • Check 8. Deploy";
    const read = async (blocks: unknown[] | undefined) => {
      const message = { ts: "171234.567", text: flattened, blocks };
      const history = vi.fn(async () => ({ ok: true, messages: [message] }));
      const result = await readSlackMessages("C123", {
        token: "xoxb-test",
        client: { conversations: { history } } as unknown as WebClient,
      });
      return result.messages[0]?.text;
    };
    await expect(read(sent?.blocks)).resolves.toBe("7. Stage\n  • Check\n8. Deploy");
    await expect(read([{ ...sent?.blocks?.[0], block_id: "slack1" }])).resolves.toBe(flattened);
  });

  it("sends native list blocks for a Markdown message-tool edit", async () => {
    const actions = createSlackActions("slack");
    if (!actions.handleAction) {
      throw new Error("Slack message actions unavailable");
    }
    await actions.handleAction({
      action: "edit",
      channel: "slack",
      cfg: { channels: { slack: { botToken: "xoxb-test" } } },
      conversationReadOrigin: "direct-operator",
      params: { channelId: "C123", messageId: "171234.567", message: "- Parent\n  - Child" },
    });
    const bullet = (indent: number, text: string): RichTextList => ({
      type: "rich_text_list",
      style: "bullet",
      indent,
      elements: [{ type: "rich_text_section", elements: [{ type: "text", text }] }],
    });
    expect(client.chat.update).toHaveBeenCalledExactlyOnceWith(
      update("• Parent\n  • Child", [
        {
          type: "rich_text",
          block_id: expect.stringMatching(/^openclaw_text_./),
          elements: [bullet(0, "Parent"), bullet(1, "Child")],
        },
      ]),
    );
  });

  it("does not reparse action edits marked as rendered mrkdwn", async () => {
    await handleSlackAction(
      {
        action: "editMessage",
        channelId: "C123",
        messageId: "171234.567",
        content: "1. ~old~ new",
      },
      { channels: { slack: { botToken: "xoxb-test" } } },
      {
        conversationReadOrigin: "direct-operator",
        preparedEditText: "1. ~old~ new",
        nativeLists: false,
      },
    );
    expectUpdate("1. ~old~ new");
  });

  it("edits a list as text only when native lists are off", async () => {
    await edit("- **First**\n- Second", { nativeLists: false });
    expectUpdate("• *First*\n• Second");
  });

  it("does not reparse rendered mrkdwn edits as Markdown lists", async () => {
    await editSlackRenderedMessage("C123", "171234.567", "1. *First*", {
      token: "xoxb-test",
      client,
    });
    expectUpdate("1. *First*");
  });

  it.each([
    {
      name: "deduplicates represented authored text",
      text: "x".repeat(3001),
      authored: "x".repeat(3001),
    },
    {
      name: "preserves native presentation bytes",
      text: "*Overview* &amp;\n" + "x".repeat(3001),
      authored: undefined,
    },
  ])("$name across the action edit boundary", async ({ text, authored }) => {
    const actions = createSlackActions("slack");
    if (!actions.handleAction) {
      throw new Error("Slack message actions unavailable");
    }
    await actions.handleAction({
      action: "edit",
      channel: "slack",
      cfg: { channels: { slack: { botToken: "xoxb-test" } } },
      conversationReadOrigin: "direct-operator",
      params: {
        channelId: "C123",
        messageId: "171234.567",
        message: authored,
        presentation: { blocks: [{ type: "text", text }] },
      },
    });
    expectUpdate(text);
  });

  it.each([
    [
      "caps plain-text edits at the UTF-8 byte limit",
      "x".repeat(3999) + "…" + "a".repeat(8000),
      "x".repeat(3997) + "…",
    ],
    ["preserves the empty-edit sentinel", "", " "],
  ])("%s", async (_name, input, expected) => {
    await edit(input);
    expectUpdate(expected);
  });

  it("retries native data blocks once with complete ordered text and surviving blocks", async () => {
    client.chat.update.mockRejectedValueOnce({ data: { error: "invalid_blocks" } });
    const overview = section("Overview");
    const blocks = [
      overview,
      chart("Revenue mix", {
        type: "pie",
        segments: [
          { label: "Product", value: 60 },
          { label: "Services", value: 40 },
        ],
      }),
      tableBlock,
    ];
    const chartText = "Revenue mix (pie chart)\n- Product: 60\n- Services: 40";
    const result = await handleSlackAction(
      {
        action: "editMessage",
        channelId: "C123",
        messageId: "171234.567",
        content: "Overview",
        blocks,
      },
      { channels: { slack: { botToken: "xoxb-test" } } },
      { conversationReadOrigin: "direct-operator" },
    );
    expect(result.details).toEqual({ ok: true });
    expect(result.content).toEqual([{ type: "text", text: '{"ok":true}' }]);
    expect(Reflect.get(result, Symbol.for("openclaw.messageAction.appliedMutation"))).toMatchObject(
      {
        channelId: "C123",
        messageId: "171234.567",
        text: "Overview\n\n" + chartText + "\n\n" + tablePlain,
      },
    );
    expect(client.chat.update.mock.calls).toEqual([
      [update("Overview\n\n" + chartText + "\n\n" + tableSummary, blocks)],
      [
        update("Overview\n\n" + chartText + "\n\n" + tablePlain, [
          overview,
          section(chartText, "plain_text"),
          section(tablePlain, "plain_text"),
        ]),
      ],
    ]);
  });

  it("rejects a native chart whose complete fallback exceeds one edit", async () => {
    const categories = Array.from({ length: 20 }, (_, i) => ("Category-" + i).padEnd(20, "x"));
    const block = chart("Maximum series chart", {
      type: "bar",
      axis_config: { categories },
      series: Array.from({ length: 12 }, (_, i) => ({
        name: ("Series-" + i).padEnd(20, "x"),
        data: categories.map((label) => ({ label, value: Number.MAX_VALUE })),
      })),
    });
    await expect(edit("", { blocks: [block] })).rejects.toThrow(
      "Slack native chart or table fallback exceeds the 4000-byte edit limit",
    );
    expect(client.chat.update).not.toHaveBeenCalled();
  });

  it("rejects more than 50 blocks before the API call", async () => {
    await expect(
      edit("updated", { blocks: Array.from({ length: 51 }, () => ({ type: "divider" })) }),
    ).rejects.toThrow(/cannot exceed 50 items/i);
    expect(client.chat.update).not.toHaveBeenCalled();
  });

  it("checks escaped retry text against the edit byte limit", async () => {
    client.chat.update.mockRejectedValueOnce({ data: { error: "invalid_blocks" } });
    await expect(
      edit("Overview", {
        blocks: [
          section("Overview"),
          section("<".repeat(1000)),
          chart("Chart", { type: "bar", series: [] }),
        ],
      }),
    ).rejects.toThrow(/fallback exceeds the 4000-byte edit limit/u);
    expect(client.chat.update).toHaveBeenCalledTimes(1);
  });
});
