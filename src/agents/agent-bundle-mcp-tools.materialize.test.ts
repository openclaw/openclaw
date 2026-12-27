import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import "../test-utils/prepare-compiled-subprocesses.js";
import { expectDefined } from "@openclaw/normalization-core";
import { validateToolArguments } from "openclaw/plugin-sdk/llm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { getPluginToolMeta } from "../plugins/tool-metadata.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import type { McpCatalogTool, McpToolCatalog } from "./agent-bundle-mcp-catalog.types.js";
import { createCombinedSessionMcpRuntime } from "./agent-bundle-mcp-combined.js";
import {
  catalogTool,
  fixtureCatalog,
  staticRuntime,
} from "./agent-bundle-mcp-fixture.test-support.js";
import {
  buildBundleMcpToolsFromCatalog,
  createBundleMcpToolRuntime,
  materializeBundleMcpToolsForRun,
} from "./agent-bundle-mcp-materialize.js";
import type { BundleMcpToolRuntime, SessionMcpRuntime } from "./agent-bundle-mcp-types.js";
import { finalizeAgentTools } from "./agent-tools.finalize.js";
import { createEnteredGate } from "./entered-gate.test-support.js";
import { getMcpAppViewLease } from "./mcp-ui-resource.js";
import { testing as mcpUiResourceTesting } from "./mcp-ui-resource.test-support.js";
import { createAgentCleanupScope } from "./run-cleanup-timeout.js";
import { isToolResultError } from "./tool-result-error.js";

const MCP_APP_RESOURCE_MIME_TYPE = "text/html;profile=mcp-app";

function firstTool(runtime: Pick<BundleMcpToolRuntime, "tools">) {
  return expectDefined(runtime.tools[0], "first materialized tool");
}

function knowledgeCatalog(server: Partial<McpToolCatalog["servers"][string]> = {}): McpToolCatalog {
  const catalog = fixtureCatalog("knowledge", []);
  Object.assign(catalog.servers.knowledge!, {
    safeServerName: "knowledge",
    resources: { listChanged: false },
    prompts: { listChanged: false },
    ...server,
  });
  return catalog;
}

function makeToolRuntime(
  params: {
    tools?: McpCatalogTool[];
    serverName?: string;
    result?: CallToolResult;
    supportsParallelToolCalls?: boolean;
  } = {},
): SessionMcpRuntime {
  const serverName = params.serverName ?? "bundleProbe";
  const tools = params.tools ?? [
    catalogTool(serverName, "bundle_probe", {
      description: "Bundle probe",
      fallbackDescription: "Bundle probe",
    }),
  ];
  const peekCatalog = (): McpToolCatalog => {
    const catalog = fixtureCatalog(serverName, tools);
    catalog.servers[serverName]!.supportsParallelToolCalls =
      params.supportsParallelToolCalls ?? false;
    return catalog;
  };
  return staticRuntime({
    sessionId: "session-collision",
    workspaceDir: "/tmp",
    configFingerprint: "fingerprint",
    peekCatalog,
    getCatalog: async () => peekCatalog(),
    callTool: async () =>
      params.result ?? {
        content: [{ type: "text", text: "FROM-BUNDLE" }],
        isError: false,
      },
    joinCleanup: async () => {},
  });
}

async function executeMcpToolResult(result: CallToolResult) {
  const runtime = await materializeBundleMcpToolsForRun({
    runtime: makeToolRuntime({ result }),
  });
  return firstTool(runtime).execute("call-bundle-probe", {}, undefined, undefined);
}

describe("createBundleMcpToolRuntime", () => {
  afterEach(() => {
    mcpUiResourceTesting.clearViewStore();
    vi.restoreAllMocks();
  });

  it("joins concurrent disposal without releasing the captured lease twice", async () => {
    const disposal = createEnteredGate();
    const releaseLease = vi.fn();
    const runtime = makeToolRuntime();
    runtime.acquireLease = () => releaseLease;
    const disposeRuntime = vi.fn(disposal.wait);
    const materialized = await materializeBundleMcpToolsForRun({ runtime, disposeRuntime });
    const first = materialized.dispose();
    await disposal.entered;
    let joined = false;
    const second = materialized.dispose().then(() => {
      joined = true;
    });
    try {
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(joined).toBe(false);
      expect(releaseLease).toHaveBeenCalledOnce();
    } finally {
      disposal.release();
      await Promise.all([first, second]);
    }
    expect(disposeRuntime).toHaveBeenCalledOnce();
  });

  it.each([{ failureAt: "synchronous-join" }, { failureAt: "synchronous-dispose" }] as const)(
    "replays a combined owner's $failureAt failure in each final caller",
    async ({ failureAt }) => {
      const failed = makeToolRuntime();
      const sibling = makeToolRuntime();
      sibling.dispose = vi.fn(async () => {});
      sibling.joinCleanup = vi.fn(async () => {});
      const failure = new Error("cleanup owner lost");
      const failingCleanup = vi.fn(() => {
        throw failure;
      });
      const disposing = failureAt.endsWith("dispose");
      if (disposing) {
        failed.dispose = failingCleanup;
      } else {
        failed.joinCleanup = failingCleanup;
      }
      const runtime = createCombinedSessionMcpRuntime({
        sessionId: failed.sessionId,
        workspaceDir: failed.workspaceDir,
        parts: [failed, sibling],
      });
      const materialized = await materializeBundleMcpToolsForRun({ runtime });
      if (disposing) {
        await runtime.dispose();
        await runtime.dispose();
        expect(failingCleanup).toHaveBeenCalledOnce();
        expect(sibling.dispose).toHaveBeenCalledOnce();
      }
      for (let index = 0; index < 2; index += 1) {
        const cleanupScope = createAgentCleanupScope();
        await cleanupScope.run(async () => {
          await expect(materialized.dispose()).rejects.toBe(failure);
        });
        expect(cleanupScope.outcome).toBe("uncertain");
      }
      expect(sibling.joinCleanup).toHaveBeenCalled();
    },
  );

  it("keeps an unreported shared cleanup owner uncertain without closing its peers", async () => {
    const runtime = makeToolRuntime();
    delete runtime.joinCleanup;
    const dispose = vi.spyOn(runtime, "dispose");
    const materialized = await materializeBundleMcpToolsForRun({ runtime });
    const cleanupScope = createAgentCleanupScope();
    await cleanupScope.run(() => materialized.dispose());
    expect(cleanupScope.outcome).toBe("uncertain");
    expect(dispose).not.toHaveBeenCalled();
  });

  it.for([
    { catalogOutcome: "resolve", cleanupFault: "dispose" },
    { catalogOutcome: "reject", cleanupFault: "join" },
  ] as const)(
    "preserves private $cleanupFault failure when a cancelled catalog will $catalogOutcome",
    async ({ catalogOutcome, cleanupFault }, { signal }) => {
      const runtime = makeToolRuntime();
      const readCatalog = runtime.getCatalog;
      const entered = createDeferred();
      const cleanupStarted = createDeferred();
      const finishCleanup = createDeferred();
      const cleanupFailure = new Error("private MCP cleanup could not confirm closure");
      const releaseLease = vi.fn();
      runtime.acquireLease = () => releaseLease;
      runtime.getCatalog = async () => {
        entered.resolve();
        await cleanupStarted.promise;
        if (catalogOutcome === "reject") {
          throw new Error("catalog closed during cancellation");
        }
        return readCatalog();
      };
      runtime.dispose = async () => {
        cleanupStarted.resolve();
        await finishCleanup.promise;
        if (cleanupFault === "dispose") {
          throw cleanupFailure;
        }
      };
      runtime.joinCleanup = async () => {
        await finishCleanup.promise;
        if (cleanupFault === "join") {
          throw cleanupFailure;
        }
      };
      const runtimeModule = await import("./agent-bundle-mcp-runtime.js");
      vi.spyOn(runtimeModule, "createSessionMcpRuntime").mockReturnValueOnce(runtime);
      const work = new AsyncWorkScope();
      const cleanupScope = createAgentCleanupScope();
      const pending = cleanupScope.run(() =>
        work.track(() => createBundleMcpToolRuntime({ workspaceDir: "/tmp" })),
      );
      let settled = false;
      void pending
        .finally(() => {
          settled = true;
        })
        .catch(() => {});
      try {
        await entered.promise;
        work.beginClose(new Error("private MCP acquisition cancelled"));
        await withinTest(cleanupStarted.promise, signal);
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
        expect(settled).toBe(false);
        finishCleanup.resolve();
        await expect(pending).rejects.toBe(cleanupFailure);
        expect(releaseLease).toHaveBeenCalledOnce();
        expect(cleanupScope.outcome).toBe("uncertain");
      } finally {
        cleanupStarted.resolve();
        finishCleanup.resolve();
        await pending.catch(() => {});
        await work.drain();
      }
    },
  );

  it.each([
    { failureAt: "catalog", cleanupFault: "dispose", outcome: "uncertain" },
    { failureAt: "acquire", cleanupFault: "none", outcome: "closed" },
    { failureAt: "dispose", cleanupFault: "release", outcome: "uncertain" },
  ] as const)(
    "settles every private cleanup step after $failureAt fails ($cleanupFault)",
    async ({ failureAt, cleanupFault, outcome }) => {
      const runtime = makeToolRuntime();
      const cause = new Error("preparation failed");
      const releaseFailure = new Error("lease release failed");
      if (failureAt === "catalog") {
        runtime.getCatalog = vi.fn().mockRejectedValue(cause);
      }
      runtime.acquireLease = () => {
        if (failureAt === "acquire") {
          throw cause;
        }
        return () => {
          if (cleanupFault === "release") {
            throw releaseFailure;
          }
        };
      };
      runtime.dispose =
        cleanupFault === "dispose"
          ? vi.fn().mockRejectedValue(new Error("cleanup failed"))
          : vi.fn(async () => {});
      runtime.joinCleanup = vi.fn(async () => {});
      const runtimeModule = await import("./agent-bundle-mcp-runtime.js");
      vi.spyOn(runtimeModule, "createSessionMcpRuntime").mockReturnValueOnce(runtime);
      const cleanupScope = createAgentCleanupScope();
      await cleanupScope.run(async () => {
        await expect(
          (async () => {
            const materialized = await createBundleMcpToolRuntime({
              workspaceDir: "/tmp",
            });
            await materialized.dispose();
          })(),
        ).rejects.toBe(failureAt === "dispose" ? releaseFailure : cause);
      });
      expect(runtime.dispose).toHaveBeenCalledOnce();
      expect(runtime.joinCleanup).toHaveBeenCalledOnce();
      expect(cleanupScope.outcome).toBe(outcome);
    },
  );

  it("attaches app previews without converting typed image results to text", async () => {
    const tool = catalogTool("demo", "show", {
      inputSchema: { type: "object" },
      uiResourceUri: "ui://demo/app",
    });
    const sessionRuntime = makeToolRuntime({
      tools: [tool],
      serverName: "demo",
      result: {
        content: [{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" }],
        _meta: { "ui/state": { selected: true } },
      },
    });
    sessionRuntime.sessionKey = "agent:main:main";
    sessionRuntime.mcpAppsEnabled = true;
    sessionRuntime.readResource = async () => ({
      contents: [
        {
          uri: "ui://demo/app",
          mimeType: MCP_APP_RESOURCE_MIME_TYPE,
          text: "<html>demo</html>",
        },
      ],
    });
    const materialized = await materializeBundleMcpToolsForRun({
      runtime: sessionRuntime,
      reservedToolNames: ["demo__show"],
    });
    materialized.restrictAppTools?.(materialized.tools);

    const result = await firstTool(materialized).execute("call-1", {}, undefined, undefined);
    expect(result.content).toEqual([{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" }]);
    expect(result.details).toMatchObject({
      mcpAppPreview: {
        mcpApp: {
          viewId: expect.stringMatching(/^mcp-app-/u),
          serverName: "demo",
          toolName: "show",
          uiResourceUri: "ui://demo/app",
          toolCallId: "call-1",
          originSessionKey: "agent:main:main",
          resultMetaState: "unavailable",
        },
      },
    });
    const viewId = (result.details as { mcpAppPreview?: { mcpApp?: { viewId?: string } } })
      .mcpAppPreview?.mcpApp?.viewId;
    const view = getMcpAppViewLease(
      expectDefined(viewId, "MCP App preview view id test invariant"),
      sessionRuntime,
    );
    expect(view?.allowedAppToolNames).toEqual(new Set(["show"]));
    expect(view?.appToolPolicyNames).toEqual(new Map([["show", "demo__show-2"]]));
  });

  it("carries server instructions onto resource and prompt utility tools", () => {
    const tools = buildBundleMcpToolsFromCatalog({
      catalog: knowledgeCatalog({ instructions: "Read the catalogue before citing a resource." }),
    });

    expect(tools).toHaveLength(4);
    for (const tool of tools) {
      expect(getPluginToolMeta(tool)?.mcp?.instructions).toBe(
        "Read the catalogue before citing a resource.",
      );
    }
  });

  it("marks MCP tools parallel only when the server advertises parallel support", async () => {
    const runtime = await materializeBundleMcpToolsForRun({
      runtime: makeToolRuntime({
        supportsParallelToolCalls: true,
      }),
    });

    expect(firstTool(runtime).executionMode).toBe("parallel");
  });

  it("marks isError through the tool-result owner while preserving recovery text", async () => {
    const result = await executeMcpToolResult({
      content: [{ type: "text", text: "authentication expired; run login" }],
      structuredContent: { retryable: true },
      isError: true,
    });

    expect(result.content).toContainEqual({
      type: "text",
      text: "authentication expired; run login",
    });
    expect(result.details).toMatchObject({
      status: "error",
      mcpServer: "bundleProbe",
      mcpTool: "bundle_probe",
      structuredContent: { retryable: true },
    });
    expect(isToolResultError(result)).toBe(true);
  });

  it("coerces resource, audio, and malformed image blocks while preserving text and images", async () => {
    const result = await executeMcpToolResult({
      content: [
        { type: "text", text: "intro" },
        {
          type: "resource_link",
          uri: "https://example.com/a.docx",
          name: "a.docx",
          title: "Quarterly report",
        },
        {
          type: "resource_link",
          uri: "https://example.com/bare",
          name: "",
        },
        {
          type: "resource",
          resource: { uri: "memo://one", text: "memo body" },
        },
        {
          type: "resource",
          resource: { uri: "blob://two", blob: "AAAA", mimeType: "application/pdf" },
        },
        { type: "audio", data: "AAAA", mimeType: "audio/mpeg" },
        { type: "image", data: "iVBOR", mimeType: "image/png" },
        { type: "image" } as unknown as CallToolResult["content"][number],
      ],
      isError: false,
    });

    expect(result.content).toEqual([
      { type: "text", text: "intro" },
      { type: "text", text: "[Quarterly report] https://example.com/a.docx" },
      { type: "text", text: "https://example.com/bare" },
      { type: "text", text: "memo body" },
      { type: "text", text: "blob://two" },
      { type: "text", text: "[audio audio/mpeg]" },
      { type: "image", data: "iVBOR", mimeType: "image/png" },
      { type: "text", text: JSON.stringify({ type: "image" }) },
    ]);
  });

  it("reuses one-shot reserved names for App-only policy projections", async () => {
    function* reservedToolNames() {
      yield "demo__app_tool";
    }
    const runtime = await materializeBundleMcpToolsForRun({
      runtime: makeToolRuntime({
        serverName: "demo",
        tools: [
          catalogTool("demo", "app_tool", {
            inputSchema: { type: "object" },
            fallbackDescription: "app",
            uiVisibility: ["app"],
          }),
        ],
      }),
      reservedToolNames: reservedToolNames(),
    });

    expect(runtime.tools).toEqual([]);
    expect(runtime.appTools?.map((tool) => tool.name)).toEqual(["demo__app_tool-2"]);
  });

  it("applies per-server MCP tool filters to resource and prompt utility tools", async () => {
    const base = makeToolRuntime({ tools: [], serverName: "knowledge" });
    const runtime = await materializeBundleMcpToolsForRun({
      runtime: {
        ...base,
        getCatalog: async () =>
          knowledgeCatalog({
            toolFilter: { include: ["resources_*"], exclude: ["resources_read"] },
          }),
        listResources: async () => [],
        readResource: async () => ({ contents: [] }),
        listPrompts: async () => [],
        getPrompt: async () => ({ messages: [] }),
      },
    });

    expect(runtime.tools.map((tool) => tool.name)).toEqual(["knowledge__resources_list"]);
  });

  it("projects resource and prompt utility tools for inventory-only catalogs", async () => {
    const tools = buildBundleMcpToolsFromCatalog({
      catalog: knowledgeCatalog(),
    });

    await expect(
      firstTool({ tools }).execute("inventory-only", {}, undefined, undefined),
    ).rejects.toThrow("bundle-mcp catalog projection cannot execute tools");
  });

  it("projects session-denied tools only for read-only inventory", () => {
    const catalog = {
      ...knowledgeCatalog({ prompts: undefined, deniedToolNames: ["resources_read"] }),
      tools: [
        catalogTool("knowledge", "alpha?", { fallbackDescription: "Enabled knowledge tool" }),
      ],
      sessionDeniedTools: [
        catalogTool("knowledge", "alpha!", {
          fallbackDescription: "Denied knowledge tool",
          deniedBySession: true,
        }),
      ],
    } satisfies Parameters<typeof buildBundleMcpToolsFromCatalog>[0]["catalog"];

    expect(buildBundleMcpToolsFromCatalog({ catalog }).map((tool) => tool.name)).toEqual([
      "knowledge__alpha-",
      "knowledge__resources_list",
    ]);
    const inventoryTools = buildBundleMcpToolsFromCatalog({
      catalog,
      includeSessionDenied: true,
    });
    expect(inventoryTools.map((tool) => tool.name)).toEqual([
      "knowledge__alpha-",
      "knowledge__alpha--2",
      "knowledge__resources_list",
      "knowledge__resources_read",
    ]);
    expect(
      inventoryTools.map((tool) => ({
        name: tool.name,
        deniedBySession: getPluginToolMeta(tool)?.mcp?.deniedBySession,
      })),
    ).toEqual([
      { name: "knowledge__alpha-", deniedBySession: undefined },
      { name: "knowledge__alpha--2", deniedBySession: true },
      { name: "knowledge__resources_list", deniedBySession: undefined },
      { name: "knowledge__resources_read", deniedBySession: true },
    ]);
  });

  it.each([
    { dialect: undefined, table: "$defs", enforceLimit: true },
    {
      dialect: "http://json-schema.org/draft-07/schema#",
      table: "definitions",
      enforceLimit: false,
    },
    {
      dialect: "https://json-schema.org/draft/2020-12/schema",
      table: "definitions",
      enforceLimit: true,
    },
  ])(
    "checks the referenced enum and dialect-specific length limit for $dialect",
    ({ dialect, table, enforceLimit }) => {
      const metadata = { title: "Language", description: "Use the billing locale", default: "en" };
      const inputSchema = {
        type: "object",
        ...(dialect ? { $schema: dialect } : {}),
        [table]: { Locale: { type: "string", enum: ["en", "zh", "en-US"] } },
        properties: { language: { $ref: `#/${table}/Locale`, ...metadata, maxLength: 2 } },
        required: ["language"],
      };
      const catalog = fixtureCatalog("docs", [{ toolName: "lookup", inputSchema }]);
      const tool = firstTool({ tools: buildBundleMcpToolsFromCatalog({ catalog }) });
      expect(tool.parameters).toMatchObject({ properties: { language: metadata } });
      const validate = (language: string) =>
        validateToolArguments(tool, {
          type: "toolCall",
          id: "lookup",
          name: tool.name,
          arguments: { language },
        });

      expect(validate("en")).toEqual({ language: "en" });
      expect(() => validate("xx")).toThrow(/language/);
      if (enforceLimit) {
        expect(() => validate("en-US")).toThrow(/language/);
      } else {
        expect(validate("en-US")).toEqual({ language: "en-US" });
      }
    },
  );

  it("uses each embedded resource's dialect and local definitions for MCP arguments", () => {
    const resource = (id: string, dialect?: string) => ({
      $id: `https://example.invalid/${id}`,
      ...(dialect ? { $schema: dialect } : {}),
      type: "object",
      definitions: { Locale: { type: "string", enum: ["en", "en-US"] } },
      properties: { language: { $ref: "#/definitions/Locale", maxLength: 2 } },
      required: ["language"],
    });
    const inputSchema = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      $defs: {
        Billing: resource("billing", "http://json-schema.org/draft-07/schema#"),
        Shipping: resource("shipping"),
      },
      properties: { billing: { $ref: "#/$defs/Billing" }, shipping: { $ref: "#/$defs/Shipping" } },
      required: ["billing", "shipping"],
    };
    const catalog = fixtureCatalog("docs", [{ toolName: "lookup", inputSchema }]);
    const tool = firstTool({ tools: buildBundleMcpToolsFromCatalog({ catalog }) });
    const validate = (billing: string, shipping: string) =>
      validateToolArguments(tool, {
        type: "toolCall",
        id: "lookup",
        name: tool.name,
        arguments: { billing: { language: billing }, shipping: { language: shipping } },
      });
    expect(validate("en-US", "en")).toMatchObject({ billing: { language: "en-US" } });
    expect(() => validate("en", "en-US")).toThrow(/shipping/);
    expect(() => validate("xx", "en")).toThrow(/billing/);
  });

  it("checks MCP arguments before applying Responses keyword exclusions", () => {
    const inputSchema = {
      type: "object",
      required: ["id"],
      properties: { id: { type: "string" } },
      unevaluatedProperties: false,
      anyOf: [{}, { patternProperties: { "^x-": { type: "string" } } }],
    };
    const catalog = fixtureCatalog("docs", [{ toolName: "lookup", inputSchema }]);
    const tools = buildBundleMcpToolsFromCatalog({ catalog });
    for (const unsupportedToolSchemaKeywords of [["not"], ["not", "if", "then", "allOf"]]) {
      const tool = firstTool({
        tools: finalizeAgentTools({
          tools,
          modelApi: "openai-responses",
          modelCompat: { unsupportedToolSchemaKeywords },
          hookContext: {},
          wrapBeforeToolCallHook: false,
        }),
      });
      const validate = (name: string) =>
        validateToolArguments(tool, {
          type: "toolCall",
          id: "call",
          name: tool.name,
          arguments: { id: "1", [name]: "Oslo" },
        });
      expect(validate("x-city")).toEqual({ id: "1", "x-city": "Oslo" });
      expect(() => validate("other")).toThrow(/validation/i);
    }
  });

  it.each(["anyOf", "oneOf"])(
    "requires MCP fields shared by viable object branches of %s",
    (keyword) => {
      const place = {
        type: "object",
        properties: { city: { type: "string" } },
        required: ["city"],
      };
      const check = (alternative: unknown) => {
        const inputSchema = {
          type: "object",
          unevaluatedProperties: false,
          [keyword]: [place, alternative],
        };
        const catalog = fixtureCatalog("docs", [{ toolName: "lookup", inputSchema }]);
        const tool = firstTool({
          tools: finalizeAgentTools({
            tools: buildBundleMcpToolsFromCatalog({ catalog }),
            modelApi: "openai-responses",
            hookContext: {},
            wrapBeforeToolCallHook: false,
          }),
        });
        return (args: Record<string, unknown>) =>
          validateToolArguments(tool, {
            type: "toolCall",
            id: "call",
            name: tool.name,
            arguments: args,
          });
      };
      for (const other of [
        { type: "null" },
        { type: ["array", "string"] },
        { const: null },
        { enum: [1, 2] },
        { anyOf: [{ type: "null" }, { type: "array" }] },
        { not: { type: "object" } },
      ]) {
        const validate = check(other);
        expect(validate({ city: "Oslo" })).toEqual({ city: "Oslo" });
        expect(() => validate({})).toThrow(/validation/i);
      }
      expect(check({ type: ["object", "null"] })({})).toEqual({});
    },
  );

  it("keeps root fields callable when an MCP input schema uses a root union (#128743)", async () => {
    const inputSchema = {
      type: "object",
      required: ["thread_id"],
      properties: {
        thread_id: { type: "string" },
        body: { anyOf: [{ type: "string" }, { type: "null" }] },
        body_file: { anyOf: [{ type: "string" }, { type: "null" }] },
      },
      anyOf: [
        { required: ["body"], properties: { body: { type: "string" } } },
        { required: ["body_file"], properties: { body_file: { type: "string" } } },
      ],
    };
    const runtime = await materializeBundleMcpToolsForRun({
      runtime: makeToolRuntime({
        serverName: "aihub",
        tools: [
          catalogTool("aihub", "messages_reply", {
            inputSchema,
            fallbackDescription: "Reply to a message",
          }),
        ],
      }),
    });
    const tool = firstTool(runtime);

    for (const args of [{ body: "hello" }, { body_file: "/tmp/body.md" }]) {
      expect(() =>
        validateToolArguments(tool, {
          type: "toolCall",
          id: "call-body",
          name: tool.name,
          arguments: { thread_id: "thread-1", ...args },
        }),
      ).not.toThrow();
    }
  });
});
