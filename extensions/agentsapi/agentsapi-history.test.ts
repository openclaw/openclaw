import {
  createAgentHarnessAssistantMessage,
  createAgentHarnessToolResultMessage,
} from "openclaw/plugin-sdk/agent-harness-attempt-runtime";
import type { AgentMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import { expect, it } from "vitest";
import {
  buildAgentsApiHistoryContext,
  findAgentsApiCompletedCheckpoint,
} from "./agentsapi-history.js";

it("quotes prior outcomes and summaries without exposing reasoning or image payloads", () => {
  const messages: AgentMessage[] = [
    {
      role: "compactionSummary",
      summary: "Original task: finish the report.",
      tokensBefore: 100,
      timestamp: 1,
    },
    { role: "user", content: "Continue", timestamp: 2 },
    createAgentHarnessAssistantMessage(
      { api: "openai-responses", provider: "openai", modelId: "fixture" },
      "The upload completed.",
      {
        aborted: false,
        content: [
          { type: "thinking", thinking: "Private reasoning must not be copied." },
          { type: "text", text: "The upload completed." },
          { type: "toolCall", id: "upload-1", name: "upload", arguments: { file: "report.txt" } },
        ],
      },
    ),
    createAgentHarnessToolResultMessage(
      {
        id: "upload-1",
        name: "upload",
        isError: false,
        content: [
          { type: "text", text: "Uploaded report.txt, receipt 123." },
          { type: "image", mimeType: "image/png", data: "PRIVATE_IMAGE_BYTES" },
        ],
      },
      3,
    ),
  ];
  const history = buildAgentsApiHistoryContext(messages, undefined, 8192);
  expect(history).toContain("Original task: finish the report.");
  expect(history).toContain("Continue");
  expect(history).toContain("upload-1");
  expect(history).toContain("Uploaded report.txt, receipt 123.");
  expect(history).not.toContain("Private reasoning");
  expect(history).not.toContain("PRIVATE_IMAGE_BYTES");
});

it("bounds escaped serialized history while retaining a summary and the newest record", () => {
  const history = buildAgentsApiHistoryContext(
    [
      {
        role: "compactionSummary",
        summary: "Original task " + String.fromCharCode(0).repeat(4000),
        tokensBefore: 100,
        timestamp: 1,
      },
      { role: "user", content: "Older work".repeat(1000), timestamp: 2 },
      { role: "user", content: "Newest work " + "😀".repeat(4000), timestamp: 3 },
    ],
    undefined,
    1024,
  );
  expect(history.length).toBeLessThanOrEqual(2048);
  const records = history
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line));
  expect(records).toEqual([
    expect.objectContaining({
      role: "compactionSummary",
      truncated: true,
      text: expect.stringContaining("Original task"),
    }),
    expect.objectContaining({
      role: "user",
      truncated: true,
      text: expect.stringContaining("Newest work"),
    }),
  ]);
  expect(history).not.toContain("Older work");
});

it("quotes the scheduler notice before the user's reply and drops other transcript-only rows", () => {
  const mirror = (text: string, marker: Record<string, unknown>) => ({
    ...createAgentHarnessAssistantMessage(
      { api: "openclaw-transcript", provider: "openclaw", modelId: "delivery-mirror" },
      text,
      { aborted: false },
    ),
    openclawDeliveryMirror: marker,
  });
  const history = buildAgentsApiHistoryContext(
    [
      mirror("PAUSED_FLEET_JOB", {
        kind: "plugin-notice",
        pluginId: "cron",
        type: "system-notice",
        data: {},
      }),
      mirror("DUPLICATE_CHANNEL_REPLY", { kind: "channel-final" }),
      { role: "user", content: "Fix it", timestamp: 2 },
    ],
    undefined,
    8192,
  );
  expect(history).toContain("Scheduler notice shown to the user in this conversation");
  expect(history.indexOf("PAUSED_FLEET_JOB")).toBeLessThan(history.indexOf("Fix it"));
  expect(history).not.toContain("DUPLICATE_CHANNEL_REPLY");
  expect(history).not.toContain('"role":"assistant"');
});

it("resumes after a hidden completed checkpoint independently of projected messages", () => {
  const checkpoint = findAgentsApiCompletedCheckpoint(
    [
      {
        type: "message",
        message: { role: "user", content: "Consumed request", timestamp: 10 },
      },
      {
        type: "message",
        message: { role: "assistant", content: "Private progress", timestamp: 15 },
      },
      {
        type: "message",
        timestamp: "2027-01-01T00:00:01.000Z",
        message: {
          role: "assistant",
          idempotencyKey: "agentsapi:session-1:turn-1:item-1:answer",
          stopReason: "stop",
          timestamp: 20,
        },
      },
      {
        type: "message",
        id: "new-request",
        message: { role: "user", content: "New request", timestamp: 5 },
      },
    ],
    "session-1",
  );
  expect(checkpoint).toEqual({
    key: "agentsapi:session-1:turn-1:item-1:answer",
    after: ["row:user:5"],
    afterEntryIds: ["new-request"],
  });
  const history = buildAgentsApiHistoryContext(
    [
      { role: "user", content: "Consumed request", timestamp: 10 },
      createAgentHarnessAssistantMessage(
        { api: "openai-responses", provider: "openai", modelId: "fixture" },
        "Private progress",
        { aborted: false, timestamp: 15 },
      ),
      { role: "user", content: "New request", timestamp: 5 },
    ],
    "session-1",
    8192,
    undefined,
    checkpoint,
  );
  expect(history).toContain("New request");
  expect(history).not.toContain("Consumed request");
  expect(history).not.toContain("Private progress");
});

it("keeps a projected scheduler notice after a hidden checkpoint", () => {
  const checkpoint = findAgentsApiCompletedCheckpoint(
    [
      {
        type: "message",
        message: {
          role: "assistant",
          idempotencyKey: "agentsapi:session-1:turn-1",
          stopReason: "stop",
          timestamp: 20,
        },
      },
      {
        type: "message",
        message: {
          role: "assistant",
          openclawDeliveryMirror: {
            kind: "plugin-notice",
            pluginId: "cron",
            type: "system-notice",
          },
          timestamp: 30,
          content: [{ type: "text", text: "Notice" }],
        },
      },
    ],
    "session-1",
  );
  expect(checkpoint?.after).toEqual(["notice:30"]);
  const history = buildAgentsApiHistoryContext(
    [
      { role: "user", content: "Consumed request", timestamp: 10 },
      {
        role: "user",
        synthetic: true,
        timestamp: 30,
        content: [{ type: "text", text: "Projected notice" }],
      } as AgentMessage,
    ],
    "session-1",
    8192,
    undefined,
    checkpoint,
  );
  expect(history).toContain("Projected notice");
  expect(history).not.toContain("Consumed request");
});

it("identifies a scheduler notice from metadata without the delivery mirror body", () => {
  const checkpoint = findAgentsApiCompletedCheckpoint(
    [
      {
        type: "message",
        message: {
          role: "assistant",
          idempotencyKey: "agentsapi:session-1:turn-1",
          stopReason: "stop",
          timestamp: 20,
        },
      },
      {
        type: "message",
        message: {
          role: "assistant",
          provider: "openclaw",
          model: "delivery-mirror",
          timestamp: 30,
          content: [],
        },
      },
    ],
    "session-1",
  );
  expect(checkpoint?.after).toEqual(["notice:30"]);
  const history = buildAgentsApiHistoryContext(
    [
      { role: "user", content: "Consumed request", timestamp: 10 },
      {
        role: "user",
        synthetic: true,
        timestamp: 30,
        content: [{ type: "text", text: "Projected notice" }],
      } as AgentMessage,
    ],
    "session-1",
    8192,
    undefined,
    checkpoint,
  );
  expect(history).toContain("Projected notice");
  expect(history).not.toContain("Consumed request");
});

it("keeps a compaction summary created after the native checkpoint without retained pre-checkpoint rows", () => {
  const compactionTimestamp = "2027-01-01T00:00:02.000Z";
  const oldMessage = {
    role: "user" as const,
    content: "Consumed retained request",
    timestamp: 1,
  };
  const otherMessage = {
    role: "user" as const,
    content: "Other runtime work",
    timestamp: 2,
  };
  const checkpointMessage = {
    ...createAgentHarnessAssistantMessage(
      { api: "openai-responses", provider: "openai", modelId: "fixture" },
      "First answer",
      { aborted: false, timestamp: 20 },
    ),
    idempotencyKey: "agentsapi:session-1:turn-1",
  };
  const summaryMessage = {
    role: "compactionSummary" as const,
    summary: "Summary after native checkpoint",
    tokensBefore: 100,
    timestamp: Date.parse(compactionTimestamp),
  };
  const entries = [
    {
      id: "old",
      type: "message",
      timestamp: "2027-01-01T00:00:00.000Z",
      message: oldMessage,
    },
    {
      id: "checkpoint",
      type: "message",
      timestamp: "2027-01-01T00:00:01.000Z",
      message: checkpointMessage,
    },
    {
      id: "other",
      type: "message",
      timestamp: "2027-01-01T00:00:01.500Z",
      message: otherMessage,
    },
    {
      id: "compaction",
      type: "compaction",
      timestamp: compactionTimestamp,
      summary: "Summary after native checkpoint",
      firstKeptEntryId: "old",
      tokensBefore: 100,
    },
  ];
  const checkpoint = findAgentsApiCompletedCheckpoint(entries, "session-1");
  expect(checkpoint).toEqual({
    key: "agentsapi:session-1:turn-1",
    after: [`row:user:2`, `compactionSummary:${Date.parse(compactionTimestamp)}:100`],
    afterEntryIds: ["other", "compaction"],
  });
  for (const projectedEntries of [undefined, entries]) {
    const history = buildAgentsApiHistoryContext(
      [summaryMessage, oldMessage, checkpointMessage, otherMessage],
      "session-1",
      8192,
      undefined,
      checkpoint,
      projectedEntries,
    );
    expect(history).toContain("Summary after native checkpoint");
    expect(history).toContain("Other runtime work");
    expect(history).not.toContain("Consumed retained request");
    expect(history).not.toContain("First answer");
  }
});

it("uses durable row identity for duplicate keyless tool results across a checkpoint", () => {
  const oldUser = {
    role: "user" as const,
    content: "OLD REQUEST",
    timestamp: 5,
  };
  const oldTool = {
    role: "toolResult" as const,
    toolCallId: "call-old",
    toolName: "run",
    isError: false,
    content: [{ type: "text" as const, text: "same output" }],
    timestamp: 10,
  };
  const newTool = {
    role: "toolResult" as const,
    toolCallId: "call-new",
    toolName: "run",
    isError: false,
    content: [{ type: "text" as const, text: "same output" }],
    timestamp: 30,
  };
  const entries = [
    { id: "old-user", type: "message", message: oldUser },
    { id: "old-tool", type: "message", message: oldTool },
    {
      id: "checkpoint",
      type: "message",
      message: {
        role: "assistant",
        idempotencyKey: "agentsapi:session-1:turn-1",
        stopReason: "stop",
        timestamp: 20,
      },
    },
    { id: "new-tool", type: "message", message: newTool },
  ];
  const checkpoint = findAgentsApiCompletedCheckpoint(entries, "session-1");
  expect(checkpoint?.afterEntryIds).toEqual(["new-tool"]);
  expect(checkpoint?.after).toEqual(["tool:toolResult:call-new:30"]);
  const modelEntries = [entries[0], entries[1], entries[3]];
  for (const projectedEntries of [undefined, modelEntries]) {
    const history = buildAgentsApiHistoryContext(
      [oldUser, oldTool, newTool],
      "session-1",
      8192,
      undefined,
      checkpoint,
      projectedEntries,
    );
    expect(history).toContain("call-new");
    expect(history).not.toContain("call-old");
    expect(history).not.toContain("OLD REQUEST");
  }
});

it("keeps a background result placed after the native checkpoint", () => {
  const placedMessage = createAgentHarnessAssistantMessage(
    { api: "openai-responses", provider: "openclaw", modelId: "automation-result" },
    "Deferred background result",
    { aborted: false, timestamp: 15 },
  );
  const pendingMessage = {
    ...placedMessage,
    excludeFromContext: true,
    openclawModelPlacement: "pending",
  };
  const oldUser = { role: "user" as const, content: "OLD REQUEST", timestamp: 1 };
  const newUser = { role: "user" as const, content: "Continue", timestamp: 30 };
  const entries = [
    { id: "old-user", type: "message", message: oldUser },
    { id: "pending-result", type: "message", message: pendingMessage },
    {
      id: "checkpoint",
      type: "message",
      message: {
        role: "assistant",
        idempotencyKey: "agentsapi:session-1:turn-1:answer",
        stopReason: "stop",
        timestamp: 20,
      },
    },
    {
      id: "placement",
      type: "custom",
      customType: "openclaw.background-result-placement",
      data: { afterEntryId: "checkpoint", resultEntryIds: ["pending-result"] },
    },
    { id: "new-user", type: "message", message: newUser },
  ];
  const checkpoint = findAgentsApiCompletedCheckpoint(entries, "session-1");
  expect(checkpoint).toEqual({
    key: "agentsapi:session-1:turn-1:answer",
    after: ["row:user:30", "row:assistant:15"],
    afterEntryIds: ["placement", "pending-result", "new-user"],
  });
  const transcript = [oldUser, placedMessage, newUser];
  const modelEntries = [
    { id: "old-user", type: "message", message: oldUser },
    { id: "pending-result", type: "message", message: placedMessage },
    { id: "new-user", type: "message", message: newUser },
  ];
  for (const projectedEntries of [undefined, modelEntries]) {
    const history = buildAgentsApiHistoryContext(
      transcript,
      "session-1",
      8192,
      undefined,
      checkpoint,
      projectedEntries,
    );
    expect(history).toContain("Deferred background result");
    expect(history).toContain("Continue");
    expect(history).not.toContain("OLD REQUEST");
  }
});

it("repeats the newest answered turn's user messages after a restart", () => {
  const earlier = { role: "user" as const, content: "EARLIER", timestamp: 1 };
  const lateAnswer = {
    ...createAgentHarnessAssistantMessage(
      { api: "openai-responses", provider: "openai", modelId: "fixture" },
      "LATE ANSWER",
      { aborted: false, timestamp: 20 },
    ),
    idempotencyKey: "agentsapi:session-1:turn-0:late:answer",
  };
  const next = { role: "user" as const, content: "NEXT", timestamp: 30 };
  const current = { role: "user" as const, content: "CONTINUE", timestamp: 40 };
  const entries = [
    { id: "earlier", type: "message", message: earlier },
    { id: "late-answer", type: "message", message: lateAnswer },
    { id: "next", type: "message", message: next },
    { id: "current", type: "message", message: current },
  ];
  const checkpoint = findAgentsApiCompletedCheckpoint(entries, "session-1");
  expect(checkpoint).toEqual({
    key: "agentsapi:session-1:turn-0:late:answer",
    after: ["row:user:30", "row:user:40"],
    afterEntryIds: ["next", "current"],
  });
  const transcript = [earlier, lateAnswer, next, current];
  for (const projectedEntries of [undefined, entries]) {
    const history = buildAgentsApiHistoryContext(
      transcript,
      "session-1",
      8192,
      undefined,
      checkpoint,
      projectedEntries,
      true,
    );
    expect(history).toContain("EARLIER");
    expect(history).toContain("NEXT");
    expect(history).toContain("CONTINUE");
    expect(history).not.toContain("LATE ANSWER");
  }
});

it("keeps unsent restart inputs before a hidden checkpoint", () => {
  const oldRequest = { role: "user" as const, content: "OLD REQUEST", timestamp: 1 };
  const oldAnswer = {
    ...createAgentHarnessAssistantMessage(
      { api: "openai-responses", provider: "openai", modelId: "fixture" },
      "Old answer",
      { aborted: false, timestamp: 5 },
    ),
    idempotencyKey: "agentsapi:session-1:turn-0:answer",
  };
  const queuedRequest = { role: "user" as const, content: "QUEUED REQUEST", timestamp: 10 };
  const privateAnswer = {
    role: "assistant" as const,
    content: [{ type: "text" as const, text: "Private answer" }],
    stopReason: "stop" as const,
    timestamp: 20,
    idempotencyKey: "agentsapi:session-1:turn-1:item-1:answer",
  };
  const continuation = { role: "user" as const, content: "CONTINUE", timestamp: 30 };
  const entries = [
    { id: "old", type: "message", message: oldRequest },
    { id: "old-answer", type: "message", message: oldAnswer },
    { id: "queued", type: "message", message: queuedRequest },
    { id: "private-answer", type: "message", message: privateAnswer },
    { id: "continue", type: "message", message: continuation },
  ];
  const checkpoint = findAgentsApiCompletedCheckpoint(entries, "session-1");
  expect(checkpoint).toEqual({
    key: "agentsapi:session-1:turn-1:item-1:answer",
    after: ["row:user:30"],
    afterEntryIds: ["continue"],
    previous: {
      key: "agentsapi:session-1:turn-0:answer",
      after: ["row:user:10", "key:agentsapi:session-1:turn-1:item-1:answer", "row:user:30"],
      afterEntryIds: ["queued", "private-answer", "continue"],
    },
  });
  const transcript = [oldRequest, oldAnswer, queuedRequest, continuation];
  for (const projectedEntries of [undefined, entries]) {
    const history = buildAgentsApiHistoryContext(
      transcript,
      "session-1",
      8192,
      undefined,
      checkpoint,
      projectedEntries,
      true,
    );
    expect(history).toContain("QUEUED REQUEST");
    expect(history).toContain("CONTINUE");
    expect(history).not.toContain("OLD REQUEST");
    expect(history).not.toContain("Private answer");
  }
});

it("bounds restart recovery by the preceding durable private checkpoint", () => {
  const firstRequest = { role: "user" as const, content: "FIRST PRIVATE REQUEST", timestamp: 10 };
  const firstAnswer = {
    role: "assistant" as const,
    content: [{ type: "text" as const, text: "First private answer" }],
    stopReason: "stop" as const,
    timestamp: 20,
    idempotencyKey: "agentsapi:session-1:turn-1:item-1:answer",
  };
  const secondRequest = { role: "user" as const, content: "SECOND PRIVATE REQUEST", timestamp: 30 };
  const secondAnswer = {
    role: "assistant" as const,
    content: [{ type: "text" as const, text: "Second private answer" }],
    stopReason: "stop" as const,
    timestamp: 40,
    idempotencyKey: "agentsapi:session-1:turn-2:item-1:answer",
  };
  const continuation = { role: "user" as const, content: "CONTINUE", timestamp: 50 };
  const entries = [
    { id: "first", type: "message", message: firstRequest },
    { id: "first-answer", type: "message", message: firstAnswer },
    { id: "second", type: "message", message: secondRequest },
    { id: "second-answer", type: "message", message: secondAnswer },
    { id: "continue", type: "message", message: continuation },
  ];
  const checkpoint = findAgentsApiCompletedCheckpoint(entries, "session-1");
  expect(checkpoint).toEqual({
    key: "agentsapi:session-1:turn-2:item-1:answer",
    after: ["row:user:50"],
    afterEntryIds: ["continue"],
    previous: {
      key: "agentsapi:session-1:turn-1:item-1:answer",
      after: ["row:user:30", "key:agentsapi:session-1:turn-2:item-1:answer", "row:user:50"],
      afterEntryIds: ["second", "second-answer", "continue"],
    },
  });
  const transcript = [firstRequest, secondRequest, continuation];
  for (const projectedEntries of [undefined, entries]) {
    const history = buildAgentsApiHistoryContext(
      transcript,
      "session-1",
      8192,
      undefined,
      checkpoint,
      projectedEntries,
      true,
    );
    expect(history).toContain("SECOND PRIVATE REQUEST");
    expect(history).toContain("CONTINUE");
    expect(history).not.toContain("FIRST PRIVATE REQUEST");
    expect(history).not.toContain("First private answer");
    expect(history).not.toContain("Second private answer");
  }
});

it("keeps a scheduler notice between the streamed answer and duplicate terminal copy", () => {
  const oldRequest = { role: "user" as const, content: "CONSUMED REQUEST", timestamp: 10 };
  const answer = {
    role: "assistant" as const,
    content: [{ type: "text" as const, text: "Streamed answer" }],
    stopReason: "stop" as const,
    timestamp: 20,
    idempotencyKey: "agentsapi:session-1:turn-1:item-1:answer",
  };
  const notice = {
    role: "assistant" as const,
    openclawDeliveryMirror: {
      kind: "plugin-notice",
      pluginId: "cron",
      type: "system-notice",
    },
    content: [{ type: "text" as const, text: "Cron notice" }],
    timestamp: 30,
  };
  const terminalCopy = {
    role: "assistant" as const,
    content: [{ type: "text" as const, text: "Streamed answer" }],
    stopReason: "stop" as const,
    excludeFromContext: true,
    openclawDisplayContent: [],
    timestamp: 40,
    idempotencyKey: "agentsapi:session-1:turn-1",
  };
  const entries = [
    { id: "old", type: "message", message: oldRequest },
    { id: "answer", type: "message", message: answer },
    { id: "notice", type: "message", message: notice },
    { id: "terminal", type: "message", message: terminalCopy },
  ];
  const checkpoint = findAgentsApiCompletedCheckpoint(entries, "session-1");
  expect(checkpoint).toEqual({
    key: "agentsapi:session-1:turn-1:item-1:answer",
    after: ["notice:30", "key:agentsapi:session-1:turn-1"],
    afterEntryIds: ["notice", "terminal"],
  });
  const projectedNotice = {
    role: "user" as const,
    synthetic: true,
    timestamp: 30,
    content: [{ type: "text" as const, text: "Projected notice" }],
  };
  const history = buildAgentsApiHistoryContext(
    [oldRequest, projectedNotice],
    "session-1",
    8192,
    undefined,
    checkpoint,
  );
  expect(history).toContain("Projected notice");
  expect(history).not.toContain("CONSUMED REQUEST");
  expect(history).not.toContain("Streamed answer");
});

it("keeps a queued restart input when a post-checkpoint compaction summary is prepended", () => {
  const oldRequest = { role: "user" as const, content: "OLD REQUEST", timestamp: 1 };
  const oldAnswer = {
    ...createAgentHarnessAssistantMessage(
      { api: "openai-responses", provider: "openai", modelId: "fixture" },
      "Old answer",
      { aborted: false, timestamp: 5 },
    ),
    idempotencyKey: "agentsapi:session-1:turn-0:answer",
  };
  const queuedRequest = { role: "user" as const, content: "QUEUED REQUEST", timestamp: 10 };
  const latestAnswer = {
    ...createAgentHarnessAssistantMessage(
      { api: "openai-responses", provider: "openai", modelId: "fixture" },
      "Latest answer",
      { aborted: false, timestamp: 20 },
    ),
    idempotencyKey: "agentsapi:session-1:turn-1:answer",
  };
  const compactionTimestamp = "2027-01-01T00:00:02.000Z";
  const compactionTime = Date.parse(compactionTimestamp);
  const summary = {
    role: "compactionSummary" as const,
    summary: "Summary after checkpoint",
    tokensBefore: 100,
    timestamp: compactionTime,
  };
  const entries = [
    { id: "old", type: "message", message: oldRequest },
    { id: "old-answer", type: "message", message: oldAnswer },
    { id: "queued", type: "message", message: queuedRequest },
    { id: "latest-answer", type: "message", message: latestAnswer },
    {
      id: "compaction",
      type: "compaction",
      timestamp: compactionTimestamp,
      summary: "Summary after checkpoint",
      firstKeptEntryId: "queued",
      tokensBefore: 100,
    },
  ];
  const checkpoint = findAgentsApiCompletedCheckpoint(entries, "session-1");
  expect(checkpoint?.key).toBe("agentsapi:session-1:turn-1:answer");
  for (const projectedEntries of [undefined, entries]) {
    const history = buildAgentsApiHistoryContext(
      [summary, queuedRequest, latestAnswer],
      "session-1",
      8192,
      undefined,
      checkpoint,
      projectedEntries,
      true,
    );
    expect(history).toContain("Summary after checkpoint");
    expect(history).toContain("QUEUED REQUEST");
    expect(history).not.toContain("OLD REQUEST");
    expect(history).not.toContain("Old answer");
    expect(history).not.toContain("Latest answer");
  }
});
