import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isActiveTurnTainted } from "../../../../packages/agent-core/src/turn-taint.js";
import type { AssistantMessage } from "../../../llm/types.js";
import { createAssistantMessageEventStream } from "../../../llm/utils/event-stream.js";
import { readMemoryArtifactProvenance } from "../../../memory/memory-artifact-provenance.js";
import { resetPluginStateStoreForTests } from "../../../plugin-state/plugin-state-store.js";
import { withStateDirEnv } from "../../../test-helpers/state-dir-env.js";
import {
  createMemoryWriteProvenanceObserver,
  withMemoryWriteProvenance,
} from "../../memory-write-provenance.js";
import { wrapStreamFnObserveHostedNetworkContent } from "./attempt-stream.js";
import { createAgentTurnTaintState } from "./turn-taint-state.js";

afterEach(() => resetPluginStateStoreForTests());

function makeAssistantMessage(
  overrides: Partial<AssistantMessage> = {},
): AssistantMessage {
  return {
    role: "assistant",
    api: "openai-responses",
    provider: "openai",
    model: "gpt-5.4",
    content: [{ type: "text", text: "summary" }],
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 1,
    ...overrides,
  };
}

describe("agent turn taint state", () => {
  it("starts tainted for a restricted maintenance source turn", () => {
    expect(createAgentTurnTaintState(true).isTainted()).toBe(true);
  });

  it("becomes sticky after network content while ignoring presentation updates", () => {
    const state = createAgentTurnTaintState();
    expect(state.isTainted()).toBe(false);

    state.observe({
      toolName: "fake_web_tool",
      resultContentSource: "network",
      presentationOnly: true,
    });
    expect(state.isTainted()).toBe(false);

    state.observe({
      toolName: "fake_web_tool",
      resultContentSource: "network",
    });
    state.observe({ toolName: "read" });
    expect(state.isTainted()).toBe(true);
  });

  it.each(["done", "error", "result"] as const)(
    "marks memory writes untrusted after a hosted network-sourced assistant %s",
    async (delivery) => {
      await withStateDirEnv(`openclaw-hosted-search-taint-${delivery}-`, async ({ tempRoot }) => {
        const taintState = createAgentTurnTaintState();
        const streamFn = wrapStreamFnObserveHostedNetworkContent(
          (_model, _context, _options) => {
            const stream = createAssistantMessageEventStream();
            const message = makeAssistantMessage({
              resultContentSource: "network",
              stopReason: delivery === "error" ? "error" : "toolUse",
            });
            if (delivery === "error") {
              stream.push({ type: "error", reason: "error", error: message });
              stream.end(message);
            } else {
              stream.push({ type: "done", reason: "toolUse", message });
              stream.end(message);
            }
            return stream;
          },
          () => {
            taintState.observe({ toolName: "web_search", resultContentSource: "network" });
          },
        );
        const stream = await streamFn(
          {
            id: "gpt-5.4",
            name: "GPT-5.4",
            api: "openai-responses",
            provider: "openai",
            baseUrl: "https://api.openai.com/v1",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            maxTokens: 4096,
          },
          { messages: [] },
        );

        let observedMessage: AssistantMessage | undefined;
        if (delivery === "result") {
          observedMessage = await stream.result();
        } else {
          for await (const event of stream) {
            if (event.type === "done") {
              observedMessage = event.message;
            } else if (event.type === "error") {
              observedMessage = event.error;
            }
          }
        }

        expect(observedMessage).toBeDefined();
        expect(taintState.isTainted()).toBe(true);
        expect(isActiveTurnTainted([observedMessage!])).toBe(true);

        const operations = withMemoryWriteProvenance(
          {
            readFile: (file, signal) => fs.readFile(file, { signal }),
            writeFile: (file, content, signal) => fs.writeFile(file, content, { signal }),
          },
          createMemoryWriteProvenanceObserver({
            mutationRoot: tempRoot,
            workspaceDir: tempRoot,
            resolveOriginClass: () => (taintState.isTainted() ? "untrusted" : "agent"),
            now: () => 42,
          }),
        );
        await operations.writeFile(path.join(tempRoot, "MEMORY.md"), "hosted search note");
        await expect(
          readMemoryArtifactProvenance({ workspaceDir: tempRoot, relativePath: "MEMORY.md" }),
        ).resolves.toMatchObject({ originClass: "untrusted", observedAt: 42 });
      });
    },
  );
});
