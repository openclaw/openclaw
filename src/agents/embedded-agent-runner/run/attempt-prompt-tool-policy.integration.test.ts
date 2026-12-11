import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { setPluginToolMeta } from "../../../plugins/tool-metadata.js";
import { fixtureCatalog } from "../../agent-bundle-mcp-fixture.test-support.js";
import { buildBundleMcpToolsFromCatalog } from "../../agent-bundle-mcp-materialize.js";
import {
  gateAgentToolExecution,
  markAgentToolExecutionUnavailable,
} from "../../agent-tool-availability.js";
import { copyAgentToolMetadata } from "../../agent-tool-metadata.js";
import { projectAgentToolDefinition } from "../../prepared-tool-definition.js";
import {
  createAssistant,
  createAssistantResultStream,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import { createClientToolDefinition, createStubTool } from "../../test-helpers/agent-tool-stubs.js";
import { bindToolPolicyNames } from "../../tool-operation-identity.js";
import { isToolOperationAdmitted } from "../../tool-operation-scope.js";
import {
  applyToolSearchCatalog,
  clearToolSearchCatalog,
  createToolSearchCatalogRef,
  createToolSearchTools,
  resolveToolSearchConfig,
} from "../../tool-search.js";
import {
  createToolResultPromptProjectionState,
  prepareSessionSystemPrompt,
  prepareSessionToolSurface,
} from "../session-prompt-state.js";
import { isClientToolNameConflictError } from "../tool-name-allowlist.js";
import { prepareEmbeddedAttemptClientTools } from "./attempt-client-tools.js";
import { createPromptBuildToolPolicy } from "./attempt-prompt-support.js";

registerAgentSessionLoopTestLifecycle();

describe("prompt tool policy with the session registry", () => {
  it("preserves offered definitions and the owner's refusal while narrowing guidance", async () => {
    const source = createStubTool("message");
    setPluginToolMeta(source, { pluginId: "fixture", optional: false });
    const refused = markAgentToolExecutionUnavailable(
      copyAgentToolMetadata(
        source,
        gateAgentToolExecution(source, "This route cannot send messages"),
      ),
    );
    const tools = [refused, createStubTool("read")];
    const { session } = await createTestSession({ customTools: tools });
    session.setActiveToolsByName(["message", "read"]);
    const definitions = session.agent.state.tools.map(projectAgentToolDefinition);
    const policy = createPromptBuildToolPolicy({
      session,
      effectiveTools: tools,
      uncompactedEffectiveTools: tools,
      tools,
      codeModeControlsEnabled: false,
    });

    const surface = policy.apply(undefined);

    expect(surface.callableToolNames).toEqual(["read"]);
    expect(surface.uncompactedEffectiveTools.map((tool) => tool.name)).toEqual(["message", "read"]);
    expect(session.agent.state.tools.map(projectAgentToolDefinition)).toEqual(definitions);
    const message = expectDefined(
      session.agent.state.tools.find((tool) => tool.name === "message"),
      "listed refused message",
    );
    expect(await message.execute("refused-message", {})).toMatchObject({
      content: [{ type: "text", text: "This route cannot send messages" }],
      details: { gated: true },
    });
  });

  it("retains the pinned direct definition but not the unrestricted executor after a prompt cap", async () => {
    const source = bindToolPolicyNames(createStubTool("test_list"), ["test_list", "test_snapshot"]);
    source.execute = async () => ({
      content: [],
      details: {
        list: isToolOperationAdmitted("test_list"),
        snapshot: isToolOperationAdmitted("test_snapshot"),
      },
    });
    const tools = [source];
    const { session } = await createTestSession({ customTools: tools });
    const policy = createPromptBuildToolPolicy({
      session,
      effectiveTools: tools,
      uncompactedEffectiveTools: tools,
      tools,
      codeModeControlsEnabled: false,
    });
    for (const id of ["test_snapshot", "test_list"]) {
      policy.apply([id]);
      const listed = expectDefined(
        session.agent.state.tools.find((tool) => tool.name === source.name),
        "stable direct definition",
      );
      expect(projectAgentToolDefinition(listed)).toEqual(projectAgentToolDefinition(source));
      expect((await listed.execute("pinned", {})).details).toEqual({
        list: id === "test_list",
        snapshot: id === "test_snapshot",
      });
    }
  });

  it.each([
    { mode: "tools", include: [{ source: "mcp" }] },
    { mode: "tools", include: [] },
    false,
  ] satisfies Array<NonNullable<NonNullable<OpenClawConfig["tools"]>["toolSearch"]>>)(
    "does not grant a direct client shadow through its native plugin: %j",
    async (toolSearch) => {
      const config: OpenClawConfig = { tools: { codeMode: false, toolSearch } };
      const catalogRef = createToolSearchCatalogRef();
      const native = ["acme_lookup", "acme_status"].map((name) => {
        const tool = createStubTool(name);
        tool.execute = vi.fn(async () => ({ content: [], details: { owner: "acme" } }));
        setPluginToolMeta(tool, { pluginId: "acme", optional: false });
        return tool;
      });
      try {
        const { tools: effectiveTools } = applyToolSearchCatalog({
          config,
          catalogRef,
          tools: [...(toolSearch ? createToolSearchTools({ config, catalogRef }) : []), ...native],
        });
        const clients = prepareEmbeddedAttemptClientTools({
          attempt: { config, sessionId: "session", runId: "run" },
          catalogToolHookContext: undefined,
          codeModeControlsEnabledForRun: false,
          deferredDirectoryToolsCallable: false,
          effectiveTools,
          replaySafetyOptions: { declaredReplaySafe: () => undefined },
          sessionAgentId: "main",
          toolSearchCatalogRef: catalogRef,
          toolSearchConfig: resolveToolSearchConfig(config),
          toolSearchRuntimeConfig: config,
          uncompactedEffectiveTools: native,
          clientTools: [createClientToolDefinition("acme_lookup")],
        });
        const { session } = await createTestSession({ customTools: clients.allCustomTools });
        session.setActiveToolsByName(clients.sessionToolAllowlist);
        const offeredNames = session.getActiveToolNames();
        const prefixes: string[] = [];
        streamMocks.streamSimple.mockImplementation((model, context) => {
          prefixes.push(JSON.stringify(context.tools));
          return createAssistantResultStream(createAssistant(model, "done"));
        });
        await session.prompt("First turn");
        expect(session.getToolDefinition("acme_lookup")).toBe(clients.clientToolDefs[0]);
        const policy = createPromptBuildToolPolicy({
          session,
          effectiveTools,
          uncompactedEffectiveTools: native,
          tools: native,
          catalogRef,
          codeModeControlsEnabled: false,
        });

        const restricted = policy.apply(["acme"]);
        await session.prompt("Restricted turn");
        expect(prefixes[1]).toBe(prefixes[0]);
        const unauthorizedWinner = session.agent.state.tools.find(
          (tool) => tool.name === "acme_lookup",
        );
        await expect(unauthorizedWinner?.execute("denied-client", {})).resolves.toMatchObject({
          details: { gated: true },
        });
        expect(clients.clientToolCallSlots).toEqual([]);
        expect(session.getActiveToolNames()).toEqual(offeredNames);
        expect(restricted.effectiveTools).toEqual(effectiveTools);
        expect(restricted.callableToolNames).toEqual(["acme_status"]);
        expect(restricted.uncompactedEffectiveTools.map((tool) => tool.name)).toEqual([
          "acme_status",
        ]);
        const status = expectDefined(
          session.agent.state.tools.find((tool) => tool.name === "acme_status"),
          "authorized plugin tool",
        );
        await expect(status.execute("plugin-call", {})).resolves.toMatchObject({
          details: { owner: "acme" },
        });

        policy.apply(undefined);
        await session.prompt("Restored turn");
        expect(prefixes[2]).toBe(prefixes[0]);
        const client = expectDefined(
          session.agent.state.tools.find((tool) => tool.name === "acme_lookup"),
          "restored client winner",
        );
        await client.execute("restored-client", {});
        expect(clients.clientToolCallSlots).toMatchObject([
          { toolCallId: "restored-client", name: "acme_lookup", completed: true },
        ]);
        policy.apply(["acme_lookup"]);
        expect(policy.current.callableToolNames).toEqual(["acme_lookup"]);
        expect(session.getActiveToolNames()).toEqual(offeredNames);

        policy.apply(["acme"]);
        clients.refreshTools();
        session.replaceCustomTools(clients.allCustomTools, clients.sessionToolAllowlist);
        policy.refresh();
        expect(session.getActiveToolNames()).toEqual(offeredNames);
        expect(policy.current.callableToolNames).toEqual(["acme_status"]);
        expect(clients.clientToolCallSlots).toHaveLength(1);
        expect(native[0]?.execute).not.toHaveBeenCalled();
      } finally {
        clearToolSearchCatalog({ catalogRef });
      }
    },
  );
});

it("never dispatches a restored MCP alias to a direct client shadow", async () => {
  const execute = vi.fn(async () => ({ content: [], details: { owner: "mcp" } }));
  const catalog = fixtureCatalog("weather", [{ toolName: "probe" }]);
  const initial = buildBundleMcpToolsFromCatalog({ catalog, createExecute: () => execute });
  const alias = initial[0]!.name;
  const pin = {
    entries: [],
    routeKey: "client-alias",
    toolPolicy: "same-policy",
    state: { activeAttempts: 0, toolResults: createToolResultPromptProjectionState() },
  };
  prepareSessionToolSurface({ ...pin, tools: initial });
  prepareSessionSystemPrompt({ ...pin, systemPrompt: "Pinned MCP tool" }).commit();
  const current = buildBundleMcpToolsFromCatalog({
    catalog,
    reservedToolNames: [alias],
    createExecute: () => execute,
  });
  const config: OpenClawConfig = {
    tools: { codeMode: false, toolSearch: { mode: "tools", include: [{ source: "mcp" }] } },
  };
  let prepared: ReturnType<typeof prepareEmbeddedAttemptClientTools>;
  try {
    prepared = prepareEmbeddedAttemptClientTools({
      attempt: { config, sessionId: "client-alias", runId: "client-alias" },
      catalogToolHookContext: undefined,
      codeModeControlsEnabledForRun: false,
      deferredDirectoryToolsCallable: false,
      effectiveTools: current,
      pinTools: (tools) => prepareSessionToolSurface({ ...pin, tools }),
      replaySafetyOptions: { declaredReplaySafe: () => undefined },
      sessionAgentId: "main",
      toolSearchConfig: resolveToolSearchConfig(config),
      toolSearchRuntimeConfig: config,
      uncompactedEffectiveTools: current,
      clientTools: [createClientToolDefinition(alias)],
    });
  } catch (error) {
    expect(isClientToolNameConflictError(error)).toBe(true);
    expect(String(error)).toContain(alias);
    expect(execute).not.toHaveBeenCalled();
    return;
  }
  const { session } = await createTestSession({ customTools: prepared.allCustomTools });
  session.setActiveToolsByName(prepared.sessionToolAllowlist);
  const registered = expectDefined(
    session.agent.state.tools.find((tool) => tool.name === alias),
    "saved alias in the real session registry",
  );
  await registered.execute("saved-alias", {});
  expect(prepared.clientToolCallSlots).toEqual([]);
  expect(execute).toHaveBeenCalledOnce();
});
