import type { InlineKeyboardMarkup } from "grammy/types";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { MessagePresentation } from "openclaw/plugin-sdk/interactive-runtime";
import type { ReplyPayload } from "openclaw/plugin-sdk/reply-payload";
import { createOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { telegramPlugin } from "./channel.js";
import { canonicalizeTelegramPresentationPayload } from "./interactive-fallback.js";
import type { TelegramInputRichMessage } from "./rich-message.js";
import { setTelegramPluginStateRuntimeForTests } from "./runtime-state.test-support.js";
import {
  clearTelegramRuntimeForTest,
  resetTelegramAccountThrottlersForTest,
} from "./runtime.test-support.js";
import { useTelegramHttpFixture } from "./send.telegram-http.test-support.js";

const QUESTION_ID = "ask_0123456789abcdef0123456789abcdef";
const text = (value: string) => ({ type: "text" as const, text: value });
const buttons = (...values: string[]) => ({
  type: "buttons" as const,
  buttons: values.map((value) => ({ label: value, value: `::${value}` })),
});
const report: MessagePresentation = {
  blocks: [
    text("**Quote A** ready"),
    buttons("approve a", "skip a"),
    text("Quote B ready"),
    buttons("approve b"),
  ],
};

describe("buttons inside a rich message", () => {
  const fixture = useTelegramHttpFixture();
  let refusalOf: (method: string, fields: Record<string, unknown>) => string | false;
  let cfg: OpenClawConfig;

  beforeEach(async ({ onTestFinished }) => {
    const state = await createOpenClawTestState({ layout: "state-only" });
    onTestFinished(() => state.cleanup());
    resetTelegramAccountThrottlersForTest();
    setTelegramPluginStateRuntimeForTests();
    refusalOf = () => false;
    fixture.handleRequest = (method, fields, response) => {
      const description = refusalOf(method, fields);
      if (description) {
        response.statusCode = 400;
        response.end(JSON.stringify({ ok: false, error_code: 400, description }));
      }
      return description !== false;
    };
    cfg = {
      channels: {
        telegram: { ...fixture.cfg.channels.telegram, richMessages: true, richButtons: true },
      },
    };
  });
  afterEach(clearTelegramRuntimeForTest);

  const send = (payload: ReplyPayload, textChunkLimit?: number) =>
    telegramPlugin.message!.send!.payload!({
      cfg: textChunkLimit
        ? { channels: { telegram: { ...cfg.channels?.telegram, textChunkLimit } } }
        : cfg,
      to: "111",
      text: payload.text ?? "",
      payload,
    });
  const labels = (row: ReadonlyArray<{ text: unknown }>) =>
    row.map((button) => button.text).join("|");
  const messages = () =>
    fixture.requests
      .filter(({ method, fields }) => /^(?:send|edit)/u.test(method) && !refusalOf(method, fields))
      .map(({ fields }) => {
        const { blocks = [] } = (fields.rich_message ?? {}) as Partial<TelegramInputRichMessage>;
        const markup = fields.reply_markup as InlineKeyboardMarkup | undefined;
        return {
          body: blocks.map((block) =>
            block.type === "buttons"
              ? `[${labels(block.buttons)}]`
              : "text" in block
                ? [block.text]
                    .flat()
                    .map((part) =>
                      typeof part === "string" ? part : "text" in part ? part.text : "",
                    )
                    .join("")
                : block.type,
          ),
          text: fields.text,
          keyboard: markup?.inline_keyboard.map(labels) ?? [],
        };
      });

  it("shows each item's buttons under its text and no keyboard", async () => {
    await send({ presentation: report });

    expect(messages()).toEqual([
      {
        body: ["Quote A ready", "[approve a|skip a]", "\nQuote B ready", "[approve b]"],
        keyboard: [],
      },
    ]);
  });

  it("gives transcripts and delivery observers the text they get without rows", () => {
    const render = (richButtons: boolean) =>
      canonicalizeTelegramPresentationPayload(
        { text: "Two quotes", presentation: report },
        { richTables: true, richButtons },
      );

    expect(render(true).text).toBe("Two quotes\n\n**Quote A** ready\n\nQuote B ready");
    expect(render(true)).toMatchObject(render(false));
  });

  it("leaves the buttons of a photo with a caption in its keyboard", () => {
    const render = (richButtons: boolean) =>
      canonicalizeTelegramPresentationPayload(
        { mediaUrl: "https://example.com/quote.png", presentation: report },
        { richTables: true, richButtons },
      );

    expect(render(true)).toEqual(render(false));
  });

  const openLink = {
    label: "Open link",
    action: { type: "url" as const, url: "https://example.com/step" },
  };
  const question = (...answers: string[]): ReplyPayload => ({
    channelData: { askUser: { questionId: QUESTION_ID, optionValues: ["Completed", "Decline"] } },
    presentation: {
      blocks: [
        text("Finish the step in your browser."),
        {
          type: "buttons",
          buttons: [
            openLink,
            ...answers.map((label) => ({
              label,
              action: { type: "question" as const, questionId: QUESTION_ID, optionValue: label },
            })),
          ],
        },
      ],
    },
  });
  it.each<[string, ReplyPayload, string[]]>([
    [
      "buttons alone",
      { text: "Approve?", presentation: { blocks: [buttons("yes", "no")] } },
      ["yes|no"],
    ],
    [
      "buttons above their text",
      { presentation: { blocks: [buttons("yes"), text("Approve?")] } },
      ["yes"],
    ],
    [
      "a browser-step question",
      question("Completed", "Decline"),
      ["Open link", "Completed", "Decline"],
    ],
    ["a question with only its link left", question(), ["Open link"]],
    [
      "a command next to an agent button",
      {
        presentation: {
          blocks: [
            text("Allow this command?"),
            {
              type: "buttons",
              buttons: [
                { label: "Allow", action: { type: "command", command: "/approve x1 allow-once" } },
              ],
            },
            text("Or"),
            buttons("ask later"),
          ],
        },
      },
      ["Allow", "ask later"],
    ],
    [
      "a value the agent does not own",
      {
        presentation: {
          blocks: [
            text("Retry?"),
            { type: "buttons", buttons: [{ label: "Retry", value: "retry" }] },
          ],
        },
      },
      ["Retry"],
    ],
    [
      "Markdown that spans two items",
      {
        presentation: {
          blocks: [
            text("[Quote A][a]"),
            buttons("approve a"),
            text("Quote B\n\n[a]: https://example.com/a"),
            buttons("approve b"),
          ],
        },
      },
      ["approve a", "approve b"],
    ],
  ])("keeps the keyboard for %s", async (_name, payload, keyboard) => {
    await send(payload);

    const [message] = messages();
    expect(message?.body.join("")).not.toContain("[");
    expect(message?.keyboard).toEqual(keyboard);
  });

  it("keeps every item and its buttons on one page", async () => {
    const item = (name: string, length: number) => name.padEnd(length, ".");
    const sizes = {
      type: "select" as const,
      placeholder: "Pick a size",
      options: ["S", "M"].map((size) => ({ label: size, value: `::size ${size}` })),
    };
    await send(
      {
        text: item("Intro", 1100),
        presentation: {
          blocks: [
            text("A"),
            buttons("approve a"),
            text(item("B", 1000)),
            buttons("approve b"),
            text(item("C", 980)),
            sizes,
            text("D"),
            buttons("approve d"),
          ],
        },
      },
      1000,
    );

    expect(messages()).toEqual([
      { body: [item("Intro", 1000)], keyboard: [] },
      { body: [".".repeat(100), "\nA", "[approve a]"], keyboard: [] },
      { body: [item("B", 1000), "[approve b]"], keyboard: [] },
      { body: [item("C", 980), "\nPick a size", "[S|M]", "\nD", "[approve d]"], keyboard: [] },
    ]);
  });

  it("uses the keyboard for all buttons when an item and its buttons do not fit on a page", async () => {
    await send(
      {
        presentation: {
          blocks: [text("A"), buttons("approve a"), text("B".repeat(1001)), buttons("approve b")],
        },
      },
      1000,
    );

    expect(
      messages()
        .flatMap(({ body }) => body)
        .join(""),
    ).not.toContain("[");
    expect(messages().map(({ keyboard }) => keyboard)).toEqual([
      [],
      [],
      ["approve a", "approve b"],
    ]);
  });

  it("moves only the buttons of a page Telegram rejects to a keyboard", async () => {
    refusalOf = (method, fields) =>
      method === "sendRichMessage" &&
      JSON.stringify(fields).includes("Quote B") &&
      "Bad Request: RICH_MESSAGE_EMOJI_INVALID";
    const [quoteA, quoteB] = ["Quote A", "Quote B"].map((name) => name.padEnd(900, "."));
    await send(
      {
        presentation: {
          blocks: [
            text(quoteA!),
            buttons("approve a"),
            text(quoteB!),
            buttons("approve b", "skip b"),
          ],
        },
      },
      1000,
    );

    expect(messages()).toEqual([
      { body: [quoteA, "[approve a]"], keyboard: [] },
      { body: [], text: quoteB, keyboard: ["approve b|skip b"] },
    ]);
  });

  it.each([
    ["fills two text messages", `Quote ${"a".repeat(5000)}`, [[], ["approve a"]]],
    ["ends in blank lines", `\`\`\`\n${"a".repeat(3999)}\n\n\n\`\`\``, [["approve a"]]],
  ])("shows the buttons once when a rejected page %s", async (_name, value, expected) => {
    refusalOf = (method, fields) =>
      method === "sendRichMessage"
        ? "Bad Request: RICH_MESSAGE_EMOJI_INVALID"
        : method === "sendMessage" &&
          !String(fields.text).trim() &&
          "Bad Request: message text is empty";
    await send({ presentation: { blocks: [text(value), buttons("approve a")] } });

    expect(messages().map(({ keyboard }) => keyboard)).toEqual(expected);
  });

  it.each([
    ["replaces the rows with its text", { message: "Withdrawn" }, ["Withdrawn"], ["undo"]],
    ["with only buttons adds a keyboard and keeps the rows", {}, [], ["undo"]],
  ])("a message edit %s", async (_name, change, body, keyboard) => {
    await telegramPlugin.actions!.handleAction!({
      channel: "telegram",
      action: "edit",
      params: {
        to: "111",
        messageId: "1",
        ...change,
        presentation: { blocks: [buttons("undo")] },
      },
      cfg,
      conversationReadOrigin: "direct-operator",
    });

    expect(fixture.requests.map(({ method }) => method)).toEqual([
      body.length > 0 ? "editMessageText" : "editMessageReplyMarkup",
    ]);
    expect(messages()).toEqual([{ body, keyboard }]);
  });
});
