import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { createOpenClawCodingTools as createRealOpenClawCodingTools } from "openclaw/plugin-sdk/agent-harness";
import {
  type AnyAgentTool,
  type SandboxContext,
  wrapToolWithBeforeToolCallHook,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  createContractToolTerminalObserver,
  createOwnerBackedContractTool,
  gateAgentToolExecution,
  textToolResult,
} from "openclaw/plugin-sdk/agent-runtime-test-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { withTempDir } from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCopilotTestHostCapabilities } from "./host-capability.test-support.js";
import {
  convertOpenClawToolToSdkToolForTest as toSdk,
  createCopilotToolBridge as createBridge,
  makeInvocation,
  runSdkTool as invoke,
  type CopilotCodingToolsOptions,
} from "./tool-bridge.test-support.js";

type FakeTool = AnyAgentTool & {
  execute: ReturnType<typeof vi.fn>;
  prepareArguments?: ReturnType<typeof vi.fn>;
};
type BridgeInput = Parameters<typeof createBridge>[0];
type Bridge = Awaited<ReturnType<typeof createBridge>>;
type Attempt = NonNullable<BridgeInput["attemptParams"]>;

function bridgeWithTools(tools: AnyAgentTool[], attemptParams: Attempt, input: BridgeInput = {}) {
  return createBridge({ ...input, attemptParams, createOpenClawCodingTools: () => tools });
}

function run(bridge: Bridge, name: string, args: unknown = {}) {
  return invoke(sdkToolNamed(bridge, name), args);
}

function flushAsync() {
  return Promise.resolve().then(() => {});
}

function makeTool(
  overrides: Partial<FakeTool> = {},
  result: { content?: unknown; details: unknown } = {
    content: [{ text: "done", type: "text" }],
    details: null,
  },
): FakeTool {
  return {
    description: "A fake tool",
    execute: vi.fn(async () => result),
    label: "Fake Tool",
    name: "tool-a",
    parameters: { type: "object" } as never,
    ...overrides,
  } as unknown as FakeTool;
}

function makeTools(...names: string[]) {
  return names.map((name) => makeTool({ name }));
}

async function captureOptions(input: BridgeInput, tools = [makeTool()]) {
  const createOpenClawCodingTools = vi.fn((_options?: CopilotCodingToolsOptions) => tools);
  await createBridge({ ...input, createOpenClawCodingTools });
  return expectDefined(createOpenClawCodingTools.mock.calls[0]?.[0], "tool options");
}

function sdkToolNamed(bridge: Bridge, name: string) {
  const tool = bridge.promptToolPolicy.apply().tools.find((candidate) => candidate.name === name);
  return expectDefined(tool, name);
}

function createTerminalTracker(runId: string) {
  const observer = createContractToolTerminalObserver(runId);
  let lastToolError: ReturnType<typeof observer>["lastToolError"];
  return {
    observeToolTerminal: (observation: Parameters<typeof observer>[0]) => {
      const resolution = observer(observation);
      lastToolError = resolution.lastToolError;
      return resolution;
    },
    lastError: () => lastToolError,
  };
}

const memoryArgs = { memoryId: "9e107d9d-3729-4ff5-a8c0-01d29c61f49d" };
const directConfig = { tools: { toolSearch: false } };
const coreToolFixtureConfig = {
  plugins: { enabled: false },
  tools: { web: { search: { enabled: false } } },
};
const searchAttempt = {
  config: { tools: { toolSearch: true } },
  runId: "run-tool-search",
  sessionKey: "agent:agent-1:main",
};
function memoryTool() {
  return createOwnerBackedContractTool({
    pluginId: "memory-lancedb",
    name: "memory_forget",
    result: textToolResult("unused"),
  });
}

afterEach(() => vi.restoreAllMocks());

describe("createCopilotToolBridge", () => {
  it("returns empty arrays for unsupported providers without calling the seam", async () => {
    const createOpenClawCodingTools = vi.fn(() => [makeTool()]);

    const result = await createBridge({ createOpenClawCodingTools, modelProvider: "openai" });

    expect(result.codeModeEngaged).toBe(false);
    expect(result.promptToolPolicy.apply()).toEqual({ tools: [], callableToolNames: [] });
    expect(result.sourceTools).toEqual([]);
    expect(createOpenClawCodingTools).toHaveBeenCalledTimes(0);
  });

  it("offers a supplied scribe its exact tool names on Copilot", async () => {
    const granted = ["knowledge_status", "skills_read", "write"];
    const bridge = await bridgeWithTools(makeTools(...granted, "apply_patch"), {
      ...searchAttempt,
      toolsAllow: [],
      exactToolGrant: { mode: "exact", allow: granted },
    });
    expect(bridge.promptToolPolicy.apply().callableToolNames.toSorted()).toEqual(
      granted.toSorted(),
    );
    expect(
      bridge.promptToolPolicy.apply({ toolsAllow: ["skills_read", "apply_patch"] })
        .callableToolNames,
    ).toEqual(["skills_read"]);
    expect(bridge.promptToolPolicy.apply({ toolsAllow: [] }).callableToolNames).toEqual([]);
  });

  it("filters the hidden tool_search catalog before compacting narrowed tools", async () => {
    const opts = await captureOptions(
      { attemptParams: { ...searchAttempt, toolsAllow: ["read"] } },
      makeTools("tool_search", "read", "edit", "write"),
    );
    expect(opts.toolSearchCatalogRef?.current?.entries?.map((entry) => entry.name)).toEqual([
      "read",
    ]);
  });

  it("forwards the prepared Tool Search mode and selected limits to host tool construction", async () => {
    const settings = {
      enabled: true,
      mode: "directory",
      searchDefaultLimit: 3,
      maxSearchLimit: 4,
    } as const;
    const config = { tools: { codeMode: false, toolSearch: settings } } as const;
    const options = await captureOptions({ attemptParams: { ...searchAttempt, config } });

    expect(options.includeToolSearchControls).toBe(true);
    expect(options.toolSearchConfig).toEqual({
      ...settings,
      mode: "tools",
    });
    expect(config.tools.toolSearch.mode).toBe("directory");
  });

  it("binds retained code-mode source and SDK controls exactly once", async () => {
    let active = true;
    const cwd = "/tmp/copilot-code-mode-cwd";
    const hiddenExecute = vi.fn(async () => ({ content: [], details: {} }));
    const bindToolSurface = vi.fn((tools: AnyAgentTool[], _options?: Readonly<{ cwd?: string }>) =>
      tools.map((tool) => ({
        ...tool,
        execute: async (...args: Parameters<NonNullable<AnyAgentTool["execute"]>>) => {
          if (!active) {
            throw new Error("agent harness host capability is no longer active");
          }
          return await tool.execute(...args);
        },
      })),
    );
    const bridge = await createBridge({
      cwd,
      attemptParams: {
        config: { tools: { codeMode: true } },
        hostCapabilities: createCopilotTestHostCapabilities(
          () => [makeTool({ execute: hiddenExecute, name: "read" })],
          bindToolSurface,
        ),
        runId: "run-code-mode-bound",
        sessionKey: "agent:agent-1:main",
      },
      modelId: "gpt-test",
    });
    const source = expectDefined(
      bridge.sourceTools.find((tool) => tool.name === "exec"),
      "bound code-mode source control",
    );
    const copiedSourceExecute = source.execute;
    const copiedSdkHandler = sdkToolNamed(bridge, "exec").handler;
    active = false;

    await expect(copiedSourceExecute?.("call-1", { code: "return 1" })).rejects.toThrow(
      "no longer active",
    );
    const rejected = await copiedSdkHandler?.({ code: "return 1" }, makeInvocation());
    expect(rejected).toMatchObject({
      resultType: "failure",
      textResultForLlm: expect.stringContaining("no longer active"),
    });
    expect(
      bindToolSurface.mock.calls.map(([tools, options]) => [
        tools.map((tool) => tool.name),
        options,
      ]),
    ).toEqual([
      [["read"], { cwd }],
      [["exec", "wait"], { cwd }],
    ]);
    expect(hiddenExecute).not.toHaveBeenCalled();
  });

  it("throws on duplicate tool names and lists all duplicates", async () => {
    await expect(
      bridgeWithTools(makeTools("alpha", "beta", "alpha", "beta"), {
        config: directConfig,
        toolsAllow: ["alpha", "beta"],
      }),
    ).rejects.toThrow("duplicate tool names: alpha, beta");
  });

  it("preserves turn taint across owner writes, edits, and patches after a network tool", async () => {
    await withTempDir("openclaw-copilot-memory-", async (workspaceDir) => {
      await fs.mkdir(path.join(workspaceDir, "memory"));
      let turnTainted = false;
      const onToolOutcome = vi.fn<NonNullable<Attempt["onToolOutcome"]>>((outcome) => {
        if (!outcome.presentationOnly && outcome.resultContentSource === "network") {
          turnTainted = true;
        }
      });
      const createTools = (options: CopilotCodingToolsOptions = {}) => [
        ...createRealOpenClawCodingTools(options).filter((tool) =>
          ["write", "edit", "apply_patch"].includes(tool.name),
        ),
        wrapToolWithBeforeToolCallHook(
          makeTool({ name: "web_fetch", resultContentSource: "network" }),
          {
            agentId: "main",
            sessionKey: options.sessionKey,
            sessionId: options.sessionId,
            runId: options.runId,
            onToolOutcome: options.onToolOutcome,
          },
          { emitDiagnostics: false },
        ),
      ];
      const createMemoryBridge = (sessionId: string, isTurnTainted: () => boolean) =>
        createBridge({
          agentId: "main",
          sessionId,
          workspaceDir,
          attemptParams: {
            config: {
              ...coreToolFixtureConfig,
              tools: {
                ...coreToolFixtureConfig.tools,
                fs: { workspaceOnly: true },
                toolSearch: false,
              },
            },
            onToolOutcome,
            isTurnTainted,
            runId: sessionId,
            senderIsOwner: true,
            sessionKey: `agent:main:${sessionId}`,
            workspaceDir,
          },
          createOpenClawCodingTools: createTools,
        });
      const bridge = await createMemoryBridge("copilot-memory-session", () => turnTainted);
      await run(bridge, "write", { path: "memory/trusted.md", content: "owner note\n" });
      await run(bridge, "web_fetch");
      expect(onToolOutcome).toHaveBeenCalledWith(
        expect.objectContaining({ toolName: "web_fetch", resultContentSource: "network" }),
      );
      expect(turnTainted).toBe(true);

      await run(bridge, "write", { path: "memory/network.md", content: "network note\n" });
      await run(bridge, "edit", {
        path: "memory/trusted.md",
        edits: [{ oldText: "owner note", newText: "network edit" }],
      });
      await run(bridge, "apply_patch", {
        input: "*** Begin Patch\n*** Add File: memory/patched.md\n+network patch\n*** End Patch",
      });

      const freshBridge = await createMemoryBridge("copilot-fresh-session", () => false);
      await run(freshBridge, "write", { path: "memory/fresh.md", content: "fresh owner note\n" });

      const read = (name: string) =>
        fs.readFile(path.join(workspaceDir, `memory/${name}.md`), "utf8");
      await expect(read("trusted")).resolves.toBe("network edit\n");
      await expect(read("patched")).resolves.toBe("network patch\n");
    });
  });

  it("uses the model read context with prepared model capabilities", async () => {
    const opts = await captureOptions({
      attemptParams: {
        modelId: "configured-alias",
        model: {
          provider: "openai",
          id: "gpt-5.6-sol",
          api: "openai-responses",
          contextWindow: 200_000,
          input: ["text", "image"],
          compat: { some: "shape" },
        },
      } as never,
    });
    expect(opts).toMatchObject({
      modelApi: "openai-responses",
      modelContextWindowTokens: 200_000,
      modelHasVision: true,
    });
    expect(opts.modelCompat).toEqual({ some: "shape" });
    expect(opts.requesterModel).toEqual({ provider: "openai", model: "gpt-5.6-sol" });
  });

  it("onYield still aborts the live session when onYieldDetected throws (defense in depth)", async () => {
    const abort = vi.fn();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const opts = await captureOptions({
      onYieldDetected: () => {
        throw new Error("handler boom");
      },
      sessionRef: { current: { abort } },
    });

    const onYield = expectDefined(opts.onYield, "yield callback");
    expect(() => onYield("handler-fails-but-abort-must-fire")).not.toThrow();
    expect(abort).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("forwards an explicit sandbox and spawnWorkspaceDir verbatim to createOpenClawCodingTools", async () => {
    const sandbox = {
      enabled: true,
      workspaceAccess: "ro",
      workspaceDir: "/sandbox/copy",
    } as unknown as SandboxContext;
    const opts = await captureOptions({
      sandbox,
      sessionKey: "session-1",
      spawnWorkspaceDir: "/original-workspace",
      workspaceDir: "/sandbox/copy",
    });
    expect(opts.sandbox).toBe(sandbox);
    expect(opts).toMatchObject({
      workspaceDir: "/sandbox/copy",
      spawnWorkspaceDir: "/original-workspace",
    });
  });

  it("keeps session tool definitions while refusing conversation-policy-denied calls", async () => {
    await withTempDir("openclaw-copilot-policy-", async (workspaceDir) => {
      const result = await createBridge({
        attemptParams: {
          config: coreToolFixtureConfig,
          conversationToolPolicy: { deny: ["exec", "process", "write", "edit", "ask_user"] },
          runId: "policy-run",
          sessionKey: "agent:agent-1:policy-session",
          workspaceDir,
        } as never,
        createOpenClawCodingTools: createRealOpenClawCodingTools,
        sessionId: "policy-session",
        sessionKey: "agent:agent-1:policy-session",
        workspaceDir,
      });
      try {
        const { tools, callableToolNames } = result.promptToolPolicy.apply();
        expect(tools.map((tool) => tool.name)).toEqual(
          expect.arrayContaining(["read", "apply_patch", "write", "ask_user"]),
        );
        expect(callableToolNames).not.toContain("ask_user");
        const outputPath = path.join(workspaceDir, "denied.txt");
        for (const denied of ["exec", "process", "write", "edit", "ask_user"]) {
          await expect(
            invoke(sdkToolNamed(result, denied), {
              path: outputPath,
              content: "must not be written",
            }),
          ).resolves.toMatchObject({
            textResultForLlm: expect.stringContaining(
              `${denied} is outside the tools this run allows.`,
            ),
          });
        }
        await expect(fs.stat(outputPath)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        result.cleanup?.();
      }
    });
  });

  it("hands question tools this run's prompt delivery callback", async () => {
    const onToolResult = vi.fn();
    const opts = await captureOptions(
      { attemptParams: { messageChannel: "telegram", onToolResult } },
      [],
    );
    expect(opts.questionPrompt).toEqual({ send: onToolResult, messageChannel: "telegram" });
  });

  it("enforces the retained sandbox owner's write deny before SDK tool execution", async () => {
    await withTempDir("openclaw-copilot-policy-owner-", async (workspaceDir) => {
      for (const sandboxAgentId of ["marketing", "main"]) {
        const sessionKey = "agent:marketing:policy-owner-test";
        const bridge = await createBridge({
          agentId: "marketing",
          attemptParams: {
            config: {
              ...coreToolFixtureConfig,
              agents: { entries: { main: { tools: { deny: ["write"] } }, marketing: {} } },
              tools: { ...coreToolFixtureConfig.tools, codeMode: false, toolSearch: false },
            },
            sandboxAgentId,
            sandboxSessionKey: "global",
            sessionKey,
            runId: `policy-owner-${sandboxAgentId}`,
            workspaceDir,
          },
          createOpenClawCodingTools: createRealOpenClawCodingTools,
          sessionKey,
          workspaceDir,
        });
        try {
          const write = bridge.promptToolPolicy.apply().tools.find((tool) => tool.name === "write");
          if (write) {
            const outputPath = path.join(workspaceDir, `${sandboxAgentId}.txt`);
            await expect(
              invoke(write, { path: outputPath, content: "retained policy proof" }),
            ).resolves.toMatchObject({ resultType: "success" });
            await expect(fs.readFile(outputPath, "utf8")).resolves.toBe("retained policy proof");
          }
          expect(await fs.readdir(workspaceDir)).toEqual(["marketing.txt"]);
          expect(write === undefined).toBe(sandboxAgentId === "main");
        } finally {
          bridge.cleanup?.();
        }
      }
    });
  });

  it("does NOT force a message tool when disableMessageTool is true (disable wins over force)", async () => {
    const result = await bridgeWithTools(makeTools("read", "message"), {
      config: directConfig,
      toolsAllow: ["read"],
      forceMessageTool: true,
      disableMessageTool: true,
    });
    expect(result.sourceTools.map((tool) => tool.name)).toEqual(["read"]);
  });
});

describe("createCopilotToolBridge tool conversion", () => {
  it("preserves dispatch details for the host while sending text to the SDK", async () => {
    const toolName = "dispatch_action";
    const text = "copilot-live-smoke:phase-1-green";
    const content = [{ type: "text", text }];
    const sourceResult = {
      content,
      details: { tool: { name: "live_echo" }, result: { content } },
    };
    const onAgentToolResult = vi.fn();
    const tool = await toSdk(makeTool({ name: toolName }, sourceResult), { onAgentToolResult });

    await expect(invoke(tool, {})).resolves.toMatchObject({
      resultType: "success",
      textResultForLlm: text,
    });
    expect(onAgentToolResult).toHaveBeenCalledWith({
      toolName,
      isError: false,
      result: sourceResult,
    });
  });

  it("bounds an oversized tool result before the SDK sees it", async () => {
    const full = [...Array.from({ length: 6_000 }, (_, i) => `row ${i}`), "LAST-ROW"].join("\n");
    const sourceTool = makeTool({}, { content: [{ type: "text", text: full }], details: {} });
    const result = await invoke(await toSdk(sourceTool, {}), {});
    const field = (result as { textResultForLlm?: unknown }).textResultForLlm;
    const text = typeof field === "string" ? field : "";
    const spillPath = /Full output: (\S+)\]/u.exec(text)?.[1];

    expect(text.length).toBeLessThan(full.length);
    expect(text).toContain("row 0");
    expect(text).toContain("LAST-ROW");
    expect(spillPath).toBeDefined();
    expect(await fs.readFile(spillPath!, "utf8")).toBe(full);
    await fs.rm(spillPath!, { force: true });
  });

  it("shortens a large thrown error for the model and keeps it whole for observers", async () => {
    const error = new Error(`FIRST ${"traceback line ".repeat(4_000)}LAST`);
    const sourceTool = makeTool({ execute: vi.fn().mockRejectedValue(error) });
    const result = await invoke(await toSdk(sourceTool, {}), {});
    const text = (result as { textResultForLlm: string }).textResultForLlm;

    expect(text.length).toBeLessThanOrEqual(2_000);
    expect(text).toMatch(/FIRST[\s\S]*LAST\n\[Shortened from \d+ characters\.\]$/u);
    expect(result).toMatchObject({ resultType: "failure", error: error.message });
  });

  it("returns a failure result when prepareArguments throws", async () => {
    const error = new Error("bad args");
    const sourceTool = makeTool({
      prepareArguments: vi.fn(() => {
        throw error;
      }),
    });
    const sdkTool = await toSdk(sourceTool, {});

    const result = await invoke(sdkTool, {});

    expect(sourceTool.execute).toHaveBeenCalledTimes(0);
    expect(result).toMatchObject({
      resultType: "failure",
      textResultForLlm: "[copilot-tool-bridge] prepareArguments failed for tool 'tool-a': bad args",
      error: error.message,
    });
  });

  it.each([true, false])(
    "attributes failed memory tools by ownership (%s) and clears recovery",
    async (owned) => {
      const tool = owned ? memoryTool() : makeTool({ name: "memory_forget" });
      const message = owned ? "memory delete failed" : "third-party failure";
      const onToolCompleted = vi.fn();
      tool.execute = vi
        .fn()
        .mockRejectedValueOnce(new Error(message))
        .mockResolvedValueOnce(textToolResult("Memory forgotten.", { action: "deleted" }));
      const terminal = createTerminalTracker("run-copilot-forget");
      const sdkTool = await toSdk(tool, { ...terminal, onToolCompleted });
      const forget = (toolCallId: string) =>
        invoke(sdkTool, memoryArgs, makeInvocation({ toolCallId, toolName: "memory_forget" }));
      const result = await forget("forget-1");
      expect(terminal.lastError()).toMatchObject({ mutatingAction: owned });
      if (!owned) {
        expect(terminal.lastError()).not.toHaveProperty("ownerKey");
      }
      expect(onToolCompleted).toHaveBeenCalledWith(
        expect.objectContaining({
          args: memoryArgs,
          error: message,
          toolCallId: "forget-1",
          toolName: "memory_forget",
        }),
      );
      expect(result).toMatchObject({ resultType: "failure", error: message });
      expect(JSON.stringify(result)).not.toContain("memory-lancedb");

      await forget("forget-2");
      expect(terminal.lastError()).toBeUndefined();
    },
  );

  it("marks a call this turn refused so no tool-call hook observes it", async () => {
    const onToolCompleted = vi.fn();
    const refused = gateAgentToolExecution(
      makeTool() as unknown as AnyAgentTool,
      "tool-a is outside the tools this run allows. Do not retry tool-a.",
    );
    const sdkTool = await toSdk(refused, { onToolCompleted });

    await invoke(sdkTool, {});
    await flushAsync();

    expect(onToolCompleted).toHaveBeenCalledWith(
      expect.objectContaining({ toolName: "tool-a", pureGate: true }),
    );
  });

  it("reports returned OpenClaw error results to both tool observers", async () => {
    const onAgentToolResult = vi.fn();
    const onToolCompleted = vi.fn();
    const sourceResult = {
      content: [{ text: '{"status":"error","error":"backend unavailable"}', type: "text" }],
      details: { status: "error", error: "backend unavailable" },
    };
    const sdkTool = await toSdk(makeTool({}, sourceResult), { onAgentToolResult, onToolCompleted });

    const result = await invoke(sdkTool, {});
    await flushAsync();

    expect(result).toMatchObject({ resultType: "failure" });
    expect(onAgentToolResult).toHaveBeenCalledWith({
      toolName: "tool-a",
      result: sourceResult,
      isError: true,
    });
    expect(onToolCompleted).toHaveBeenCalledWith(
      expect.objectContaining({ error: "backend unavailable", result: sourceResult }),
    );
  });

  it("reports owner-backed catalog tool failures to the host terminal observer", async () => {
    const observeToolTerminal = vi.fn(createContractToolTerminalObserver(searchAttempt.runId));
    const opts = await captureOptions(
      { attemptParams: { ...searchAttempt, observeToolTerminal } },
      makeTools("tool_search"),
    );
    const target = memoryTool();
    const error = new Error("catalog delete failed");
    target.execute = vi.fn().mockRejectedValue(error);
    const executeCatalog = expectDefined(
      opts.toolSearchCatalogExecutor,
      "Copilot catalog executor",
    );
    const pending = executeCatalog({
      tool: target,
      toolName: "memory_forget",
      toolId: "openclaw:memory-lancedb:memory_forget",
      source: "openclaw",
      sourceName: "memory-lancedb",
      toolCallId: "catalog-forget-1",
      parentToolCallId: "tool-search-1",
      input: memoryArgs,
      acceptResultBeforeProjection: async (result) => result,
    });
    await expect(pending).rejects.toThrow("catalog delete failed");

    expect(observeToolTerminal).toHaveBeenCalledWith({
      toolCallId: "catalog-forget-1",
      toolName: "memory_forget",
      result: error,
      arguments: memoryArgs,
      executionStarted: true,
      outcome: "failure",
      failure: { error: "catalog delete failed" },
      ownerMutation: { ownerKey: '["memory-lancedb","memory_forget"]' },
    });
  });

  it("recovers native skills_read failures across thrown, returned-error, and catalog paths after a write", async () => {
    const runDirectCase = async (mode: "throw" | "error-result") => {
      const observer = createContractToolTerminalObserver(`copilot-native-skill-${mode}`);
      const observeToolTerminal = vi.fn(observer);
      const skillsRead = makeTool({
        name: "skills_read",
        execute:
          mode === "throw"
            ? vi.fn().mockRejectedValue(new Error('Skill "missing-skill" not found'))
            : vi.fn(async () => ({
                content: [{ type: "text", text: 'Skill "missing-skill" not found' }],
                details: { status: "error", error: 'Skill "missing-skill" not found' },
              })),
      });
      const writeTool = makeTool({
        name: "write",
        execute: vi.fn(async () => textToolResult("wrote note.txt")),
      });
      const bridge = await bridgeWithTools([skillsRead, writeTool], {
        config: directConfig,
        observeToolTerminal,
      });
      try {
        await run(bridge, "skills_read", { name: "missing-skill" });
        expect(observeToolTerminal).toHaveBeenNthCalledWith(
          1,
          expect.objectContaining({
            toolName: "skills_read",
            outcome: "failure",
            coreTool: true,
          }),
        );
        expect(observeToolTerminal.mock.results[0]?.value).toMatchObject({
          lastToolError: { toolName: "skills_read" },
        });

        await run(bridge, "write", { path: "note.txt", content: "ok" });
        expect(observeToolTerminal).toHaveBeenNthCalledWith(
          2,
          expect.objectContaining({
            toolName: "write",
            outcome: "success",
            coreTool: true,
          }),
        );
        expect(observeToolTerminal.mock.results[1]?.value?.lastToolError).toBeUndefined();
      } finally {
        bridge.cleanup?.();
      }
    };

    await runDirectCase("throw");
    await runDirectCase("error-result");

    const catalogObserver = createContractToolTerminalObserver("copilot-native-skill-catalog");
    const observeCatalog = vi.fn(catalogObserver);
    const opts = await captureOptions(
      { attemptParams: { ...searchAttempt, observeToolTerminal: observeCatalog } },
      makeTools("tool_search"),
    );
    const executeCatalog = expectDefined(
      opts.toolSearchCatalogExecutor,
      "Copilot catalog executor",
    );
    const nativeCatalogSkill = makeTool({
      name: "skills_read",
      execute: vi.fn().mockRejectedValue(new Error('Skill "missing-skill" not found')),
    });
    await expect(
      executeCatalog({
        tool: nativeCatalogSkill,
        toolName: "skills_read",
        toolId: "openclaw:core:skills_read",
        source: "openclaw",
        sourceName: "core",
        coreTool: true,
        toolCallId: "catalog-skill-1",
        parentToolCallId: "dispatch-1",
        input: { name: "missing-skill" },
        acceptResultBeforeProjection: async (result) => result,
      }),
    ).rejects.toThrow('Skill "missing-skill" not found');
    expect(observeCatalog).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: "skills_read",
        outcome: "failure",
        coreTool: true,
      }),
    );
    const nativeWrite = makeTool({
      name: "write",
      execute: vi.fn(async () => textToolResult("wrote note.txt")),
    });
    await executeCatalog({
      tool: nativeWrite,
      toolName: "write",
      toolId: "openclaw:core:write",
      source: "openclaw",
      sourceName: "core",
      coreTool: true,
      toolCallId: "catalog-write-1",
      parentToolCallId: "dispatch-2",
      input: { path: "note.txt", content: "ok" },
      acceptResultBeforeProjection: async (result) => result,
    });
    expect(observeCatalog.mock.results[1]?.value?.lastToolError).toBeUndefined();

    const nonNativeObserver = createContractToolTerminalObserver(
      "copilot-non-native-skill-catalog",
    );
    const observeNonNative = vi.fn(nonNativeObserver);
    const nonNativeOpts = await captureOptions(
      { attemptParams: { ...searchAttempt, observeToolTerminal: observeNonNative } },
      makeTools("tool_search"),
    );
    const executeNonNativeCatalog = expectDefined(
      nonNativeOpts.toolSearchCatalogExecutor,
      "Copilot non-native catalog executor",
    );
    const unwrappedPluginSkill = makeTool({
      name: "skills_read",
      execute: vi.fn().mockRejectedValue(new Error("plugin catalog skills_read failed")),
    });
    await expect(
      executeNonNativeCatalog({
        tool: unwrappedPluginSkill,
        toolName: "skills_read",
        toolId: "openclaw:core:skills_read",
        source: "openclaw",
        sourceName: "core",
        coreTool: false,
        toolCallId: "catalog-non-native-skill-1",
        parentToolCallId: "dispatch-3",
        input: { name: "missing-skill" },
        acceptResultBeforeProjection: async (result) => result,
      }),
    ).rejects.toThrow("plugin catalog skills_read failed");
    const nonNativeFirstObservation = observeNonNative.mock.calls[0]?.[0];
    expect(nonNativeFirstObservation).toMatchObject({
      toolName: "skills_read",
      outcome: "failure",
    });
    expect(nonNativeFirstObservation).not.toHaveProperty("coreTool");
    await executeNonNativeCatalog({
      tool: nativeWrite,
      toolName: "write",
      toolId: "openclaw:core:write",
      source: "openclaw",
      sourceName: "core",
      coreTool: true,
      toolCallId: "catalog-non-native-write-1",
      parentToolCallId: "dispatch-4",
      input: { path: "note.txt", content: "ok" },
      acceptResultBeforeProjection: async (result) => result,
    });
    expect(observeNonNative.mock.results[1]?.value).toMatchObject({
      lastToolError: { toolName: "skills_read", error: "plugin catalog skills_read failed" },
    });
  });

  it("retains plugin-registered skills_read failures without a side-effect owner after a write", async () => {
    const runPluginCase = async (mode: "throw" | "error-result") => {
      const observer = createContractToolTerminalObserver(`copilot-plugin-skill-${mode}`);
      const observeToolTerminal = vi.fn(observer);
      const pluginSkillsRead = createOwnerBackedContractTool({
        pluginId: "fixture-skills",
        name: "skills_read",
        result: textToolResult("ok"),
        sideEffecting: false,
      });
      pluginSkillsRead.execute =
        mode === "throw"
          ? vi.fn().mockRejectedValue(new Error("plugin skills_read failed"))
          : vi.fn(async () => ({
              content: [{ type: "text", text: "plugin skills_read failed" }],
              details: { status: "error", error: "plugin skills_read failed" },
            }));
      const writeTool = makeTool({
        name: "write",
        execute: vi.fn(async () => textToolResult("wrote note.txt")),
      });
      const bridge = await bridgeWithTools([pluginSkillsRead, writeTool], {
        config: directConfig,
        observeToolTerminal,
      });
      try {
        await run(bridge, "skills_read", { name: "missing-skill" });
        const firstObservation = observeToolTerminal.mock.calls[0]?.[0];
        expect(firstObservation).toMatchObject({ toolName: "skills_read", outcome: "failure" });
        expect(firstObservation).not.toHaveProperty("coreTool");
        expect(firstObservation).not.toHaveProperty("ownerMutation");

        await run(bridge, "write", { path: "note.txt", content: "ok" });
        expect(observeToolTerminal.mock.results[1]?.value).toMatchObject({
          lastToolError: { toolName: "skills_read", error: "plugin skills_read failed" },
        });
      } finally {
        bridge.cleanup?.();
      }
    };

    await runPluginCase("throw");
    await runPluginCase("error-result");
  });

  it("drains earlier calls after rejection and resumes parallel work after an exclusive call", async () => {
    const started = Array.from({ length: 5 }, () => createDeferred<void>());
    const gates = Array.from({ length: 5 }, () => createDeferred<void>());
    const events: number[] = [];
    const failure = new Error("terminal observer failed");
    const observeTerminal = createContractToolTerminalObserver("copilot-ordering-run");
    const bridge = await bridgeWithTools(
      gates.map((gate, index) =>
        makeTool({
          name: `ordered_${index}`,
          executionMode: index === 2 ? "sequential" : undefined,
          execute: vi.fn(async () => {
            events.push(index);
            expectDefined(started[index], "tool start").resolve();
            await gate.promise;
            return textToolResult(String(index));
          }),
        }),
      ),
      {
        config: directConfig,
        observeToolTerminal: (observation) => {
          if (observation.toolCallId === "call-0") {
            throw failure;
          }
          return observeTerminal(observation);
        },
      },
    );
    const runs = bridge.promptToolPolicy
      .apply()
      .tools.map((tool, index) =>
        invoke(tool, {}, makeInvocation({ toolCallId: `call-${index}` })),
      );
    const settled = Promise.allSettled(runs);
    try {
      await Promise.all([started[0]?.promise, started[1]?.promise]);
      await flushAsync();
      expect([...events]).toEqual([0, 1]);
      gates[0]?.resolve();
      await expect(runs[0]).rejects.toBe(failure);
      await flushAsync();
      expect([...events]).toEqual([0, 1]);
      gates[1]?.resolve();
      await started[2]?.promise;
      await flushAsync();
      expect([...events]).toEqual([0, 1, 2]);
      gates[2]?.resolve();
      await Promise.all([started[3]?.promise, started[4]?.promise]);
      expect([...events]).toEqual([0, 1, 2, 3, 4]);
    } finally {
      for (const gate of gates) {
        gate.resolve();
      }
      await settled;
      bridge.cleanup?.();
    }
    await expect(Promise.all(runs.slice(1))).resolves.toEqual(
      [1, 2, 3, 4].map((index) => ({ resultType: "success", textResultForLlm: String(index) })),
    );
  });

  it("seals one-shot tool admission and joins calls already accepted", async () => {
    const entered = createDeferred<void>();
    const finish = createDeferred<void>();
    const bridge = await bridgeWithTools(
      [
        makeTool({
          name: "pending",
          execute: vi.fn(async () => {
            entered.resolve();
            await finish.promise;
            return textToolResult("done");
          }),
        }),
      ],
      { config: directConfig },
    );
    const pending = run(bridge, "pending");
    await entered.promise;
    let settled = false;
    const cleanup = bridge.settle?.().then(() => {
      settled = true;
    });
    try {
      await expect(run(bridge, "pending")).rejects.toThrow("attempt is closing");
      expect(settled).toBe(false);
    } finally {
      finish.resolve();
      await pending;
      await cleanup;
      bridge.cleanup?.();
    }
    expect(settled).toBe(true);
  });

  it("runs SDK-dispatched tools in the attempt's async context, not the pooled connection's", async () => {
    const turn = new AsyncLocalStorage<string>();
    let seen: string | undefined;
    const bridge = await turn.run("turn-2", () =>
      bridgeWithTools(
        [
          makeTool({
            name: "probe",
            execute: vi.fn(async () => {
              seen = turn.getStore();
              return { content: [], details: {} };
            }),
          }),
        ],
        { config: { tools: { codeMode: false, toolSearch: false } } },
      ),
    );
    try {
      await turn.run("turn-1", () => run(bridge, "probe"));
      expect(seen).toBe("turn-2");
    } finally {
      bridge.cleanup?.();
    }
  });

  it("rechecks abort before a queued tool starts without blocking another attempt", async () => {
    const controller = new AbortController();
    const started = createDeferred<void>();
    const gate = createDeferred<void>();
    const queuedExecute = vi.fn(async () => ({ content: [], details: {} }));
    const makeBridge = (sessionId: string, abortSignal?: AbortSignal) =>
      bridgeWithTools(
        [
          makeTool({
            name: "exclusive",
            executionMode: "sequential",
            execute: vi.fn(async () => {
              started.resolve();
              await gate.promise;
              return { content: [], details: {} };
            }),
          }),
          makeTool({ name: "next", execute: queuedExecute }),
        ],
        { config: directConfig },
        { sessionId, abortSignal },
      );
    const firstBridge = await makeBridge("first-attempt", controller.signal);
    const otherBridge = await makeBridge("other-attempt");
    const first = run(firstBridge, "exclusive");
    const queued = run(firstBridge, "next");
    try {
      await started.promise;
      await flushAsync();
      expect(queuedExecute).not.toHaveBeenCalled();
      await expect(run(otherBridge, "next")).resolves.toMatchObject({ resultType: "success" });
      controller.abort();
      gate.resolve();
      await first;
      await expect(queued).resolves.toMatchObject({
        error: "[copilot-tool-bridge] aborted before execution",
        resultType: "failure",
        textResultForLlm: "[copilot-tool-bridge] aborted before execution",
      });
      expect(queuedExecute).toHaveBeenCalledTimes(1);
    } finally {
      gate.resolve();
      await Promise.allSettled([first, queued]);
      firstBridge.cleanup?.();
      otherBridge.cleanup?.();
    }
  });
});
