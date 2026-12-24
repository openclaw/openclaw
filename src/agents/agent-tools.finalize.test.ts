import { getPublishedRuntimeToolInputSchema } from "@openclaw/ai/internal/tool-schema";
import * as toolSchema from "@openclaw/ai/internal/tool-schema";
import * as normalization from "@openclaw/normalization-core";
import * as normalizationCrypto from "@openclaw/normalization-core/node-crypto";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { clearPluginMetadataLifecycleCaches } from "../plugins/plugin-metadata-lifecycle.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { setPluginToolMeta } from "../plugins/tool-metadata.js";
import { bindAgentToolAvailability } from "./agent-tool-availability.js";
import { finalizeAgentTools } from "./agent-tools.finalize.js";
import type { AnyAgentTool } from "./agent-tools.types.js";
import { getBeforeToolCallHookContext } from "./before-tool-call-metadata.js";
import {
  clearToolSearchCatalog,
  createToolSearchCatalogRef,
  createToolSearchTools,
  registerHeadlessToolSearchCatalog,
} from "./tool-search.js";
import { createCronToolSchema } from "./tools/cron-tool-schema.js";
import { createInstalledSkillTools } from "./tools/installed-skill-tools.js";

type Options = Partial<Parameters<typeof finalizeAgentTools>[0]>;

function tool(
  parameters: AnyAgentTool["parameters"],
  overrides: Partial<AnyAgentTool> = {},
): AnyAgentTool {
  return {
    name: "lookup",
    label: "Lookup",
    description: "Look up a value",
    parameters,
    execute: vi.fn(async () => ({ content: [], details: {} })),
    ...overrides,
  };
}

function attempt(tools: AnyAgentTool[], options: Options = {}) {
  const finalized = finalizeAgentTools({
    tools,
    hookContext: { sessionId: "descriptor-session" },
    modelProvider: "openai",
    modelId: "test-model",
    wrapBeforeToolCallHook: false,
    ...options,
  });
  return {
    tool(index = 0) {
      const result = finalized[index];
      assert.ok(result, `Expected finalized tool at index ${index}`);
      return result;
    },
  };
}

const schema = () => ({ type: "object", properties: { query: { type: "string" } } });

afterEach(() => clearPluginMetadataLifecycleCaches());

describe("finalized tool descriptor snapshots", () => {
  it("binds Tool Search to the current catalog and configured limit", async () => {
    const catalogRef = createToolSearchCatalogRef();
    const controls = (searchDefaultLimit = 1) => {
      const config = { tools: { toolSearch: { searchDefaultLimit } } };
      return attempt(createToolSearchTools({ catalogRef, config }), { config });
    };
    const register = (tools: AnyAgentTool[]) =>
      registerHeadlessToolSearchCatalog({ catalogRef, tools });
    const names = ["lookup_one", "lookup_two", "lookup_three"];
    try {
      const current = tool(schema(), { name: names[0] });
      register([current, ...names.slice(1).map((name) => tool(schema(), { name }))]);
      const next = controls();
      for (const index of [0, 1, 2]) {
        expect(getPublishedRuntimeToolInputSchema(next.tool(index).parameters)).toBeDefined();
      }
      expect((await next.tool().execute("search", { query: "lookup" })).details).toHaveLength(1);
      await next.tool(2).execute("dispatch", { id: names[0], args: { query: "current" } });
      expect(current.execute).toHaveBeenCalledOnce();

      const changed = controls(2);
      expect(JSON.stringify(changed.tool().parameters)).toContain("Defaults to 2 when omitted.");
      expect(
        (await changed.tool().execute("search-changed", { query: "lookup" })).details,
      ).toHaveLength(2);
    } finally {
      clearToolSearchCatalog({ catalogRef });
    }
  });

  it("publishes descriptors before dispatch while keeping execution per attempt", async () => {
    const parameters = schema();
    const outputSchema = schema();
    const firstAbort = new AbortController();
    const first = tool(parameters, { outputSchema });
    const cold = attempt([first], { abortSignal: firstAbort.signal });
    expect(getPublishedRuntimeToolInputSchema(cold.tool().parameters)).toBeDefined();
    firstAbort.abort();
    const current = tool(parameters, {
      outputSchema,
      prepareArguments: () => ({ query: "current" }),
    });
    const warm = attempt([current], { abortSignal: new AbortController().signal });
    const descriptor = warm.tool();
    expect(Object.isFrozen(parameters)).toBe(false);
    expect(descriptor.prepareArguments?.(null)).toEqual({ query: "current" });
    await expect(cold.tool().execute("old", {})).rejects.toThrow("Aborted");
    await descriptor.execute("current", {});
    expect(first.execute).not.toHaveBeenCalled();
    expect(current.execute).toHaveBeenCalledOnce();
  });

  it("shares descriptors across sessions from the first turn", () => {
    const parameters = schema();
    const otherSession = { hookContext: { sessionId: "other-session" } };
    const first = attempt([tool(parameters)]).tool().parameters;
    expect(attempt([tool(parameters)], otherSession).tool().parameters).toBe(first);
    expect(attempt([tool(schema())], otherSession).tool().parameters).toBe(first);
  });

  it("fingerprints rebuilt definitions once per caller and plugin generation", () => {
    const pluginSchema = {
      type: "object",
      properties: {
        action: { type: "string", enum: ["open", "snapshot"] },
        target: {
          type: "object",
          properties: { url: { type: "string" }, tabId: { type: "string" } },
        },
      },
      required: ["action"],
    };
    const coreSchema = createCronToolSchema({ management: true });
    const inputs = [coreSchema, pluginSchema];
    const expected = inputs.map((parameters) => {
      const json = JSON.stringify(parameters);
      const canonical = normalization.stableStringify(JSON.parse(json));
      return {
        json,
        canonical,
        fingerprint: normalizationCrypto.sha256Hex(json),
        canonicalFingerprint: normalizationCrypto.sha256Hex(canonical),
      };
    });
    using stringify = vi.spyOn(normalization, "stableStringify");
    using hash = vi.spyOn(normalizationCrypto, "sha256Hex");
    const metadataSnapshot = createPluginMetadataSnapshotFixture({ plugins: [{ id: "browser" }] });
    const run = (index: number, edited = false, snapshot = metadataSnapshot, agentId = "main") => {
      const parameters = structuredClone(pluginSchema);
      if (edited) {
        parameters.properties.action.enum.push("close");
      }
      const plugin = tool(parameters, { name: "browser" });
      setPluginToolMeta(plugin, { pluginId: "browser", optional: false });
      const built = attempt([tool(coreSchema, { name: "automations" }), plugin], {
        hookContext: { agentId, sessionId: `session-${index}` },
        preparedModelRuntime: { metadataSnapshot: snapshot },
      });
      return [0, 1].map((toolIndex) => {
        const projected = built.tool(toolIndex).parameters;
        const publication = getPublishedRuntimeToolInputSchema(projected);
        assert.ok(publication);
        return publication;
      });
    };
    const first = run(0);
    first.forEach((publication, index) => {
      const { json, fingerprint, canonicalFingerprint } = expected[index]!;
      expect(JSON.stringify(publication.projection.schema)).toBe(json);
      expect(publication.fingerprint).toBe(fingerprint);
      expect(publication.canonicalFingerprint).toBe(canonicalFingerprint);
    });
    for (let index = 1; index <= 80; index++) {
      run(index).forEach((publication, toolIndex) => {
        expect(publication.canonicalFingerprint).toBe(expected[toolIndex]?.canonicalFingerprint);
        expect(publication.fingerprint).toBe(expected[toolIndex]?.fingerprint);
      });
    }
    for (const { json, canonical } of expected) {
      expect(stringify.mock.calls.filter(([input]) => JSON.stringify(input) === json)).toHaveLength(
        1,
      );
      expect(hash.mock.calls.filter(([input]) => input === json)).toHaveLength(1);
      expect(hash.mock.calls.filter(([input]) => input === canonical)).toHaveLength(1);
    }

    const edited = run(81, true)[1]!;
    expect(edited.json).toContain('"close"');
    expect(edited.canonicalFingerprint).not.toBe(expected[1]!.canonicalFingerprint);
    expect(run(82, true)[1]).toBe(edited);
    expect(run(83)[1]).toBe(first[1]);

    const reloaded = createPluginMetadataSnapshotFixture({ plugins: [{ id: "browser" }] });
    const afterReload = run(84, false, reloaded)[1]!;
    expect(afterReload).not.toBe(first[1]);
    expect(afterReload.canonicalFingerprint).toBe(expected[1]!.canonicalFingerprint);
    expect(run(85, false, reloaded)[1]).toBe(afterReload);
    expect(run(86, false, metadataSnapshot, "other-agent")[1]).not.toBe(first[1]);
    expect(run(87)[1]).toBe(first[1]);
  });

  it("shares schema projections across interleaved catalogs without retaining run bindings", async () => {
    const parameters = schema();
    const first = attempt([tool(parameters)]).tool().parameters;
    using publish = vi.spyOn(toolSchema, "publishRuntimeToolInputSchema");
    for (let index = 0; index < 80; index++) {
      const current = tool(parameters, { description: `Current description ${index}` });
      const next = attempt([current, tool(parameters, { name: `sibling_${index}` })], {
        hookContext: { sessionId: `catalog-${index}` },
      });
      expect(next.tool().parameters).toBe(first);
      expect(next.tool().description).toBe(current.description);
      await next.tool().execute("current", {});
      expect(current.execute).toHaveBeenCalledOnce();
    }
    expect(publish).not.toHaveBeenCalled();
  });

  it("retains isolated published schemas across source and sibling changes", () => {
    const nestedSchema = () => ({
      type: "object",
      properties: { query: { type: "string", enum: ["first", "second"] } },
    });
    const parameters = nestedSchema();
    const outputSchema = nestedSchema();
    const tools = () => [tool(parameters, { outputSchema }), tool(schema(), { name: "changing" })];
    const warm = attempt(tools());
    const descriptor = warm.tool();
    expect(getPublishedRuntimeToolInputSchema(descriptor.outputSchema)).toBeDefined();

    parameters.properties.query.type = "number";
    outputSchema.properties.query.enum.push("source mutation");
    for (const immutable of [descriptor.parameters, descriptor.outputSchema]) {
      assert.ok(immutable && "properties" in immutable);
      const properties = immutable.properties;
      assert.ok(properties && typeof properties === "object" && "query" in properties);
      const query = properties.query;
      assert.ok(query && typeof query === "object" && "enum" in query);
      expect(Reflect.set(query, "type", "boolean")).toBe(false);
      assert.ok(Array.isArray(query.enum));
      expect(Reflect.set(query.enum, 0, "consumer mutation")).toBe(false);
    }
    const next = attempt(tools());
    expect(next.tool().parameters).toBe(descriptor.parameters);
    expect(next.tool().outputSchema).toBe(descriptor.outputSchema);
    expect(next.tool().parameters).toEqual(nestedSchema());
    expect(next.tool().outputSchema).toEqual(nestedSchema());
    expect(attempt(tools()).tool().outputSchema).toBe(descriptor.outputSchema);
  });

  it("shares unchanged definitions across config and route changes but isolates schema compatibility", () => {
    const parameters = { ...schema(), title: "Lookup" };
    const previous = attempt([tool(parameters)]).tool().parameters;
    for (const change of [
      { modelId: "other-model" },
      { modelApi: "anthropic-messages" },
      { config: { tools: { allow: ["lookup"] } } },
    ]) {
      const changed = attempt([tool(parameters)], change);
      expect(changed.tool().parameters).toEqual(parameters);
    }
    const compat = { modelCompat: { unsupportedToolSchemaKeywords: ["title"] } };
    const stripped = attempt([tool(parameters)], compat).tool().parameters;
    expect(stripped).toEqual(schema());
    expect(attempt([tool(parameters)]).tool().parameters).toBe(previous);
    expect(attempt([tool(parameters)], compat).tool().parameters).toBe(stripped);
  });

  it("refreshes on plugin load, unload, and metadata lifecycle reset", () => {
    const parameters = schema();
    const empty = createPluginMetadataSnapshotFixture();
    const loaded = createPluginMetadataSnapshotFixture({ plugins: [{ id: "test-plugin" }] });
    let previous: unknown;
    for (const metadataSnapshot of [empty, loaded, empty]) {
      const options = { preparedModelRuntime: { metadataSnapshot } };
      const current = attempt([tool(parameters)], options).tool().parameters;
      expect(current).not.toBe(previous);
      previous = current;
      expect(getPublishedRuntimeToolInputSchema(previous)).toBeDefined();
    }
    clearPluginMetadataLifecycleCaches();
    expect(
      attempt([tool(parameters)], { preparedModelRuntime: { metadataSnapshot: empty } }).tool()
        .parameters,
    ).not.toBe(previous);
  });

  it("observes enabled tools, schema replacement, descriptions, and output changes", () => {
    const parameters = schema();
    const search = () =>
      tool(parameters, {
        name: "sessions_search",
        description: "Search visible past sessions for matching user and assistant text.",
      });
    const previous = attempt([search()]).tool().parameters;
    const enabled = attempt([search(), tool(schema(), { name: "sessions_history" })]);
    expect(enabled.tool().parameters).toBe(previous);
    expect(enabled.tool().description).toContain("Follow up with sessions_history");
    const disabled = attempt([search()]);
    expect(disabled.tool().description).not.toContain("Follow up");
    const replacement = { type: "object", properties: { count: { type: "integer" } } };
    const refreshed = attempt([
      tool(replacement, { description: "New description", outputSchema: replacement }),
    ]).tool();
    expect(refreshed.description).toBe("New description");
    expect(refreshed.parameters).toEqual(replacement);
    expect(refreshed.outputSchema).toEqual(replacement);
  });

  it("never restores a previous availability schema or hook context", () => {
    const parameters = schema();
    const expanded = { type: "object", properties: { extra: { type: "boolean" } } };
    const first = bindAgentToolAvailability(tool(parameters), {
      prepare(current) {
        current.parameters = expanded;
      },
    });
    expect(attempt([first]).tool().parameters).toEqual(expanded);
    const context = { sessionId: "descriptor-session", runId: "fresh-run" };
    const next = attempt([tool(parameters)], {
      hookContext: context,
      wrapBeforeToolCallHook: true,
    }).tool();
    expect(next.parameters).toEqual(parameters);
    expect(getBeforeToolCallHookContext(next)).toBe(context);
  });

  it("rebinds skill-read authority even when the same tool names and schemas are reused", async () => {
    const makeSkills = () =>
      createInstalledSkillTools([
        {
          name: "guide",
          description: "Operations",
          location: "/skills/guide/SKILL.md",
          source: { filePath: "/skills/guide/SKILL.md", readContent: "Secret canary procedure" },
        },
      ]);
    const first = makeSkills();
    const current = makeSkills();
    const [previousSearch, previousRead] = first;
    const [currentSearch, currentRead] = current;
    assert.ok(previousSearch && previousRead && currentSearch && currentRead);
    expect(currentSearch.parameters).toBe(previousSearch.parameters);
    expect(currentRead.parameters).toBe(previousRead.parameters);
    const allowed = attempt(current);
    expect((await allowed.tool().execute("allowed", { query: "canary" })).details).toMatchObject({
      skills: [{ name: "guide" }],
    });
    const denied = attempt([currentSearch, tool(currentRead.parameters, { name: "skills_read" })]);
    expect((await denied.tool().execute("denied", { query: "canary" })).details).toMatchObject({
      skills: [],
    });
  });
});
