import type { AgentMessage } from "@openclaw/agent-core";
import { describe, expect, it } from "vitest";
import type { Context } from "../../../llm/types.js";
import { createAssistantMessageEventStream } from "../../../llm/utils/event-stream.js";
import type { StreamFn } from "../../runtime/index.js";
import { makeAgentAssistantMessage } from "../../test-helpers/agent-message-fixtures.js";
import { makeProviderModelFixture } from "../../test-helpers/provider-model-fixture.js";
import {
  resolveReplayToolCallIdBase,
  sanitizeToolCallIdsForCloudCodeAssist,
} from "../../tool-call-id.js";
import { wrapStreamFnTrimToolCallNames } from "./attempt-tool-call-stream-normalization.js";

const model = makeProviderModelFixture({
  id: "test-model",
  provider: "openai",
  api: "openai-responses",
  baseUrl: "https://example.com",
});

const toolCallStream: StreamFn = () => {
  const message = makeAgentAssistantMessage({
    stopReason: "toolUse",
    content: [
      { type: "toolCall", id: "call-exec", name: " exec ", arguments: { command: "echo retry" } },
    ],
  });
  const stream = createAssistantMessageEventStream();
  stream.push({ type: "done", reason: "toolUse", message });
  stream.end();
  return stream;
};

describe.each(["result", "stream"])("unavailable-tool loop guard via %s", (mode) => {
  async function readResponse(streamFn: StreamFn) {
    const stream = await streamFn(model, { messages: [] });
    if (mode === "stream") {
      for await (const event of stream) {
        void event;
      }
    }
    return await stream.result();
  }

  it.each([
    { label: "nonempty tool set", allowedToolNames: new Set(["read"]) },
    { label: "empty tool set", allowedToolNames: new Set<string>() },
  ])("stops repeated unavailable calls with $label", async ({ allowedToolNames }) => {
    const wrapped = wrapStreamFnTrimToolCallNames(toolCallStream, allowedToolNames, {
      unknownToolThreshold: 10,
    });

    for (let i = 0; i < 10; i += 1) {
      const message = await readResponse(wrapped);
      expect(message.content).toEqual([
        expect.objectContaining({ type: "toolCall", name: "exec" }),
      ]);
    }

    const blocked = await readResponse(wrapped);
    expect(blocked.role).toBe("assistant");
    expect(blocked.stopReason).toBe("toolUse");
    expect(blocked.content).toEqual([
      { type: "text", text: "The tool “exec” isn’t available in this session." },
    ]);
  });

  it.each([
    { label: "guard disabled", allowedToolNames: new Set(["read"]), guardOptions: undefined },
    {
      label: "guard disabled with no tools",
      allowedToolNames: new Set<string>(),
      guardOptions: undefined,
    },
    {
      label: "tool availability unspecified",
      allowedToolNames: undefined,
      guardOptions: { unknownToolThreshold: 10 },
    },
  ])("preserves repeated calls with $label", async ({ allowedToolNames, guardOptions }) => {
    const wrapped = wrapStreamFnTrimToolCallNames(toolCallStream, allowedToolNames, guardOptions);

    for (let i = 0; i < 11; i += 1) {
      const message = await readResponse(wrapped);
      expect(message.content).toEqual([
        expect.objectContaining({ type: "toolCall", name: "exec" }),
      ]);
    }
  });
});

describe("tool-call ids reused across runs on a route that sanitizes ids", () => {
  function lastToolCallId(messages: AgentMessage[]): string | undefined {
    const ids = messages.flatMap((message) =>
      message.role === "assistant"
        ? message.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : []))
        : [],
    );
    return ids.at(-1);
  }

  it.each([
    { label: "short id", id: "call-exec", mode: "strict", replayed: "callexec" },
    {
      label: "id over the 40-character replay cap",
      id: "a".repeat(60),
      mode: "strict",
      replayed: "a".repeat(40),
    },
    { label: "strict9 id", id: "call_abc|item:123", mode: "strict9", replayed: "callabcit" },
  ] as const)(
    "replays a reused $label under one outgoing id live and after a reload",
    async ({ id, mode, replayed }) => {
      const stored = [
        makeAgentAssistantMessage({
          stopReason: "toolUse",
          content: [{ type: "toolCall", id, name: "exec", arguments: {} }],
        }),
        {
          role: "toolResult",
          toolCallId: id,
          toolName: "exec",
          content: [{ type: "text", text: "ok" }],
          isError: false,
          timestamp: 0,
        },
      ] as AgentMessage[];
      const reloaded = sanitizeToolCallIdsForCloudCodeAssist(stored, mode);
      expect(lastToolCallId(reloaded)).toBe(replayed);

      const reusingStream: StreamFn = () => {
        const stream = createAssistantMessageEventStream();
        stream.push({
          type: "done",
          reason: "toolUse",
          message: makeAgentAssistantMessage({
            stopReason: "toolUse",
            content: [{ type: "toolCall", id, name: "exec", arguments: {} }],
          }),
        });
        stream.end();
        return stream;
      };
      const wrapped = wrapStreamFnTrimToolCallNames(
        reusingStream,
        new Set(["exec"]),
        undefined,
        (raw) => resolveReplayToolCallIdBase(raw, mode),
      );
      const stream = await wrapped(model, { messages: reloaded as Context["messages"] });
      const next = (await stream.result()) as AgentMessage;

      const live = sanitizeToolCallIdsForCloudCodeAssist([...reloaded, next], mode);
      const afterReload = sanitizeToolCallIdsForCloudCodeAssist([...stored, next], mode);
      expect(lastToolCallId(live)).not.toBe(replayed);
      expect(lastToolCallId(afterReload)).toBe(lastToolCallId(live));
    },
  );

  it("keeps a reused raw id when the route does not sanitize ids", async () => {
    const wrapped = wrapStreamFnTrimToolCallNames(toolCallStream, new Set(["exec"]));
    const history = [
      makeAgentAssistantMessage({
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "callexec", name: "exec", arguments: {} }],
      }),
    ] as AgentMessage[];
    const stream = await wrapped(model, { messages: history as Context["messages"] });
    expect(lastToolCallId([(await stream.result()) as AgentMessage])).toBe("call-exec");
  });
});
