import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { buildCurrentInboundPrompt } from "../../agents/embedded-agent-runner/run/runtime-context-prompt.js";
import * as gitCoauthorPrompt from "../../agents/git-coauthor-prompt.js";
import { buildMessagingSection } from "../../agents/system-prompt-messaging.js";
import { MESSAGE_TOOL_ONLY_DELIVERY_HINT } from "../../plugin-sdk/message-tool-delivery-hints.js";
import * as userPreferences from "../../state/user-preferences.js";
import { bindRequesterProfile } from "../requester-profile.js";
import { buildHarnessVisibleReplyGuidance } from "../source-reply-delivery-mode.js";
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
const context = (Body: string, fields: Options["ctx"] = {}) =>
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

it.each([
  { ChatType: "direct", sessionMode: "automatic", turnMode: "message_tool_only" },
  { ChatType: "group", sessionMode: "message_tool_only", turnMode: "automatic" },
  { ChatType: "channel", sessionMode: "automatic", turnMode: "automatic" },
] as const)(
  "keeps $ChatType/$sessionMode defaults compatible with $turnMode reply delivery",
  async ({ ChatType, sessionMode, turnMode }) => {
    const sessionCtx = context("Please report progress, then finish the task.", {
      Provider: "discord",
      Surface: "discord",
      ChatType,
      InboundEventKind: "user_request",
    });
    const prepared = await prepareReadyReply({
      ctx: sessionCtx,
      sessionCtx,
      opts: {
        sourceReplyDeliveryMode: turnMode,
        sessionPromptSourceReplyDeliveryMode: sessionMode,
      },
    });
    const conversation = prepared.extraSystemPromptStatic;
    const messaging = buildMessagingSection({
      isMinimal: false,
      availableTools: new Set(["message"]),
      inlineButtonsEnabled: false,
      sourceReplyDeliveryMode: sessionMode,
      silentReplyPromptMode: prepared.silentReplyPromptMode,
    }).join("\n");
    const inbound = currentPrompt(
      prepared.buildPromptBodies({ prefixedBody: prepared.prefixedBodyBase }),
    );
    expect(prepared.sourceReplyDeliveryMode).toBe(turnMode);
    const turn = buildHarnessVisibleReplyGuidance({
      sourceReplyDeliveryMode: prepared.sourceReplyDeliveryMode,
      messageToolAvailable: true,
      currentConversation: { currentChannelProvider: "discord", currentChannelId: "123" },
      requireExplicitMessageTarget: true,
      messageToolFinalByDefault: false,
    });
    expect(conversation).toContain(
      sessionMode === "automatic"
        ? "Chat default: OpenClaw posts your final response to this chat automatically unless you already posted the completed reply here."
        : "Chat default: OpenClaw does not post your final response to this chat automatically.",
    );
    for (const prompt of [conversation, messaging]) {
      expect(prompt).toContain("Follow this turn's delivery instructions if they differ.");
    }
    expect(inbound.includes(MESSAGE_TOOL_ONLY_DELIVERY_HINT)).toBe(
      turnMode === "message_tool_only",
    );
    expect(turn).toContain(
      turnMode === "message_tool_only"
        ? "OpenClaw does not post your final response to this chat automatically."
        : "OpenClaw posts your final response to this chat automatically unless",
    );
    expect(turn).toContain("Specify `target` on every send this turn.");
    expect(messaging).toContain(
      "omitting `final` means `final=true` unless this turn explicitly says omission means `final=false`",
    );
    expect(turn).toContain("omitting `final` means `final=false`");
    for (const prompt of [messaging, turn]) {
      expect(prompt).toContain(
        "`message(action=send, final=false)` for chat updates and mid-task answers",
      );
    }
    const composed = [messaging, conversation, inbound, turn].join("\n\n");
    for (const stale of [
      "do not call message(action=send)",
      "For ordinary text, do not use the message tool",
      "status updates between tool calls are still shown",
      "Omit `target` to send here",
    ]) {
      expect(composed).not.toContain(stale);
    }
  },
);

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
    for (const directive of [
      "Posting a text reply here requires the `message` tool.",
      "OpenClaw does not post your final response to this chat automatically.",
    ]) {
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

it("keeps completed audio transcripts in room-event bodies", async () => {
  const transcript = "turn left at the next light";
  const agentText = `[Audio]\nTranscript:\n${transcript}`;
  const transportEnvelope = "[Discord channel #ambient]\n[media attached: voice-message.ogg]";
  const ctx = context(transportEnvelope, {
    BodyForAgent: agentText,
    RawBody: transportEnvelope,
    CommandBody: transportEnvelope,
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
  expect(envelope.queuedBody).not.toContain(transportEnvelope);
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

// Producer and consumer are the real ones: reply preparation builds the prefix, the
// joiner and currentInboundContext, and the CLI runner (src/agents/cli-runner/prepare.ts)
// renders the current turn with buildCurrentInboundPrompt, joining context.text and the
// prompt with the joiner.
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
  // The separate carrier still states the body inside its own block.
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
    // Scope wording is the shell-workflow contract, not proof of model compliance.
    if (enabled) {
      expect(prompt).toContain("this request from this verified requester only");
      expect(prompt).toContain("Do not carry it to later requests or other requesters");
      expect(prompt).toContain(
        "a request without its own enabled attribution block does not opt in",
      );
    }
  },
);
