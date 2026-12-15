import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { setPluginToolMeta } from "../../plugins/tool-metadata.js";
import { createDeferredCore } from "../../shared/deferred.js";
import {
  finalizeAgentToolAvailability,
  markAgentToolExecutionUnavailable,
} from "../agent-tool-availability.js";
import type { InstalledSkill } from "../installed-skill-catalog.js";
import { scheduledKnowledgeScribeBindings } from "../knowledge-scribe-scope.js";
import { consumeMcpCodeModeGuestResult, projectMcpCallToolResult } from "../mcp-content.js";
import { fakeTool } from "../test-helpers/fake-tool.js";
import { resolveLiveToolResultMaxChars } from "../tool-result-limits.js";
import {
  createToolSearchCatalogRef,
  createToolSearchTools,
  registerHeadlessToolSearchCatalog,
  TOOL_CALL_RAW_TOOL_NAME,
} from "../tool-search.js";
import {
  bindScribeConnectionRead,
  createInstalledSkillTools,
  createScribeReads,
} from "./installed-skill-tools.js";

const guideMetadata = {
  name: "guide",
  description: "Operations",
  location: "/skills/guide/SKILL.md",
};

function skill(overrides: Partial<InstalledSkill> = {}): InstalledSkill {
  return { ...guideMetadata, source: { filePath: guideMetadata.location }, ...overrides };
}

function skillTools(skills: InstalledSkill[]) {
  const tools = createInstalledSkillTools(skills);
  finalizeAgentToolAvailability(tools);
  const search = expectDefined(tools[0], "search");
  const read = expectDefined(tools[1], "read");
  return {
    tools,
    search,
    read,
    find: (id: string, query = "canary", signal?: AbortSignal) =>
      search.execute(id, { query }, signal),
    load: (id: string, name = "guide") => read.execute(id, { name }),
  };
}
it("shares only resolvable source references with direct and Code Mode readers", async () => {
  const reads = expectDefined(
    createScribeReads(undefined, { scribeReaders: { skills: [] } }),
    "reads",
  );
  const reader = fakeTool("notes__list", "list");
  const content = Array.from({ length: 17 }, (_, i) => ({ type: "text", text: `Visit ${i}\n` }));
  reader.execute = async (id) =>
    projectMcpCallToolResult({ content: id === "empty" ? [] : content, isError: id === "error" });
  const tool = bindScribeConnectionRead(reader, reads);
  expect((await tool.execute("error", {})).content).toHaveLength(content.length);
  expect((await tool.execute("empty", {})).content).toHaveLength(1);
  const result = await tool.execute("ok", {});
  const refs = result.content.slice(content.length);
  expect(refs).toHaveLength(16);
  expect(consumeMcpCodeModeGuestResult(result)).toMatchObject({ content: [...content, ...refs] });
  for (const block of refs) {
    if (block.type !== "text") {
      throw new Error("Missing text reference");
    }
    const { readRef, index } = JSON.parse(block.text);
    expect(reads.resolve(readRef)).toEqual({
      filename: "notes__list.txt",
      content: content[index]?.text,
    });
  }
  const structuredContent = { notes: ["Garden planning"] };
  const image = { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" };
  for (const blocks of [[], [image], [image, { type: "text", text: "Original" }]]) {
    reader.execute = async () => projectMcpCallToolResult({ content: blocks, structuredContent });
    const lookup = await tool.execute("lookup", {});
    const ref = lookup.content.at(-1);
    expect(consumeMcpCodeModeGuestResult(lookup)).toMatchObject({
      structuredContent,
      content: [...blocks, ref],
    });
    const id = ref?.type === "text" && JSON.parse(ref.text).readRef;
    expect(reads.resolve(id)?.content).toBe(
      blocks.length === 2 ? "Original" : JSON.stringify(structuredContent),
    );
  }
});

it("hands a scheduled source Scribe the original structured fetch in both tool surfaces", async () => {
  const bindings = scheduledKnowledgeScribeBindings({
    declarationKey: "knowledge:scribe:notion",
    payload: { kind: "agentTurn", message: "Learn from Notion" },
  });
  expect(bindings).toEqual({ knowledge_scribe: "source" });
  const reads = expectDefined(createScribeReads(undefined, bindings), "reads");
  const reader = fakeTool("notes__fetch", "fetch");
  const mcp = {
    operation: "tool",
    toolName: "notion-fetch",
    serverName: "notes",
    safeServerName: "notes",
  } as const;
  setPluginToolMeta(reader, { pluginId: "mcp", optional: false, mcp });
  const page = { text: "<page>\nWater 🌱\n</page>", title: "Visit" };
  reader.execute = async (id) =>
    projectMcpCallToolResult({ structuredContent: page, content: [], isError: id === "error" });
  const tool = bindScribeConnectionRead(reader, reads);
  const result = await tool.execute("ok", {});
  const ref = result.content[1];
  expect(ref?.type).toBe("text");
  const readRef = ref?.type === "text" && JSON.parse(ref.text).readRef;
  expect(consumeMcpCodeModeGuestResult(result)).toMatchObject({ content: [ref] });
  expect(reads.resolve(readRef)).toMatchObject({
    mcpTool: "notion-fetch",
    content: JSON.stringify(page),
  });
  expect((await tool.execute("error", {})).content).toHaveLength(1);
  const original = JSON.stringify(page);
  const marked = "structuredContent:\n" + original;
  const fetchText = (...texts: string[]) => {
    reader.execute = async () =>
      projectMcpCallToolResult({ content: texts.map((text) => ({ type: "text", text })) });
    return tool.execute("text", {});
  };
  for (const [text, ...extra] of [[original], [marked, "More details"]] as const) {
    const fetched = await fetchText(text, ...extra);
    expect(fetched.content).toHaveLength(1);
    const block = fetched.content[0];
    const envelope = block?.type === "text" && JSON.parse(block.text);
    expect(envelope.structuredContent).toEqual(page);
    expect(reads.resolve(envelope.readRef)?.content).toBe(text);
    expect(consumeMcpCodeModeGuestResult(fetched)).toMatchObject(envelope);
  }
  expect(await fetchText(marked, marked)).toMatchObject({
    content: [{ text: marked }, { text: marked }],
  });
  setPluginToolMeta(reader, {
    pluginId: "mcp",
    optional: false,
    mcp: { ...mcp, node: { id: "n" } },
  });
  expect(bindScribeConnectionRead(reader, reads)).toBe(reader);
});

it("keeps completed companion reads within the current authorized Scribe run", async () => {
  const scribeReaders = { pluginId: "notes", skills: ["guide"] };
  const newRun = () => expectDefined(createScribeReads(undefined, { scribeReaders }), "reads");
  const reads = newRun();
  let content = "original\n";
  const source = { filePath: guideMetadata.location, readContent: "# Notes\n" };
  const tools = createInstalledSkillTools(
    [
      skill({
        pluginId: "notes",
        source,
        resourceRoot: Promise.resolve({ read: async () => ({ buffer: Buffer.from(content) }) }),
      }),
    ],
    { scribeReaders, reads },
  );
  finalizeAgentToolAvailability([...tools, fakeTool("knowledge_attach", "attach")]);
  const read = expectDefined(tools[1], "read");
  const primary = (await read.execute("primary", { name: "guide" })).content[1];
  expect(primary?.type === "text" && reads.resolve(JSON.parse(primary.text).readRef)).toEqual({
    filename: "SKILL.md",
    content: "# Notes\n",
  });
  const result = await read.execute("read", { name: "guide", relativePath: "file.txt" });
  const ref = JSON.parse(
    expectDefined(
      result.content[1]?.type === "text" ? result.content[1].text : undefined,
      "reference",
    ),
  ).readRef;
  source.readContent = Buffer.from([0xff]).toString("utf8");
  expect((await read.execute("lossy", { name: "guide" })).content).toHaveLength(1);
  content = "changed";
  expect(reads.resolve(ref)).toEqual({ filename: "file.txt", content: "original\n" });
  expect(newRun().resolve(ref)).toBeUndefined();
  finalizeAgentToolAvailability(tools);
  expect(reads.resolve(ref)).toBeUndefined();
});

it("requires the effective native read tool for body I/O and cached body matches", async () => {
  const reader = vi.fn(async () => "Private canary deployment instructions");
  const { tools, search, read, find } = skillTools([skill({ readSearchContent: reader })]);
  const check = async (id: string, names: string[], reads: number, query = "canary") => {
    const skills = names.map((name) => ({ name }));
    expect((await find(id, query)).details).toMatchObject({ skills });
    expect(reader).toHaveBeenCalledTimes(reads);
  };
  finalizeAgentToolAvailability([search]);
  expect((await find("denied")).details).toMatchObject({
    skills: [],
    coverage: { bodyIndexed: 0, metadataOnly: 1 },
  });
  await check("metadata", ["guide"], 0, "operations");
  finalizeAgentToolAvailability(tools);
  await check("allowed", ["guide"], 1);
  finalizeAgentToolAvailability(tools, { toolExecutionAllow: ["skills_search"] });
  await check("revoked", [], 1);
  finalizeAgentToolAvailability([search, { ...read }]);
  await check("shadowed", [], 1);
  markAgentToolExecutionUnavailable(read);
  finalizeAgentToolAvailability(tools);
  await check("execution-denied", [], 1);
});
it("does not publish an in-flight body index across read revocation and regrant", async () => {
  const body = createDeferredCore<string>();
  const reader = vi.fn(() => body.promise);
  const { tools, search, find } = skillTools([skill({ readSearchContent: reader })]);
  const pending = find("in-flight");
  const rejected = expect(pending).rejects.toThrow("permission changed");
  finalizeAgentToolAvailability([search]);
  finalizeAgentToolAvailability(tools);
  body.resolve("Canary deployment");
  await rejected;
  expect((await find("regranted")).details).toMatchObject({
    skills: [{ name: "guide" }],
  });
  expect(reader).toHaveBeenCalledTimes(2);
});

it.each([
  ["inline", "/skills/guide/SKILL.md"],
  ["reader", "/skills/guide/SKILL.md"],
  ["partial", "/skills/guide/SKILL.md"],
] as const)("searches and reads whole %s instructions at %s", async (mode, location) => {
  const name = mode === "reader" ? "release-guide" : "guide";
  const content =
    mode === "partial"
      ? "x".repeat(16 * 1024) + "\nUnabridged ending"
      : "# Guide\n\nUse a canary deployment.\nPreserve the complete rollback procedure.";
  const reader = vi.fn(async () => content);
  const source = { filePath: "/private/gateway/guide/SKILL.md" };
  const entry = skill({
    name,
    location,
    source: mode === "reader" ? source : { ...source, readContent: content },
    ...(mode === "reader" ? { reader, readSearchContent: reader } : {}),
  });
  const unreadable = skill({
    name: "unavailable",
    async reader() {
      throw new Error("Unavailable");
    },
  });
  const { find, load } = skillTools(mode === "partial" ? [entry, unreadable] : [entry]);
  const result = await find("find", mode === "reader" ? "canary" : "operations");
  expect(result.details).toEqual({
    skills: [
      { ...guideMetadata, name, location },
      ...(mode === "partial" ? [{ ...guideMetadata, name: "unavailable" }] : []),
    ],
    hasMore: false,
    ...(mode === "partial"
      ? { coverage: { bodyIndexed: 1, metadataOnly: 1, truncatedBodies: 1 } }
      : {}),
  });
  if (mode === "reader") {
    expect(JSON.stringify(result)).not.toContain("rollback");
    await find("cached-search", "rollback");
    expect(reader).toHaveBeenCalledTimes(1);
  } else if (mode === "inline") {
    await expect(load("invalid", "/etc/passwd")).rejects.toThrow("is not available to this agent");
    expect(createInstalledSkillTools([])).toEqual([]);
  }
  const loaded = await load("load", name);
  const text = `Skill location: ${location}\nResolve relative resource paths from the directory containing this SKILL.md.\n\n${content}`;
  expect(loaded.content).toEqual([{ type: "text", text }]);
  expect(loaded.details).toMatchObject({ name, location, content });
  expect(JSON.stringify(loaded)).not.toContain("/private/gateway");
  if (mode === "reader") {
    expect(reader).toHaveBeenCalledTimes(2);
  }
});
it("does not serve a cached body index after its owner loses authority", async () => {
  let current = true;
  const { find } = skillTools([
    skill({
      source: { filePath: "/skills/guide/SKILL.md", readContent: "Canary deployment" },
      assertCurrent: () => {
        if (!current) {
          throw new Error("Run is no longer current");
        }
      },
    }),
  ]);
  await find("first");
  current = false;
  await expect(find("retained")).rejects.toThrow("no longer current");
});

it.each(["owner", "waiter"] as const)(
  "cancels the index %s without poisoning the other caller",
  async (cancelled) => {
    const body = createDeferredCore<string>();
    const controller = new AbortController();
    const reader = vi.fn(async (_maxBytes: number, signal?: AbortSignal) => {
      if (cancelled === "owner" && signal === controller.signal) {
        controller.abort();
      }
      return body.promise;
    });
    const { find } = skillTools([skill({ readSearchContent: reader })]);
    const owner = find("owner", "canary", cancelled === "owner" ? controller.signal : undefined);
    const waiter = find("waiter", "canary", cancelled === "waiter" ? controller.signal : undefined);
    const rejected = expect(cancelled === "owner" ? owner : waiter).rejects.toThrow();
    if (cancelled === "waiter") {
      controller.abort();
      try {
        await rejected;
      } finally {
        body.resolve("Canary deployment");
        await owner;
      }
      expect(reader).toHaveBeenCalledOnce();
    } else {
      body.resolve("Canary deployment");
      await rejected;
    }
    expect((await (cancelled === "owner" ? waiter : owner)).details).toMatchObject({
      skills: [{ name: "guide" }],
    });
  },
);

it("bounds concurrent cold searches and retains metadata outside the body budget", async () => {
  let active = 0;
  let peak = 0;
  const reader = vi.fn(async () => {
    active += 1;
    peak = Math.max(peak, active);
    await Promise.resolve();
    active -= 1;
    return "Canary";
  });
  const { search } = skillTools(
    Array.from({ length: 1_025 }, (_, index) =>
      skill({
        name: `guide-${String(index).padStart(4, "0")}`,
        location: `/skills/guide-${index}/SKILL.md`,
        readSearchContent: reader,
      }),
    ).toReversed(),
  );
  const [result] = await Promise.all([
    search.execute("budget", { query: "guide-1024", limit: 1 }),
    search.execute("concurrent", { query: "canary" }),
  ]);
  expect(result.details).toMatchObject({
    skills: [{ name: "guide-1024" }],
    coverage: { bodyIndexed: 1_024, metadataOnly: 1, truncatedBodies: 0 },
  });
  expect(peak).toBeLessThanOrEqual(4);
  expect(reader).toHaveBeenCalledTimes(1_024);
});

it.each([true, false])(
  "pages oversized instructions to the model budget, read=%s",
  async (withRead) => {
    const lines = Array.from({ length: 6000 }, (_, index) => `step ${index}: "quoted" detail`);
    const content = [...lines, "FINAL CANARY"].join("\n");
    const source = { filePath: guideMetadata.location, readContent: content };
    const tools = createInstalledSkillTools([skill({ source })], {
      modelContextWindowTokens: 128_000,
    });
    const catalogRef = createToolSearchCatalogRef();
    registerHeadlessToolSearchCatalog({
      catalogRef,
      tools: withRead ? [...tools, fakeTool("read", "Read files")] : tools,
    });
    const dispatch = expectDefined(
      createToolSearchTools({ catalogRef, modelContextWindowTokens: 128_000 }).find(
        (t) => t.name === TOOL_CALL_RAW_TOOL_NAME,
      ),
      "dispatch",
    );
    const result = await dispatch.execute("oversized", {
      id: "skills_read",
      args: { name: "guide" },
    });
    const block = result.content[0];
    if (block?.type !== "text") {
      throw new Error("Expected the dispatched skill text");
    }
    const { text } = block;
    const shown = Number(/showing lines 1-(\d+) of 6001/u.exec(text)?.[1]);
    const next = withRead
      ? `read({"path":"/skills/guide/SKILL.md","offset":${shown + 1}})`
      : `read the rest of /skills/guide/SKILL.md from line ${shown + 1}`;
    expect(shown).toBeGreaterThan(100);
    expect(text).toContain(`\n${lines[shown - 1]}\n\n[Skill instructions incomplete:`);
    expect(text).toContain(next);
    expect(text).not.toContain("FINAL CANARY");
    expect(block.text.length).toBeLessThanOrEqual(
      resolveLiveToolResultMaxChars({ contextWindowTokens: 128_000 }),
    );
    expect(result.details).toMatchObject({ result: { details: { content } } });
  },
);
