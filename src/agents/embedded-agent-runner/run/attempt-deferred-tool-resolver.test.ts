import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
  captureAgent,
  createTurnSequenceStream,
  makeCall,
  makeTool,
} from "../../../../packages/agent-core/src/agent-loop.test-support.js";
import { useAutoCleanupTempDirTracker } from "../../../../test/helpers/temp-dir.js";
import { applyCodeModeCatalog, createCodeModeTools } from "../../code-mode.js";
import { createWriteTool } from "../../sessions/tools/write.js";
import {
  applyToolSearchCatalog,
  clearToolSearchCatalog,
  createToolSearchCatalogRef,
  createToolSearchTools,
  restrictToolSearchCatalog,
} from "../../tool-search.js";
import type { AnyAgentTool } from "../../tools/common.js";
import { createAttemptDeferredToolResolver } from "./attempt-deferred-tool-resolver.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it("keeps the serialized tool list fixed across describe, direct call, and dispatch", async () => {
  const workspace = tempDirs.make("tool-search-direct-recovery-");
  const target = { ...createWriteTool(workspace), name: "probe_write" };
  const execute = vi.spyOn(target, "execute");
  const config = { tools: { toolSearch: { mode: "tools" as const } } };
  const catalogRef = createToolSearchCatalogRef();
  const ctx = { config, catalogRef };
  onTestFinished(() => clearToolSearchCatalog(ctx));
  const { tools } = applyToolSearchCatalog({
    ...ctx,
    tools: [...createToolSearchTools(ctx), target, makeTool("denied_write")],
  });
  restrictToolSearchCatalog({ catalogRef, allowedToolNames: new Set(["probe_write"]) });
  const resolveDeferredTool = createAttemptDeferredToolResolver({
    attempt: { config, sessionId: "session", runId: "run" },
    clientTools: {
      codeModeControlsEnabledForRun: false,
      deferredDirectoryToolsCallable: false,
      toolSearchCatalogRef: catalogRef,
      catalogToolHookContext: undefined,
    },
    customTools: tools,
    runAbortSignal: new AbortController().signal,
    sessionAgentId: "main",
  });
  const input = { path: "result.txt", content: "written through dispatch_action\n" };
  let initialTools: string | undefined;
  const { agent } = captureAgent(tools, {
    resolveDeferredTool,
    streamFn: createTurnSequenceStream(
      [
        [{ ...makeCall("tool_describe"), arguments: { id: "probe_write" } }],
        [
          { ...makeCall("probe_write"), arguments: input },
          makeCall("denied_write"),
          makeCall("unknown_tool"),
        ],
        [{ ...makeCall("dispatch_action"), arguments: { id: "probe_write", args: input } }],
        [{ type: "text", text: "done" }],
      ],
      [],
      (context, turn) => {
        const serializedTools = JSON.stringify(context.tools);
        initialTools ??= serializedTools;
        expect(serializedTools).toBe(initialTools);
        expect(context.tools?.some((tool) => tool.name === "probe_write")).toBe(false);
        if (turn === 3) {
          expect(execute).toHaveBeenCalledOnce();
        }
      },
    ),
  });
  await agent.prompt("write the result");
  const results = agent.state.messages.filter((message) => message.role === "toolResult");
  expect(results[0]).toMatchObject({ toolName: "tool_describe", isError: false });
  expect(results[1]).toMatchObject({ toolName: "probe_write", isError: false });
  expect(results.slice(2, 4).map((result) => result.content)).toEqual([
    [{ type: "text", text: "Tool denied_write not found" }],
    [{ type: "text", text: "Tool unknown_tool not found" }],
  ]);
  expect(results[4]).toMatchObject({ toolName: "dispatch_action", isError: false });
  expect(execute).toHaveBeenCalledTimes(2);
  expect(await readFile(join(workspace, "result.txt"), "utf8")).toBe(input.content);
});

it.each(["tools", "code-mode"] as const)(
  "executes a deferred direct call in %s without promoting its screenshot tool",
  async (mode) => {
    const screenshot = { type: "image" as const, data: "c2NyZWVu", mimeType: "image/png" };
    const content = [{ type: "text" as const, text: "frame 1" }, screenshot];
    const execute = vi.fn(async () => ({ content, details: {} }));
    const target: AnyAgentTool = { ...makeTool("probe_screen"), catalogMode: "on-demand", execute };
    const config = { tools: mode === "tools" ? { toolSearch: { mode } } : { codeMode: true } };
    const catalogRef = createToolSearchCatalogRef();
    const ctx = { config, runtimeConfig: config, catalogRef };
    onTestFinished(() => clearToolSearchCatalog(ctx));
    const { tools } =
      mode === "tools"
        ? applyToolSearchCatalog({ ...ctx, tools: [...createToolSearchTools(ctx), target] })
        : applyCodeModeCatalog({ ...ctx, tools: [...createCodeModeTools(ctx), target] });
    const resolveDeferredTool = createAttemptDeferredToolResolver({
      attempt: { config, sessionId: "session", runId: "run" },
      clientTools: {
        codeModeControlsEnabledForRun: mode === "code-mode",
        deferredDirectoryToolsCallable: false,
        toolSearchCatalogRef: catalogRef,
        catalogToolHookContext: undefined,
      },
      customTools: tools,
      runAbortSignal: new AbortController().signal,
      sessionAgentId: "main",
    });
    const call = (id: string) => [{ ...makeCall("probe_screen", id), arguments: {} }];
    const requestTools: string[][] = [];
    const { agent } = captureAgent(tools, {
      resolveDeferredTool,
      streamFn: createTurnSequenceStream(
        [call("first"), call("second"), [{ type: "text", text: "done" }]],
        [],
        (context) => requestTools.push(context.tools!.map((tool) => tool.name)),
      ),
    });
    await agent.prompt("look at the screen");
    expect(requestTools[0]).not.toContain("probe_screen");
    expect(requestTools).toEqual(requestTools.map(() => requestTools[0]));
    const results = agent.state.messages.filter((message) => message.role === "toolResult");
    expect(results.map((result) => [result.isError, result.content])).toEqual([
      [false, content],
      [false, content],
    ]);
  },
);
