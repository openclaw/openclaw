import { describe, expect, it, vi } from "vitest";
import {
  createCodeModeNamespaceRuntime,
  describeCodeModeNamespacesForPrompt,
} from "./code-mode-namespaces.js";
import { consumeMcpCodeModeGuestResult, projectMcpCallToolResult } from "./mcp-content.js";
import { snapshotToolSearchTargetTranscriptResult } from "./tool-search-transcript.js";

type McpCatalogEntry = NonNullable<Parameters<typeof createCodeModeNamespaceRuntime>[0]>[number];

function mcpCatalogEntry(params: {
  id: string;
  serverName?: string;
  toolName?: string;
  description?: string;
  parameters?: unknown;
  node?: NonNullable<McpCatalogEntry["mcp"]>["node"];
}): McpCatalogEntry {
  const serverName = params.serverName ?? "github";
  const toolName = params.toolName ?? "read_file";
  return {
    id: params.id,
    name: params.id,
    source: "mcp",
    description: params.description,
    parameters: params.parameters ?? { type: "object", properties: {} },
    mcp: {
      serverName,
      safeServerName: serverName,
      toolName,
      operation: "tool",
      ...(params.node ? { node: params.node } : {}),
    },
  };
}

describe("Code Mode MCP namespace model", () => {
  it("passes the bridge-owned MCP snapshot through without copying it again", async () => {
    const runtime = createCodeModeNamespaceRuntime([mcpCatalogEntry({ id: "github__read_file" })]);
    const source = {
      content: [{ type: "text", text: "Repository 名称" }],
      structuredContent: { path: "README.md", lines: [1, 2] },
    };
    const projected = projectMcpCallToolResult(source);
    const values = vi.spyOn(Object, "values");
    const transcript = snapshotToolSearchTargetTranscriptResult(projected);
    const copiedResultArrays = values.mock.calls.filter(
      ([value]) => Array.isArray(value) && value[0] === 1,
    );
    values.mockRestore();
    expect(copiedResultArrays).toHaveLength(0);
    const transcriptBytes = JSON.stringify(transcript);
    const guest = consumeMcpCodeModeGuestResult(transcript);
    const result = await runtime.invoke("mcp", ["github", "readFile"], [{}], async () => guest);

    expect(result).toBe(guest);
    expect(JSON.stringify(result)).toBe(
      '{"content":[{"type":"text","text":"Repository 名称"}],"structuredContent":{"path":"README.md","lines":[1,2]}}',
    );
    source.content[0]!.text = "later producer edit";
    source.structuredContent.lines.push(3);
    expect(JSON.stringify(transcript)).toBe(transcriptBytes);
    expect(result).toEqual({
      content: [{ type: "text", text: "Repository 名称" }],
      structuredContent: { path: "README.md", lines: [1, 2] },
    });
    expect(consumeMcpCodeModeGuestResult(transcript)).toBeUndefined();
  });

  it("describes server names without inspecting tool parameter schemas", () => {
    const readProperties = vi.fn(() => ({ query: { type: "string" } }));
    const catalog = [
      mcpCatalogEntry({
        id: "github__read_file",
        parameters: {
          type: "object",
          get properties() {
            return readProperties();
          },
        },
      }),
    ];

    expect(describeCodeModeNamespacesForPrompt(catalog)).toContain("visible servers: github.");
    expect(readProperties).not.toHaveBeenCalled();
    expect(
      createCodeModeNamespaceRuntime(catalog).apiFiles.find(
        (file) => file.path === "mcp/github.d.ts",
      )?.content,
    ).toContain("query?: string");
    expect(readProperties).toHaveBeenCalled();
  });

  it("bounds server hints without splitting node labels or hiding declarations", () => {
    const catalog = Array.from({ length: 32 }, (_, index) => {
      const serverName = `fixture${String(index).padStart(2, "0")}`;
      return mcpCatalogEntry({
        id: `${serverName}__read_file`,
        serverName,
        node: { id: serverName, displayName: "x".repeat(122) },
      });
    });
    const prompt = describeCodeModeNamespacesForPrompt(catalog);
    expect(prompt).toBe(describeCodeModeNamespacesForPrompt(catalog.toReversed()));
    const inline = prompt.split("visible servers: ")[1]?.split(". Node-backed")[0];
    expect(inline?.length).toBeLessThanOrEqual(2_000);
    expect(prompt).toContain(`fixture00 (node: ${"x".repeat(122)})`);
    expect(prompt).toMatch(/x{122}\), \d+ more in mcp\/index\.d\.ts\./);
    expect(prompt).not.toContain("fixture31");
    const { apiFiles } = createCodeModeNamespaceRuntime(catalog);
    expect(apiFiles.find((file) => file.path === "mcp/index.d.ts")?.content).toContain(
      "./fixture31.d.ts",
    );
    expect(apiFiles.find((file) => file.path === "mcp/fixture31.d.ts")?.content).toContain(
      "function readFile(",
    );
  });

  it("preserves a list that fits exactly and redirects an oversized first name", () => {
    const promptFor = (length: number) =>
      describeCodeModeNamespacesForPrompt([
        mcpCatalogEntry({ id: "long-server", serverName: "z".repeat(length) }),
      ]);
    expect(promptFor(2_000)).toContain(`visible servers: ${"z".repeat(2_000)}.`);
    expect(promptFor(2_001)).toContain("visible servers: 1 in mcp/index.d.ts.");
  });

  it("keeps run-owned namespace descriptors and virtual API files in sync", async () => {
    const catalog = [
      mcpCatalogEntry({
        id: "github__read_file",
        description: "Read repository 名称.",
        parameters: {
          type: "object",
          properties: { path: { type: "string", description: "Repository 名称" } },
          required: ["path"],
        },
      }),
    ];
    const runtime = createCodeModeNamespaceRuntime(catalog);

    expect(runtime.descriptors.map((descriptor) => descriptor.globalName)).toEqual(["MCP"]);
    expect(runtime.apiFiles.map((file) => file.path)).toEqual([
      "agents.d.ts",
      "mcp/index.d.ts",
      "mcp/github.d.ts",
    ]);
    for (const file of runtime.apiFiles) {
      expect(file.bytes).toBe(Buffer.byteLength(file.content, "utf8"));
    }

    catalog[0] = mcpCatalogEntry({ id: "replacement__tool", serverName: "replacement" });
    runtime.descriptors[0]!.id = "replacement";
    runtime.descriptors[0]!.scope = { kind: "object", entries: [] };
    const executeTool = vi.fn(async ({ input }: { input: unknown }) => input);
    await expect(
      runtime.invoke("mcp", ["github", "readFile"], [{ path: "README.md" }], executeTool),
    ).resolves.toEqual({ path: "README.md" });
    expect(runtime.apiFiles.map((file) => file.path)).toEqual([
      "agents.d.ts",
      "mcp/index.d.ts",
      "mcp/github.d.ts",
    ]);
    expect(executeTool).toHaveBeenCalledWith(
      expect.objectContaining({ catalogId: "github__read_file", toolName: "github__read_file" }),
    );
  });

  it.each([
    {
      name: "enum",
      items: { type: "string", enum: ["red", "blue"] },
      declaration: 'Array<"red" | "blue">',
    },
    {
      name: "anyOf",
      items: { anyOf: [{ type: "string" }, { type: "number" }] },
      declaration: "Array<string | number>",
    },
    {
      name: "oneOf",
      items: { oneOf: [{ type: "boolean" }, { type: "null" }] },
      declaration: "Array<boolean | null>",
    },
    {
      name: "multiple types",
      items: { type: ["string", "null"] },
      declaration: "Array<string | null>",
    },
    {
      name: "nested array",
      items: { type: "array", items: { type: "string", enum: ["red", "blue"] } },
      declaration: 'Array<Array<"red" | "blue">>',
    },
    {
      name: "simple array",
      items: { type: "string" },
      declaration: "Array<string>",
    },
    {
      name: "object",
      items: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      declaration: "Array<{ id: string; [key: string]: unknown; }>",
    },
  ])("preserves $name item grouping in MCP API declarations", async ({ items, declaration }) => {
    const parameters = {
      type: "object",
      properties: { values: { type: "array", items } },
      required: ["values"],
    };
    const runtime = createCodeModeNamespaceRuntime([
      mcpCatalogEntry({ id: "github__read_file", parameters }),
    ]);
    const executeTool = vi.fn();
    const api = await runtime.invoke(
      "mcp",
      ["github", "$api"],
      ["readFile", { schema: true }],
      executeTool,
    );

    expect(runtime.apiFiles.find((file) => file.path === "mcp/github.d.ts")?.content).toContain(
      `values: ${declaration};`,
    );
    expect(api).toMatchObject({
      header: expect.stringContaining(`values: ${declaration};`),
      schemas: { readFile: parameters },
    });
    expect(executeTool).not.toHaveBeenCalled();
  });

  it.each(["constructor", "toString", "__proto__"])(
    "does not satisfy required MCP argument %s from Object.prototype",
    async (key) => {
      const runtime = createCodeModeNamespaceRuntime([
        mcpCatalogEntry({
          id: "github__read_file",
          parameters: {
            type: "object",
            properties: { [key]: { type: "string" } },
            required: [key],
          },
        }),
      ]);
      const executeTool = vi.fn(async ({ input }: { input: unknown }) => input);

      await expect(
        runtime.invoke("mcp", ["github", "readFile"], [{}], executeTool),
      ).rejects.toThrow(`Missing required MCP namespace argument: ${key}`);
      expect(executeTool).not.toHaveBeenCalled();

      await expect(
        runtime.invoke("mcp", ["github", "readFile"], [{ [key]: "provided" }], executeTool),
      ).resolves.toEqual({ [key]: "provided" });
    },
  );

  it.each(["constructor", "toString", "__proto__"])(
    "applies MCP argument default %s as a safe own property",
    async (key) => {
      const runtime = createCodeModeNamespaceRuntime([
        mcpCatalogEntry({
          id: "github__read_file",
          parameters: {
            type: "object",
            properties: { [key]: { type: "string", default: "safe" } },
            required: [key],
          },
        }),
      ]);
      const executeTool = vi.fn(async ({ input }: { input: unknown }) => input);

      await expect(
        runtime.invoke("mcp", ["github", "readFile"], [{}], executeTool),
      ).resolves.toEqual({ [key]: "safe" });
      const input = executeTool.mock.calls[0]?.[0]?.input as Record<string, unknown>;
      expect(Object.hasOwn(input, key)).toBe(true);
      expect(Object.getPrototypeOf(input)).toBe(Object.prototype);
    },
  );

  it("reports a missing required MCP argument instead of injecting its null default", async () => {
    const runtime = createCodeModeNamespaceRuntime([
      mcpCatalogEntry({
        id: "github__list_calendars",
        toolName: "list_calendars",
        parameters: {
          type: "object",
          properties: { page_token: { type: "string", default: null } },
          required: ["page_token"],
        },
      }),
    ]);
    const executeTool = vi.fn(async () => "unexpected");

    await expect(
      runtime.invoke("mcp", ["github", "listCalendars"], [{}], executeTool),
    ).rejects.toThrow("Missing required MCP namespace argument: page_token");
    expect(executeTool).not.toHaveBeenCalled();
  });

  it("omits a null schema default instead of injecting a value the schema rejects", async () => {
    const runtime = createCodeModeNamespaceRuntime([
      mcpCatalogEntry({
        id: "github__list_calendars",
        toolName: "list_calendars",
        parameters: {
          type: "object",
          properties: {
            user_google_email: { type: "string" },
            page_token: { type: "string", default: null },
            max_results: { type: "integer", default: null },
          },
          required: ["user_google_email"],
        },
      }),
    ]);
    const executeTool = vi.fn(async ({ input }: { input: unknown }) => input);

    await expect(
      runtime.invoke(
        "mcp",
        ["github", "listCalendars"],
        [{ user_google_email: "user@example.com", max_results: 10 }],
        executeTool,
      ),
    ).resolves.toEqual({ user_google_email: "user@example.com", max_results: 10 });
    const input = executeTool.mock.calls[0]?.[0]?.input as Record<string, unknown>;
    expect(Object.hasOwn(input, "page_token")).toBe(false);
  });

  it("still injects a null default when the property schema accepts null", async () => {
    const runtime = createCodeModeNamespaceRuntime([
      mcpCatalogEntry({
        id: "github__list_calendars",
        toolName: "list_calendars",
        parameters: {
          type: "object",
          properties: {
            union_value: { type: ["string", "null"], default: null },
            keyword_value: { type: "string", nullable: true, default: null },
            enum_value: { enum: ["keep", null], default: null },
          },
          required: ["union_value"],
        },
      }),
    ]);
    const executeTool = vi.fn(async ({ input }: { input: unknown }) => input);

    await expect(
      runtime.invoke("mcp", ["github", "listCalendars"], [{}], executeTool),
    ).resolves.toEqual({ union_value: null, keyword_value: null, enum_value: null });
    expect(executeTool).toHaveBeenCalledTimes(1);
  });

  it("keeps forbidden and JavaScript-keyword namespace identifiers callable and escaped", async () => {
    const catalog = [
      mcpCatalogEntry({
        id: "constructor__prototype",
        serverName: "constructor",
        toolName: "prototype",
      }),
      mcpCatalogEntry({ id: "github__delete", toolName: "delete" }),
      mcpCatalogEntry({ id: "github__enum", toolName: "enum" }),
    ];
    const runtime = createCodeModeNamespaceRuntime(catalog);
    const executeTool = vi.fn(async ({ toolName }: { toolName: string }) => toolName);

    await expect(
      runtime.invoke("mcp", ["constructor2", "prototype2"], [{}], executeTool),
    ).resolves.toBe("constructor__prototype");
    await expect(runtime.invoke("mcp", ["github", "delete2"], [{}], executeTool)).resolves.toBe(
      "github__delete",
    );
    await expect(runtime.invoke("mcp", ["github", "enum2"], [{}], executeTool)).resolves.toBe(
      "github__enum",
    );
  });

  it("rejects prototype and NUL-delimited paths before calling tools", async () => {
    const runtime = createCodeModeNamespaceRuntime([mcpCatalogEntry({ id: "github__read_file" })]);
    const executeTool = vi.fn(async () => "unexpected");

    for (const path of [
      ["__proto__", "readFile"],
      ["constructor", "readFile"],
      ["github", "prototype"],
      ["github", "read\u0000File"],
    ]) {
      await expect(runtime.invoke("mcp", path, [{}], executeTool)).rejects.toThrow(
        "Invalid code mode namespace path segment",
      );
    }
    expect(executeTool).not.toHaveBeenCalled();
  });

  it("does not split UTF-16 surrogate pairs in node display names at the 128-char boundary", () => {
    const displayName = `${"a".repeat(127)}\uD83D\uDCF1`;
    const catalog = [
      mcpCatalogEntry({
        id: "github__read_file",
        node: { id: "node-1", displayName },
      }),
    ];
    const prompt = describeCodeModeNamespacesForPrompt(catalog);

    expect(prompt).toContain(`visible servers: github (node: ${"a".repeat(127)}).`);
    expect(prompt).not.toContain("\uD83D");
  });
});
