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
        message: { role: "user", content: "New request", timestamp: 5 },
      },
    ],
    "session-1",
  );
  expect(checkpoint).toEqual({
    key: "agentsapi:session-1:turn-1:item-1:answer",
    after: ['body:user:"New request"'],
  });
  const history = buildAgentsApiHistoryContext(
    [
      { role: "user", content: "Consumed request", timestamp: 10 },
      { role: "assistant", content: "Private progress", timestamp: 15 },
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
