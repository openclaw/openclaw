import fs from "node:fs/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as logger from "../../logger.js";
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
    sessionKey: "agent:main:main",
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
  it("shortens a failure before execution and logs the full text", async () => {
    const logged = vi
      .spyOn(logger, "logError")
      .mockReset()
      .mockImplementation(() => {});
    const { live, stored, sent, path } = await runTurn({
      name: "strict_tool",
      label: "Strict",
      description: "Rejects its arguments",
      parameters,
      prepareArguments: () => {
        throw new Error(huge);
      },
      execute: async () => ({ content: [{ type: "text", text: "unreachable" }], details: {} }),
    });

    expect(live.length).toBeLessThanOrEqual(2_000);
    expect(live).toMatch(
      /^row of[\s\S]*LAST\n\[Shortened from \d+ characters\. Full error is in the OpenClaw log/u,
    );
    expect(path).toBe("");
    expect(stored).toBe(live);
    expect(sent).toBe(live);
    expect(logged).toHaveBeenCalledExactlyOnceWith(
      `[tools] strict_tool failed (call call_1): ${huge}`,
    );
  });

  it("gives result hooks the full thrown error and logs it once", async () => {
    const logged = vi
      .spyOn(logger, "logError")
      .mockReset()
      .mockImplementation(() => {});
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
    const { live, sent } = await runTurn(definition!, (api) => {
      api.on("tool_result", (event) => {
        seen.push(JSON.stringify(event.content));
      });
    });

    expect(seen).toHaveLength(1);
    expect(seen[0]!.length).toBeGreaterThan(huge.length);
    expect(live.length).toBeLessThanOrEqual(2_100);
    expect(live).toContain("[tools] failing_tool failed");
    expect(sent).toBe(live);
    expect(logged).toHaveBeenCalledOnce();
  });

  it("bounds a result hook replacement and saves the full text", async () => {
    const { live, stored, sent, path } = await runTurn(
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
    );

    expect(path).not.toBe("");
    expect(live.length).toBeLessThan(huge.length);
    expect(live).toContain(`Full output: ${path}`);
    expect(live).toMatch(/LAST/u);
    expect(await fs.readFile(path, "utf8")).toContain(huge);
    expect(stored).toBe(live);
    expect(sent).toBe(live);
  });
});
