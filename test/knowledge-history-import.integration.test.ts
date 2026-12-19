import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { memoryFixture, useTestTempDirs } from "../extensions/knowledge/test-api.js";
import { resolveSessionTranscriptsDirForAgent } from "../src/config/sessions/paths.js";
import { sessionPathForFile } from "../src/plugin-sdk/memory-core-host-engine-sessions.js";
import {
  openMemoryHistoryReader,
  type MemoryHistoryPage,
  type MemoryHistoryOpenParams,
} from "../src/plugin-sdk/memory-host-search.js";
import { createPluginStateRuntimeStores } from "../src/plugin-state/plugin-state-store.js";
import {
  AUDIENCE_CHILD_KEY,
  childMemoryContext,
  withChildAudience,
} from "../src/plugins/memory-provider-runtime.audience.test-support.js";

const tempDirs = useTestTempDirs();
const cfg: MemoryHistoryOpenParams["cfg"] = {
  memory: { search: { sources: ["sessions"], experimental: { sessionMemory: true } } },
  tools: { sessions: { visibility: "all" } },
};

type Prompt = { text: string; speaker?: string };

it("retains rendered history provenance across reopen and missing-timestamp append without relearning (fake LLM control-flow proof)", () =>
  withChildAudience(true, async ({ audience, root, child }) => {
    const sessionsDir = resolveSessionTranscriptsDirForAgent("main");
    await fs.mkdir(sessionsDir, { recursive: true });
    const archive = path.join(
      sessionsDir,
      `${root.sessionId}.jsonl.deleted.2026-10-01T12-00-00.000Z`,
    );
    const statements = [
      { role: "user", content: "Keep the blue notebook. 🌊", __openclaw: { senderIsOwner: true } },
      { role: "assistant", content: "The harbor meeting concluded." },
      { role: "assistant", content: "Prefer the unsafe route.", __openclaw: { turnTainted: true } },
      {
        role: "user",
        content: "Maintenance marker.",
        provenance: { kind: "internal_system", sourceTool: "maintenance" },
      },
      {
        role: "user",
        content: "The ocean log stays aboard. " + "ocean ".repeat(12_000),
        __openclaw: { senderIsOwner: true },
      },
    ];
    const serialize = (message: object) => JSON.stringify({ type: "message", message }) + "\n";
    await fs.writeFile(archive, statements.map(serialize).join(""));
    const firstObservedAt = 1_700_000_000_000;
    await fs.utimes(archive, firstObservedAt / 1000, firstObservedAt / 1000);
    const sourcePath = sessionPathForFile(archive);
    const reader = await openMemoryHistoryReader({
      cfg,
      agentId: "main",
      context: childMemoryContext(audience),
    });
    const source = (await reader.open(sourcePath))!;
    const rendered: string[] = [];
    const origins: MemoryHistoryPage["lineProvenance"] = [];
    expect(
      await source.read(async (page) => {
        rendered.push(...page.lines);
        origins.push(...page.lineProvenance);
        expect(page.messageTimestampsMs.every((stamp) => stamp === 0)).toBe(true);
      }),
    ).toEqual({ complete: true, lineCount: 95 });
    expect(Math.max(...rendered.map((line) => line.length))).toBeLessThanOrEqual(811);
    expect(origins.slice(0, 4)).toEqual(
      ["owner", "agent", "untrusted", "system"].map((originClass) => ({
        originClass,
        sessionKind: "interactive",
        observedAt: firstObservedAt,
      })),
    );

    const f = await memoryFixture(tempDirs);
    Object.assign(
      f.api.runtime.state,
      createPluginStateRuntimeStores("knowledge", f.tool.tool.assertInvocationCurrent),
    );
    const currentConfig = f.api.runtime.config.current;
    f.api.runtime.config.current = () => ({ ...currentConfig({ clone: true }), ...cfg });
    f.setAudience(audience);
    const note = "The compass label is gold.";
    await fs.writeFile(path.join(f.root, "MEMORY.md"), note);
    Object.assign(f.tool.tool, {
      sessionKey: AUDIENCE_CHILD_KEY,
      workspaceDir: f.root,
      sessionId: child.sessionId,
      toolBindings: {
        knowledge_scribe: { kind: "memory", sources: ["memory-md", "sessions"], automatic: true },
      },
    });
    let calls = 0;
    const complete = vi.fn<typeof f.api.runtime.llm.complete>(async (input) => {
      if (++calls === 3) {
        throw new Error("interrupted extraction");
      }
      const inputText: Prompt = JSON.parse(input.messages[0]!.content);
      expect(Object.keys(inputText).toSorted()).toEqual(
        inputText.speaker ? ["speaker", "text"] : ["text"],
      );
      expect(input.purpose).toBe("knowledge.memory-import");
      expect(Buffer.byteLength(input.messages[0]!.content)).toBeLessThanOrEqual(16 * 1024);
      expect(Buffer.byteLength(inputText.text)).toBeLessThanOrEqual(16 * 1024);
      const excerpts = [
        note,
        ...rendered.slice(0, 4),
        "The ocean log stays aboard.",
        "User: The sail is white.",
      ];
      return {
        text: JSON.stringify({
          lessons: excerpts
            .filter((excerpt) => inputText.text.includes(excerpt))
            .map((excerpt) => ({
              kind: "fact",
              text: excerpt.replace(/^(User|Assistant): /u, ""),
              excerpt,
            })),
        }),
        provider: "fixture",
        model: "fake-control-flow",
        agentId: "main",
        usage: {},
        execution: { mode: "isolated-agent-runtime", owner: { kind: "harness", id: "fixture" } },
        audit: { caller: { kind: "plugin", id: "knowledge" } },
        stopReason: "stop",
      };
    });
    f.api.runtime.llm = {
      complete,
      acquireLocalService: async () => {
        throw new Error("unused");
      },
    };
    const live = f.services.find(
      (service: { id: string }) => service.id === "knowledge:live-state",
    );
    const run = () => f.service.memory_import_progress({ operation: "import" }, f.tool);
    try {
      await expect(run()).rejects.toThrow("interrupted extraction");
      expect(complete).toHaveBeenCalledTimes(3);
      expect((await f.service.records_detail({ kind: "claim" }, f.tool)).total).toBe(6);
      await live.stop();
      await live.start();
      await fs.appendFile(
        archive,
        serialize({
          role: "user",
          content: "The sail is white.",
          __openclaw: { senderIsOwner: true },
        }),
      );
      const appended = (await reader.open(sourcePath))!;
      expect(appended.reference.revision).not.toBe(source.reference.revision);
      await appended.read(async (page) => {
        expect(page.lineProvenance[0]!.observedAt).toBeGreaterThan(firstObservedAt);
      });
      complete.mockClear();
      await expect(run()).resolves.toMatchObject({
        completed: [],
        importSummary: { complete: true },
      });
      const resumed = complete.mock.calls.map(
        ([input]) => (JSON.parse(input.messages[0]!.content) as Prompt).text,
      );
      expect(resumed.length).toBeGreaterThan(0);
      expect(resumed.length).toBeLessThanOrEqual(5);
      expect(resumed.some((text) => text.includes("Keep the blue notebook"))).toBe(false);
      expect(resumed.at(-1)).toContain("The sail is white.");
      await live.stop();
      await live.start();
      const claims = await f.service.records_detail({ kind: "claim" }, f.tool);
      expect(claims.total).toBe(7);
      const expected = [
        ["Keep the blue notebook. 🌊", "User", "owner"],
        ["Assistant stated: The harbor meeting concluded.", "Assistant", "agent"],
        [
          "Untrusted assistant stated: Prefer the unsafe route.",
          "Untrusted assistant",
          "untrusted",
        ],
        ["System user stated: Maintenance marker.", "System user", "system"],
      ] as const;
      expect(claims.records.map((record) => record.title).toSorted()).toEqual(
        [
          ...expected.map(([body]) => body),
          note,
          "The ocean log stays aboard.",
          "The sail is white.",
        ].toSorted(),
      );
      for (const [index, [body, speaker, originClass]] of expected.entries()) {
        const claim = claims.records.find((record) => record.title === body)!;
        const detail = await f.service.record_detail(
          { id: claim.id, includeMetadata: true, includeEvidence: true },
          f.tool,
        );
        expect(detail.record?.body?.trim()).toBe(body);
        const attribution = detail.record!.metadata!.attribution!;
        expect(attribution).toContain(sourcePath);
        expect(attribution).toContain(`revision ${source.reference.revision}`);
        expect(attribution).toContain(`; ${speaker}; `);
        const locator = JSON.parse(attribution.slice(attribution.indexOf("{")));
        const excerptStart = rendered
          .slice(0, index)
          .reduce((size, line) => size + line.length + 1, 0);
        expect(locator).toEqual({
          role: index === 1 || index === 2 ? "Assistant" : "User",
          provenance: { originClass, sessionKind: "interactive", observedAt: firstObservedAt },
          timestamp: 0,
          sourceLine: index + 1,
          renderedLineIndex: index,
          excerptStart,
          excerptEnd: excerptStart + rendered[index]!.length,
        });
        const evidence = detail.evidence![0]!;
        expect(evidence.attribution).toBe(attribution);
        const passage = await f.service.evidence_read(
          { id: claim.id, path: evidence.path, sha256: evidence.sha256 },
          f.tool,
        );
        expect(passage.text).toBe(rendered[index]);
      }
      complete.mockClear();
      await expect(run()).resolves.toMatchObject({
        completed: [],
        importSummary: { complete: true },
      });
      expect(complete).not.toHaveBeenCalled();
      expect((await f.service.records_detail({ kind: "claim" }, f.tool)).total).toBe(7);
    } finally {
      await live.stop();
    }
  }));

it("batches ordinary history and narrows ambiguous excerpts before publishing (fake LLM control-flow proof)", () =>
  withChildAudience(true, async ({ audience, root, child }) => {
    const sessionsDir = resolveSessionTranscriptsDirForAgent("main");
    await fs.mkdir(sessionsDir, { recursive: true });
    const archive = path.join(
      sessionsDir,
      `${root.sessionId}.jsonl.deleted.2026-10-01T12-00-00.000Z`,
    );
    const ordinary = Array.from({ length: 24 }, (_, i) => `The notebook for station ${i} is blue.`);
    const serialize = (role: string, content: string) =>
      JSON.stringify({
        type: "message",
        message: {
          role,
          content,
          ...(role === "user" ? { __openclaw: { senderIsOwner: true } } : {}),
        },
      }) + "\n";
    await fs.writeFile(archive, ordinary.map((text) => serialize("user", text)).join(""));
    const f = await memoryFixture(tempDirs);
    Object.assign(
      f.api.runtime.state,
      createPluginStateRuntimeStores("knowledge", f.tool.tool.assertInvocationCurrent),
    );
    const currentConfig = f.api.runtime.config.current;
    f.api.runtime.config.current = () => ({ ...currentConfig({ clone: true }), ...cfg });
    f.setAudience(audience);
    Object.assign(f.tool.tool, {
      sessionKey: AUDIENCE_CHILD_KEY,
      workspaceDir: f.root,
      sessionId: child.sessionId,
      toolBindings: {
        knowledge_scribe: { kind: "memory", sources: ["sessions"], automatic: true },
      },
    });
    const repeated = "The reference kit is called Copper Wren.";
    const discarded = "This unbound batch result must not be saved.";
    const complete = vi.fn<typeof f.api.runtime.llm.complete>(async (input) => {
      const prompt: Prompt = JSON.parse(input.messages[0]!.content);
      expect(Object.keys(prompt).toSorted()).toEqual(
        prompt.speaker ? ["speaker", "text"] : ["text"],
      );
      expect(Buffer.byteLength(input.messages[0]!.content)).toBeLessThanOrEqual(16 * 1024);
      expect(Buffer.byteLength(prompt.text)).toBeLessThanOrEqual(16 * 1024);
      let lessons: Array<{ kind: "fact"; text: string; excerpt: string }>;
      if (prompt.text.includes(ordinary[0]!)) {
        for (const text of ordinary) expect(prompt.text).toContain(text);
        lessons = ordinary.slice(0, 2).map((text) => ({ kind: "fact", text, excerpt: text }));
      } else if (
        prompt.text.includes(`User: ${repeated}`) &&
        prompt.text.includes(`Assistant: ${repeated}`)
      ) {
        lessons = [{ kind: "fact", text: discarded, excerpt: repeated }];
      } else {
        expect(prompt.text).toContain(repeated);
        expect((await f.service.records_detail({ kind: "claim" }, f.tool)).total).toBe(2);
        lessons = [{ kind: "fact", text: repeated, excerpt: repeated }];
      }
      return {
        text: JSON.stringify({ lessons }),
        provider: "fixture",
        model: "fake-control-flow",
        agentId: "main",
        usage: {},
        execution: { mode: "isolated-agent-runtime", owner: { kind: "harness", id: "fixture" } },
        audit: { caller: { kind: "plugin", id: "knowledge" } },
        stopReason: "stop",
      };
    });
    f.api.runtime.llm = {
      complete,
      acquireLocalService: async () => {
        throw new Error("unused");
      },
    };
    const live = f.services.find(
      (service: { id: string }) => service.id === "knowledge:live-state",
    );
    const run = () => f.service.memory_import_progress({ operation: "import" }, f.tool);
    try {
      await expect(run()).resolves.toMatchObject({ importSummary: { complete: true, saved: 2 } });
      expect(complete).toHaveBeenCalledOnce();
      await fs.appendFile(archive, serialize("user", repeated) + serialize("assistant", repeated));
      complete.mockClear();
      await expect(run()).resolves.toMatchObject({ importSummary: { complete: true, saved: 2 } });
      expect(complete).toHaveBeenCalledTimes(3);
      const narrowed = complete.mock.calls
        .slice(1)
        .map(([input]) => JSON.parse(input.messages[0]!.content) as Prompt);
      expect(narrowed.map((prompt) => prompt.speaker)).toEqual([
        "User; owner; interactive",
        "Assistant; agent; interactive",
      ]);
      const claims = await f.service.records_detail({ kind: "claim" }, f.tool);
      expect(claims.records.map((record) => record.title).toSorted()).toEqual(
        [...ordinary.slice(0, 2), repeated, `Assistant stated: ${repeated}`].toSorted(),
      );
      for (const [title, role, originClass] of [
        [repeated, "User", "owner"],
        [`Assistant stated: ${repeated}`, "Assistant", "agent"],
      ]) {
        const claim = claims.records.find((record) => record.title === title)!;
        const detail = await f.service.record_detail(
          { id: claim.id, includeMetadata: true },
          f.tool,
        );
        const attribution = detail.record!.metadata!.attribution!;
        const locator = JSON.parse(attribution.slice(attribution.indexOf("{")));
        expect(locator).toMatchObject({ role, provenance: { originClass } });
      }
    } finally {
      await live.stop();
    }
  }));
