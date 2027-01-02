import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { buildCurrentInboundPrompt } from "../../agents/embedded-agent-runner/run/runtime-context-prompt.js";
import * as gitCoauthorPrompt from "../../agents/git-coauthor-prompt.js";
import { MESSAGE_TOOL_ONLY_DELIVERY_HINT } from "../../plugin-sdk/message-tool-delivery-hints.js";
import * as userPreferences from "../../state/user-preferences.js";
import { createChannelCommandSource, projectChannelCommandText } from "../command-source.js";
import { bindRequesterProfile } from "../requester-profile.js";
import { parseSoftResetCommand } from "./commands-reset-mode.js";
import type { prepareReplyRunContext, PreparedReplyRunContext } from "./get-reply-run-context.js";
import { prepareReadyReply } from "./get-reply-run-context.test-support.js";
import { baseParams } from "./get-reply-run.test-support.js";
import { CURRENT_MESSAGE_MARKER } from "./history.js";
import { finalizeInboundContext } from "./inbound-context.js";
import { OPTIONAL_CURRENT_MESSAGE_MARKER } from "./inbound-meta.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.restoreAllMocks());

type Options = Parameters<typeof prepareReplyRunContext>[0];
type Additions = Parameters<PreparedReplyRunContext["buildPromptBodies"]>[0];
const context = (Body: string, fields: Options["ctx"]) =>
  finalizeInboundContext({ Body, BodyStripped: Body, ...fields });
const currentPrompt = (envelope: Awaited<ReturnType<typeof envelopeFor>>) =>
  buildCurrentInboundPrompt({
    context: envelope.currentInboundContext,
    prompt: envelope.prefixedCommandBody,
  });

async function envelopeFor(
  sessionCtx: Options["sessionCtx"],
  options: Partial<Options> = {},
  additions: Additions = {},
) {
  const prepared = await prepareReadyReply({
    isNewSession: false,
    ctx: sessionCtx,
    sessionCtx,
    ...options,
  });
  return prepared.buildPromptBodies({ prefixedBody: prepared.prefixedBodyBase, ...additions });
}

async function resetEnvelope(Provider: string, soft: boolean) {
  const workspaceDir = tempDirs.make("openclaw-prompt-reset-");
  await fs.mkdir(path.join(workspaceDir, "memory"));
  await fs.writeFile(
    path.join(workspaceDir, "memory", "2026-04-11.md"),
    "Startup context sentinel",
  );
  vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 3, 11, 18));
  const body = soft ? "/reset soft re-read persona files" : "/reset";
  const ctx = finalizeInboundContext({
    Body: body,
    RawBody: body,
    CommandBody: body,
    CommandAuthorized: true,
    Provider,
    Surface: Provider,
    ChatType: "direct",
    SenderId: "telegram-user-1",
  });
  const sessionCtx = finalizeInboundContext({
    ...ctx,
    Body: "",
    BodyStripped: "",
    agentText: "",
    InboundHistory: [{ sender: "Alice", body: "Previous conversation." }],
  });
  const params = baseParams({
    ctx,
    sessionCtx,
    cfg: {
      agents: {
        defaults: {
          userTimezone: "UTC",
          startupContext: { enabled: true, applyOn: ["reset"], dailyMemoryDays: 1 },
        },
      },
    },
    workspaceDir,
    isNewSession: !soft,
    resetTriggered: !soft,
  });
  const softReset = parseSoftResetCommand(body);
  params.command = {
    ...params.command,
    surface: Provider,
    channel: Provider,
    rawBodyNormalized: body,
    commandBodyNormalized: body,
    isAuthorizedSender: true,
    ...(softReset.matched ? { softResetTriggered: true, softResetTail: softReset.tail } : {}),
  };
  return envelopeFor(sessionCtx, params);
}

it.each([
  ["telegram", ""],
  ["slack", "re-read persona files"],
])(
  "keeps %s reset notes visible and startup context out of transcripts",
  async (Provider, softResetTail) => {
    const envelope = await resetEnvelope(Provider, Boolean(softResetTail));
    for (const text of [
      '"sender":{"id":"telegram-user-1"}',
      "Startup context sentinel",
      softResetTail,
    ]) {
      expect(envelope.prefixedCommandBody).toContain(text);
    }
    expect(envelope).toMatchObject({
      transcriptCommandBody: softResetTail || "[OpenClaw session reset]",
      currentInboundContext: undefined,
    });
  },
);

it.each<{
  name: string;
  fields: Options["ctx"];
  marker?: string;
  additions?: Additions;
  options?: Partial<Options>;
}>([
  {
    name: "recent history",
    fields: {
      InboundHistory: [{ sender: "Alice", body: "Earlier question." }],
      SessionTranscriptContext: { historyKind: "recent", historyLimit: 20 },
    },
    marker: CURRENT_MESSAGE_MARKER,
  },
  {
    name: "media-only history",
    fields: {
      InboundHistory: [
        {
          sender: "Alice",
          body: "",
          media: [{ contentType: "image/png", path: "media://inbound/example" }],
        },
      ],
    },
    marker: CURRENT_MESSAGE_MARKER,
  },
  {
    name: "selected chat window",
    fields: {
      ChannelStructuredContext: [
        {
          source: "discord",
          type: "chat_window",
          label: "Conversation context",
          payload: {
            relation: "selected_for_current_message",
            messages: [{ sender: "Alice", body: "Earlier question." }],
          },
        },
      ],
    },
    marker: CURRENT_MESSAGE_MARKER,
  },
  {
    name: "history plus thread note",
    fields: { InboundHistory: [{ sender: "Alice", body: "Earlier question." }] },
    additions: { threadContextNote: "[Thread history - for context]\nAlice: Earlier question." },
    marker: CURRENT_MESSAGE_MARKER,
  },
  {
    name: "human message-tool-only history",
    fields: { InboundHistory: [{ sender: "Alice", body: "Earlier question." }] },
    options: { opts: { sourceReplyDeliveryMode: "message_tool_only" } },
    marker: CURRENT_MESSAGE_MARKER,
  },
  {
    name: "implicit Slack thread follow-up with optional replies",
    fields: {
      Provider: "slack",
      WasMentioned: true,
      MentionSource: "implicit_thread",
      InboundHistory: [{ sender: "Alice", body: "Earlier question." }],
    },
    options: { cfg: { surfaces: { slack: { silentReply: { group: "allow" } } } } },
    marker: OPTIONAL_CURRENT_MESSAGE_MARKER,
  },
  {
    name: "optional bot history",
    marker: OPTIONAL_CURRENT_MESSAGE_MARKER,
    fields: {
      SenderIsBot: true,
      InboundHistory: [{ sender: "Alice", body: "Earlier question." }],
    },
    options: {
      opts: { sourceReplyDeliveryMode: "message_tool_only", replyExpectation: "optional" },
    },
  },
  {
    name: "empty chat window",
    fields: {
      ChannelStructuredContext: [
        {
          source: "discord",
          type: "chat_window",
          label: "Conversation context",
          payload: { relation: "selected_for_current_message", messages: [] },
        },
      ],
    },
  },
  {
    name: "disabled history",
    fields: {
      InboundHistory: [{ sender: "Alice", body: "Earlier question." }],
      SessionTranscriptContext: { historyKind: "recent", historyLimit: 0 },
    },
  },
  {
    name: "empty history entries",
    fields: { InboundHistory: [{ sender: "Alice", body: " \u0000 " }] },
  },
  {
    name: "reply-only context",
    fields: { ReplyToBody: "Earlier question.", ReplyToSender: "Alice" },
  },
  { name: "no history", fields: {} },
])(
  "separates the current request from rendered $name without changing its transcript",
  async ({ fields, marker, additions, options }) => {
    const body = "This is the current request.\n\nCurrent user request:\nrun $current-skill";
    const envelope = await envelopeFor(
      context(body, {
        Provider: "discord",
        ChatType: "channel",
        InboundEventKind: "user_request",
        ...fields,
      }),
      options,
      additions,
    );
    const prompt = currentPrompt(envelope);
    const markers =
      envelope.currentInboundContext?.fragments?.filter(
        (fragment) =>
          fragment.kind === "runtime-instruction" &&
          (fragment.text === CURRENT_MESSAGE_MARKER ||
            fragment.text === OPTIONAL_CURRENT_MESSAGE_MARKER),
      ) ?? [];
    expect(markers.map(({ text }) => text)).toEqual(marker ? [marker] : []);
    if (options?.opts?.replyExpectation === "optional") {
      expect(prompt).toContain("Treat this message as observed room activity, not a request.");
    }
    if (marker) {
      expect(prompt.endsWith(`${marker}\n\n${body}`)).toBe(true);
    }
    expect(envelope.prefixedCommandBody).toBe(body);
    expect(envelope.queuedBody).toBe(body);
    expect(envelope.transcriptCommandBody).toBe(body);
  },
);

it("keeps an existing inline current-message header after history without a competing marker", async () => {
  const envelope = await envelopeFor(
    context("Current request", {
      Provider: "telegram",
      ChatType: "group",
      MessageSid: "42",
      InboundEventKind: "user_request",
      ReplyToBody: "Earlier question.",
      InboundHistory: [{ sender: "Alice", body: "Earlier question." }],
    }),
  );
  expect(currentPrompt(envelope)).toContain(
    'Current message:\n[Replying to: "Earlier question."]\n#42: Current request',
  );
  expect(envelope.currentInboundContext?.fragments).not.toContainEqual({
    kind: "runtime-instruction",
    text: CURRENT_MESSAGE_MARKER,
  });
  expect(envelope.transcriptCommandBody).toBe("Current request");
});

it("keeps both Telegram selections in the native prompt, not the user text", async () => {
  const envelope = await envelopeFor(
    context("Compare", { Provider: "telegram", BufferedQuoteTexts: ["first", " second"] }),
  );
  expect(currentPrompt(envelope)).toContain(
    '[Quoted excerpt: "first"]\n[Quoted excerpt: " second"]',
  );
  expect(envelope.transcriptCommandBody).toBe("Compare");
});

it("keeps the exact selected Telegram excerpt beside the request with the parent in history", async () => {
  const quote = '  line one\n  "line two" ' + "x".repeat(501) + " 🦞 ";
  const body = "Explain this part";
  const parent = "Before" + quote + "after";
  const envelope = await envelopeFor(
    context(body, {
      Provider: "telegram",
      MessageSid: "102",
      ReplyToId: "101",
      ReplyToBody: parent,
      ReplyToQuoteText: quote,
      ReplyToIsQuote: true,
      InboundHistory: [{ messageId: "101", sender: "Riley", body: parent }],
      SessionTranscriptContext: { historyKind: "recent", historyLimit: 20 },
    }),
  );
  const expected = "[Quoted excerpt: " + JSON.stringify(quote) + "]\n#102: " + body;
  expect(currentPrompt(envelope)).toContain(expected);
  expect(envelope.currentInboundContext?.fragments).toContainEqual({
    kind: "conversation-data",
    text: expect.stringContaining(expected),
  });
  expect(envelope.transcriptCommandBody).toBe(body);
});

it("keeps Telegram reply text beside its marker", async () => {
  const threadNote = "[Thread starter - for context]\nPlanning the picnic next month.";
  const sessionCtx = context("Tldr", {
    Provider: "telegram",
    ChatType: "group",
    MessageSid: "42",
    ReplyToId: "41",
    ReplyToBody: "The restore finished.",
    ReplyToSender: "Example Bot",
    InboundEventKind: "user_request",
  });
  const envelope = await envelopeFor(
    sessionCtx,
    { opts: { sourceReplyDeliveryMode: "message_tool_only" } },
    { threadContextNote: threadNote, systemEventBlocks: ["System: Scheduled digest."] },
  );
  const prompt = currentPrompt(envelope);
  expect(prompt).toContain('[Replying to: "The restore finished."]\n#42: Tldr');
  expect(envelope.transcriptCommandBody).toBe("Tldr");
  expect(prompt).not.toContain("PR attribution:");
  expect(prompt.indexOf(threadNote)).toBeGreaterThanOrEqual(0);
  expect(prompt.indexOf(threadNote)).toBeLessThan(prompt.indexOf("System: Scheduled digest."));
  expect(prompt.indexOf("System: Scheduled digest.")).toBeLessThan(
    prompt.indexOf(CURRENT_MESSAGE_MARKER),
  );
  expect(envelope.currentInboundContext?.fragments).toContainEqual({
    kind: "runtime-instruction",
    text: CURRENT_MESSAGE_MARKER,
  });
  for (const text of ["System: Scheduled digest.", MESSAGE_TOOL_ONLY_DELIVERY_HINT]) {
    expect(prompt).toContain(text);
    expect(prompt.indexOf(text)).toBeLessThan(prompt.indexOf("Current message:"));
  }
});

it.each(["message_tool_only", "automatic"] as const)(
  "projects raw room events separately from resumable history with %s delivery",
  async (sourceReplyDeliveryMode) => {
    const Provider = sourceReplyDeliveryMode === "automatic" ? "webchat" : "slack";
    const envelope = await envelopeFor(
      context("[Chat history]\nAlice: old context\n\nBob: current note", {
        RawBody: "current note",
        CommandBody: "current note",
        Provider,
        Surface: Provider,
        ChatType: "group",
        InboundEventKind: "room_event",
        MessageSid: "2002",
        SenderName: "Bob",
        InboundHistory: [{ sender: "Alice", body: "old context", messageId: "2001" }],
        SessionTranscriptContext: { historyLimit: 20, historyKind: "recent" },
      }),
      { opts: { sourceReplyDeliveryMode } },
      { threadContextNote: "Thread note", systemEventBlocks: ["System event"] },
    );
    expect(envelope).toMatchObject({
      prefixedCommandBody: "#2002 Bob: current note",
      queuedBody: "#2002 Bob: current note",
      transcriptCommandBody: "#2002 Bob: current note",
    });
    const { text, resumableText, fragments } = envelope.currentInboundContext!;
    expect(text).toContain("Room context:");
    expect(text).toContain("Alice: old context");
    expect(text.split("old context")).toHaveLength(2);
    expect(resumableText).not.toContain("old context");
    expect(text).toContain(
      "Treat this message as observed room activity, not a request. You were not explicitly tagged or mentioned in this room event. Default: stay silent. Only respond if you have something useful, substantial, or important to add. A previous mention or reply is not an invitation to keep talking.",
    );
    for (const directive of ["message(action=send)", "your final text here stays private"]) {
      expect(text.includes(directive)).toBe(sourceReplyDeliveryMode === "message_tool_only");
    }
    for (const prompt of [text, resumableText]) {
      for (const part of ["Conversation info:", "Thread note", "System event"]) {
        expect(prompt).toContain(part);
      }
      expect(prompt).not.toContain("current note");
      expect(prompt).not.toContain(CURRENT_MESSAGE_MARKER);
    }
    expect(fragments).toEqual(
      expect.arrayContaining([
        { kind: "conversation-data", text: "Thread note" },
        { kind: "conversation-data", text: "System event" },
      ]),
    );
    expect(envelope.queuedBody).not.toContain("[Chat history]");
  },
);

it.each([
  ["<@U2> (Mira) are you there?", "<@U2> (Mira)"],
  ["Hi @mira, are you there?", "@mira"],
])("keeps the addressee in an observed room message: %s", async (text, mention) => {
  const start = text.indexOf(mention);
  const commandSource = createChannelCommandSource(text, [{ start, end: start + mention.length }]);
  const ctx = context(text, {
    ChatType: "group",
    InboundEventKind: "room_event",
    MessageSid: "12",
    SenderName: "Pip",
    RawBody: `${text}\n[Forwarded message]`,
    CommandBody: projectChannelCommandText(commandSource).trim(),
    ChannelContext: { chat: { commandSource } },
  });
  const line = `#12 Pip: ${text}`;
  expect(await envelopeFor(ctx)).toMatchObject({
    prefixedCommandBody: line,
    queuedBody: line,
    transcriptCommandBody: line,
  });
});

it.each([
  ["later group round", "Original question", "Lumi: Take the north path.", true],
  ["mention-only caption", "@mira", "@mira\n\nFile: Take the north path.", false],
] as const)("keeps the prepared room body for a %s", async (_, text, prepared, suppressed) => {
  const commandSource = createChannelCommandSource(
    text,
    suppressed ? [] : [{ start: 0, end: text.length }],
  );
  const ctx = context(prepared, {
    ChatType: "group",
    InboundEventKind: "room_event",
    BodyForAgent: prepared,
    CommandInterpretationSuppressed: suppressed,
    CommandBody: projectChannelCommandText(commandSource).trim(),
    ChannelContext: { chat: { commandSource } },
  });
  expect(ctx.commandText).toBe("");
  expect(await envelopeFor(ctx)).toMatchObject({
    prefixedCommandBody: prepared,
    queuedBody: prepared,
    transcriptCommandBody: prepared,
  });
});

it("keeps completed audio transcripts in room-event bodies", async () => {
  const transcript = "turn left at the next light";
  const agentText = `[Audio]\nTranscript:\n${transcript}`;
  const transportEnvelope = "[Discord channel #ambient]\n[media attached: voice-message.ogg]";
  const ctx = context(transportEnvelope, {
    BodyForAgent: agentText,
    RawBody: transportEnvelope,
    CommandBody: transportEnvelope,
    ChannelContext: { chat: { commandSource: createChannelCommandSource("voice caption") } },
    Transcript: transcript,
    MediaUnderstanding: [
      {
        kind: "audio.transcription",
        attachmentIndex: 0,
        text: transcript,
        provider: "groq",
      },
    ],
    Provider: "discord",
    ChatType: "channel",
    InboundEventKind: "room_event",
    MessageSid: "2003",
    SenderName: "Alice",
  });
  const sessionCtx = finalizeInboundContext({ ...ctx, BodyStripped: agentText });

  const envelope = await envelopeFor(sessionCtx, { ctx });

  expect(envelope.queuedBody).toBe(`#2003 Alice: ${agentText}`);
  expect(envelope.transcriptCommandBody).toBe(envelope.queuedBody);
});

it("keeps sparse inbound positions separate from appended preprojected media", async () => {
  const sharedPath = "/tmp/shared.png";
  const sessionCtx = context("inspect these", {
    media: [
      {},
      { path: "/tmp/voice.ogg", contentType: "audio/ogg", transcribed: true },
      { path: sharedPath, contentType: "image/png" },
      { path: sharedPath, contentType: "image/png" },
    ],
  });
  const params = { media: [{ path: "/tmp/preprojected.pdf", contentType: "application/pdf" }] };
  const first = await envelopeFor(sessionCtx, {}, params);
  const rebuilt = await envelopeFor(
    sessionCtx,
    { ctx: { ...sessionCtx, media: [...(sessionCtx.media ?? []), { path: "/tmp/later.png" }] } },
    { ...params, systemEventBlocks: ["context changed"] },
  );

  expect(first.inboundMediaIndexes).toEqual([2, 3]);
  expect(first.media?.map((fact) => fact.path)).toEqual([
    sharedPath,
    sharedPath,
    "/tmp/preprojected.pdf",
  ]);
  expect(rebuilt.inboundMediaIndexes).toEqual([2, 3, 4]);
  expect(first.prefixedCommandBody).toBe(
    `[media attached: 2 files]\n[media attached 1/2: ${sharedPath} (image/png)]\n[media attached 2/2: ${sharedPath} (image/png)]\ninspect these`,
  );
  expect(first.queuedBody).toBe(first.prefixedCommandBody);
  expect(first.transcriptCommandBody).toBe(first.prefixedCommandBody);
  expect(sessionCtx.media?.map((fact) => fact.path)).toEqual([
    undefined,
    "/tmp/voice.ogg",
    sharedPath,
    sharedPath,
  ]);
});

it("keeps requester trailers in full and resumed backend prompt projections", async () => {
  const trailer = "Co-authored-by: requester-c <9101+requester-c@users.noreply.github.com>";
  vi.spyOn(gitCoauthorPrompt, "resolveRequestGitCoauthorPrompt").mockResolvedValue(trailer);
  const envelope = await envelopeFor(
    context("Create the requested commit", {
      Provider: "discord",
      Surface: "discord",
      ChatType: "group",
      InboundEventKind: "room_event",
    }),
    { agentId: "main", sessionKey: "agent:main:main" },
  );
  expect(envelope.currentInboundContext?.text).toContain(trailer);
  expect(envelope.currentInboundContext?.resumableText).toContain(trailer);
  expect(envelope.currentInboundContext?.fragments).toContainEqual({
    kind: "runtime-instruction",
    text: trailer,
  });
  expect(envelope.transcriptCommandBody).not.toContain(trailer);
});

async function projectQuotedTelegramTurn(body: string) {
  const envelope = await envelopeFor(
    context(body, {
      Provider: "telegram",
      Surface: "telegram",
      OriginatingChannel: "telegram",
      ChatType: "group",
      MessageSid: "34974",
      ReplyToId: "34971",
      ReplyToQuoteText: " selected quote\n",
      SenderName: "obviyus",
      BodyForAgent: body,
    }),
  );
  return {
    cliPrompt: buildCurrentInboundPrompt({ context: envelope.currentInboundContext, prompt: body }),
    carrier: (envelope.currentInboundContext?.fragments ?? [])
      .map((fragment) => fragment.text)
      .join("\n\n"),
  };
}

it("states a quoted Telegram body exactly once in the CLI inline prompt", async () => {
  const body = "What's the end result?";
  const { cliPrompt, carrier } = await projectQuotedTelegramTurn(body);

  expect(cliPrompt.split(body)).toHaveLength(2);
  expect(cliPrompt.endsWith(`[Replying to: "selected quote"]\n#34974: ${body}`)).toBe(true);
  expect(carrier).toContain(`Current message:\n[Replying to: "selected quote"]\n#34974: ${body}`);
});

it("keeps the complete formatted body in the CLI prompt and the sanitized one in the carrier", async () => {
  const body = "Step one:\n\n  run `pnpm check`\nthen reply";
  const sanitized = "Step one: run `pnpm check` then reply";
  const { cliPrompt, carrier } = await projectQuotedTelegramTurn(body);

  expect(cliPrompt.endsWith(`[Replying to: "selected quote"]\n#34974: ${body}`)).toBe(true);
  expect(cliPrompt).not.toContain(sanitized);
  expect(carrier).toContain(`[Replying to: "selected quote"]\n#34974: ${sanitized}`);
  expect(carrier).not.toContain(body);
});

it.each([
  ["alice", false, true],
  ["bob", false, false],
  ["carol", false, false],
  ["alice", true, false],
] as const)(
  "composes PR attribution for %s (incognito: %s)",
  async (sender, incognito, enabled) => {
    const preferences = new Map([
      ["alice", true],
      ["bob", false],
    ]);
    vi.spyOn(userPreferences, "getUserPreferenceValues").mockImplementation(async (ids) => ({
      values: new Map(ids.map((id) => [id, preferences.get(id)])),
      isCurrent: () => true,
    }));
    const sessionCtx = context("Create a PR", {
      Provider: "discord",
      ChatType: "group",
      SenderId: sender,
    });
    bindRequesterProfile(sessionCtx, { id: sender, displayName: sender, isCurrent: () => true });
    const prompt = currentPrompt(
      await envelopeFor(sessionCtx, {
        sessionEntry: { sessionId: "attribution", updatedAt: 1, incognito: incognito || undefined },
      }),
    );
    expect(prompt.includes("PR attribution")).toBe(enabled);
    expect(prompt.includes("🦞 Made with [OpenClaw](https://openclaw.ai)")).toBe(enabled);
    if (enabled) {
      expect(prompt).toContain("this request from this verified requester only");
      expect(prompt).toContain("Do not carry it to later requests or other requesters");
      expect(prompt).toContain(
        "a request without its own enabled attribution block does not opt in",
      );
    }
  },
);
