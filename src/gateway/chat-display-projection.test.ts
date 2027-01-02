import { createHash } from "node:crypto";
import path from "node:path";
import { STREAM_ERROR_FALLBACK_TEXT } from "@openclaw/ai/internal/shared";
import { describe, expect, it, vi } from "vitest";
import {
  createSessionProjection,
  projectLiveSessionMessage,
} from "../../packages/gateway-client/src/session-projection.js";
import { getMediaDir } from "../media/store.js";
import {
  sanitizeSessionRunError,
  truncateSessionRunError,
} from "../sessions/session-run-error-format.js";
import { buildPersistedUserTurnMessage } from "../sessions/user-turn-transcript.message.js";
import { readRunFailureNotice } from "../shared/run-failure-notice.js";
import { extractTextFromMessage } from "../tui/tui-formatters.js";
import { augmentChatHistoryWithCanvasBlocks } from "./chat-display-projection.canvas.js";
import {
  projectChatDisplayMessage,
  projectChatDisplayMessages,
  projectChatDisplayMessagesWithState,
} from "./chat-display-projection.js";
import { sanitizeChatHistoryMessages } from "./chat-display-projection.sanitize.js";

const text = (value: string) => ({ type: "text", text: value });

it.each(["thinking", "reasoning"])("distinguishes shortened %s from a shortened answer", (type) => {
  const thought = { type, thinking: "x".repeat(256) };
  const project = (answer: string) =>
    projectChatDisplayMessage(
      { role: "assistant", content: [thought, text(answer)] },
      { maxChars: 64 },
    );
  const capped = { truncated: true, reason: "display-cap" };
  expect(project("Done")).toMatchObject({ __openclaw: { ...capped, truncatedField: "activity" } });
  expect(project("y".repeat(256))).toHaveProperty("__openclaw", capped);
});

it("retains the inline view as the last history row when the assistant ends with NO_REPLY", () => {
  const invocation = { toolCallId: "show-card", toolName: "show_connection" };
  const view = {
    pluginId: "fixture",
    viewId: "connection",
    version: 1,
    payload: {},
    summary: "Connection controls.",
  };
  const result = {
    role: "toolResult",
    ...invocation,
    content: [text(view.summary)],
    details: {
      pluginInlineView: view,
      pluginInlineViewInvocation: { pluginId: view.pluginId, ...invocation },
    },
  };
  expect(
    projectChatDisplayMessages([
      result,
      { role: "assistant", stopReason: "stop", content: [text("NO_REPLY")] },
    ]),
  ).toEqual([
    { ...result, details: { pluginView: { ...view, ...invocation, type: "plugin_view" } } },
  ]);
});

it("keeps size recovery in text fallback without adding prose to the rich card", () => {
  const card = {
    type: "attachment_error",
    attachment: {
      code: "file-too-large",
      kind: "document",
      label: "private-filename.zip",
      mimeType: "application/zip",
    },
  };
  const display = [text("Saved the import pack."), card];
  const saved = {
    role: "assistant",
    content: [text("Original model text remains private to its own history.")],
    openclawDisplayContent: display,
  };
  const before = structuredClone(saved);
  const history = projectChatDisplayMessages([saved])[0]!;
  const live = projectChatDisplayMessage({ role: "assistant", content: display })!;
  for (const message of [history, live, projectChatDisplayMessage(history)!]) {
    expect(message.content).toEqual(display);
    expect(message.text).toBe(
      "⚠️ file attachment: Too large to attach. Look for this file in Files.\nSaved the import pack.",
    );
    expect(extractTextFromMessage(message)).toBe(message.text);
    expect(message.text).not.toContain("private-filename");
    expect(message.text).not.toContain("Original model text");
  }
  expect(saved).toEqual(before);
  const failureOnly = projectChatDisplayMessage({ role: "assistant", content: [card] })!;
  expect(extractTextFromMessage(failureOnly)).toContain("Look for this file in Files");
  const bounded = projectChatDisplayMessages(
    [{ role: "assistant", content: [text("Long caption. ".repeat(100)), card] }],
    { maxChars: 256 },
  )[0]!;
  expect(extractTextFromMessage(bounded)).toContain("Look for this file in Files");
  const unrelated = { role: "assistant", content: [text("Ordinary reply.")] };
  expect(projectChatDisplayMessage(unrelated)).not.toHaveProperty("text");
});

it("projects visible history without changing stored input", () => {
  const messages = [
    { role: "user", content: "Show the report" },
    {
      role: "assistant",
      content: [text("model-only")],
      openclawDisplayContent: [text("Visible report")],
      providerReplay: { private: "replay" },
    },
    { role: "toolResult", toolCallId: "read-1", content: [text("Tool output")] },
  ];
  expect(JSON.stringify(projectStable([null, ...messages, "invalid"]))).toBe(
    JSON.stringify([
      messages[0],
      { role: "assistant", content: [text("Visible report")] },
      messages[2],
    ]),
  );
});

it("projects only the saved task destination and waiting state, not private reports", () => {
  const childSessionKey = "agent:main:subagent:sample-result";
  const message = {
    role: "custom",
    customType: "subagent-completion-notice",
    display: true,
    content: "Task update saved.",
    details: {
      waiting: false,
      childSessionKey,
      runId: "internal",
      task: "PRIVATE_TASK",
      result: "PRIVATE_RESULT",
      completions: [
        {
          runId: "child-run",
          sessionKey: childSessionKey,
          label: "Fix the parser",
          outcome: "failed",
          error: "PRIVATE_ERROR",
        },
      ],
    },
  };
  expect(projectStable([message])).toEqual([
    {
      ...message,
      details: {
        waiting: false,
        childSessionKey,
        completions: [
          {
            runId: "child-run",
            sessionKey: childSessionKey,
            label: "Fix the parser",
            outcome: "failed",
          },
        ],
      },
    },
  ]);
  const [waiting] = projectStable([
    { ...message, details: { waiting: true, childSessionKey: "agent:main:main" } },
  ]);
  expect(waiting).toMatchObject({ details: { waiting: true } });
  expect(JSON.stringify(waiting)).not.toContain("agent:main:main");
});

it("hides saved helper updates that name no helper and keeps the rest", () => {
  const sessionKey = "agent:main:subagent:parser";
  const notice = (details: unknown, content = "Task update saved.") => ({
    role: "custom",
    customType: "subagent-completion-notice",
    display: true,
    content,
    details,
  });
  const runId = "announce:subagent-status:child-run:1";
  const hidden = [
    notice({ runId, waiting: false }),
    notice({ runId, waiting: false, childSessionKey: sessionKey }),
    notice({ runId }, "Couldn't deliver the automatic follow-up. Its status is saved."),
  ];
  const visible = [
    notice({ waiting: true }, "A task needs your input."),
    notice(
      { runId },
      'Task "Parser" needs your input. Its message couldn\'t be delivered here. Send a message to continue.',
    ),
    notice({
      waiting: false,
      completions: [{ runId: "child-run", sessionKey, label: "Parser", outcome: "update" }],
    }),
  ];
  const question = { role: "user", content: "How is the parser going?" };
  const projected = projectStable([question, ...hidden, ...visible]);
  expect(projected.map((message) => message.content)).toEqual(
    [question, ...visible].map((message) => message.content),
  );
  expect(projected.at(-1)).toMatchObject({ details: visible[2]!.details });
  expect(projectChatDisplayMessages([visible[1]!], { maxChars: 10 })).toMatchObject([
    { details: { waiting: true } },
  ]);
});

it("preserves model-change labels without exposing other custom-message details", () => {
  const message = {
    role: "custom",
    customType: "session-model-change",
    display: true,
    content: "Model changed from Demo model A to Demo model B.",
    details: { from: "Demo model A", to: "Demo model B", diagnostic: "PRIVATE_DETAIL" },
  };
  expect(projectStable([message])).toEqual([
    { ...message, details: { from: "Demo model A", to: "Demo model B" } },
  ]);
  for (const details of [{ from: "Demo model A" }, { from: 1, to: "Demo model B" }]) {
    const projected = projectStable([{ ...message, details }]);
    expect(projected[0]).not.toHaveProperty("details");
  }
});

it("preserves catalog text that resembles an OpenClaw reply-control token", () => {
  expect(
    projectChatDisplayMessages([
      {
        role: "assistant",
        content: [text("NO_REPLY")],
        __openclaw: { catalogDisplay: { type: "agentMessage" } },
      },
    ]),
  ).toEqual([expect.objectContaining({ content: [text("NO_REPLY")] })]);
});

it("keeps the internal provenance of a visible plugin event in history", () => {
  const event = (sourceTool: string, messageText: string) =>
    buildPersistedUserTurnMessage({
      text: messageText,
      timestamp: 2,
      provenance: { kind: "internal_system", sourceTool },
    });
  const synced = "The observatory plugin finished syncing its schedule.";
  expect(
    projectChatDisplayMessages([event("plugin", synced), event("tool_handoff", "Private handoff")]),
  ).toMatchObject([
    {
      role: "user",
      content: synced,
      provenance: { kind: "internal_system", sourceTool: "plugin" },
    },
  ]);
});

const phasedText = (value: string, phase: string) => ({
  ...text(value),
  textSignature: JSON.stringify({ v: 1, id: phase, phase }),
});
const userRow = <T extends Record<string, unknown>>(content: string, metadata: T) => ({
  role: "user",
  content,
  __openclaw: metadata,
});
const assistant = <T, F extends Record<string, unknown>>(content: T, fields: F) => ({
  role: "assistant",
  content,
  ...fields,
});
const toolResult = <T extends Record<string, unknown>>(toolName: string, fields: T) => ({
  type: "toolResult",
  toolName,
  ...fields,
});
function expectSanitized(
  input: unknown,
  expected: unknown,
  maxChars?: number,
  options?: Parameters<typeof sanitizeChatHistoryMessages>[2],
) {
  const original = structuredClone(input);
  expect(sanitizeChatHistoryMessages([input], maxChars, options)).toEqual([expected]);
  expect(input).toEqual(original);
}
const toolRows = (result: Record<string, unknown>) => [
  { ...result, role: "toolResult" },
  { role: "assistant", content: [result] },
];
function projectStable(
  messages: Parameters<typeof projectChatDisplayMessages>[0],
  options?: Parameters<typeof projectChatDisplayMessages>[1],
) {
  const original = structuredClone(messages);
  const projected = projectChatDisplayMessages(messages, options);
  expect(messages).toEqual(original);
  if (!options) {
    expect(projectChatDisplayMessages(projected)).toEqual(projected);
  }
  return projected;
}

it.each([38, undefined, 0, -1, Infinity, "38"])(
  "projects only a positive finite model generation rate (%s)",
  (generationTokensPerSecond) => {
    expectSanitized(
      assistant("Done.", { usage: { output: 190, generationTokensPerSecond } }),
      assistant("Done.", {
        usage: {
          output: 190,
          ...(generationTokensPerSecond === 38 ? { generationTokensPerSecond } : {}),
        },
      }),
    );
  },
);

it("hides private yield inputs without changing canonical arguments", () => {
  const publicInput = { acknowledgment: "Waiting." };
  const args = Object.freeze({ ...publicInput, message: "PRIVATE_YIELD_CONTEXT" });
  const call = { type: "toolCall", name: "sessions_yield", arguments: args, input: args };
  const publicCall = { type: "toolCall", name: "message", arguments: { message: "Public reply" } };
  const message = assistant([call, publicCall], {});
  expect(projectStable([message])).toEqual([
    {
      ...message,
      content: [{ ...call, arguments: publicInput, input: publicInput }, publicCall],
    },
  ]);
  expect(args.message).toBe("PRIVATE_YIELD_CONTEXT");
});

it.each(["<", "<tool_"])(
  "hides a standalone %j before a native call in refreshed history",
  (fragment) => {
    const call = {
      type: "toolCall",
      id: "read-prelude",
      name: "read",
      arguments: { path: "literal-<tool_.txt" },
    };
    const message = assistant([text(fragment), call], { stopReason: "toolUse" });
    const original = structuredClone(message);
    const projected = sanitizeChatHistoryMessages([message]);
    expect(projected).toHaveLength(1);
    expect(projected[0]).toHaveProperty("content", expect.arrayContaining([call]));
    expect(projected[0]).toHaveProperty(
      "content",
      expect.not.arrayContaining([expect.objectContaining(text(fragment))]),
    );
    expect(message).toEqual(original);
    expect(sanitizeChatHistoryMessages(projected)).toEqual(projected);
  },
);

it("preserves literal, user, and text-only marker content in refreshed history", () => {
  const call = { type: "toolCall", id: "read-controls", name: "read", arguments: {} };
  const messages = [
    assistant([text("<tool_")], {}),
    assistant([text("a < b"), call], {}),
    assistant([text("Use `<tool_` literally."), call], {}),
    assistant([text("```xml\n"), text("<tool_"), text("\n```"), call], {}),
    { role: "user", content: [text("<tool_"), call] },
  ];
  expect(sanitizeChatHistoryMessages(messages)).toEqual(messages);
});

it("strips attachment capabilities even after another field changed", () => {
  const attachment = {
    kind: "document",
    label: "report.csv",
    url: "/api/chat/media/outgoing/agent%3Amain%3Amain/id/full",
  };
  expectSanitized(
    assistant(
      [
        {
          type: "attachment",
          thinkingSignature: "private-reasoning-signature",
          attachment: {
            ...attachment,
            path: "/tmp/private-report.csv",
            url: attachment.url + "?mediaTicket=secret",
          },
        },
      ],
      {},
    ),
    assistant([{ type: "attachment", attachment }], {}),
  );
});

it("removes Claude Code signatures from thinking blocks only", () => {
  expectSanitized(
    assistant(
      [
        { type: "thinking", thinking: "Check the date.", signature: "opaque" },
        { type: "reasoning", text: "Check the time.", signature: "opaque", data: "opaque" },
        { type: "redacted_thinking", data: "opaque" },
        { type: "custom", signature: "kept", data: "kept" },
      ],
      {},
    ),
    assistant(
      [
        { type: "thinking", thinking: "Check the date." },
        { type: "reasoning", text: "Check the time." },
        { type: "redacted_thinking" },
        { type: "custom", signature: "kept", data: "kept" },
      ],
      {},
    ),
  );
});

it("normalizes context markers independently from assistant billing", () => {
  const usage = { input: 6, output: 77, cacheRead: 54_631, totalTokens: 54_714 };
  const marker = { state: "available", promptTokens: 27_378, totalTokens: 27_379 };
  const message = (contextUsage: unknown) =>
    assistant("done", { usage: { ...usage, contextUsage } });
  const projected = sanitizeChatHistoryMessages([
    message({ ...marker, source: "private" }),
    message({ state: "unavailable", source: "private", promptTokens: 100 }),
    message({ state: "available", promptTokens: 27_378 }),
    message({ state: "available", promptTokens: 27_378, totalTokens: 27_000 }),
    message({ state: "available", promptTokens: Number.POSITIVE_INFINITY, totalTokens: 30_000 }),
    message({ state: "available", promptTokens: 0, totalTokens: 0 }),
  ]) as Array<{ usage?: unknown }>;
  expect(projected.map((entry) => entry.usage)).toEqual([
    { ...usage, contextUsage: marker },
    { ...usage, contextUsage: { state: "unavailable" } },
    usage,
    usage,
    usage,
    { ...usage, contextUsage: { state: "available", promptTokens: 0, totalTokens: 0 } },
  ]);
});

it("sends canonical counters for replies saved with provider usage names", () => {
  const usage = {
    inputTokens: 1_200,
    outputTokens: 340,
    cache_read_input_tokens: 500,
    cache_creation_input_tokens: 60,
  };
  const projected = sanitizeChatHistoryMessages([
    assistant("done", { usage }),
    assistant("done", { api: "cli", usage }),
  ]) as Array<{ usage?: Record<string, unknown> }>;
  expect(projected.map((entry) => entry.usage)).toMatchObject([
    { input: 1_200, output: 340, cacheRead: 500, cacheWrite: 60 },
    { input: 1_200, output: 340, cacheRead: 500, cacheWrite: 60 },
  ]);
});

describe("transcript display metadata", () => {
  it("keeps display identity while omitting upstream prompt metadata", () => {
    const metadata = { id: "message-1", mirrorIdentity: "turn-1:prompt", replyToId: "message-0" };
    const message = userRow("Visible", {
      ...metadata,
      upstreamUserText: "private decorated prompt ".repeat(12_000),
      sessionSendDelivery: Object.freeze({ source: "private-session" }),
      chatInputRecovery: Object.freeze({ source: "private-operator-snapshot" }),
    });
    expect(
      projectStable([
        {
          ...message,
          providerReplay: {
            type: "openai-responses-compaction",
            data: "opaque-display-compaction",
          },
        },
      ]),
    ).toEqual([userRow("Visible", metadata)]);

    const note = "[media attached: media://inbound/photo.png (image/png)]";
    const image = { type: "image", artifactId: "photo" };
    const steer = (caption: string, prompt: string) => ({
      ...userRow("", {
        steerTargetRunId: "turn-1",
        media: [{ path: "media://inbound/photo.png", contentType: "image/png" }],
        modelPromptProjection: { version: 1, text: prompt },
      }),
      content: [text(caption), image],
    });
    const ambiguous = "[User sent media without caption]";
    for (const [caption, prompt, shown] of [
      [note, note, ""],
      [note, `${note}\n${note}`, note],
      [`${note}\n${note}`, `${note}\n${note}`, note],
      [`${note}\n${ambiguous}`, `${note}\n${ambiguous}`, ambiguous],
    ] as const) {
      expect(projectStable([steer(caption, prompt)])).toMatchObject([
        { content: [text(shown), image] },
      ]);
    }
  });

  it.each([
    {
      content: [text("block text ".repeat(20))],
      metadata: { id: "message-9", senderId: "assistant-1" },
      expected: [text("block text block\n...(truncated)...")],
      reason: "display-cap",
    },
    {
      content: "still long enough to cap ".repeat(4),
      metadata: { truncated: true, reason: "oversized" },
      expected: "still long enoug\n...(truncated)...",
      reason: "oversized",
    },
  ])(
    "caps text while retaining metadata and its $reason reason",
    ({ content, metadata, expected, reason }) => {
      expectSanitized(
        assistant(content, { __openclaw: metadata }),
        assistant(expected, { __openclaw: { ...metadata, truncated: true, reason } }),
        16,
      );
    },
  );

  it.each([
    { changed: true, diff: "+line\n".repeat(40) },
    { cwd: "/workspace/".repeat(40), diff: "+short" },
  ])("marks capped details on standalone and nested tool results (%j)", (details) => {
    const result = toolResult("edit", { details });
    for (const projected of sanitizeChatHistoryMessages(toolRows(result), 32)) {
      expect(JSON.stringify(projected)).toContain("...(truncated)...");
      expect(projected).toMatchObject({ __openclaw: { truncated: true, reason: "display-cap" } });
    }
  });
});

const inboundId = "photo---11111111-2222-3333-4444-555555555555.png";
it.each([
  [
    path.join(getMediaDir(), "inbound", inboundId),
    { path: "media://inbound/" + inboundId, contentType: "image/png" },
  ],
  [path.join("/tmp", "media", "inbound", inboundId), { contentType: "image/png" }],
  [
    path.join(getMediaDir(), "inbound", "%"),
    { path: "media://inbound/%25", contentType: "image/png" },
  ],
])("projects only a valid managed inbound path: %s", (mediaPath, expected) => {
  expectSanitized(
    userRow("image", { media: [{ path: mediaPath, contentType: "image/png" }] }),
    userRow("image", { media: [expected] }),
  );
});

it("refreshes cached profile aliases without rewriting non-profile or unresolved senders", () => {
  const profile = (id: string, fields: Record<string, unknown> = {}) =>
    userRow(id, { senderIdentity: { type: "profile", id }, senderId: id, ...fields });
  const messages = [
    profile("ada", {
      senderName: "Historical Ada",
      senderUsername: "ada",
      senderProfileAvatarUrl: "/old/avatar",
    }),
    profile("ada", { senderName: "Earlier Ada" }),
    userRow("same label", {
      senderId: "ada",
      senderIdentity: {
        type: "observation",
        id: "ada",
        pluginId: "channel",
        accountId: null,
        senderKind: "unknown",
      },
    }),
    userRow("same label", { senderId: "ada" }),
    profile("missing", { senderProfileAvatarUrl: "/existing/avatar" }),
    { role: "user", content: "missing sender" },
    assistant("hostile", { __openclaw: { senderId: "hostile-assistant" } }),
    {
      role: "toolResult",
      toolCallId: "hostile",
      toolName: "read",
      content: "hostile",
      __openclaw: { senderId: "hostile-tool" },
    },
  ];
  const resolveCurrentUserProfileDisplay = vi.fn((id: string) =>
    id === "missing"
      ? { kind: "unresolved" as const }
      : {
          kind: "resolved" as const,
          profileId: "canonical-id",
          avatarUrl: "/api/users/canonical-id/avatar?v=20",
        },
  );
  const projected = projectStable(messages, { resolveCurrentUserProfileDisplay });
  for (const [index, message] of messages.slice(0, 2).entries()) {
    expect(projected[index]).toMatchObject({
      __openclaw: {
        ...message["__openclaw"],
        senderIdentity: { type: "profile", id: "canonical-id" },
        senderProfileAvatarUrl: "/api/users/canonical-id/avatar?v=20",
      },
    });
  }
  expect(projected.slice(2)).toEqual(messages.slice(2));
});

it("matches later audio against text left by an earlier supplement", () => {
  const marker = { textSha256: createHash("sha256").update("same").digest("hex") };
  const firstAudio = { type: "audio", url: "https://example.test/first.mp3" };
  const secondAudio = { type: "audio", url: "https://example.test/second.mp3" };
  const caption = { type: "input_text", text: "caption" };
  const reply = (timestamp: number) => assistant([text("same")], { timestamp });
  const messages = [
    reply(1),
    reply(2),
    assistant([caption, firstAudio], { openclawTtsSupplement: marker }),
    assistant([secondAudio], { openclawTtsSupplement: marker }),
  ];
  expect(projectStable(messages)).toEqual([
    { ...reply(1), content: [text("same"), secondAudio] },
    { ...reply(2), content: [text("same"), caption, firstAudio] },
  ]);
  expect(projectStable(messages, { maxChars: 2 }).map((message) => message.content)).toEqual([
    [text("sa\n...(truncated)..."), secondAudio],
    [text("sa\n...(truncated)..."), { ...caption, text: "ca\n...(truncated)..." }, firstAudio],
  ]);
});

it.each([
  ["original tail", 1],
  ["different tail", 2],
] as const)("compares complete delivery-mirror text before display capping (%s)", (tail, count) => {
  const messages = [
    assistant([text("Shared preview: original tail")], { __openclaw: { id: "source" } }),
    assistant([text(`Shared preview: ${tail}`)], {
      provider: "openclaw",
      model: "delivery-mirror",
      openclawDeliveryMirror: { kind: "channel-final", sourceAssistantMessageId: "source" },
    }),
  ];
  const displayed = projectStable(messages, { maxChars: 8 });
  expect(displayed).toHaveLength(count);
  for (const message of displayed) {
    expect(message.content).toEqual([text("Shared p\n...(truncated)...")]);
  }
});

it("restores widgets from Claude CLI results coalesced into the tool-call message", () => {
  const widget = { kind: "canvas", presentation: { target: "assistant_message" } };
  const result = JSON.stringify({ ...widget, view: { id: "cv_cli", url: "/cv_cli" } });
  const call = { type: "toolcall", id: "toolu_1", name: "mcp__openclaw__show_widget" };
  const messages = [
    assistant([call, { type: "tool_result", tool_use_id: "toolu_1", content: [text(result)] }], {}),
    assistant([{ type: "thinking", thinking: "", signature: "sig" }], {}),
    assistant([text("Done.")], {}),
  ];
  expect(augmentChatHistoryWithCanvasBlocks(messages)[2]).toMatchObject({
    content: [text("Done."), { type: "canvas", preview: { viewId: "cv_cli", url: "/cv_cli" } }],
  });
  const parallelResult = { type: "tool_result", tool_use_id: "toolu_2", content: [text("ok")] };
  const parallel = [...messages.slice(0, 2), { role: "user", content: [parallelResult] }];
  expect(augmentChatHistoryWithCanvasBlocks([...parallel, messages[2]])[3]).toMatchObject({
    content: [text("Done."), { type: "canvas", preview: { viewId: "cv_cli" } }],
  });
  const earlier = assistant([text("Earlier answer.")], {});
  const unanswered = augmentChatHistoryWithCanvasBlocks([earlier, ...messages.slice(0, 2)]);
  expect(unanswered[0]).toBe(earlier);
  expect(unanswered[2]).toMatchObject({
    content: [{ type: "thinking" }, { type: "canvas", preview: { viewId: "cv_cli" } }],
  });
  const nextAnswer = assistant([text("Next answer.")], {});
  const interrupted = augmentChatHistoryWithCanvasBlocks([
    ...messages.slice(0, 2),
    { role: "user", content: "Next question." },
    nextAnswer,
  ]);
  expect(interrupted[1]).toMatchObject({
    content: [{ type: "thinking" }, { type: "canvas", preview: { viewId: "cv_cli" } }],
  });
  expect(interrupted[3]).toBe(nextAnswer);
});

it("retains the browser download outcome without a local path", () => {
  const browserResult = (details: object) => toolResult("browser", { details });
  expect(
    sanitizeChatHistoryMessages(toolRows(browserResult({ download: { path: "/tmp/report.pdf" } }))),
  ).toEqual(toolRows(browserResult({ browserDownload: true })));
});

const hostTab = { targetId: "tab-1", target: "host", profile: "work" };
const nodeTab = { ...hostTab, target: "node", node: "node-1" };
const boundedTab = {
  targetId: "x".repeat(128),
  target: "node",
  profile: "p".repeat(128),
  node: "n".repeat(256),
  url: "u".repeat(2047),
  title: "t".repeat(511),
};
it.each([
  { browserTab: { ...hostTab, url: 42, title: [], extra: "drop" }, expected: hostTab },
  {
    browserTab: {
      ...boundedTab,
      url: boundedTab.url + "😀",
      title: boundedTab.title + "😀",
      extra: "drop",
    },
    expected: boundedTab,
  },
  ...[
    { ...hostTab, target: "sandbox" },
    { ...hostTab, target: "node" },
    { ...hostTab, node: "node-1" },
    { ...nodeTab, targetId: " padded " },
    { ...nodeTab, targetId: "x".repeat(129) },
    { ...nodeTab, targetId: "" },
    { ...nodeTab, profile: "p".repeat(129) },
  ].map((browserTab) => ({ browserTab, expected: undefined })),
])(
  "preserves complete browser routes and bounded display fields (%j)",
  ({ browserTab, expected }) => {
    const block = (tab: unknown) =>
      toolResult("browser", tab ? { details: { browserTab: tab } } : {});
    expect(sanitizeChatHistoryMessages(toolRows(block(browserTab)))).toEqual(
      toolRows(block(expected)),
    );
  },
);

it.each([
  { authorizationUrl: "https://auth.example.test/signin", shown: true },
  { authorizationUrl: "javascript:alert(1)", shown: false },
])("keeps only web MCP sign-in links for the Control UI (%j)", ({ authorizationUrl, shown }) => {
  const mcpConnect = { serverName: "tracker", authorizationUrl };
  const block = (details?: unknown) =>
    toolResult("tracker__list_issues", details ? { details } : {});
  expect(sanitizeChatHistoryMessages(toolRows(block({ mcpConnect, extra: "drop" })))).toEqual(
    toolRows(block(shown ? { mcpConnect } : undefined)),
  );
});

it("keeps a node permission refusal so reopened chats can still explain it", () => {
  const permissionMissing = {
    capabilities: ["screenRecording"],
    state: "denied",
    nodeId: "node-1",
    command: "screen.snapshot",
    nodeName: "Workshop",
  };
  const block = (details: object) => toolResult("nodes", { details });
  expect(
    sanitizeChatHistoryMessages(toolRows(block({ permissionMissing, error: "drop" }))),
  ).toEqual(toolRows(block({ permissionMissing })));
});

it("keeps the local exec destination through history projection but not for pending approval", () => {
  const row = (status: string) => ({
    role: "toolResult",
    toolName: "exec",
    toolCallId: status,
    content: [text("output")],
    details: { status, host: "gateway", approvalNote: { decision: "deny", text: "Old note" } },
  });
  const [failed, pending, background, bound] = projectStable([
    row("failed"),
    row("approval-pending"),
    { ...row("background"), details: { status: "running", sessionId: "calm-reef" } },
    {
      ...row("completed"),
      toolName: "node_exec",
      details: { status: "completed", nodeId: "ssh:Lab" },
    },
  ]);
  expect(bound?.details).toMatchObject({ nodeId: "ssh:Lab" });
  expect(failed?.details).toEqual({ host: "gateway", status: "failed" });
  expect(pending?.details).toBeUndefined();
  expect(background?.details).toEqual({ status: "running" });
});

const execStatus = {
  exitCode: 7,
  durationMs: 12.5,
  cwd: "/workspace",
  ok: false,
  timedOut: true,
  code: "SYSTEM_RUN_DENIED",
  bridgeDispatchStarted: true,
};
it.each([
  ["exec", { ...execStatus, sessionKey: "agent:helper:main" }, {}],
  ["exec", {}, { exitCode: Number.NaN, durationMs: Infinity, sessionKey: " padded ", ok: "true" }],
  [
    "exec",
    {},
    {
      exitCode: "0",
      durationMs: -Infinity,
      sessionKey: "s".repeat(33),
      ok: 1,
      timedOut: "true",
      code: "EACCES",
      bridgeDispatchStarted: "true",
    },
  ],
] as const)(
  "preserves valid %s status and strips malformed fields (%j, %j)",
  (toolName, valid, invalid) => {
    const result = toolResult(toolName, { content: "done", details: { ...valid, changed: true } });
    expect(
      sanitizeChatHistoryMessages(
        toolRows({ ...result, details: { ...result.details, ...invalid } }),
        32,
      ),
    ).toEqual(toolRows(result));
  },
);

it.each([{ maxChars: 32 }, { maxChars: 8_000, toolResultMaxChars: 32 }])(
  "caps nested output once, preserves literal text, and removes private media (%j)",
  (options) => {
    const output = " \n[[reply_to_current]] <tag>\r\n" + "x".repeat(20_000) + "  \n";
    const metadata = {
      id: "nested-output",
      toolOutput: { source: "execution", modelInput: "unverified" },
    };
    const result = toolResult("exec", { toolCallId: "nested-call", isError: true });
    const message = assistant(
      [
        {
          ...result,
          text: output,
          content: [text(output), { type: "image", data: "aW1hZ2U=", path: "/private/image.png" }],
        },
      ],
      { __openclaw: metadata },
    );
    expectSanitized(
      message,
      assistant(
        [
          {
            ...result,
            content: [text(output.slice(0, 32)), { type: "image", omitted: true, bytes: 5 }],
          },
        ],
        {
          __openclaw: {
            ...metadata,
            truncated: true,
            reason: "display-cap",
            truncatedField: "activity",
          },
        },
      ),
      options.maxChars,
      options,
    );
  },
);

it("retains complete structured tool previews and tool arguments under a smaller text cap", () => {
  const payload = JSON.stringify({ view: { title: "x".repeat(3_000) } });
  const call = { type: "toolCall", id: "structured", name: "exec", arguments: { input: payload } };
  const readText = vi.fn(() => payload);
  const output = Object.defineProperty(text(payload), "text", { get: readText });
  const result = { type: "toolResult", toolCallId: "structured", content: [output] };
  const messages = [
    { role: "toolResult", content: result.content },
    { role: "assistant", content: [call, result] },
  ];
  const projected = sanitizeChatHistoryMessages(messages, 8_000, { toolResultMaxChars: 2_000 });
  expect(readText).toHaveBeenCalledTimes(2);
  expect(projected).toEqual(messages);
});

const user = userRow("hello", { seq: 1 });
const failed = assistant([], {
  stopReason: "error",
  errorMessage: "model unavailable",
  __openclaw: { id: "failed", seq: 2, runId: "run-a" },
});
const tool = { type: "toolCall", id: "partial-call", name: "read", arguments: {} };
const answer = assistant([text("Recovered answer")], {
  stopReason: "stop",
  __openclaw: { id: "answer", seq: 3, runId: "run-a" },
});
const terminal = (runId = "run-a") => ({
  role: "custom",
  customType: "run-failed-before-reply",
  content: "Recovery exhausted.",
  details: { runId },
  __openclaw: { id: "terminal-" + runId, seq: 10, runId },
});
it("separates background deliveries from the yielded reply that actually stopped", () => {
  const report = (runId: string, backgroundDelivery?: true) => ({
    ...terminal(runId),
    details: { runId, childRunId: "child-review", backgroundDelivery, error: "PRIVATE_DIAGNOSTIC" },
  });
  const rows = projectStable([
    report("subagent-delivery-failure:child-review:1"),
    report("batched-wake", true),
    report("yielded-request"),
    terminal("subagent-delivery-failure:user-supplied:1"),
  ]);
  expect(rows.map((row) => row.customType)).toEqual([
    "subagent-delivery-failed",
    "subagent-delivery-failed",
    "run-failed-before-reply",
    "run-failed-before-reply",
  ]);
  expect(rows.flatMap((row) => readRunFailureNotice(row)?.runId ?? [])).toEqual([
    "yielded-request",
    "subagent-delivery-failure:user-supplied:1",
  ]);
  expect(JSON.stringify(rows)).not.toContain("PRIVATE_DIAGNOSTIC");
});

it.each([undefined, "", "   ", "Desktop-specific failure details"])(
  "preserves shared failure text while projecting desktop notice %j",
  (desktopNotice) => {
    const receipt = {
      ...terminal(),
      details: { runId: "run-a", desktopNotice },
    };
    const [projected] = projectChatDisplayMessages([receipt]);
    if (!projected) {
      throw new Error("Expected the failure receipt to remain in chat history");
    }
    expect(projected).toMatchObject({
      content: "Recovery exhausted.",
      openclawRunError: {
        runId: "run-a",
        summary: "Recovery exhausted.",
      },
    });
    if (desktopNotice?.trim()) {
      expect(projected.openclawRunError).toHaveProperty("desktopSummary", desktopNotice);
    } else {
      expect(projected.openclawRunError).not.toHaveProperty("desktopSummary");
    }
  },
);

it("restores the Ollama startup guidance over a saved model-unavailable card", () => {
  const [row] = projectStable([
    {
      ...terminal(),
      content: "Ollama isn’t responding. Check that it’s running.",
      details: {
        runId: "run-a",
        summaryAsTitle: true,
        cause: { provider: "ollama", failoverReason: "route_unavailable" },
        presentation: { title: "Model unavailable", recoveries: ["choose_model"] },
      },
    },
  ]);
  expect(readRunFailureNotice(row)?.presentation).toEqual({
    title: "Ollama isn’t responding.",
    description: "Check that it’s running.",
    recoveries: ["retry"],
  });
});

describe("recoverable oversized workspace receipts", () => {
  const fallback = "Your request couldn't be completed.";
  const archivePath = `private-fixture/${"archive-".repeat(40)}.tgz`;
  const prefix = "Cloud workspace result is too large: ";
  const suffix =
    "The selected file is preserved outside workspace synchronization. Repeat for another selected file if the remaining payload is still too large.";
  const full = [
    prefix + archivePath,
    "The file limit is 64 MiB. Move this file outside the workspace or reduce its size, then retry.",
    "Pending workspace changes were preserved. Ask a Gateway administrator to run:",
    `openclaw sandbox recover --session fixture-session --path '${archivePath}'`,
    "Run this command in Bash or zsh on the Gateway host, then retry the session.",
    suffix,
  ].join(" ");
  const clipped = truncateSessionRunError(full, 512);
  const serialized = sanitizeSessionRunError(String(new Error(full)));
  const project = (error: string, content = fallback, details: Record<string, unknown> = {}) =>
    projectStable([{ ...terminal(), content, details: { runId: "run-a", error, ...details } }])[0];

  it.each([
    ["unclipped", full],
    ["clipped", clipped],
    ["serialized", serialized],
    ["clipped serialized", truncateSessionRunError(serialized, 512)],
  ])("shows only the safe size and recovery steps for the %s receipt", (_label, error) => {
    const row = project(error);
    const notice = readRunFailureNotice(row, { audience: "desktop" });
    expect(notice).toEqual({
      runId: "run-a",
      summary:
        "A workspace file exceeds the 64 MiB limit.\n" +
        "Your pending workspace changes were preserved. Ask a Gateway administrator to recover the file, then retry this session.",
      summaryAsTitle: true,
      presentation: {
        title: "A workspace file exceeds the 64 MiB limit.",
        description:
          "Your pending workspace changes were preserved. Ask a Gateway administrator to recover the file, then retry this session.",
      },
    });
    expect(JSON.stringify(row)).not.toMatch(/private-fixture|openclaw sandbox|fixture-session/);
  });

  it("keeps the existing notice when recovery was not offered or another summary was selected", () => {
    expect(clipped).toContain(" ... ");
    expect(clipped).not.toContain("openclaw sandbox recover");
    const read = (row: unknown) => readRunFailureNotice(row, { audience: "desktop" })?.summary;
    expect(read(project(prefix + archivePath))).toBe(fallback);
    expect(read(project(`Other: ${full}`))).toBe(fallback);
    expect(read(project("Cloud workspace staged result exceeds its byte limit: " + suffix))).toBe(
      fallback,
    );
    expect(read(project(clipped, "Operator notice."))).toBe("Operator notice.");
    expect(read(project(clipped, fallback, { summaryAsTitle: true }))).toBe(fallback);
    const [existing] = projectStable([
      {
        ...terminal(),
        content: fallback,
        details: { runId: "run-a", error: clipped },
        openclawRunError: { runId: "run-a", summary: fallback },
      },
    ]);
    expect(read(existing)).toBe(fallback);
    expect(
      read(project(clipped, fallback, { cause: { provider: "fixture", failoverReason: "auth" } })),
    ).toBe(fallback);
    expect(read(project(clipped, fallback, { desktopNotice: "Desktop notice." }))).toBe(
      "Desktop notice.",
    );
  });
});

const projectedIds = (messages: unknown[]) =>
  projectChatDisplayMessages(messages).map((message) => message["__openclaw"]);

it.each(["length", "stop"])("hides empty %s attempts", (stopReason) => {
  const empty = assistant([text("")], { stopReason, __openclaw: { runId: "run-empty" } });
  const thinking = { ...empty, content: [text(""), { type: "thinking", thinking: "" }] };
  const toolMessage = assistant([tool], { stopReason });
  expect(projectStable([user, empty, thinking, toolMessage, answer])).toEqual([
    user,
    toolMessage,
    answer,
  ]);
  expect(projectStable([empty], { assistantErrorPending: true })).toEqual([]);
});

it.each(["length", "stop"])("retains keyed commentary from a %s attempt", (stopReason) => {
  const commentary = assistant([phasedText("Running it now.", "commentary")], { stopReason });
  const options = { includeCommentaryFallbacks: true };
  const projected = projectStable([user, commentary, terminal()], options);
  expect(projected).toHaveLength(3);
  expect(projected[1]).toMatchObject({
    content: [text("Running it now.")],
    openclawStreamFallback: { source: "segment", itemId: "commentary" },
  });
  expect(readRunFailureNotice(projected[2])).toEqual({
    runId: "run-a",
    summary: "Recovery exhausted.",
  });
  expect(projectStable([commentary])).toEqual([]);
  expect(projectStable([{ ...commentary, display: false }], options)).toEqual([]);
  expect(projectChatDisplayMessage({ ...commentary, display: false }, options)).toBeUndefined();
  expect(
    projectStable([assistant([phasedText("", "commentary")], { stopReason })], options),
  ).toEqual([]);
});

it.each([
  ["length", undefined],
  ["length", false],
  ["length", true],
  ["stop", undefined],
  ["stop", false],
  ["stop", true],
] as const)("honors source silence before %s commentary (display=%s)", (stopReason, display) => {
  const progress = "Running it now.";
  const final = phasedText("NO_REPLY", "final_answer");
  const source = assistant([phasedText(progress, "commentary"), final], {
    stopReason,
    ...(display === undefined ? {} : { display }),
  });
  const expected =
    display === true
      ? [
          {
            role: "assistant",
            content: [text(progress)],
            openclawStreamFallback: {
              source: "segment",
              itemId: "commentary",
              replacementText: progress,
            },
          },
          { ...source, content: [final] },
        ]
      : [];
  for (const assistantErrorPending of [false, true]) {
    expect(
      projectStable([source], { includeCommentaryFallbacks: true, assistantErrorPending }),
    ).toEqual(expected);
  }
});

it("drops invisible assistant attempts without pending recovery", () => {
  const emptyAttempt = (id: string, stopReason: "length" | "stop") =>
    assistant([text(""), { type: "thinking", thinking: "" }], {
      stopReason,
      __openclaw: { id, runId: "run-empty" },
    });
  expect(
    projectStable([
      user,
      emptyAttempt("empty-primary", "length"),
      emptyAttempt("empty-fallback", "stop"),
      assistant([text("model-only")], { stopReason: "stop", openclawDisplayContent: [] }),
    ]),
  ).toEqual([user]);
});

it.each([false, true])(
  "retains completed material without settling pending recovery (earlier page=%s)",
  (assistantErrorPending) => {
    const reasoning = assistant([{ type: "thinking", thinking: "Compare the evidence." }], {
      stopReason: "stop",
      __openclaw: { id: "reasoning", runId: "run-a" },
    });
    const progress = "Checking the evidence.";
    const commentary = assistant([phasedText(progress, "commentary")], {
      stopReason: "length",
      __openclaw: { id: "commentary", runId: "run-a" },
    });
    const input = [
      ...(assistantErrorPending ? [] : [failed]),
      reasoning,
      commentary,
      ...["stop", "length"].map((stopReason) =>
        assistant([text(" "), { type: "thinking", thinking: "" }], { stopReason }),
      ),
    ];
    const original = structuredClone(input);
    const projected = projectChatDisplayMessagesWithState(input, {
      assistantErrorPending,
      includeCommentaryFallbacks: true,
    });
    expect(projected).toMatchObject({
      messages: [
        reasoning,
        {
          content: [text(progress)],
          __openclaw: commentary["__openclaw"],
          openclawStreamFallback: { source: "segment", itemId: "commentary" },
        },
      ],
      assistantErrorPending: true,
      assistantErrorRecoveryObserved: false,
    });
    expect(projectChatDisplayMessages(projected.messages)).toEqual(projected.messages);
    expect(input).toEqual(original);
  },
);

const legacyGuidance = "The provider stopped this request as a safety precaution (misalignment).";
it.each([
  [{ errorCode: "misalignment_policy_violation" }, legacyGuidance],
  [
    { diagnostics: [{ type: "provider_refusal", details: { category: "misalignment" } }] },
    "Chat stopped as a precaution. Review the findings, or reset the chat (Reset chat in the review dialog, or /reset in a chat channel).",
  ],
] as const)("preserves guidance with empty and partial replies (%j)", (error, expected) => {
  for (const content of [[], [text("Partial reply")]]) {
    const message = {
      ...failed,
      __openclaw: { id: "legacy", seq: 2 },
      ...error,
      content,
      errorMessage: "PRIVATE_PROVIDER_DETAIL",
      errorBody: '{"misalignment":{"detailed_explanation":"PRIVATE_FINDINGS ... [truncated]',
    };
    const messages = projectStable([user, message]);
    expect(messages.at(-1)).toMatchObject({
      stopReason: "error",
      content: [text([expected, ...content.map((part) => part.text)].join("\n\n"))],
    });
    expect(JSON.stringify(messages)).not.toContain("PRIVATE_");
  }
});

it.each([
  { content: [tool] },
  { content: [phasedText("PRIVATE_COMMENTARY", "commentary")] },
  { content: [phasedText("Partial reply ".repeat(700), "final_answer")] },
  { content: "Partial reply" },
  { content: [], text: "Partial reply" },
])("retains safe incomplete-tool guidance (%j)", (partial) => {
  const message = {
    ...failed,
    ...partial,
    __openclaw: { id: "legacy", seq: 2 },
    errorCode: "incomplete_tool_call",
    errorMessage: "PRIVATE_PROVIDER_DETAIL",
  };
  const messages = projectStable([user, message]);
  expect(messages.at(-1)).toHaveProperty("stopReason", "error");
  const serialized = JSON.stringify(messages);
  expect(serialized).toContain(
    "Some actions may have completed; check their results before continuing.",
  );
  expect(serialized).not.toContain("PRIVATE_PROVIDER_DETAIL");
  expect(serialized).not.toContain("PRIVATE_COMMENTARY");
  expect(serialized.split("The task couldn't finish.")).toHaveLength(2);
  if (JSON.stringify(partial).includes("Partial reply")) {
    expect(serialized).toContain("Partial reply");
  }
  if (JSON.stringify(partial).includes("partial-call")) {
    expect(serialized).toContain("partial-call");
  }
});

it("shows one settled notice while preserving each attempt's partial output", () => {
  const partial = { ...failed, text: "", content: [text("The first step completed.")] };
  const empty = { ...failed, __openclaw: { id: "failed-again", seq: 3, runId: "run-a" } };
  const receipt = {
    role: "custom",
    customType: "run-failed-before-reply",
    content: "The request failed after retries.",
    details: { runId: "run-a", error: "PRIVATE_PROVIDER_ERROR" },
    __openclaw: { id: "receipt", seq: 4 },
  };
  const raw = [user, partial, empty, receipt];
  const projected = projectStable(raw);
  expect(projected.map((message) => readRunFailureNotice(message)).filter(Boolean)).toEqual([
    { runId: "run-a", summary: "The request failed after retries." },
  ]);
  expect(projected.filter((message) => message.role === "assistant")).toEqual([
    { ...partial, stopReason: undefined, errorMessage: undefined },
  ]);
  expect(projected.at(-1)).toMatchObject({ role: "custom", content: receipt.content });
  expect(JSON.stringify(projected)).not.toContain("PRIVATE_PROVIDER_ERROR");
});

it.each([
  { content: [{ type: "image", url: "/media/proof.png", mimeType: "image/png" }] },
  { content: [tool] },
])("keeps structured partial output separate from its final notice: %j", ({ content }) => {
  const projected = projectChatDisplayMessages([{ ...failed, content }, terminal()]);
  expect(projected).toHaveLength(2);
  expect(projected[0]).toMatchObject({ role: "assistant", content });
  expect(projected[0]).not.toHaveProperty("openclawRunError");
  expect(projected[0]).not.toHaveProperty("stopReason");
  expect(readRunFailureNotice(projected[1])?.runId).toBe("run-a");
  let state = createSessionProjection({ sessionKey: "agent:main:split" }, projected);
  for (const message of projected) {
    state = projectLiveSessionMessage(state, message);
  }
  expect(state.messages).toEqual(projected);
});

it("retires repeated non-visible failed attempts after their run answers", () => {
  const failures = Array.from({ length: 4 }, (_, attempt) => ({
    ...failed,
    content: [{ type: "input_text", text: STREAM_ERROR_FALLBACK_TEXT }],
    __openclaw: { ...failed["__openclaw"], id: "attempt-" + attempt, seq: attempt + 2 },
  }));
  const final = { ...answer, __openclaw: { ...answer["__openclaw"], seq: 6 } };
  const raw = [user, ...failures, final];
  expect(projectStable(raw)).toEqual([user, final]);
});

it.each([false, true])(
  "keeps same-run recovery across hidden internal continuations (overflow=%s)",
  (overflow) => {
    const failure = overflow
      ? {
          ...failed,
          content: [
            text(
              "Context overflow: prompt too large for the model. Try /reset (or /new) to start a fresh session, or use a larger-context model.",
            ),
          ],
        }
      : failed;
    const continuation = {
      role: "user",
      content: "Continue from the current transcript.",
      provenance: { kind: "internal_system" },
      display: false,
    };
    const raw = [user, failure, continuation, answer];
    expect(projectStable(raw)).toEqual([user, answer]);
    expect(
      projectedIds([
        user,
        failure,
        continuation,
        { ...answer, __openclaw: { ...answer["__openclaw"], runId: "other" } },
      ]),
    ).not.toContainEqual(failed["__openclaw"]);
  },
);

it("repairs only matching attempts when run identities interleave", () => {
  const other = terminal("run-b");
  expect(projectedIds([user, failed, other, answer])).toEqual([
    user["__openclaw"],
    other["__openclaw"],
    answer["__openclaw"],
  ]);
});

it("retains safe failure guidance alongside partial output", () => {
  const projected = projectChatDisplayMessage(
    assistant([text("The first step completed.")], {
      stopReason: "error",
      errorMessage: "429: PRIVATE_CANARY",
      errorBody: "PRIVATE_BODY",
    }),
  );
  expect(projected).toMatchObject({
    content: [
      text(
        "⚠️ The AI service needs a short break. Please try again in a few minutes.\n\nThe first step completed.",
      ),
    ],
  });
  expect(JSON.stringify(projected)).not.toContain("PRIVATE_");
  expect(projected).not.toHaveProperty("errorBody");
  expect(projectChatDisplayMessage(projected)).toEqual(projected);
});

it("keeps preserved catalog tool outputs recoverable in history and complete on full read", () => {
  const fullText = `BEGIN\n${"line\n".repeat(160)}END`;
  const preserved = (id: string, textValue: string, truncated?: true) => ({
    role: "assistant",
    content: [text(`Tool result\n\n${textValue}`)],
    __openclaw: {
      id,
      catalogDisplay: {
        type: "toolResult",
        toolName: "read",
        toolCallId: `call-${id}`,
        ...(truncated ? { truncated: true } : {}),
      },
    },
  });
  const complete = preserved("saved-complete", fullText);
  const partialLong = preserved("saved-partial-long", fullText, true);
  const partialShort = preserved("saved-partial-short", "Only retained", true);

  const [historyComplete, historyPartialLong, historyPartialShort] = projectChatDisplayMessages([
    complete,
    partialLong,
    partialShort,
  ]);
  expect(historyComplete).toMatchObject({
    __openclaw: {
      id: "saved-complete",
      catalogSource: true,
      truncated: true,
      reason: "display-cap",
      truncatedField: "activity",
    },
    content: [{ type: "toolResult", content: [text(`${fullText.slice(0, 499)}…`)] }],
  });
  expect(historyComplete).not.toHaveProperty("__openclaw.catalogTruncated");
  expect(historyPartialLong).toMatchObject({
    __openclaw: {
      id: "saved-partial-long",
      catalogSource: true,
      catalogTruncated: true,
      truncated: true,
      reason: "display-cap",
      truncatedField: "activity",
    },
  });
  expect(historyPartialShort).toMatchObject({
    __openclaw: {
      id: "saved-partial-short",
      catalogSource: true,
      catalogTruncated: true,
    },
    content: [{ type: "toolResult", content: [text("Only retained")] }],
  });
  expect(historyPartialShort).not.toHaveProperty("__openclaw.truncated");

  const fullComplete = projectChatDisplayMessage(complete, {
    fullCatalogOutput: true,
    maxChars: 10_000,
  });
  expect(fullComplete).toMatchObject({
    __openclaw: { id: "saved-complete", catalogSource: true },
    content: [{ type: "toolResult", content: [text(fullText)] }],
  });
  expect(fullComplete).not.toHaveProperty("__openclaw.catalogTruncated");
  expect(fullComplete).not.toHaveProperty("__openclaw.truncated");

  const fullCapped = projectChatDisplayMessage(complete, { fullCatalogOutput: true, maxChars: 5 });
  expect(fullCapped).toMatchObject({
    __openclaw: {
      id: "saved-complete",
      catalogSource: true,
      truncated: true,
      reason: "display-cap",
      truncatedField: "activity",
    },
    content: [{ type: "toolResult", content: [text("BEGIN")] }],
  });
  expect(fullCapped).not.toHaveProperty("__openclaw.catalogTruncated");

  const fullPartialLong = projectChatDisplayMessage(partialLong, {
    fullCatalogOutput: true,
    maxChars: 10_000,
  });
  expect(fullPartialLong).toMatchObject({
    __openclaw: { id: "saved-partial-long", catalogSource: true, catalogTruncated: true },
    content: [{ type: "toolResult", content: [text(fullText)] }],
  });
  expect(fullPartialLong).not.toHaveProperty("__openclaw.truncated");

  const fullPartialShort = projectChatDisplayMessage(partialShort, {
    fullCatalogOutput: true,
    maxChars: 10_000,
  });
  expect(fullPartialShort).toMatchObject({
    __openclaw: { id: "saved-partial-short", catalogSource: true, catalogTruncated: true },
    content: [{ type: "toolResult", content: [text("Only retained")] }],
  });
  expect(fullPartialShort).not.toHaveProperty("__openclaw.truncated");
});
