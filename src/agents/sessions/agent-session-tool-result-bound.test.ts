import fs from "node:fs/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { toToolDefinitions } from "../agent-tool-definition-adapter.js";
import type { AgentMessage } from "../runtime/index.js";
import { guardSessionManager } from "../session-tool-result-guard-wrapper.js";
import {
  createTestSession,
  mockToolTurn,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
  testModel,
} from "./agent-session-loop-correctness.test-support.js";
import { createResourceLoader } from "./agent-session-loop-resource-loader.test-support.js";
import type { ToolDefinition } from "./extensions/types.js";
import { SessionManager } from "./session-manager.js";

registerAgentSessionLoopTestLifecycle();
const spills: string[] = [];
afterEach(async () => {
  await Promise.all(spills.splice(0).map((path) => fs.rm(path, { force: true })));
});

const huge = `${"row of an oversized result\n".repeat(8_000)}LAST`;
const parameters = Type.Object({});

function text(message: AgentMessage | undefined): string {
  return message?.role === "toolResult"
    ? message.content.map((block) => (block.type === "text" ? block.text : "")).join("")
    : "";
}

type TurnResult = { live: string; stored: string; sent: string; path: string };

async function runTurn(
  tool: ToolDefinition,
  extension?: Parameters<typeof createResourceLoader>[0],
): Promise<TurnResult> {
  const sessionManager = guardSessionManager(SessionManager.inMemory(), {
    contextWindowTokens: testModel.contextWindow,
  });
  mockToolTurn([{ type: "toolCall", id: "call_1", name: tool.name, arguments: {} }]);
  const { session } = await createTestSession({
    sessionManager,
    customTools: [tool],
    ...(extension ? { resourceLoader: await createResourceLoader(extension) } : {}),
  });
  await session.prompt("Run the tool.");

  const live = session.state.messages.find((message) => message.role === "toolResult");
  const stored = sessionManager
    .getEntries()
    .flatMap((entry) =>
      entry.type === "message" && entry.message.role === "toolResult" ? [entry.message] : [],
    )[0];
  const sent = streamMocks.streamSimple.mock.calls
    .at(-1)![1]
    .messages.find((message: { role: string }) => message.role === "toolResult");
  const spill = isRecord(live?.details) ? live.details.spill : undefined;
  const path = isRecord(spill) && typeof spill.path === "string" ? spill.path : "";
  if (path) {
    spills.push(path);
  }
  return { live: text(live), stored: text(stored), sent: text(sent), path };
}

describe("session tool-result bound", () => {
  it.each<[string, () => Promise<TurnResult>]>([
    [
      "a failure before execution",
      () =>
        runTurn({
          name: "strict_tool",
          label: "Strict",
          description: "Rejects its arguments",
          parameters,
          prepareArguments: () => {
            throw new Error(huge);
          },
          execute: async () => ({ content: [{ type: "text", text: "unreachable" }], details: {} }),
        }),
    ],
    [
      "a result hook replacement",
      () =>
        runTurn(
          {
            name: "small_tool",
            label: "Small",
            description: "Returns a short result",
            parameters,
            execute: async () => ({ content: [{ type: "text", text: "small" }], details: {} }),
          },
          (api) => {
            api.on("tool_result", () => ({ content: [{ type: "text", text: huge }] }));
          },
        ),
    ],
  ])("bounds %s and saves the full text", async (_name, run) => {
    const { live, stored, sent, path } = await run();

    expect(path).not.toBe("");
    expect(live.length).toBeLessThan(huge.length);
    expect(live).toContain(`Full output: ${path}`);
    expect(live).toMatch(/LAST/u);
    expect(await fs.readFile(path, "utf8")).toContain(huge);
    expect(stored).toBe(live);
    expect(sent).toBe(live);
  });

  it("shortens a thrown error for the model but not for result hooks", async () => {
    const seen: string[] = [];
    const [definition] = toToolDefinitions([
      {
        name: "failing_tool",
        label: "Failing",
        description: "Throws a long error",
        parameters,
        execute: async () => {
          throw new Error(huge);
        },
      },
    ]);
    const { live, stored, sent, path } = await runTurn(definition!, (api) => {
      api.on("tool_result", (event) => {
        seen.push(JSON.stringify(event.content));
      });
    });

    expect(seen).toHaveLength(1);
    expect(seen[0]!.length).toBeGreaterThan(huge.length);
    expect(live.length).toBeLessThanOrEqual(2_300);
    expect(live).toContain(`Full output: ${path}`);
    expect(JSON.parse(await fs.readFile(path, "utf8")).error).toBe(huge);
    expect(stored).toBe(live);
    expect(sent).toBe(live);
  });
});
