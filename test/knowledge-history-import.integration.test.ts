import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { memoryFixture, useTestTempDirs } from "../extensions/knowledge/test-api.js";
import { resolveSessionTranscriptsDirForAgent } from "../src/config/sessions/paths.js";
import { persistSessionTranscriptTurn } from "../src/config/sessions/session-accessor.js";
import { withMemoryOperatorRequest } from "../src/gateway/server-methods/memory-provider.test-support.js";
import { sessionPathForFile } from "../src/plugin-sdk/memory-core-host-engine-sessions.js";
import {
  openMemoryHistoryReader,
  type MemoryHistoryPage,
} from "../src/plugin-sdk/memory-host-search.js";
import { createPluginStateRuntimeStores } from "../src/plugin-state/plugin-state-store.js";
import {
  AUDIENCE_CHILD_KEY,
  childMemoryContext,
  withChildAudience,
  type ChildLineage,
} from "../src/plugins/memory-provider-runtime.audience.test-support.js";

const tempDirs = useTestTempDirs();
const cfg: import("../src/config/types.openclaw.js").OpenClawConfig = {
  memory: { search: { sources: ["sessions"], experimental: { sessionMemory: true } } },
  tools: { sessions: { visibility: "all" } },
};

type Fragment = {
  line: number;
  sourceLine: number;
  text: string;
};
type Prompt = { fragments: Fragment[] };

async function historyFixture({ audience, child }: Pick<ChildLineage, "audience" | "child">) {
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
    sessionId: child.sessionId,
    toolBindings: { knowledge_scribe: { kind: "memory", sources: ["sessions"] } },
  });
  return f;
}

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
      { role: "user", content: "ocean ".repeat(12_000), __openclaw: { senderIsOwner: true } },
    ];
    const serialize = (message: object) => JSON.stringify({ type: "message", message }) + "\n";
    await fs.writeFile(archive, statements.map(serialize).join(""));
    const firstObservedAt = 1_700_000_000_000;
    await fs.utimes(archive, firstObservedAt / 1000, firstObservedAt / 1000);
    const sourcePath = sessionPathForFile(archive);
    const reader = await withMemoryOperatorRequest(cfg, () =>
      openMemoryHistoryReader({
        agentId: "main",
        context: childMemoryContext(audience),
      }),
    );
    const source = (await reader.open(sourcePath))!;
    const rendered: string[] = [];
    const origins: MemoryHistoryPage["lineProvenance"] = [];
    expect(
      await source.read(async (page) => {
        rendered.push(...page.lines);
        origins.push(...page.lineProvenance);
        expect(page.messageTimestampsMs.every((stamp) => stamp === 0)).toBe(true);
      }),
    ).toEqual({ lineCount: 95 });
    expect(Math.max(...rendered.map((line) => line.length))).toBeLessThanOrEqual(811);
    expect(origins.slice(0, 4)).toEqual(
      ["owner", "agent", "untrusted", "system"].map((originClass) => ({
        originClass,
        sessionKind: "interactive",
        observedAt: firstObservedAt,
      })),
    );

    const f = await historyFixture({ audience, child });
    let calls = 0;
    const complete = vi.fn<typeof f.api.runtime.llm.complete>(async (input) => {
      if (++calls === 2) {
        throw new Error("interrupted extraction");
      }
      const { fragments }: Prompt = JSON.parse(input.messages[0]!.content);
      expect(fragments.length).toBeLessThanOrEqual(24);
      expect(
        fragments.reduce((size, fragment) => size + fragment.text.length, 0),
      ).toBeLessThanOrEqual(24 * 812);
      return {
        text: JSON.stringify({
          lessons: fragments.flatMap((fragment, index) => {
            if (fragment.sourceLine === 5 && fragment.line !== 4) {
              return [];
            }
            return [
              {
                fragment: index,
                kind: "fact",
                text:
                  fragment.sourceLine === 5
                    ? "The ocean log stays aboard."
                    : fragment.text.replace(/^(User|Assistant): /u, "").trim(),
                excerpt: fragment.sourceLine === 5 ? "ocean" : fragment.text.trim(),
              },
            ];
          }),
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
    const run = () =>
      withMemoryOperatorRequest(f.api.runtime.config.current({ clone: true }), async () => {
        await f.service.memory_import_progress({ operation: "check" }, f.tool);
        return f.service.memory_import_progress({ operation: "import_history" }, f.tool);
      });
    try {
      await expect(run()).resolves.toMatchObject({ nextAction: expect.any(String) });
      expect(complete).toHaveBeenCalledTimes(2);
      expect((await f.service.records_detail({ kind: "claim" }, f.tool)).total).toBe(5);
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
      await expect(run()).resolves.toMatchObject({ completed: [] });
      expect(complete).toHaveBeenCalledTimes(3);
      const resumed = complete.mock.calls.flatMap(([input]) =>
        (JSON.parse(input.messages[0]!.content) as Prompt).fragments.map(
          (fragment) => fragment.line,
        ),
      );
      expect(resumed).toEqual(Array.from({ length: 72 }, (_, index) => index + 24));
      await live.stop();
      await live.start();
      const claims = await f.service.records_detail({ kind: "claim" }, f.tool);
      expect(claims.total).toBe(6);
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
      await expect(run()).resolves.toMatchObject({ completed: [] });
      expect(complete).not.toHaveBeenCalled();
      expect((await f.service.records_detail({ kind: "claim" }, f.tool)).total).toBe(6);
    } finally {
      reader.close();
      await live.stop();
    }
  }));

it("imports unread retained windows without relearning the current window's covered messages", () =>
  withChildAudience(true, async ({ audience, root, child, write, storePath }) => {
    const sessionKey = "agent:main:direct:rolled-history";
    const through = Date.UTC(2026, 11, 20, 12, 0, 6);
    for (const messages of [
      [{ timestamp: through - 2000, content: "The retained supplier is Indigo Heron." }],
      [
        { timestamp: through, content: "The current studio is Ochre Harbor." },
        { timestamp: through + 1000, content: "The latest rehearsal uses Marigold Pier." },
      ],
    ]) {
      const sessionId = randomUUID();
      write(sessionKey, {
        ...root,
        sessionId,
        lifecycleRevision: randomUUID(),
        updatedAt: through + 1000,
      });
      await persistSessionTranscriptTurn(
        { agentId: "main", sessionId, sessionKey, storePath },
        {
          messages: messages.map((message) => ({ message: { role: "user", ...message } })),
          touchSessionEntry: true,
          updateMode: "none",
        },
      );
    }
    const f = await historyFixture({ audience, child });
    const complete = vi.fn<typeof f.api.runtime.llm.complete>(async () => ({
      text: JSON.stringify({ lessons: [] }),
      provider: "fixture",
      model: "fake-control-flow",
      agentId: "main",
      usage: {},
      execution: { mode: "isolated-agent-runtime", owner: { kind: "harness", id: "fixture" } },
      audit: { caller: { kind: "plugin", id: "knowledge" } },
      stopReason: "stop",
    }));
    f.api.runtime.llm = {
      complete,
      acquireLocalService: async () => {
        throw new Error("unused");
      },
    };
    try {
      await f.service.save_page(
        {
          requestId: randomUUID(),
          type: "note",
          title: "Knowledge scribe checkpoint · Learn from conversations",
          body: sessionKey + "\t" + new Date(through).toISOString() + "\n",
        },
        f.tool,
      );
      await withMemoryOperatorRequest(f.api.runtime.config.current({ clone: true }), async () => {
        await f.service.memory_import_progress({ operation: "check" }, f.tool);
        return f.service.memory_import_progress({ operation: "import_history" }, f.tool);
      });
      const learned = complete.mock.calls.flatMap(([input]) =>
        (JSON.parse(input.messages[0]!.content) as Prompt).fragments.map(({ text }) => text),
      );
      expect(learned.toSorted()).toEqual([
        "User: The latest rehearsal uses Marigold Pier.\n",
        "User: The retained supplier is Indigo Heron.\n",
      ]);
    } finally {
      for (const service of f.services) {
        await service.stop?.();
      }
    }
  }));
