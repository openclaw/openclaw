import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { memoryFixture, useTestTempDirs } from "../extensions/knowledge/test-api.js";
import { resolveSessionTranscriptsDirForAgent } from "../src/config/sessions/paths.js";
import {
  appendTranscriptEvent,
  persistSessionTranscriptTurn,
  upsertSessionEntryCore,
} from "../src/config/sessions/session-accessor.js";
import * as memoryCore from "../src/plugin-sdk/memory-core-bundled-runtime.js";
import {
  sessionPathForFile,
  sessionPathForSessionIdentity,
} from "../src/plugin-sdk/memory-core-host-engine-sessions.js";
import {
  openMemoryHistoryReader,
  type MemoryHistoryPage,
  type MemoryHistoryOpenParams,
} from "../src/plugin-sdk/memory-host-search.js";
import type {
  OpenClawPluginApi,
  OpenClawPluginToolContext,
} from "../src/plugin-sdk/plugin-entry.js";
import { createPluginStateRuntimeStores } from "../src/plugin-state/plugin-state-store.js";
import {
  AUDIENCE_ROOT_KEY,
  AUDIENCE_CHILD_KEY,
  childMemoryContext,
  withChildAudience,
} from "../src/plugins/memory-provider-runtime.audience.test-support.js";
import { setActiveDegradedSecretOwners } from "../src/secrets/runtime-degraded-state.js";
import { runtimeMemorySecretOwnerId } from "../src/secrets/runtime-memory-secret-owner.js";

const tempDirs = useTestTempDirs();
const cfg: MemoryHistoryOpenParams["cfg"] = {
  memory: { search: { sources: ["sessions"], experimental: { sessionMemory: true } } },
  tools: { sessions: { visibility: "all" } },
};

type Prompt = { text: string; speaker?: string; referenceDate?: string };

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
        content: "The ocean log stays aboard. " + "Wave. ".repeat(12_000),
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

    const f = await historyImport(audience);
    const note = "The compass label is gold.";
    await fs.writeFile(path.join(f.root, "MEMORY.md"), note);
    Object.assign(f.tool.tool, {
      sessionId: child.sessionId,
      toolBindings: {
        knowledge_scribe: { kind: "memory", sources: ["memory-md", "sessions"], automatic: true },
      },
    });
    let calls = 0;
    const interrupted = new Error("interrupted extraction");
    const complete = f.complete.mockImplementation(async (input) => {
      if (++calls === 4) {
        throw interrupted;
      }
      const inputText: Prompt = JSON.parse(input.messages[0]!.content);
      expect(Object.keys(inputText).toSorted()).toEqual(
        inputText.speaker ? ["speaker", "text"] : ["text"],
      );
      expect(input.purpose).toBe("knowledge.memory-import");
      expect(input.model).toBeUndefined();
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
    const live = f.services.find(
      (service: { id: string }) => service.id === "knowledge:live-state",
    );
    const run = () => f.service.memory_import_progress({ operation: "import" }, f.tool);
    try {
      try {
        await run();
        expect.unreachable("Expected extraction interruption.");
      } catch (error) {
        if (error !== interrupted) {
          throw error;
        }
      }
      expect(complete).toHaveBeenCalledTimes(4);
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
      const publications = (await f.service.history({}, f.tool)).mutations;
      const completeWindows = publishedHistoryWindows(f.root);
      const partialWindows = publishedHistoryWindows(f.root, false);
      await fs.appendFile(
        archive,
        serialize({
          role: "user",
          content: "ocean ".repeat(12_000) + "ends here.",
          __openclaw: { senderIsOwner: true },
        }),
      );
      complete.mockClear();
      await expect(run()).rejects.toThrow("too long to import without splitting a sentence");
      expect(complete).not.toHaveBeenCalled();
      expect((await f.service.records_detail({ kind: "claim" }, f.tool)).total).toBe(7);
      expect((await f.service.history({}, f.tool)).mutations).toEqual(publications);
      expect(publishedHistoryWindows(f.root)).toEqual(completeWindows);
      expect(publishedHistoryWindows(f.root, false)).toEqual(partialWindows);
    } finally {
      await live.stop();
    }
  }));

it("subdivides saturated history before provenance narrowing (fake LLM control-flow proof)", () =>
  withChildAudience(true, async ({ audience, root, child }) => {
    const sessionsDir = resolveSessionTranscriptsDirForAgent("main");
    await fs.mkdir(sessionsDir, { recursive: true });
    const archive = path.join(
      sessionsDir,
      `${root.sessionId}.jsonl.deleted.2026-10-01T12-00-00.000Z`,
    );
    const ordinary = Array.from({ length: 24 }, (_, i) => `The notebook for station ${i} is blue.`);
    await fs.writeFile(archive, ordinary.map((text) => historyMessage("user", text)).join(""));
    const f = await historyImport(audience);
    f.tool.tool.sessionId = child.sessionId;
    const repeated = "The reference kit is called Copper Wren.";
    const discarded = "This unbound batch result must not be saved.";
    const complete = f.complete.mockImplementation(async (input) => {
      const prompt: Prompt = JSON.parse(input.messages[0]!.content);
      expect(Object.keys(prompt).toSorted()).toEqual(
        prompt.speaker ? ["referenceDate", "speaker", "text"] : ["referenceDate", "text"],
      );
      expect(Buffer.byteLength(input.messages[0]!.content)).toBeLessThanOrEqual(16 * 1024);
      expect(Buffer.byteLength(prompt.text)).toBeLessThanOrEqual(16 * 1024);
      let lessons: Array<{ kind: "fact"; text: string; excerpt: string }>;
      const selected = ordinary.filter((text) => prompt.text.includes(text));
      expect(prompt.referenceDate).toBe("2026-10-01");
      if (selected.length) {
        expect((await f.service.records_detail({ kind: "claim" }, f.tool)).total).toBe(0);
        lessons = selected.slice(0, 20).map((text) => ({ kind: "fact", text, excerpt: text }));
      } else if (
        prompt.text.includes(`User: ${repeated}`) &&
        prompt.text.includes(`Assistant: ${repeated}`)
      ) {
        lessons = [{ kind: "fact", text: discarded, excerpt: repeated }];
      } else {
        expect(prompt.text).toContain(repeated);
        expect((await f.service.records_detail({ kind: "claim" }, f.tool)).total).toBe(24);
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
    const live = f.services.find(
      (service: { id: string }) => service.id === "knowledge:live-state",
    );
    const run = () => f.service.memory_import_progress({ operation: "import" }, f.tool);
    try {
      await expect(run()).resolves.toMatchObject({ importSummary: { complete: true, saved: 24 } });
      expect(complete).toHaveBeenCalledTimes(3);
      const prompts = complete.mock.calls.map(
        ([input]) => JSON.parse(input.messages[0]!.content) as Prompt,
      );
      expect(ordinary.every((text) => prompts[0]!.text.includes(text))).toBe(true);
      expect(
        prompts
          .slice(1)
          .map((prompt) => ordinary.filter((text) => prompt.text.includes(text)).length),
      ).toEqual([12, 12]);
      expect(
        prompts.slice(1).flatMap((prompt) => ordinary.filter((text) => prompt.text.includes(text))),
      ).toEqual(ordinary);
      expect((await f.claims()).records.map((record) => record.title).toSorted()).toEqual(
        ordinary.toSorted(),
      );
      const completed = publishedHistoryWindows(f.root);
      await expect(run()).resolves.toMatchObject({ importSummary: { complete: true, saved: 0 } });
      expect(complete).toHaveBeenCalledTimes(3);
      expect(publishedHistoryWindows(f.root)).toEqual(completed);

      await fs.appendFile(
        archive,
        historyMessage("user", repeated) + historyMessage("assistant", repeated),
      );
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
        [...ordinary, repeated, `Assistant stated: ${repeated}`].toSorted(),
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

it("binds a fact spanning soft-wrapped fragments without a saturation precondition (paired regression)", () =>
  withChildAudience(true, async ({ audience, root, child }) => {
    const sessionsDir = resolveSessionTranscriptsDirForAgent("main");
    await fs.mkdir(sessionsDir, { recursive: true });
    const archive = path.join(
      sessionsDir,
      `${root.sessionId}.jsonl.deleted.2026-10-01T12-00-00.000Z`,
    );
    const deployment = "The preferred deployment region is eu-west-1.";
    const wrappedText = "Context. ".repeat(86) + deployment;
    await fs.writeFile(archive, historyMessage("user", wrappedText));
    const f = await historyImport(audience);
    f.tool.tool.sessionId = child.sessionId;
    try {
      const reader = await openMemoryHistoryReader({
        cfg,
        agentId: "main",
        context: childMemoryContext(audience),
      });
      const sourcePath = sessionPathForFile(archive);
      const source = expectDefined(await reader.open(sourcePath), "wrapped source");
      const rendered: string[] = [];
      const read = await source.read(async (page) => {
        rendered.push(...page.lines);
        expect(page.lineMap.every((line) => line === 1)).toBe(true);
        expect(page.messageTimestampsMs.every((stamp) => stamp === 1790852400000)).toBe(true);
        expect(page.lineProvenance.every((origin) => origin?.originClass === "owner")).toBe(true);
      });
      expect(read?.complete).toBe(true);
      expect(rendered).toHaveLength(2);
      expect(rendered.every((line) => !line.includes(deployment))).toBe(true);
      const quote = rendered.join("\n");
      f.complete.mockImplementation(async (input) => {
        const prompt: Prompt = JSON.parse(input.messages[0]!.content);
        expect(Buffer.byteLength(input.messages[0]!.content)).toBeLessThanOrEqual(16 * 1024);
        const whole =
          prompt.text.includes("preferred deployment") &&
          prompt.text.includes("region is eu-west-1.");
        return {
          text: JSON.stringify({
            lessons: whole ? [{ kind: "fact", text: deployment, excerpt: prompt.text.trim() }] : [],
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
      await expect(f.run()).resolves.toMatchObject({
        importSummary: { complete: true, saved: 1 },
      });
      const claims = await f.claims();
      expect(claims.records.map((record) => record.title)).toEqual([deployment]);
      const claim = expectDefined(claims.records[0], "wrapped fact");
      const detail = await f.service.record_detail(
        { id: claim.id, includeMetadata: true, includeEvidence: true },
        f.tool,
      );
      const attribution = expectDefined(detail.record?.metadata?.attribution, "source locator");
      expect(JSON.parse(attribution.slice(attribution.indexOf("{")))).toMatchObject({
        role: "User",
        sourceLine: 1,
        renderedLineIndex: 0,
        timestamp: 1790852400000,
        provenance: { originClass: "owner", sessionKind: "interactive" },
        excerptStart: 0,
        excerptEnd: quote.length,
      });
      const evidence = expectDefined(detail.evidence?.[0], "source evidence");
      expect(
        (
          await f.service.evidence_read(
            { id: claim.id, path: evidence.path, sha256: evidence.sha256 },
            f.tool,
          )
        ).text,
      ).toBe(quote);
      expect(quote.replace(/(^|\n)User: /gu, "$1").replace(/\n/gu, " ")).toBe(wrappedText);
      const windows = publishedHistoryWindows(f.root);
      expect(windows).toHaveLength(1);
      expect(windows[0]!.end).toBe(quote.length + 1);
      f.complete.mockClear();
      await expect(f.run()).resolves.toMatchObject({
        importSummary: { complete: true, saved: 0 },
      });
      expect(f.complete).not.toHaveBeenCalled();
      expect(publishedHistoryWindows(f.root)).toEqual(windows);
    } finally {
      await f.stop();
    }
  }));

it("preserves a supporting sentence across bounded history pages and resumed windows (fake LLM control-flow proof)", () =>
  withChildAudience(true, async ({ audience, root, child }) => {
    const sessionsDir = resolveSessionTranscriptsDirForAgent("main");
    await fs.mkdir(sessionsDir, { recursive: true });
    const archive = path.join(
      sessionsDir,
      `${root.sessionId}.jsonl.deleted.2026-10-01T12-00-00.000Z`,
    );
    const f = await historyImport(audience);
    f.tool.tool.sessionId = child.sessionId;
    const sourcePath = sessionPathForFile(archive);
    const complete = f.complete;
    const live = expectDefined(
      f.services.find((service: { id: string }) => service.id === "knowledge:live-state"),
      "live store",
    );
    const run = () => f.run();
    try {
      const predicate = "For Nightjar, the preferred deployment region is";
      const value = "eu-west-1.";
      const longClaim = predicate + " " + value;
      const supporting =
        "Note: " +
        predicate +
        ", after " +
        "reviewing the audit trail and validating the network boundary, ".repeat(12) +
        value;
      const longMessage =
        "Context. ".repeat(19 * 88 + 82) + supporting + " " + "Context. ".repeat(400);
      await fs.writeFile(archive, historyMessage("user", longMessage));
      const readSource = memoryCore.readMemorySessionSource;
      let longPages = 0;
      using fragmentPages = vi
        .spyOn(memoryCore, "readMemorySessionSource")
        .mockImplementation((params, onPage) =>
          readSource(params, async (page) => {
            if (params.entry.sessionFile !== archive) {
              await onPage(page);
              return;
            }
            expect(page.corpusLines).toBeUndefined();
            for (const [index, line] of page.lines.entries()) {
              params.signal?.throwIfAborted();
              if (page.lineMap[index] === 1) {
                longPages++;
              }
              await onPage({
                ...page,
                startLine: page.startLine + index,
                lines: [line],
                lineMap: [page.lineMap[index]!],
                messageTimestampsMs: [page.messageTimestampsMs[index]!],
                lineProvenance: [page.lineProvenance[index]!],
                ...(page.entryIds && { entryIds: [page.entryIds[index]!] }),
              });
            }
          }),
        );
      const longReader = await openMemoryHistoryReader({
        cfg,
        agentId: "main",
        context: childMemoryContext(audience),
      });
      const longSource = expectDefined(await longReader.open(sourcePath), "long source");
      const allRows: string[] = [];
      const longRows: string[] = [];
      await longSource.read(async (page) => {
        allRows.push(...page.lines);
        for (const [index, line] of page.lines.entries()) {
          if (page.lineMap[index] === 1) {
            longRows.push(line);
            expect(page.lineProvenance[index]?.originClass).toBe("owner");
            expect(page.messageTimestampsMs[index]).toBe(1790852400000);
          }
        }
      });
      expect(fragmentPages).toHaveBeenCalled();
      expect(longPages).toBeGreaterThan(1);
      const rawLong = longRows.join("\n") + "\n";
      const frame = (text: string) => ({
        text,
        speaker: "User; owner; interactive",
        referenceDate: "2026-10-01",
      });
      let oldFlush = "";
      for (const line of longRows) {
        const next = oldFlush + line + "\n";
        if (
          next.length > 16 * 1024 ||
          Buffer.byteLength(next) > 16 * 1024 ||
          Buffer.byteLength(JSON.stringify(frame(next))) > 16 * 1024
        ) {
          break;
        }
        oldFlush = next;
      }
      const quoteStart = rawLong.indexOf("Note: " + predicate);
      const quoteEnd = rawLong.indexOf(value, quoteStart) + value.length;
      expect(quoteStart).toBeGreaterThanOrEqual(0);
      expect(quoteStart).toBeLessThan(oldFlush.length);
      expect(quoteEnd).toBeGreaterThan(oldFlush.length);
      expect(Buffer.byteLength(JSON.stringify(frame(rawLong.slice(0, quoteEnd))))).toBeGreaterThan(
        16 * 1024,
      );
      const longQuote = rawLong.slice(quoteStart, quoteEnd);
      expect(Buffer.byteLength(longQuote)).toBeLessThan(16 * 1024);
      const longIndex = allRows.length - longRows.length;
      const longStart = allRows
        .slice(0, longIndex)
        .reduce((total, line) => total + line.length + 1, 0);
      const absoluteStart = longStart + quoteStart;
      const absoluteEnd = longStart + quoteEnd;
      const stopped = new Error("stop after the safe history prefix");
      let interrupt = true;
      complete.mockClear();
      complete.mockImplementation(async (input) => {
        const prompt: Prompt = JSON.parse(input.messages[0]!.content);
        expect(Buffer.byteLength(input.messages[0]!.content)).toBeLessThanOrEqual(16 * 1024);
        expect(Buffer.byteLength(prompt.text)).toBeLessThanOrEqual(16 * 1024);
        const supported = prompt.text.includes(longQuote);
        if (supported && interrupt) {
          interrupt = false;
          throw stopped;
        }
        return {
          text: JSON.stringify({
            lessons: supported ? [{ kind: "fact", text: longClaim, excerpt: longQuote }] : [],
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
      await expect(run()).rejects.toBe(stopped);
      expect(complete).toHaveBeenCalledTimes(2);
      const safeText = (JSON.parse(complete.mock.calls[0]![0].messages[0]!.content) as Prompt).text;
      const interruptedText = (
        JSON.parse(complete.mock.calls[1]![0].messages[0]!.content) as Prompt
      ).text;
      const newPartialWindows = () =>
        publishedHistoryWindows(f.root, false)
          .filter((window) => window.sourcePath === sourcePath && Number(window.start) >= longStart)
          .toSorted((left, right) => Number(left.start) - Number(right.start));
      expect(newPartialWindows()).toMatchObject([
        { start: longStart, end: longStart + safeText.length },
      ]);
      expect(longStart + safeText.length).toBeLessThanOrEqual(absoluteStart);
      expect((await f.claims()).total).toBe(0);
      await live.stop();
      await live.start();
      complete.mockClear();
      await expect(run()).resolves.toMatchObject({ importSummary: { complete: true, saved: 1 } });
      expect(complete).toHaveBeenCalledOnce();
      const resumedText = (JSON.parse(complete.mock.calls[0]![0].messages[0]!.content) as Prompt)
        .text;
      expect(resumedText).toBe(interruptedText);
      expect(safeText + resumedText).toBe(rawLong);
      const intervals = newPartialWindows();
      expect(intervals).toHaveLength(2);
      expect(intervals.map((window) => window.end)).toEqual([
        longStart + safeText.length,
        longStart + rawLong.length,
      ]);
      expect(
        intervals.every(
          (window) => Number(window.end) <= absoluteStart || Number(window.end) >= absoluteEnd,
        ),
      ).toBe(true);
      const longRecord = (await f.claims()).records.find((record) => record.title === longClaim)!;
      const longDetail = await f.service.record_detail(
        { id: longRecord.id, includeMetadata: true, includeEvidence: true },
        f.tool,
      );
      const longAttribution = longDetail.record!.metadata!.attribution!;
      const longLocator = JSON.parse(longAttribution.slice(longAttribution.indexOf("{")));
      expect(longLocator).toMatchObject({
        role: "User",
        sourceLine: 1,
        timestamp: 1790852400000,
        provenance: { originClass: "owner", sessionKind: "interactive" },
        renderedLineIndex: longIndex + rawLong.slice(0, quoteStart).split("\n").length - 1,
        excerptStart: absoluteStart,
        excerptEnd: absoluteEnd,
      });
      const longEvidence = longDetail.evidence![0]!;
      expect(
        (
          await f.service.evidence_read(
            { id: longRecord.id, path: longEvidence.path, sha256: longEvidence.sha256 },
            f.tool,
          )
        ).text,
      ).toBe(longQuote);
      expect((await f.claims()).total).toBe(1);
      const completeAfter = publishedHistoryWindows(f.root);
      await expect(run()).resolves.toMatchObject({ importSummary: { complete: true, saved: 0 } });
      expect(complete).toHaveBeenCalledOnce();
      expect(publishedHistoryWindows(f.root)).toEqual(completeAfter);
    } finally {
      await f.stop();
    }
  }));

function historyMessage(role: "user" | "assistant", content: string) {
  return (
    JSON.stringify({
      type: "message",
      timestamp: "2026-10-01T11:00:00.000Z",
      message: {
        role,
        content,
        ...(role === "user" ? { __openclaw: { senderIsOwner: true } } : {}),
      },
    }) + "\n"
  );
}

async function historyImport(audience: Parameters<typeof childMemoryContext>[0]) {
  const f = await memoryFixture(tempDirs);
  const api: OpenClawPluginApi = f.api;
  const tool: OpenClawPluginToolContext = f.tool.tool;
  Object.assign(
    api.runtime.state,
    createPluginStateRuntimeStores("knowledge", () => tool.assertInvocationCurrent?.()),
  );
  const current = api.runtime.config.current({ clone: true });
  api.runtime.config.current = () => ({ ...current, ...cfg });
  tool.sessionKey = AUDIENCE_CHILD_KEY;
  f.setAudience(audience);
  tool.workspaceDir = f.root;
  tool.toolBindings = {
    knowledge_scribe: { kind: "memory", sources: ["sessions"], automatic: true },
  };
  const complete = vi.fn<OpenClawPluginApi["runtime"]["llm"]["complete"]>(async (input) => {
    const prompt: Prompt = JSON.parse(input.messages[0]!.content);
    const excerpt = prompt.text.trim();
    return {
      text: JSON.stringify({
        lessons: [{ kind: "fact", text: excerpt.replace(/^(User|Assistant): /u, ""), excerpt }],
      }),
      provider: "fixture",
      model: "fake-metadata-cost",
      agentId: "main",
      usage: {},
      execution: { mode: "isolated-agent-runtime", owner: { kind: "harness", id: "fixture" } },
      audit: { caller: { kind: "plugin", id: "knowledge" } },
      stopReason: "stop",
    };
  });
  api.runtime.llm = {
    complete,
    acquireLocalService: async () => {
      throw new Error("unused");
    },
  };
  return {
    ...f,
    complete,
    run: () => f.service.memory_import_progress({ operation: "import" }, f.tool),
    claims: () => f.service.records_detail({ kind: "claim" }, f.tool),
    checkpoint: async () => {
      const found = await f.service.lookup(
        { query: "Knowledge scribe checkpoint · Learn from conversations" },
        f.tool,
      );
      return found.outcome === "found"
        ? f.current(expectDefined(found.hits[0], "conversation checkpoint").record.id)
        : undefined;
    },
    async stop() {
      for (const service of f.services) {
        await service.stop?.();
      }
    },
  };
}

function publishedHistoryWindows(root: string, complete = true) {
  const db = new DatabaseSync(path.join(path.dirname(root), "state.sqlite"), { readOnly: true });
  try {
    return db
      .prepare(
        `SELECT json_extract(plan, '$.conversationWindow.sessionKey') AS sourcePath,
          json_extract(plan, '$.conversationWindow.sourceWindow.start') AS start,
          json_extract(plan, '$.conversationWindow.sourceWindow.end') AS end,
          json_extract(plan, '$.conversationWindow.sourceWindow.prefixHash') AS prefixHash
        FROM mutations WHERE state='published'
          AND json_extract(plan, '$.conversationWindow.sourceWindow.complete')=?`,
      )
      .all(complete ? 1 : 0);
  } finally {
    db.close();
  }
}

it("imports a canonical multi-source corpus from one inventory without growing a near-full ordinary checkpoint (fake model metadata cost)", async () => {
  await withChildAudience(true, async ({ audience, root, storePath }) => {
    const sourceCount = 4;
    const sourcePaths: string[] = [];
    for (let index = 0; index < sourceCount - 1; index++) {
      const sessionId = index === 0 ? root.sessionId : randomUUID();
      sourcePaths.push(sessionPathForSessionIdentity("main", sessionId));
      const sessionKey = index === 0 ? AUDIENCE_ROOT_KEY : `agent:main:synthetic-history-${index}`;
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey, storePath },
        { sessionId, updatedAt: 1 },
      );
      await persistSessionTranscriptTurn(
        { agentId: "main", sessionId, sessionKey, storePath },
        {
          messages: [
            {
              message: {
                role: "user",
                content: `Synthetic harbor fact ${index}.`,
                __openclaw: { senderIsOwner: true },
              },
            },
          ],
          touchSessionEntry: true,
          updateMode: "none",
        },
      );
    }
    const archive = path.join(
      resolveSessionTranscriptsDirForAgent("main"),
      "synthetic-history.jsonl.deleted.2026-10-01T12-00-00.000Z",
    );
    await fs.mkdir(path.dirname(archive), { recursive: true });
    await fs.writeFile(
      archive,
      JSON.stringify({
        type: "message",
        timestamp: "2026-10-01T11:00:00.000Z",
        message: {
          role: "user",
          content: "Synthetic archived harbor fact.",
          __openclaw: { senderIsOwner: true },
        },
      }),
    );
    sourcePaths.push(sessionPathForFile(archive));
    const f = await historyImport(audience);
    const row = () =>
      [
        `agent:main:${randomUUID()}`,
        "2026-10-01T11:00:00.000Z",
        "1790852400000",
        randomUUID(),
      ].join("\t") + "\n";
    const body = Array.from({ length: Math.floor(24_000 / row().length) }, row).join("");
    using inventory = vi.spyOn(memoryCore, "listMemorySessionCorpusEntries");
    using readSource = vi.spyOn(memoryCore, "readMemorySessionSource");
    using stats = vi.spyOn(fs, "stat");
    try {
      const checkpoint = await f.save(
        "Knowledge scribe checkpoint · Learn from conversations",
        body,
      );
      await expect(f.run()).resolves.toMatchObject({
        completed: [],
        importSummary: { complete: true, saved: sourceCount },
      });
      expect(inventory.mock.calls.filter(([options]) => !options.target)).toHaveLength(1);
      const targets = inventory.mock.calls.flatMap(([options]) =>
        options.target ? [options.target] : [],
      );
      const targetIds = [
        ...new Set(targets.map((target) => target.artifactPath ?? target.sessionId)),
      ];
      expect(targetIds).toHaveLength(sourceCount);
      expect(
        stats.mock.calls.filter(
          ([file, options]) =>
            file === archive && typeof options === "object" && options?.bigint === true,
        ).length,
      ).toBe(1 + targets.filter((target) => target.artifactPath === archive).length);
      expect((await f.claims()).total).toBe(sourceCount);
      expect(f.complete).toHaveBeenCalledTimes(sourceCount);
      inventory.mockClear();
      readSource.mockClear();
      await expect(f.run()).resolves.toMatchObject({
        completed: [],
        importSummary: { complete: true, saved: 0 },
      });
      expect(inventory.mock.calls.filter(([options]) => !options.target)).toHaveLength(1);
      const revalidatedTargetIds = inventory.mock.calls.flatMap(([options]) =>
        options.target ? [options.target.artifactPath ?? options.target.sessionId] : [],
      );
      expect([...new Set(revalidatedTargetIds)].toSorted()).toEqual(targetIds.toSorted());
      for (const id of targetIds) {
        expect(
          revalidatedTargetIds.filter((targetId) => targetId === id).length,
        ).toBeLessThanOrEqual(2);
      }
      expect(readSource).not.toHaveBeenCalled();
      expect(f.complete).toHaveBeenCalledTimes(sourceCount);
      await persistSessionTranscriptTurn(
        { agentId: "main", sessionId: root.sessionId, sessionKey: AUDIENCE_ROOT_KEY, storePath },
        {
          messages: [
            {
              message: {
                role: "user",
                content: "Synthetic appended harbor fact.",
                __openclaw: { senderIsOwner: true },
              },
            },
          ],
          touchSessionEntry: true,
          updateMode: "none",
        },
      );
      f.complete.mockClear();
      await f.run();
      expect(f.complete).toHaveBeenCalledTimes(1);
      expect(f.complete.mock.calls[0]![0].messages[0]!.content).not.toContain(
        "Synthetic harbor fact 0.",
      );
      expect((await f.claims()).total).toBe(sourceCount + 1);
      expect(
        (await fs.readFile(path.join(f.root, "private", checkpoint.path), "utf8")).replace(
          /^---\n[\s\S]*?\n---\n/u,
          "",
        ),
      ).toBe(body);
      setActiveDegradedSecretOwners([
        {
          ownerKind: "capability",
          ownerId: runtimeMemorySecretOwnerId("main"),
          state: "unavailable",
          paths: ["memory.search.remote.apiKey"],
          refKeys: ["env:default:MISSING_MEMORY_KEY"],
          reason: "secret reference was not found",
        },
      ]);
      const config: MemoryHistoryOpenParams["cfg"] = {
        ...f.api.runtime.config.current({ clone: true }),
        memory: { search: { sources: ["memory"] } },
      };
      f.api.runtime.config.current = () => config;
      f.tool.tool.toolBindings = {
        knowledge_scribe: { kind: "memory", sources: ["memory-md", "sessions"], automatic: true },
      };
      await fs.writeFile(path.join(f.root, "MEMORY.md"), "Synthetic saved notebook preference.");
      f.complete.mockClear();
      await expect(f.run()).resolves.toMatchObject({
        importSummary: { complete: true, saved: 1 },
      });
      expect(f.complete).toHaveBeenCalledOnce();
      expect(JSON.parse(f.complete.mock.calls[0]![0].messages[0]!.content)).toEqual({
        text: "Synthetic saved notebook preference.",
      });
      expect((await f.claims()).total).toBe(sourceCount + 2);
      f.revoke();
      await expect(f.run()).rejects.toThrow("revoked");
    } finally {
      setActiveDegradedSecretOwners([]);
      await f.stop();
    }
    const windows = publishedHistoryWindows(f.root);
    expect(windows).toHaveLength(sourceCount + 1);
    const completedPaths = [...new Set(windows.map((window) => window.sourcePath))].toSorted(
      (left, right) => String(left).localeCompare(String(right)),
    );
    expect(completedPaths).toEqual(
      sourcePaths.toSorted((left, right) => left.localeCompare(right)),
    );
    for (const window of windows) {
      expect(window.start).toBe(window.end);
      expect(window.end).toBeGreaterThan(0);
      expect(window.prefixHash).toMatch(/^[a-f0-9]{64}$/u);
    }
  });
});

it("settles a trailing Dreaming exclusion without lessons or checkpoint before continuing to valid history", () =>
  withChildAudience(true, async ({ audience, root, storePath }) => {
    const scope = {
      agentId: "main",
      sessionId: root.sessionId,
      sessionKey: AUDIENCE_ROOT_KEY,
      storePath,
    };
    const messages = Array.from({ length: 6 }, (_, index) => ({
      message: { role: "user", content: `row${index} `.repeat(200_000) },
    }));
    await persistSessionTranscriptTurn(scope, {
      messages,
      touchSessionEntry: true,
      updateMode: "none",
    });
    await appendTranscriptEvent(scope, {
      type: "custom",
      customType: "openclaw:bootstrap-context:full",
      data: { runId: "dreaming-narrative-synthetic-history" },
    });
    const f = await historyImport(audience);
    const archive = path.join(
      resolveSessionTranscriptsDirForAgent("main"),
      "valid-history.jsonl.deleted.2026-10-01T12-00-00.000Z",
    );
    try {
      await expect(f.run()).resolves.toMatchObject({
        completed: [],
        importSummary: { complete: true, saved: 0 },
      });
      expect(f.complete).not.toHaveBeenCalled();
      expect((await f.claims()).total).toBe(0);
      expect(await f.checkpoint()).toBeUndefined();
      await fs.mkdir(path.dirname(archive), { recursive: true });
      await fs.writeFile(
        archive,
        JSON.stringify({
          type: "message",
          timestamp: "2026-10-01T11:00:00.000Z",
          message: {
            role: "user",
            content: "Synthetic valid harbor fact.",
            __openclaw: { senderIsOwner: true },
          },
        }),
      );
      await expect(f.run()).resolves.toMatchObject({
        completed: [],
        importSummary: { complete: true, saved: 1 },
      });
      expect(f.complete).toHaveBeenCalledTimes(1);
      expect((await f.claims()).total).toBe(1);
      expect(expectDefined(await f.checkpoint(), "conversation checkpoint").body).toBe("");
    } finally {
      await f.stop();
    }
    expect(publishedHistoryWindows(f.root).map((window) => window.sourcePath)).toEqual([
      sessionPathForFile(archive),
    ]);
  }));

it("grounds historical relative dates by message day on the selected model without dating undated facts (fake LLM boundary proof)", () =>
  withChildAudience(true, async ({ audience, root }) => {
    const archive = path.join(
      resolveSessionTranscriptsDirForAgent("main"),
      `${root.sessionId}.jsonl.deleted.2026-10-03T12-00-00.000Z`,
    );
    const serialize = (content: string, timestamp?: string) =>
      JSON.stringify({
        type: "message",
        timestamp,
        message: { role: "user", content, __openclaw: { senderIsOwner: true } },
      }) + "\n";
    const inspection = "The inspection is tomorrow.";
    const preference = "I prefer concise reports.";
    const permit = "The permit was approved yesterday.";
    await fs.mkdir(path.dirname(archive), { recursive: true });
    await fs.writeFile(
      archive,
      serialize(`${inspection} ${preference}`, "2026-09-30T23:00:00.000Z") +
        serialize(permit, "2026-10-02T11:00:00.000Z"),
    );
    const f = await historyImport(audience);
    f.tool.tool.activeModel = {
      provider: "fixture",
      modelId: "selected-import",
      modelRef: "fixture/selected-import",
    };
    let unsupported = true;
    f.complete.mockImplementation(async (input) => {
      const prompt: Prompt = JSON.parse(input.messages[0]!.content);
      expect(input.model).toBe("fixture/selected-import");
      expect(input.agentId).toBe("main");
      expect(input.execution).toEqual({ mode: "isolated-agent-runtime" });
      expect(Buffer.byteLength(input.messages[0]!.content)).toBeLessThanOrEqual(16 * 1024);
      const lessons = prompt.text.includes(inspection)
        ? [
            {
              kind: "event",
              text: "The inspection is on October 1, 2026.",
              excerpt: inspection,
              occurred_at: "2026-10-01",
              sourceRelativeDates: { occurred_at: { quote: inspection, expression: "tomorrow" } },
            },
            {
              kind: "preference",
              text: preference,
              excerpt: preference,
              ...(unsupported && { occurred_at: "2026-09-30" }),
            },
          ]
        : [
            {
              kind: "event",
              text: "The permit was approved on October 1, 2026.",
              excerpt: permit,
              occurred_at: "2026-10-01",
              sourceRelativeDates: { occurred_at: { quote: permit, expression: "yesterday" } },
            },
          ];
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
    try {
      await expect(f.run()).rejects.toThrow("date not supported by its source passage");
      expect((await f.claims()).total).toBe(0);
      expect(await f.checkpoint()).toBeUndefined();
      unsupported = false;
      f.complete.mockClear();
      await expect(f.run()).resolves.toMatchObject({ importSummary: { complete: true, saved: 3 } });
      expect(f.complete).toHaveBeenCalledTimes(2);
      const prompts = f.complete.mock.calls.map(
        ([input]) => JSON.parse(input.messages[0]!.content) as Prompt,
      );
      expect(prompts.map((prompt) => prompt.referenceDate)).toEqual(["2026-09-30", "2026-10-02"]);
      expect(prompts[0]!.text).not.toContain(permit);
      expect(prompts[1]!.text).not.toContain(inspection);
      const claims = await f.claims();
      for (const [title, occurredAt, timestamp] of [
        ["The inspection is on October 1, 2026.", "2026-10-01", "2026-09-30T23:00:00.000Z"],
        [preference, undefined, "2026-09-30T23:00:00.000Z"],
        ["The permit was approved on October 1, 2026.", "2026-10-01", "2026-10-02T11:00:00.000Z"],
      ] as const) {
        const claim = claims.records.find((record) => record.title === title)!;
        const detail = await f.service.record_detail(
          { id: claim.id, includeMetadata: true },
          f.tool,
        );
        expect(detail.record!.metadata!.occurred_at).toBe(occurredAt);
        const attribution = detail.record!.metadata!.attribution!;
        const locator = JSON.parse(attribution.slice(attribution.indexOf("{")));
        expect(locator.timestamp).toBe(Date.parse(timestamp));
      }
      f.complete.mockClear();
      await expect(f.run()).resolves.toMatchObject({ importSummary: { complete: true, saved: 0 } });
      expect(f.complete).not.toHaveBeenCalled();
      await fs.appendFile(archive, serialize(permit));
      await expect(f.run()).rejects.toThrow("require an original history message timestamp");
      const last = f.complete.mock.calls.at(-1)![0];
      expect((JSON.parse(last.messages[0]!.content) as Prompt).referenceDate).toBeUndefined();
      expect((await f.claims()).total).toBe(3);
    } finally {
      await f.stop();
    }
  }));
