import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { createDeferredCore } from "../../shared/deferred.js";
import {
  finalizeAgentToolAvailability,
  markAgentToolExecutionUnavailable,
} from "../agent-tool-availability.js";
import { bindDeferredSkillCatalog } from "../deferred-skill-catalog.js";
import type { InstalledSkill } from "../installed-skill-catalog.js";
import { fakeTool } from "../test-helpers/fake-tool.js";
import { resolveLiveToolResultMaxChars } from "../tool-result-limits.js";
import {
  createToolSearchCatalogRef,
  createToolSearchTools,
  registerHeadlessToolSearchCatalog,
  TOOL_CALL_RAW_TOOL_NAME,
} from "../tool-search.js";
import { createInstalledSkillTools } from "./installed-skill-tools.js";

const guideMetadata = {
  name: "guide",
  description: "Operations",
  location: "/skills/guide/SKILL.md",
};

function skill(overrides: Partial<InstalledSkill>): InstalledSkill {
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

it.each(["start", "load"])("keeps ready skills searchable when sandbox %s fails", async (phase) => {
  const retained = vi.fn(async () => "Obsolete instructions");
  const skills = [
    skill({ reader: async () => "Ready instructions" }),
    skill({ name: "report", reader: retained }),
  ];
  const failed = new Error("sandbox unavailable");
  const start = vi.fn(async () => {
    if (phase === "start") {
      throw failed;
    }
  });
  let current = true;
  bindDeferredSkillCatalog({
    skills,
    starting: ["report"],
    start,
    load: async () => {
      throw failed;
    },
    assertCurrent() {
      if (!current) {
        throw new Error("attempt ended");
      }
    },
  });
  const { find, load } = skillTools(skills);
  expect((await load("ready")).details).toMatchObject({ content: "Ready instructions" });
  expect(start).not.toHaveBeenCalled();
  expect((await find("lookup", "guide")).details).toMatchObject({ skills: [guideMetadata] });
  await expect(load("pending", "report")).rejects.toBe(failed);
  await expect(load("folded", "REPORT")).rejects.toBe(failed);
  expect((await find("pending", "report")).details).toMatchObject({ skills: [] });
  expect(retained).not.toHaveBeenCalled();
  await expect(find("cancel", "guide", AbortSignal.abort(failed))).rejects.toBe(failed);
  current = false;
  await expect(find("stale", "guide")).rejects.toThrow("attempt ended");
});

it("resolves exact and ambiguous names across ready and starting skills", async () => {
  const reader = vi.fn(async () => "Ready");
  const pending = vi.fn(async () => "Qualified");
  const skills = [skill({ name: "Guide", reader })];
  const start = vi.fn(async () => {});
  bindDeferredSkillCatalog({
    skills,
    starting: ["guide", "report"],
    start,
    load: async () => [skill({ reader: pending }), skill({ name: "report", reader: pending })],
  });
  const { load } = skillTools(skills);
  expect((await load("ready", "Guide")).details).toMatchObject({ name: "Guide", content: "Ready" });
  expect(start).not.toHaveBeenCalled();
  await expect(load("ambiguous", "GUIDE")).rejects.toThrow("is not available to this agent");
  expect(reader).toHaveBeenCalledOnce();
  expect(pending).not.toHaveBeenCalled();
  expect((await load("exact", "guide")).details).toMatchObject({
    name: "guide",
    content: "Qualified",
  });
  expect((await load("folded", "REPORT")).details).toMatchObject({
    name: "report",
    content: "Qualified",
  });
});

it("reads a unique skill name case-insensitively and returns its canonical name", async () => {
  const { load } = skillTools([skill({ name: "ls", reader: async () => "List files" })]);
  expect((await load("upper", "LS")).details).toMatchObject({ name: "ls", content: "List files" });
});

it("prefers an exact skill name and rejects ambiguous case variants before reading", async () => {
  const reader = vi.fn(async () => "Other instructions");
  const exactReader = vi.fn(async () => "List files");
  const { load } = skillTools([
    skill({ name: "Ls", reader }),
    skill({ name: "ls", reader: exactReader }),
  ]);
  await expect(load("ambiguous", "LS")).rejects.toThrow("is not available to this agent");
  expect(reader).not.toHaveBeenCalled();
  expect(exactReader).not.toHaveBeenCalled();
  expect((await load("exact", "ls")).details).toMatchObject({ name: "ls", content: "List files" });
  expect(exactReader).toHaveBeenCalledOnce();
  expect(reader).not.toHaveBeenCalled();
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
