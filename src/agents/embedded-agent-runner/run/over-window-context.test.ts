import type { Context, Message } from "@openclaw/llm-core";
import { describe, expect, it } from "vitest";
import { attachRuntimePromptMediaFacts } from "../../../media/media-facts.js";
import { estimateMessageTokenPressure } from "../../sessions/context-token-pressure.js";
import { makeAgentAssistantMessage } from "../../test-helpers/agent-message-fixtures.js";
import { materializeProviderContext } from "./images.js";
import { fitOverWindowContext } from "./over-window-context.js";

const user = (content: string): Message => ({ role: "user", content, timestamp: 1 });
const round = (id: string): Message[] => [
  makeAgentAssistantMessage({
    content: [
      { type: "thinking", thinking: `plan ${id}`, thinkingSignature: `sealed-${id}` },
      { type: "toolCall", id, name: "read", arguments: {} },
    ],
    stopReason: "toolUse",
    timestamp: 1,
  }) as Message,
  {
    role: "toolResult",
    toolCallId: id,
    toolName: "read",
    content: [{ type: "text", text: `${id} ${"row ".repeat(4_000)}` }],
    isError: false,
    timestamp: 1,
  },
];
const size = (messages: readonly Message[]) =>
  messages.reduce((sum, message) => sum + estimateMessageTokenPressure(message), 0);
const fit = (messages: Message[], inputTokenLimit: number, promptTokens = size(messages)) =>
  fitOverWindowContext({
    context: { systemPrompt: "stable", messages } satisfies Context,
    promptTokens,
    inputTokenLimit,
    fixedTokens: 0,
  });

describe("fitOverWindowContext", () => {
  it("shortens one long tool turn and keeps every request and the open call's reasoning", () => {
    const messages = [
      user("first ask"),
      user("current ask"),
      ...["a", "b", "c", "d"].flatMap(round),
    ];
    const before = structuredClone(messages);

    const fitted = fit(messages, 8_000);

    const text = JSON.stringify(fitted?.messages);
    expect(size(fitted!.messages)).toBeLessThanOrEqual(8_000);
    expect(fitted?.systemPrompt).toBe("stable");
    expect(text).toContain("first ask");
    expect(text).toContain("current ask");
    expect(text).not.toContain("sealed-c");
    expect(text).toContain("sealed-d");
    expect(fitted?.messages.filter(({ role }) => role === "toolResult")).toHaveLength(4);
    expect(messages).toEqual(before);
  });

  it("leaves more room when the provider counted more tokens than the estimate", () => {
    const messages = [user("ask"), ...["a", "b", "c", "d"].flatMap(round)];
    const estimated = size(messages);

    const dense = fit(messages, 10_000, estimated * 3);

    expect(size(dense!.messages) * 3).toBeLessThanOrEqual(10_000);
  });

  it("keeps a long current request whole and drops older turns around it", () => {
    const current = user(`current ${"word ".repeat(4_000)}`);
    const older = Array.from({ length: 12 }, (_, turn) =>
      user(`old ${turn} ${"past ".repeat(4_000)}`),
    );

    const fitted = fit([...older, current, ...round("a")], 14_000);

    expect(fitted?.messages).toContain(current);
    expect(size(fitted!.messages)).toBeLessThanOrEqual(14_000);
    expect(fitted?.messages.filter(({ role }) => role === "toolResult")).toHaveLength(1);
  });

  it("keeps the current turn's tool results and trims older messages around them", () => {
    const older = Array.from({ length: 6 }, (_, index) => [
      user(`old ${index} ${"word ".repeat(8_000)}`),
      ...round(`old-${index}`),
      makeAgentAssistantMessage({
        content: [{ type: "text", text: `done ${index}` }],
        stopReason: "stop",
        timestamp: 1,
      }) as Message,
    ]).flat();
    const active = [...round("a"), ...round("b")];
    const results = active.filter(({ role }) => role === "toolResult");
    const fitted = fit([...older, user("read both"), ...active], 20_000)!.messages;
    expect(fitted).toEqual(expect.arrayContaining(results));
  });

  it("keeps the newest tool results when the whole turn is too large", () => {
    const active = ["a", "b", "c", "d"].flatMap(round);
    const fitted = fit([user("read all"), ...active], 6_000)!.messages;
    expect(fitted).toContain(active.at(-1));
    expect(JSON.stringify(fitted)).toContain("[tool result omitted");
  });

  it("keeps every request still waiting for an answer, even before an operator update", () => {
    const steers = [1, 2].map((id) => user(`steer ${id} ${"word ".repeat(3_000)}`));
    const update: Message = {
      ...user("Tools changed."),
      operatorMessage: { turnScoped: true },
    } as Message;
    const older = Array.from({ length: 12 }, (_, turn) =>
      user(`old ${turn} ${"past ".repeat(4_000)}`),
    );
    const answered = makeAgentAssistantMessage({
      content: [{ type: "text", text: "Answered." }],
      timestamp: 1,
    }) as Message;
    const messages = [...older, answered, ...steers, update];

    const fitted = fit(messages, 16_000);

    expect(fitted?.messages).toEqual(expect.arrayContaining(steers));
    expect(fitted?.messages).toContain(update);

    const tight = fit(messages, 6_000);
    expect(tight?.messages).toContain(steers[1]);
    expect(JSON.stringify(tight?.messages)).toContain("steer 1 word");
    for (let limit = 4_400; limit < 6_000; limit += 100) {
      const text = JSON.stringify(fit(messages, limit)?.messages ?? "steer 1 word");
      expect(text).toContain("steer 1 word");
    }
  });

  it("keeps the active tool call's reasoning when an operator update follows its result", () => {
    const update: Message = {
      ...user("Tools changed."),
      operatorMessage: { turnScoped: true },
    } as Message;

    const text = JSON.stringify(
      fit([user("ask"), ...["a", "b", "c", "d"].flatMap(round), update], 8_000)?.messages,
    );

    expect(text).not.toContain("sealed-c");
    expect(text).toContain("sealed-d");
  });

  it("drops unanswered messages from failed turns before it gives up on the current one", () => {
    const failed = Array.from({ length: 40 }, (_, turn) => [
      user(`failed ${turn} ${"past ".repeat(400)}`),
      makeAgentAssistantMessage({ content: [], stopReason: "error", timestamp: 1 }) as Message,
    ]).flat();
    const current = user("still there?");

    expect(fit([...failed, current], 4_000)?.messages).toContain(current);
  });

  it.each(["saved", "runtime"])(
    "does not load a removed image again or ask for it (%s media record)",
    async (source) => {
      const facts = [
        { kind: "image" as const, path: "/missing/old.png", contentType: "image/png" },
        { kind: "audio" as const, path: "/missing/old.ogg", contentType: "audio/ogg" },
      ];
      const image = { type: "image" as const, data: "aW1n", mimeType: "image/png" };
      const old = {
        role: "user",
        content: [
          { type: "text", text: "use the blue one" },
          ...Array.from({ length: 30 }, () => image),
        ],
        timestamp: 1,
        __openclaw: {
          media: facts,
          mediaImageLayout: { slots: [{ kind: "inline", factIndex: 0 }] },
        },
      } as unknown as Message;
      const answered = makeAgentAssistantMessage({
        content: [{ type: "text", text: "Answered." }],
        timestamp: 1,
      }) as Message;
      const first = source === "runtime" ? attachRuntimePromptMediaFacts(old, facts) : old;
      const fitted = fit([first, answered, user("next")], 6_000);

      const sent = await materializeProviderContext({
        context: fitted!,
        workspaceDir: "/missing",
      });

      expect(JSON.stringify(fitted?.messages[0])).toContain("old.ogg");
      expect(sent.messages[0]?.content).toEqual([
        { type: "text", text: "use the blue one" },
        ...Array.from({ length: 30 }, () => ({ type: "text", text: "[image omitted]" })),
      ]);
    },
  );

  it("drops an old message's images before its words and keeps current images", () => {
    const image = { type: "image" as const, data: "aW1n", mimeType: "image/png" };
    const withImages = (text: string, count: number) =>
      ({
        role: "user",
        content: [{ type: "text", text }, ...Array.from({ length: count }, () => image)],
        timestamp: 1,
        __openclaw: {
          media: [
            { kind: "image", path: "/tmp/old.png", contentType: "image/png" },
            { kind: "audio", path: "/tmp/old.ogg", contentType: "audio/ogg" },
          ],
        },
      }) as Message;
    const current = withImages("current", 1);
    const answered = makeAgentAssistantMessage({
      content: [{ type: "text", text: "Answered." }],
      timestamp: 1,
    }) as Message;

    const fitted = fit([withImages("use the blue one", 30), answered, current], 6_000);

    expect(JSON.stringify(fitted?.messages[0])).toContain("use the blue one");
    expect(JSON.stringify(fitted?.messages[0])).not.toContain('"type":"image"');
    expect(fitted?.messages).toContain(current);
  });

  it("returns nothing when the current request is too large on its own", () => {
    expect(fit([user("old"), user("word ".repeat(40_000))], 1_000)).toBeUndefined();
    expect(fit([user("old"), user("word ".repeat(40_000))], 8_000)).toBeUndefined();
    expect(fit([user("ask")], -1)).toBeUndefined();
  });
});
