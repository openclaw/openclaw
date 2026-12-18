import { publishRuntimeToolInputSchema } from "@openclaw/ai/internal/tool-schema";
import { expectDefined } from "@openclaw/normalization-core";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getInternalToolExecutionPreparer } from "../../packages/agent-core/src/internal-hooks.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../plugins/hook-runner-global.js";
import { addTestHook } from "../plugins/hooks.test-fixtures.js";
import { createEmptyPluginRegistry } from "../plugins/registry.js";
import { setPluginToolMeta } from "../plugins/tool-metadata.js";
import {
  gateAgentToolExecution,
  markAgentToolExecutionUnavailable,
} from "./agent-tool-availability.js";
import { copyAgentToolMetadata } from "./agent-tool-metadata.js";
import { wrapToolWithAbortSignal } from "./agent-tools.abort.js";
import { wrapToolWithBeforeToolCallHook } from "./agent-tools.before-tool-call.wrapper.js";
import {
  applyCodeModeCatalog,
  buildCodeModeCatalogPrompt,
  runCodeModeScriptHeadless,
} from "./code-mode.js";
import {
  createCodeModeHarness,
  resetCodeModeTestState,
  runUntilCompleted,
} from "./code-mode.test-support.js";
import {
  createToolResultPromptProjectionState,
  prepareSessionToolSurface,
  readSessionPinnedTools,
} from "./embedded-agent-runner/session-prompt-state.js";
import { describeSessionToolDefinition } from "./embedded-agent-runner/session-tool-definition.js";
import { collectPluginToolRoutes } from "./harness/prompt-tool-policy.js";
import { createAgentHarnessToolSurfaceRuntimeCore } from "./harness/tool-surface-bridge.js";
import { projectMcpCallToolResult } from "./mcp-content.js";
import { createMcpJsonSchemaValidator } from "./mcp-json-schema-validator.js";
import { normalizeMcpToolCatalog } from "./mcp-tool-metadata.js";
import { prepareCandidateModelProfile } from "./model-profile-selection.js";
import { fakeTool } from "./test-helpers/fake-tool.js";
import * as schemaHints from "./tool-schema-hints.js";
import {
  addClientToolsToToolCatalog,
  clearToolSearchCatalog,
  registerHeadlessToolSearchCatalog,
} from "./tool-search-catalog.js";
import { ToolSearchRuntime } from "./tool-search-runtime.js";
import { createToolSearchCatalogRef, resolveToolSearchConfig } from "./tool-search.js";
import { jsonResult, type AnyAgentTool } from "./tools/common.js";
import {
  getGatewayToolCallerIdentity,
  wrapToolWithGatewayCallerIdentity,
} from "./tools/gateway-caller-context.js";

describe("catalog reuse across run lifetimes", () => {
  afterEach(resetCodeModeTestState);

  it("walks each rendered schema once across fresh runs and never walks it for callable names", () => {
    const config = { tools: { codeMode: { enabled: true } } };
    const hints = vi.spyOn(schemaHints, "compactToolInputHint");
    const parameters = publishRuntimeToolInputSchema({
      type: "object",
      properties: { value: { type: "string" } },
    }).schema as AnyAgentTool["parameters"];
    const target = {
      ...fakeTool("count_catalog_hint", "Synthetic oversized catalog metadata.".repeat(33_000)),
      parameters,
    };
    let firstPrompt: string | undefined;
    try {
      for (const [run, agentId] of ["main", "other", "main", "other"].entries()) {
        const surface = createAgentHarnessToolSurfaceRuntimeCore({
          config,
          modelToolsEnabled: true,
          sessionKey: `agent:${agentId}:hint-count-${run % 3}`,
          runId: `hint-count-${run}`,
        });
        try {
          const prepared = surface.compactTools([{ ...target }]);
          const ref = expectDefined(surface.toolSearchCatalogRef, "Code Mode catalog ref");
          const entries = expectDefined(ref.current, "Code Mode catalog").entries;
          expect(prepared.catalog.catalogReused).toBe(false);
          collectPluginToolRoutes(prepared.tools, entries);
          expect(hints).toHaveBeenCalledTimes(run === 0 ? 0 : 1);
          const prompt = prepared.promptToolPolicy.apply().toolSchemaDirectoryPrompt;
          expect(prompt).toContain("- count_catalog_hint { value?: string } -> ?");
          firstPrompt ??= prompt;
          expect(prompt).toBe(firstPrompt);
        } finally {
          surface.cleanup();
        }
      }
      expect(hints).toHaveBeenCalledExactlyOnceWith(parameters);
    } finally {
      hints.mockRestore();
    }
  });

  it("keeps a restored Code Mode exec bound to JavaScript while retaining direct tools", async () => {
    const h = createCodeModeHarness();
    const shell = fakeTool("exec", "Run a shell command.");
    shell.parameters = Type.Object({ command: Type.String() });
    shell.execute = async () =>
      jsonResult({ status: "completed", exitCode: 0, aggregated: "shell-result", durationMs: 0 });
    const retained = fakeTool("retained", "A previously direct tool.");
    retained.execute = async () => jsonResult({ retained: true });
    const pin = {
      state: { activeAttempts: 0, toolResults: createToolResultPromptProjectionState() },
      routeKey: "code-mode-pin",
      toolPolicy: "same-policy",
      entries: [],
    };
    try {
      const initial = prepareSessionToolSurface({
        ...pin,
        tools: applyCodeModeCatalog({
          ...h.ctx,
          tools: [...h.tools, shell, { ...retained, catalogMode: "direct-only" }],
        }).tools,
      });
      const pinnedTools = readSessionPinnedTools(pin);
      h.catalogRef.sessionPinnedToolNames =
        pinnedTools && new Set(pinnedTools.map((tool) => tool.name));
      const restored = prepareSessionToolSurface({
        ...pin,
        tools: applyCodeModeCatalog({ ...h.ctx, tools: [...h.tools, shell, retained] }).tools,
      });
      expect(restored.map(describeSessionToolDefinition)).toEqual(
        initial.map(describeSessionToolDefinition),
      );
      expect(
        await runUntilCompleted({
          execTool: expectDefined(
            restored.find((tool) => tool.name === "exec"),
            "Code Mode exec",
          ),
          waitTool: expectDefined(
            restored.find((tool) => tool.name === "wait"),
            "Code Mode wait",
          ),
          code: 'return "javascript:" + (await exec({ command: "nested" })).aggregated;',
        }),
      ).toMatchObject({ status: "completed", value: "javascript:shell-result" });
      expect(
        await expectDefined(
          restored.find((tool) => tool.name === "retained"),
          "Pinned tool",
        ).execute("direct", {}),
      ).toMatchObject({ details: { retained: true } });
    } finally {
      clearToolSearchCatalog({ catalogRef: h.catalogRef });
    }
  });

  it("the catalog keeps the gated executor when rebinding its hook context", async () => {
    const source = fakeTool("gated_catalog", "Read a synthetic record.");
    const execute = vi.spyOn(source, "execute");
    const wrapped = wrapToolWithBeforeToolCallHook(source);
    const refusal = "This tool is unavailable for this turn.";
    const gated = markAgentToolExecutionUnavailable(
      copyAgentToolMetadata(wrapped, gateAgentToolExecution(wrapped, refusal)),
    );
    const catalogRef = createToolSearchCatalogRef();
    registerHeadlessToolSearchCatalog({ catalogRef, tools: [gated], hookContext: {} });
    const entry = expectDefined(catalogRef.current?.entries[0], "Refused catalog entry");
    // SAFETY: This catalog registers only the native fixture tool.
    const tool = entry.tool as AnyAgentTool;

    expect(await tool.execute("refused-catalog", {})).toMatchObject({
      content: [{ type: "text", text: refusal }],
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("reuses the published hook wrapper across repeated Code Mode calls", async () => {
    const config = { tools: { codeMode: { enabled: true } } };
    const hookContext = { config, runId: "catalog-execution" };
    const target = fakeTool("catalog_execution", "Read a synthetic record.");
    target.prepareBeforeToolCallParams = vi.fn((input) => input);
    const prepared = wrapToolWithBeforeToolCallHook(target, hookContext);
    const surface = createAgentHarnessToolSurfaceRuntimeCore({ config, modelToolsEnabled: true });
    try {
      surface.compactTools([prepared], { hookContext });
      const ref = expectDefined(surface.toolSearchCatalogRef, "Code Mode catalog ref");
      const entry = expectDefined(ref.current?.entries[0], "Code Mode target");
      let replacements = 0;
      const runtime = new ToolSearchRuntime(
        {
          catalogRef: ref,
          async executeTool({ tool, toolCallId, input, signal, acceptResultBeforeProjection }) {
            replacements += Number(tool !== entry.tool);
            // SAFETY: This catalog registers only the native fixture tool.
            const executor = tool as AnyAgentTool;
            return await acceptResultBeforeProjection(
              await executor.execute(toolCallId, input, signal),
            );
          },
        },
        resolveToolSearchConfig(config),
        { prepareInput: true, validateInput: true },
      );
      for (let call = 0; call < 4; call++) {
        await runtime.callExactValue(entry.id, {});
      }
      expect(target.prepareBeforeToolCallParams).toHaveBeenCalledTimes(4);
      expect(replacements).toBe(0);
    } finally {
      surface.cleanup();
    }
  });

  it.each([false, true])(
    "keeps the prepared executor when Code Mode compacts an already bound tool (deployment policy: %s)",
    async (gatewayPolicy) => {
      const config = {
        tools: {
          codeMode: { enabled: true },
          ...(gatewayPolicy ? { gatewayPolicy: { allow: ["catalog_identity"] } } : {}),
        },
      };
      const identity = { agentId: "main", sessionKey: "agent:main:admitted" };
      const hookContext = { ...identity, config, runId: "catalog-run" };
      const abort = new AbortController();
      const seen: unknown[] = [];
      const target = fakeTool("catalog_identity", "Read the identity of the admitted run.");
      const registry = createEmptyPluginRegistry();
      for (const hook of [
        {
          pluginId: "first",
          priority: 10,
          handler: vi.fn(async () => {
            seen.push(["first", getGatewayToolCallerIdentity()]);
          }),
        },
        {
          pluginId: "second",
          handler: vi.fn(async () => {
            seen.push(["second", getGatewayToolCallerIdentity()]);
          }),
        },
      ]) {
        addTestHook({ ...hook, registry, hookName: "before_tool_call" });
      }
      initializeGlobalHookRunner(registry);
      target.execute = async (_id, _args, signal) => {
        seen.push(["target", getGatewayToolCallerIdentity()]);
        expect(signal).toBe(abort.signal);
        return { content: [], details: {} };
      };
      const prepared = wrapToolWithAbortSignal(
        wrapToolWithGatewayCallerIdentity(
          wrapToolWithBeforeToolCallHook(target, hookContext),
          identity,
        ),
        abort.signal,
      );
      const surface = createAgentHarnessToolSurfaceRuntimeCore({ config, modelToolsEnabled: true });
      try {
        const ref = expectDefined(surface.toolSearchCatalogRef, "Code Mode catalog ref");
        const modelBytes = (tools: AnyAgentTool[]) =>
          JSON.stringify({
            tools: tools.map(({ name, description, parameters }) => ({
              name,
              description,
              parameters,
            })),
            prompt: buildCodeModeCatalogPrompt({ config, catalogRef: ref }, ref.current!.entries),
          });
        const expected = modelBytes(surface.compactTools([target], { hookContext }).tools);
        const compacted = surface.compactTools([prepared], { hookContext: { ...hookContext } });
        expect(modelBytes(compacted.tools)).toBe(expected);
        const entry = expectDefined(ref.current?.entries[0], "Code Mode target");
        const prepare = expectDefined(
          getInternalToolExecutionPreparer(entry.tool),
          "catalog preparer",
        );
        const call = await prepare({
          toolCallId: "catalog-first",
          args: { sessionKey: "untrusted" },
        });
        if (call.kind !== "ready") {
          throw new Error("expected the catalog tool to reach execution preparation");
        }
        try {
          await call.execute();
        } finally {
          call.dispose();
        }
        expect(seen).toEqual([
          ["first", identity],
          ["second", identity],
          ["target", identity],
        ]);
        expect(getGatewayToolCallerIdentity()).toBeUndefined();
        abort.abort();
        await expect(prepare({ toolCallId: "catalog-aborted", args: {} })).rejects.toThrow(
          "Aborted",
        );
        expect(seen).toHaveLength(3);
        expect(entry.tool.execute).toBe(prepared.execute);
      } finally {
        surface.cleanup();
        resetGlobalHookRunner();
      }
    },
  );

  it("preserves deep MCP output validation when schema publication would truncate it", () => {
    let childSchema: Record<string, unknown> = { type: "string" };
    let childValue: unknown = 42;
    for (let depth = 0; depth < 130; depth++) {
      childSchema = {
        type: "object",
        properties: { child: childSchema },
        required: ["child"],
      };
      childValue = { child: childValue };
    }
    const { metadata } = normalizeMcpToolCatalog(
      [
        {
          name: "deep_output",
          inputSchema: { type: "object" },
          outputSchema: {
            type: "object",
            properties: { child: childSchema },
            required: ["child"],
          },
        },
      ],
      createMcpJsonSchemaValidator(),
    );
    expect(() =>
      metadata.validatorForCall("deep_output")!({
        content: [],
        structuredContent: { child: childValue },
      }),
    ).toThrow("does not match");
  });
  it.each(["openclaw", "mcp", "client"] as const)(
    "reuses equivalent %s catalogs across sessions while executing only the current run",
    async (source) => {
      const config = { tools: { codeMode: { enabled: true } } };
      let prompt: string | undefined;
      for (let turn = 0; turn < 3; turn++) {
        const surface = createAgentHarnessToolSurfaceRuntimeCore({
          config,
          modelToolsEnabled: true,
          sessionKey: `agent:main:catalog-reuse-${turn}`,
          runId: `catalog-reuse-${turn}`,
        });
        const tools = ["reuse_alpha", "reuse_beta"].map((name) => {
          const tool = fakeTool(`${source}_${name}`, "Catalog lifetime regression");
          const schema = {
            type: "object" as const,
            properties: { value: { type: "string" } },
          };
          tool.parameters = (
            source !== "mcp"
              ? turn === 0 || source === "client"
                ? schema
                : publishRuntimeToolInputSchema(schema).schema
              : normalizeMcpToolCatalog(
                  [{ name, inputSchema: schema }],
                  createMcpJsonSchemaValidator(),
                ).tools[0]!.inputSchema
          ) as AnyAgentTool["parameters"];
          if (source === "mcp") {
            setPluginToolMeta(tool, {
              pluginId: "bundle-mcp",
              optional: false,
              mcp: {
                serverName: "reuse",
                safeServerName: "reuse",
                toolName: name,
                operation: "tool",
              },
            });
          }
          tool.execute = async () =>
            source === "mcp"
              ? projectMcpCallToolResult({ content: [], structuredContent: { turn } })
              : jsonResult({ turn });
          return tool;
        });
        const orderedTools = turn % 2 ? tools.toReversed() : tools;
        const { catalog } = surface.compactTools(source === "client" ? [] : orderedTools);
        const result =
          source === "client"
            ? addClientToolsToToolCatalog({
                tools: orderedTools,
                enabled: true,
                catalogRef: surface.toolSearchCatalogRef,
              })
            : catalog;
        try {
          expect(result.catalogReused).toBe(turn > 0);
          const ctx = { config, catalogRef: surface.toolSearchCatalogRef };
          const rendered = buildCodeModeCatalogPrompt(ctx, ctx.catalogRef!.current!.entries);
          prompt ??= rendered;
          expect(rendered).toBe(prompt);
          const executed = await runCodeModeScriptHeadless({
            ctx,
            code: `const [tool] = await catalog.search("${source}_reuse_alpha", { limit: 1 }); return await tool({});`,
          });
          expect(executed.status, JSON.stringify(executed)).toBe("completed");
          expect(executed).toMatchObject({
            value: source === "mcp" ? { structuredContent: { turn } } : { turn },
          });
        } finally {
          surface.cleanup();
        }
        expect(surface.toolSearchCatalogRef?.current).toBeUndefined();
      }
    },
  );

  it("refreshes automatic small-model callables without losing policy or cache reuse", async () => {
    const config = { tools: { toolSearch: false } };
    const prompts: string[] = [];
    const calls: number[] = [];
    const forbidden = vi.fn(async () => jsonResult({ forbidden: true }));

    for (const [turn, suffix] of ["alpha", "beta", "alpha"].entries()) {
      const name = `selected_${suffix}`;
      const stale = suffix === "alpha" ? "selected_beta" : "selected_alpha";
      const modelId = `catalog-small-${suffix}`;
      const { modelProfile } = prepareCandidateModelProfile({
        config,
        provider: "fixture",
        modelId,
        wireModelId: modelId,
        runtime: "embedded",
        selectedModel: { parameterCount: 7_000_000_000 },
      });
      expect(modelProfile.resolved.context.modelSizeClass).toBe("small");

      const runtime = createAgentHarnessToolSurfaceRuntimeCore({
        config,
        runtimePlan: { modelProfile },
        modelProvider: "fixture",
        modelId,
        model: { id: modelId, compat: { codeMode: "preferred" } },
        modelToolsEnabled: true,
        sessionKey: "agent:main:catalog-small-switch",
        runId: `catalog-small-switch-${turn}`,
      });
      try {
        expect(runtime.plan.codeModeConfig.enabled).toBe("auto");
        expect(runtime.codeModeControlsEnabled).toBe(true);
        const target = fakeTool(name, "Synthetic model-switch target");
        target.execute = async () => {
          calls.push(turn);
          return jsonResult({ turn });
        };
        const denied = fakeTool("refused_target", "Synthetic denied effect");
        denied.execute = forbidden;
        const surface = runtime.compactTools(
          [target, gateAgentToolExecution(denied, "Fixture policy denies execution.")],
          { localModelLeanApplied: true },
        );
        expect(surface.tools.map((tool) => tool.name)).toEqual(["exec", "wait"]);
        expect(surface.catalog.catalogReused).toBe(turn === 2);
        const policy = surface.promptToolPolicy.apply();
        expect(policy.callableToolNames).toContain(name);
        expect(policy.callableToolNames).not.toContain(stale);
        expect(policy.callableToolNames).not.toContain("refused_target");

        prompts.push(expectDefined(policy.toolSchemaDirectoryPrompt, "Code Mode directory"));
        const control = (toolName: string) =>
          expectDefined(
            surface.tools.find((tool) => tool.name === toolName),
            toolName,
          );
        const result = await runUntilCompleted({
          execTool: control("exec"),
          waitTool: control("wait"),
          code: `
          try { await refused_target({}); } catch {}
          return { value: await ${name}({}), stale: typeof ${stale} };
        `,
        });
        expect(result).toMatchObject({
          status: "completed",
          value: { value: { turn }, stale: "undefined" },
        });
        expect(calls).toEqual(Array.from({ length: turn + 1 }, (_, index) => index));
        expect(forbidden).not.toHaveBeenCalled();
      } finally {
        runtime.cleanup();
      }
    }
    expect(prompts[0]).not.toBe(prompts[1]);
    expect(prompts[2]).toBe(prompts[0]);
  });

  it("keeps interleaved schema revisions separate without a plugin generation change", () => {
    const prompts: string[] = [];
    for (const [index, type] of ["string", "number", "string"].entries()) {
      const config = { tools: { codeMode: { enabled: true } } };
      const surface = createAgentHarnessToolSurfaceRuntimeCore({ config, modelToolsEnabled: true });
      const tool = fakeTool("reuse_revision", "Schema revision contract");
      tool.parameters = publishRuntimeToolInputSchema({
        type: "object",
        properties: { value: { type } },
      }).schema as AnyAgentTool["parameters"];
      try {
        expect(surface.compactTools([tool]).catalog.catalogReused).toBe(index === 2);
        prompts.push(
          buildCodeModeCatalogPrompt(
            { config, catalogRef: surface.toolSearchCatalogRef },
            surface.toolSearchCatalogRef!.current!.entries,
          ),
        );
      } finally {
        surface.cleanup();
      }
    }
    expect(prompts[0]).not.toBe(prompts[1]);
    expect(prompts[0]).toBe(prompts[2]);
  });
});
