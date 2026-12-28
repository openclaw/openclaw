import { expect, it } from "vitest";
import { HEARTBEAT_PROMPT, INTERNAL_WAKE_TRANSCRIPT_PROMPTS } from "../auto-reply/heartbeat.js";
import { composeTranscriptDisplay } from "../chat/transcript-display-position.js";
import { MESSAGE_TOOL_DELIVERY_HINTS } from "../plugin-sdk/message-tool-delivery-hints.js";
import { annotateInterSessionPromptText } from "../sessions/input-provenance.js";
import { STATE_CONTENTION_DIAGNOSTIC } from "../sessions/session-run-error-presentation.js";
import { buildPersistedUserTurnMessage } from "../sessions/user-turn-transcript.message.js";
import { projectChatDisplayMessages } from "./chat-display-projection.js";
import { projectPendingInputMessage } from "./server-methods/chat-pending-inputs.js";
import { assistantTextMessage } from "./session-history-fixtures.test-support.js";
import { projectSessionMessagePayload } from "./session-transcript-message.js";

const internalContext = (text: string) =>
  ["<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>", text, "<<<END_OPENCLAW_INTERNAL_CONTEXT>>>"].join("\n");
const userTextMessage = (text: string, seq = 1) => ({
  role: "user",
  content: [{ type: "text", text }],
  __openclaw: { seq },
});
const internalMessage = (text: string, sourceTool: string, seq = 1) => ({
  ...userTextMessage(text, seq),
  provenance: { kind: "internal_system", sourceTool },
});
const mediaMessage = (text: string, seq: number, url: string) => ({
  ...assistantTextMessage(text, seq),
  content: [
    { type: "text", text },
    { type: "image", source: { type: "url", url } },
  ],
});
const expectProjection = (
  messages: unknown[],
  expected: unknown[],
  options?: Parameters<typeof projectChatDisplayMessages>[1],
) => expect(projectChatDisplayMessages(messages, options)).toEqual(expected);

it.each(["reviewer", "legacy-plugin"])("projects %s steering only on request", (pluginId) => {
  const legacy = pluginId === "legacy-plugin";
  const metadata = { pluginId, ...(legacy ? {} : { pluginName: "Review Helper" }) };
  const displayText = "Use the smaller change.";
  const steering = {
    ...internalMessage(`Private prefix.\n\n${displayText}`, `plugin:${pluginId}`),
    display: false,
    __openclaw: {
      seq: 2,
      ...(legacy ? {} : { pluginSteering: { ...metadata, displayText } }),
    },
  };
  const original = structuredClone(steering);
  const rows = [
    steering,
    { ...steering, provenance: { kind: "internal_system", sourceTool: "exec" } },
    { ...steering, provenance: { kind: "internal_system", sourceTool: "plugin:" } },
    { ...steering, provenance: { kind: "external_user", sourceTool: `plugin:${pluginId}` } },
    { ...steering, role: "assistant" },
  ];
  expectProjection(rows, []);
  expectProjection(rows, [], { includePluginSteering: false });
  expect(projectChatDisplayMessages(rows, { includePluginSteering: true })).toMatchObject([
    {
      role: "user",
      display: true,
      content: legacy ? steering.content : [{ type: "text", text: displayText }],
      __openclaw: { pluginSteering: metadata },
    },
  ]);
  expect(steering).toEqual(original);
  const [capped] = projectChatDisplayMessages([steering], {
    includePluginSteering: true,
    maxChars: 8,
  });
  expect(capped).not.toHaveProperty(["__openclaw", "pluginSteering", "displayText"]);
});

it("hides tool handoff resumes from history, live, and pending chat but keeps plugin events", () => {
  const event = (sourceTool: string, text: string) =>
    buildPersistedUserTurnMessage({
      text,
      timestamp: 2,
      provenance: { kind: "internal_system", sourceTool },
    });
  const resume = event(
    "tool_handoff",
    'Plugin reload result: {"ok":false,"error":"denied","code":"INVALID_REQUEST"}\n' +
      "Continue the original task in this conversation. Do not repeat a completed operation.",
  );
  const pluginEvent = event("plugin", "Discord presence changed to idle.");
  const answer = assistantTextMessage("The reload was refused; nothing changed.", 3);
  expect(projectChatDisplayMessages([resume, pluginEvent, answer])).toMatchObject([
    { role: "user", content: pluginEvent.content },
    { role: "assistant", content: answer.content },
  ]);
  const live = (message: unknown) =>
    projectSessionMessagePayload({ message, sessionKey: "agent:main:main" }).payload;
  expect(live(resume)).toBeUndefined();
  expect(live(pluginEvent)?.message).toMatchObject({ content: pluginEvent.content });
  const pending = (message: typeof resume) =>
    projectPendingInputMessage(
      { id: "event-1", runId: "event-run", message, acceptedAt: 2, state: "queued" },
      20_000,
      (projected) => projected,
    );
  expect(pending(resume)).toBeUndefined();
  expect(pending(pluginEvent)).toMatchObject({ content: pluginEvent.content });
});

it("carries only the tool handoff's source run to the reply without a display boundary", () => {
  const handoff = {
    ...userTextMessage("Private tool result"),
    provenance: { kind: "internal_system", sourceTool: "tool_handoff", runId: "ask" },
  };
  const reply = {
    ...assistantTextMessage("Finished", 2),
    __openclaw: { seq: 2, runId: "followup" },
  };
  expectProjection(
    [handoff, reply],
    [{ ...reply, __openclaw: { ...reply["__openclaw"], handoffSourceRunId: "ask" } }],
  );
});

it("hides attributed child coordination without hiding peer messages or parent answers", () => {
  const child = {
    role: "user",
    content: "Root accepted the unchanged child report.",
    provenance: {
      kind: "inter_session",
      sourceSessionKey: "agent:main:visible-worker",
      sourceTool: "  sessions_send\t",
      sourceRole: "subagent",
    },
  };
  const peer = {
    ...child,
    content: "Independent peer result.",
    provenance: { ...child.provenance, sourceRole: undefined },
  };
  const answer = assistantTextMessage("The regression is fixed; release checks remain.", 4);
  expectProjection(
    [child, { ...assistantTextMessage("No state changed.", 2), display: false }, peer, answer],
    [expect.objectContaining({ role: "assistant", content: peer.content }), answer],
  );
  expect(child.content).toBe("Root accepted the unchanged child report.");
});

it.each(["visible ask", ""])("strips legacy internal envelopes: %s", (visible) => {
  const answer = assistantTextMessage("visible answer", 2);
  expectProjection(
    [userTextMessage(`${internalContext("private payload")}\n\n${visible}`), answer],
    [...(visible ? [userTextMessage(visible)] : []), answer],
  );
});

it.each([
  [" exec ", "Exec completed (background-job, code 0) :: PRIVATE_COMMAND_OUTPUT"],
  ["subagent_announce", "private child announcement"],
  ["subagent_settle", "private child settlement"],
  ["image_generate", 'session_key: image_generate:task-123\npath="/private.png"'],
])("hides internal %s inputs without hiding authored outcomes", (sourceTool, text) => {
  const exec = sourceTool.trim() === "exec";
  const completion = {
    ...userTextMessage(text),
    provenance: {
      kind: exec ? "internal_system" : "inter_session",
      sourceTool,
    },
  };
  const original = structuredClone(completion);
  const controls = exec
    ? [
        { ...userTextMessage(text), provenance: { kind: "external_user" } },
        internalMessage("Gateway restarted during update.", "restart-sentinel"),
      ]
    : [];
  const answer = mediaMessage("Created.", 2, "/api/chat/media/outgoing/generated.png");
  const continued =
    sourceTool === "subagent_settle"
      ? { ...answer, __openclaw: { ...answer["__openclaw"], continuation: { source: "subagent" } } }
      : answer;
  expectProjection([completion, ...controls, answer], [...controls, continued]);
  expect(completion).toEqual(original);
});

it.each([
  ["heartbeat", { role: "user", content: [{ type: "text", text: HEARTBEAT_PROMPT }] }],
  ["exec completion", internalMessage("Exec completed (amber-ri, code 0) :: output", "exec", 2)],
])("keeps a %s boundary on a tool-shaped user row", (name, hidden) => {
  const toolResult = {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: "tool-1", content: "done" }],
    __openclaw: { seq: 3 },
  };
  const toolEnvelope = { ...userTextMessage("done", 5), toolCallId: "tool-1" };
  const answer = assistantTextMessage("Disk usage crossed 95 percent.", 4);
  for (const toolRow of [toolResult, toolEnvelope]) {
    expectProjection(
      [hidden, toolRow, answer],
      [
        {
          ...toolRow,
          __openclaw: {
            ...toolRow["__openclaw"],
            turnBoundary: true,
            ...(name === "heartbeat" ? {} : { continuation: { source: "exec" } }),
          },
        },
        answer,
      ],
    );
  }
});

it.each([
  ["exec", internalMessage("Exec completed (amber-ri, code 0) :: output", "exec", 3), true],
  ["restart", internalMessage("Gateway restarted; continue.", "restart", 3), true],
  [
    "subagent",
    {
      ...userTextMessage("child finished", 3),
      provenance: { kind: "inter_session", sourceTool: "subagent_settle" },
    },
    false,
  ],
  ["heartbeat", userTextMessage(HEARTBEAT_PROMPT, 3), true],
] as const)(
  "marks the row after a hidden %s wake as continuing or starting a turn",
  (source, wake, turnBoundary) => {
    const earlier = assistantTextMessage("long final answer", 2);
    const followUp = assistantTextMessage("should I fix points 1-4?", 4);
    expectProjection(
      [earlier, { ...wake, timestamp: 100 }, followUp],
      [
        earlier,
        {
          ...followUp,
          __openclaw: {
            seq: 4,
            ...(turnBoundary ? { turnBoundary: true } : {}),
            ...(source === "heartbeat" ? {} : { continuation: { source } }),
          },
        },
      ],
    );
  },
);

it.each([
  ["plugin", true],
  ["cron_execution", true],
  ["cron_failure_repair", true],
  ["cron", true],
  ["hook", true],
  ["plugin-command-schedule", true],
  ["session", true],
  ["session_state", true],
  ["plugin", false, "active-run"],
  [undefined, false],
  ["tool_handoff", false],
  ["plugin:reviewer", false],
] as const)(
  "hidden %s input starts a turn: %s",
  (sourceTool, boundary, steerTargetRunId?: string) => {
    const wake = {
      ...userTextMessage("Internal input"),
      ...(steerTargetRunId ? { __openclaw: { steerTargetRunId } } : {}),
      display: false,
      provenance: {
        kind: "internal_system",
        sourceTool,
        ...(sourceTool === "plugin" ? { internalPluginId: "reviewer" } : {}),
      },
    };
    const answer = assistantTextMessage("Check finished.", 2);
    expectProjection(
      [wake, answer],
      [boundary ? { ...answer, __openclaw: { seq: 2, turnBoundary: true } } : answer],
    );
  },
);

it("ends the human turn at an injected message before the wake output", () => {
  const wake = { ...internalMessage("Check queue", "plugin"), display: false };
  const notice = {
    ...assistantTextMessage("Independent notice", 2),
    provider: "openclaw",
    model: "gateway-injected",
  };
  const answer = assistantTextMessage("Queue checked", 3);
  expectProjection(
    [wake, notice, answer],
    [{ ...notice, __openclaw: { seq: 2, turnBoundary: true } }, answer],
  );
});

it.each(["no_r", "NO_R", "No_Repl"])("keeps ordinary %s replies visible", (text) => {
  const messages = [
    assistantTextMessage(text, 1),
    { role: "assistant", display: true, content: text },
  ];
  expectProjection(messages, messages);
});

it.each(Object.entries(INTERNAL_WAKE_TRANSCRIPT_PROMPTS))(
  "requires heartbeat context to hide a truncated reply after %s",
  (kind, marker) => {
    for (const prompt of [marker, `${MESSAGE_TOOL_DELIVERY_HINTS[0]} ${marker}`]) {
      const answer = { role: "assistant", display: true, content: "no_r" };
      expectProjection(
        [{ role: "user", content: prompt }, answer],
        kind === "heartbeat" ? [] : [{ ...answer, __openclaw: { turnBoundary: true } }],
      );
    }
  },
);

it("hides heartbeat prompt and ok acknowledgements from visible history", () => {
  const answer = assistantTextMessage("Disk usage crossed 95 percent.", 4);
  expectProjection(
    [
      userTextMessage(
        `${HEARTBEAT_PROMPT}\nWhen reading HEARTBEAT.md, use workspace file /tmp/HEARTBEAT.md (exact case). Do not read docs/heartbeat.md.`,
      ),
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "Checking the heartbeat." },
          { type: "text", text: "HEARTBEAT_OK" },
        ],
        __openclaw: { seq: 2 },
      },
      userTextMessage(HEARTBEAT_PROMPT, 3),
      answer,
    ],
    [{ ...answer, __openclaw: { seq: 4, turnBoundary: true } }],
  );
});

it.each([false, true])("preserves separate reasoning items after a heartbeat: %s", (heartbeat) => {
  const reasoning = ["first-item", "second-item"].map((itemId, index) => ({
    role: "assistant",
    content: [{ type: "thinking", thinking: "Checking the next step." }],
    stopReason: "stop",
    __openclaw: { id: itemId, seq: index + 2, runId: "run-1" },
  }));
  const answer = assistantTextMessage("Finished.", 4);
  expectProjection(
    [...(heartbeat ? [userTextMessage(HEARTBEAT_PROMPT)] : []), ...reasoning, answer],
    [
      heartbeat
        ? {
            ...reasoning[0],
            __openclaw: { id: "first-item", seq: 2, runId: "run-1", turnBoundary: true },
          }
        : reasoning[0],
      reasoning[1],
      answer,
    ],
  );
});

it.each([
  ["agent:main:main", "main"],
  ["legacy-session", undefined],
  [undefined, undefined],
] as const)(
  "uses structured forwarding provenance and preserves indentation: %s",
  (sourceSessionKey, agentId) => {
    const provenance = {
      kind: "inter_session" as const,
      sourceTool: "sessions_send",
      ...(sourceSessionKey ? { sourceSessionKey } : {}),
    };
    const body = "\n    indented body\n\n";
    const message = {
      role: "user",
      provenance,
      content: annotateInterSessionPromptText(body, {
        ...provenance,
        sourceSessionKey: "agent:other:main",
      }),
    };
    expect(projectChatDisplayMessages([message])).toStrictEqual([
      {
        ...message,
        role: "assistant",
        content: body,
        senderLabel: agentId ? `Forwarded from ${agentId}` : "Forwarded agent message",
        ...(sourceSessionKey
          ? { senderSession: { sessionKey: sourceSessionKey, ...(agentId ? { agentId } : {}) } }
          : {}),
      },
    ]);
  },
);

const jobId = "11111111-1111-4111-8111-111111111111";
const runId = "22222222-2222-4222-8222-222222222222";
const sessionKey = `agent:main:cron:${jobId}:run:${runId}`;
const provenance = {
  kind: "internal_system",
  sourceTool: "cron",
  jobId,
  runId,
  sourceSessionKey: sessionKey,
  sourcePromptPrefix: `[cron:${jobId} Old report]`,
};

it("keeps scheduled inputs quiet without hiding historical announcements, lookalikes, or delivered media", () => {
  const input = {
    ...userTextMessage("[cron:daily Daily check] Check the queue."),
    provenance: { ...provenance, sourceTool: "cron_execution" },
  };
  const announcement = {
    ...userTextMessage("The historical scheduled result is ready.", 2),
    provenance,
  };
  const human = {
    ...userTextMessage("[cron:daily Daily check] This is my example.", 3),
    provenance: { kind: "external_user", sourceTool: "cron_execution" },
  };
  const delivered = {
    ...mediaMessage("The new scheduled result is ready.", 4, "/api/chat/media/outgoing/report.png"),
    provenance: input.provenance,
  };
  const original = structuredClone(input);
  expectProjection(
    [input, announcement, human, delivered],
    [
      expect.objectContaining({ role: "assistant", content: announcement.content, provenance }),
      human,
      delivered,
    ],
    { resolveCronJobName: () => "Daily check" },
  );
  expectProjection([input], [], { resolveCronJobName: () => "Daily check" });
  expect(input).toEqual(original);
});

it("projects only recorded cron envelopes and current labels without changing model input", () => {
  const body = "Check the queue.\n    Keep indentation.";
  const renamedPrefix = `[cron:${jobId} Daily\nreport]]`;
  const retry = "[cron:literal example] Continue from the last result.";
  for (const [prefix, content, label, expected] of [
    [renamedPrefix, `${renamedPrefix} ${body}`, "Renamed report", body],
    [provenance.sourcePromptPrefix, retry, "Daily report", retry],
    [
      provenance.sourcePromptPrefix,
      [{ type: "text", text: `${provenance.sourcePromptPrefix} ${body}` }],
      undefined,
      [{ type: "text", text: body }],
    ],
  ] as const) {
    const message = {
      role: "user",
      provenance: { ...provenance, sourcePromptPrefix: prefix },
      content,
    };
    const original = structuredClone(message);
    expect(
      projectChatDisplayMessages([message], { resolveCronJobName: () => label }),
    ).toMatchObject([
      {
        role: "assistant",
        senderSession: { sessionKey, agentId: "main", label: label ?? "Automation" },
        content: expected,
      },
    ]);
    expect(message).toEqual(original);
  }
});

it.each(["state_contention", "unknown"])(
  "allowlists only certified presentation, never raw report diagnostics (%s)",
  (errorKind) => {
    const [result] = projectChatDisplayMessages([
      {
        role: "custom",
        customType: "run-failed-before-reply",
        content: "Public summary",
        details: {
          runId: "run-1",
          errorKind,
          error: "PRIVATE_ERROR_CANARY",
          diagnostic: "PRIVATE_DIAGNOSTIC_CANARY",
          path: "PRIVATE_PATH_CANARY",
        },
      },
    ]);
    expect(result).toMatchObject({ content: "Public summary", __openclaw: { runId: "run-1" } });
    if (errorKind === "state_contention") {
      expect(result).toHaveProperty("details", {
        errorKind,
        diagnostic: STATE_CONTENTION_DIAGNOSTIC,
      });
    } else {
      expect(result).not.toHaveProperty("details");
    }
    expect(JSON.stringify(result)).not.toContain("PRIVATE_");
  },
);

it("projects recorded subagent completions without exposing the private continuation", () => {
  const completion = { runId: "child-run", sessionKey: "agent:main:subagent:w", label: "W" };
  const input = buildPersistedUserTurnMessage({
    text: "PRIVATE CHILD RESULT",
    timestamp: 10,
    idempotencyKey: "completion-turn:user",
    provenance: {
      kind: "inter_session",
      sourceTool: "subagent_announce",
      sourceSessionKey: completion.sessionKey,
    },
    subagentCompletions: [completion],
    display: false,
  });
  const projected = projectChatDisplayMessages([input]);
  expect(projected).toMatchObject([
    {
      role: "assistant",
      phase: "commentary",
      subagentCompletions: [completion],
      runId: "completion-turn",
    },
  ]);
  expect(JSON.stringify(projected)).not.toContain("PRIVATE");
  expect(projectChatDisplayMessages(projected)).toEqual(projected);
  const settle = { ...input, provenance: { ...input.provenance, sourceTool: "subagent_settle" } };
  expect(projectChatDisplayMessages([settle])).toMatchObject([
    { subagentCompletions: [completion], __openclaw: { continuation: { source: "subagent" } } },
  ]);
  const at = (message: object, rawSeq: number, activity?: object) => ({
    ...message,
    __openclaw: {
      ...(message as Record<string, object>)["__openclaw"],
      id: rawSeq,
      transcriptPosition: { source: "reader-generation", rawSeq, activity },
    },
  });
  const positioned = projectChatDisplayMessages([
    at({ role: "assistant", content: "Before." }, 1),
    at(input, 2),
    at({ role: "assistant", content: "After." }, 3),
    at({ role: "toolResult", toolName: "read", content: "Nested." }, 4, {
      afterRawSeq: 1,
      scopeId: "nested-scope",
      startOrder: 0,
    }),
  ]);
  expect(
    composeTranscriptDisplay(positioned).map((m) => (m["__openclaw"] as { id: number }).id),
  ).toEqual([1, 4, 2, 3]);
  const collected = { ...completion, status: "done", result: "private-result".repeat(4_000) };
  const mixed = { completed: [collected], errors: [{ runId: "gone", error: "not_found" }] };
  const direct = projectChatDisplayMessages([
    {
      role: "toolResult",
      toolName: "agents_wait",
      toolCallId: "direct-collect",
      content: [{ type: "text", text: JSON.stringify(mixed) }],
      details: mixed,
    },
  ])[0]!;
  expect(direct.subagentCompletions).toEqual([completion]);
  expect(direct.subagentCollectionErrors).toBe(1);
  expect(JSON.stringify(direct)).not.toContain(collected.result);
  expect(projectChatDisplayMessages([direct])[0]?.subagentCompletions).toEqual([completion]);
});

it("keeps child chats out of completion notices without losing a parent continuation", () => {
  const interactive = {
    runId: "interactive-run",
    sessionKey: "agent:main:dashboard:ios-planning",
    label: "iOS planning",
  };
  const subagent = {
    runId: "subagent-run",
    sessionKey: "agent:main:subagent:review",
    label: "Release review",
  };
  const acpWorker = {
    runId: "acp-run",
    sessionKey: "agent:main:acp:verify",
    label: "Verify build",
    outcome: "failed" as const,
  };
  const pluginWorker = { runId: "plugin-run", sessionKey: "agent:main:plugin:verify" };
  const receipt = (
    id: string,
    completions: NonNullable<
      Parameters<typeof buildPersistedUserTurnMessage>[0]["subagentCompletions"]
    >,
  ) =>
    buildPersistedUserTurnMessage({
      text: "Private completion handoff.",
      timestamp: 10,
      idempotencyKey: `${id}:user`,
      provenance: {
        kind: "inter_session",
        sourceTool: "subagent_settle",
        sourceSessionKey: completions[0]!.sessionKey,
      },
      subagentCompletions: completions,
      display: false,
    });
  const onlyInteractive = receipt("interactive-only", [interactive]);
  const announce = {
    ...onlyInteractive,
    provenance: { ...onlyInteractive.provenance, sourceTool: "subagent_announce" },
  };
  const publish = (message: unknown) =>
    projectSessionMessagePayload({ message, sessionKey: "agent:main:main" }).payload?.message;
  expect(publish(announce)).toBeUndefined();
  const live = publish(onlyInteractive);
  expect(live).toMatchObject({
    subagentCompletions: [],
    __openclaw: { continuation: { source: "subagent" } },
  });
  expect(JSON.stringify(live)).not.toMatch(/iOS planning|Private completion handoff/);

  const mixed = receipt("mixed", [interactive, subagent, acpWorker, pluginWorker]);
  expect(projectChatDisplayMessages([announce, mixed])).toMatchObject([
    { role: "assistant", subagentCompletions: [subagent, acpWorker, pluginWorker] },
  ]);
});

it("hides sessions_send delivery failure notices from history, live, and pending chat without hiding human quotes", () => {
  const sendProvenance = {
    kind: "inter_session" as const,
    sourceSessionKey: "agent:main:dashboard:target",
    sourceTool: "sessions_send",
  };
  const deliveryFailureText =
    "sessions_send delivery to agent:main:dashboard:target failed. The target may not have received the message; retry or report the failure instead of assuming delivery succeeded.";
  const targetFailureText =
    "sessions_send target run for agent:main:dashboard:target failed: aborted. The target's final reply was already delivered to its source conversation. Do not resend; report the run failure.";
  const deliveryFailure = {
    role: "user" as const,
    content: annotateInterSessionPromptText(deliveryFailureText, sendProvenance),
    provenance: sendProvenance,
  };
  const targetFailure = {
    role: "user" as const,
    content: targetFailureText,
    provenance: sendProvenance,
  };
  const peerReply = {
    role: "user" as const,
    content: annotateInterSessionPromptText("Actual peer reply.", sendProvenance),
    provenance: sendProvenance,
  };
  const humanQuote = { role: "user", content: deliveryFailureText };
  const answer = assistantTextMessage("The target session was stopped.", 4);

  expectProjection(
    [deliveryFailure, targetFailure, peerReply, humanQuote, answer],
    [
      expect.objectContaining({ role: "assistant", content: "Actual peer reply." }),
      humanQuote,
      answer,
    ],
  );
  expect(
    projectSessionMessagePayload({ message: deliveryFailure, sessionKey: "agent:main:main" })
      .payload,
  ).toBeUndefined();
  expect(
    projectPendingInputMessage(
      {
        id: "delivery-fail-1",
        runId: "delivery-fail-run",
        message: { ...deliveryFailure, timestamp: 5 },
        acceptedAt: 5,
        state: "queued",
      },
      20_000,
      (projected) => projected,
    ),
  ).toBeUndefined();
});

it("hides undelivered-message notices that older versions saved as visible", () => {
  const note = (source: string, content: string) => ({
    role: "custom",
    customType: "openclaw.system-note",
    content,
    display: true,
    details: { source },
  });
  expect(
    projectChatDisplayMessages([
      note("restart-undelivered-send", "Undelivered message"),
      note("restart-completion-refused", "Refused result"),
    ]),
  ).toEqual([expect.objectContaining({ content: "Refused result" })]);
});
