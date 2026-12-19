import { getEventListeners } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { resolveMemorySearchIndexConfig } from "../agents/memory-search.js";
import { resolveSessionTranscriptsDirForAgent } from "../config/sessions/paths.js";
import { persistSessionTranscriptTurn } from "../config/sessions/session-accessor.js";
import { replaceTranscriptEventsSync } from "../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import {
  AUDIENCE_ROOT_KEY,
  childMemoryContext,
  withChildAudience,
} from "../plugins/memory-provider-runtime.audience.test-support.js";
import {
  SecretSurfaceUnavailableError,
  setActiveDegradedSecretOwners,
} from "../secrets/runtime-degraded-state.js";
import { runtimeMemorySecretOwnerId } from "../secrets/runtime-memory-secret-owner.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  readSessionResetRecallCutoff,
  sessionPathForFile,
  sessionPathForSessionIdentity,
} from "./memory-core-host-engine-sessions.js";
import { openMemoryHistoryReader, type MemoryHistoryOpenParams } from "./memory-host-search.js";

const cfg: MemoryHistoryOpenParams["cfg"] = {
  memory: { search: { sources: ["sessions"], experimental: { sessionMemory: true } } },
  tools: { sessions: { visibility: "all" } },
};

it("reads selected raw history without embedding secrets while honoring source settings", () =>
  withChildAudience(true, async ({ audience, root, storePath }) => {
    const sourcePath = sessionPathForSessionIdentity("main", root.sessionId);
    await persistSessionTranscriptTurn(
      { agentId: "main", sessionId: root.sessionId, sessionKey: AUDIENCE_ROOT_KEY, storePath },
      {
        messages: [{ message: { role: "user", content: "Keep the blue notebook." } }],
        touchSessionEntry: true,
        updateMode: "none",
      },
    );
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
    try {
      expect(() => resolveMemorySearchIndexConfig(cfg, "main")).toThrow(
        SecretSurfaceUnavailableError,
      );
      for (const search of [
        { sources: ["sessions"], enabled: true },
        { sources: ["memory"], enabled: true },
        { sources: ["sessions"], enabled: false },
      ] satisfies NonNullable<MemoryHistoryOpenParams["cfg"]["memory"]>["search"][]) {
        const reader = await openMemoryHistoryReader({
          cfg: {
            ...cfg,
            plugins: { slots: { memory: "knowledge" } },
            memory: { search: { ...search, experimental: { sessionMemory: true } } },
          },
          agentId: "main",
          context: childMemoryContext(audience),
        });
        if (search.enabled && search.sources.some((source) => source === "sessions")) {
          expect(await reader.listSources()).toContainEqual(
            expect.objectContaining({ id: sourcePath }),
          );
          const source = await reader.open(sourcePath);
          const lines: string[] = [];
          await expect(
            source!.read(async (page) => {
              lines.push(...page.lines);
            }),
          ).resolves.toEqual({
            complete: true,
            lineCount: 1,
          });
          expect(lines).toEqual(["User: Keep the blue notebook."]);
        } else {
          await expect(reader.listSources()).resolves.toEqual([]);
          await expect(reader.open(sourcePath)).resolves.toBeNull();
        }
      }
    } finally {
      setActiveDegradedSecretOwners([]);
    }
  }));

it("reads archives without live timestamps and excludes rendered system-only sources", () =>
  withChildAudience(true, async ({ audience, root }) => {
    const sessionsDir = resolveSessionTranscriptsDirForAgent("main");
    await fs.mkdir(sessionsDir, { recursive: true });
    const reader = await openMemoryHistoryReader({
      cfg,
      agentId: "main",
      context: childMemoryContext(audience),
    });
    for (const system of [false, true]) {
      const archive = path.join(
        sessionsDir,
        `${root.sessionId}.jsonl.deleted.2026-10-01T12-00-0${Number(system)}.000Z`,
      );
      await fs.writeFile(
        archive,
        JSON.stringify({
          type: "message",
          timestamp: "2026-10-01T11:00:00.000Z",
          message: {
            role: "user",
            content: system ? "Internal maintenance note." : "Keep the blue notebook.",
            ...(system
              ? { provenance: { kind: "internal_system", sourceTool: "maintenance" } }
              : { __openclaw: { senderIsOwner: true } }),
          },
        }),
      );
      const sourcePath = sessionPathForFile(archive);
      const reference = (await reader.listSources()).find((item) => item.id === sourcePath);
      expect(reference?.revision).toEqual(expect.any(String));
      const source = await reader.open(sourcePath);
      expect(source).not.toBeNull();
      expect(source?.reference).toEqual(reference);
      expect(source?.updatedAt).toBeUndefined();
      const lines: string[] = [];
      const origins: string[] = [];
      const read = await source!.read(async (page) => {
        source!.assertCurrent();
        await source!.assertUnchanged();
        lines.push(...page.lines);
        origins.push(...page.lineProvenance.map((item) => item.originClass));
      });
      expect(lines).toEqual([
        system ? "User: Internal maintenance note." : "User: Keep the blue notebook.",
      ]);
      expect(origins).toEqual([system ? "system" : "owner"]);
      expect(read).toEqual(system ? null : { complete: true, lineCount: 1 });
      await fs.unlink(archive);
      await expect(source!.read(async () => {})).rejects.toThrow("unavailable");
    }
  }));

it("lets a bound history callback validate and outlive the read budget, then cancels its next pass", () =>
  withChildAudience(true, async ({ audience, root, storePath }) => {
    const scope = {
      agentId: "main",
      sessionId: root.sessionId,
      sessionKey: AUDIENCE_ROOT_KEY,
      storePath,
    };
    await persistSessionTranscriptTurn(scope, {
      messages: [{ message: { role: "user", content: "notebook ".repeat(70_000) } }],
      touchSessionEntry: true,
      updateMode: "none",
    });
    const controller = new AbortController();
    const params: MemoryHistoryOpenParams = {
      cfg,
      agentId: "main",
      context: { ...childMemoryContext(audience), signal: controller.signal },
    };
    const reader = await openMemoryHistoryReader(params);
    const sourcePath = sessionPathForSessionIdentity("main", root.sessionId);
    const source = await reader.open(sourcePath);
    expect(source).not.toBeNull();
    const entered = createDeferredCore();
    const release = createDeferredCore();
    const learning = createDeferredCore();
    const releaseLearning = createDeferredCore();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const validation = source!.read(async (page) => {
        await source!.assertUnchanged();
        if (page.startLine > 0) {
          entered.resolve();
          await release.promise;
          await expect(readSessionResetRecallCutoff(scope)).resolves.toEqual({ state: "absent" });
        }
      });
      const validated = Promise.allSettled([validation]);
      await entered.promise;
      await vi.advanceTimersByTimeAsync(60_001);
      release.resolve();
      await expect(validated).resolves.toEqual([
        { status: "fulfilled", value: expect.objectContaining({ complete: true }) },
      ]);
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);

      const nextPass = source!.read(async (page) => {
        await source!.assertUnchanged();
        if (page.startLine > 0) {
          learning.resolve();
          await releaseLearning.promise;
        }
      });
      const cancelled = expect(nextPass).rejects.toMatchObject({ name: "AbortError" });
      await learning.promise;
      controller.abort();
      await cancelled;
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
      await expect(source!.read(async () => {})).rejects.toMatchObject({ name: "AbortError" });

      const nextReader = await openMemoryHistoryReader({
        ...params,
        context: { ...params.context, signal: new AbortController().signal },
      });
      const nextSource = await nextReader.open(sourcePath);
      await expect(nextSource!.read(async () => {})).resolves.toMatchObject({ complete: true });
      let rewritten = false;
      await expect(
        nextSource!.read(async () => {
          if (!rewritten) {
            rewritten = true;
            expect(
              replaceTranscriptEventsSync(scope, [
                {
                  type: "message",
                  id: "replacement",
                  message: { role: "user", content: "Synthetic replacement." },
                },
              ]),
            ).toBe(true);
          }
        }),
      ).rejects.toThrow("The selected history source changed");
    } finally {
      controller.abort();
      release.resolve();
      releaseLearning.resolve();
      vi.useRealTimers();
    }
  }));
