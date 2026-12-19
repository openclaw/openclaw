import { randomUUID } from "node:crypto";
import { copyFile, readFile, readlink, symlink, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { listDirectoryTreeStrictSync } from "openclaw/plugin-sdk/file-access-runtime";
import { buildSessionEntry } from "openclaw/plugin-sdk/memory-core-host-engine-sessions";
import * as memoryHistory from "openclaw/plugin-sdk/memory-host-search";
import { Check } from "typebox/value";
import { expect, it, vi } from "vitest";
import { contract } from "./contract.js";
import { SqliteIdentityStore } from "./identity-store.js";
import { importMemoryHistorySource } from "./memory-history-import.js";
import type { Page } from "./page-context.js";
import {
  deriveMemoryFlushRequestId,
  type ConversationSourceWindow,
} from "./publication-request-id.js";
import type { RememberInput } from "./remember-contract.js";
import { claimPayload } from "./remember.js";
import { importAgentMemories } from "./scribes-actions.js";
import { createKnowledgeService } from "./service.js";
import { StorageClient } from "./storage-client.js";
import { StorageIngestion } from "./storage-ingestion.js";
import { canonical } from "./storage-types.js";
import { KnowledgeStorage } from "./storage.js";
import { StoreRuntime } from "./store-runtime.js";
import {
  accessFor,
  afterTest,
  defaultOrder,
  type HostApiOptions,
  operatorContext,
  storeFixture,
  toolContext,
  useTestTempDirs,
  withUserMessage,
} from "./test-support.js";
import { digest } from "./vault.js";

const tempDirs = useTestTempDirs();
type SavedRevision = { id: string; revision: number; hash: string };
const fence = ({ id, revision, hash }: SavedRevision) => ({
  id,
  expectedRevision: revision,
  expectedHash: hash,
});

async function fixture(options: HostApiOptions = {}) {
  const f = await storeFixture(tempDirs.make("knowledge-remember-"), {
    policy: { writesEnabled: true, operatorRead: true },
    ...options,
  });
  const service = createKnowledgeService(f.api),
    owner = toolContext(f.api);
  const page = (title: any, extra = {}) =>
    service.save_page(
      { requestId: randomUUID(), title, type: "project", body: "Project page.\n", ...extra },
      owner,
    );
  const remember = (items: any, extra: Partial<RememberInput> = {}) => {
    const excerpt =
      extra.excerpt ??
      "User: we picked option B because it ships sooner.\nUser: I prefer short replies.";
    return service.remember(
      {
        requestId: randomUUID(),
        attribution: "user in test session, 2026-10-19",
        excerpt,
        items,
        ...extra,
      },
      withUserMessage(owner, excerpt),
    );
  };
  const record = (id: string) =>
    service.record_detail({ id, includeMetadata: true, includeEvidence: true }, owner);
  const withdraw = (saved: SavedRevision, reason: string) =>
    service.withdraw({ requestId: randomUUID(), ...fence(saved), reason }, owner);
  let reader: ReturnType<typeof createKnowledgeService> | undefined;
  const reopen = () => (reader ??= createKnowledgeService(f.api));
  const retry = (input: RememberInput, flushId?: string) =>
    reopen().remember(
      input,
      flushId ? { ...owner, tool: { ...owner.tool, memoryFlush: { flushId } } } : owner,
    );
  const resume = (requestId: string) => reopen().resume({ requestId }, owner);
  const stopAt = (stage: string | RegExp) =>
    new KnowledgeStorage(f.config, undefined, (reached) => {
      if (typeof stage === "string" ? reached === stage : stage.test(reached)) {
        throw new Error("interrupted");
      }
    });
  const files = () =>
    listDirectoryTreeStrictSync(path.join(f.root, "private", "artifacts")).map(
      (e) => e.relativePath,
    );
  const retainedChunks = () =>
    new SqliteIdentityStore(f.config.statePath).withDatabase(
      (db) => db.prepare("SELECT count(data) AS retained FROM attachment_chunks").get()?.retained,
    );
  return {
    ...f,
    service,
    owner,
    page,
    remember,
    record,
    withdraw,
    retry,
    resume,
    stopAt,
    files,
    retainedChunks,
  };
}

it("covers a verified empty history source without publishing, but rejects an incomplete read", async () => {
  const f = await fixture();
  f.owner.tool.sessionKey = "agent:main:history-import";
  const runtime = new StoreRuntime(f.config);
  const source = {
    reference: { providerId: "memory-core", id: "sessions/main/empty.jsonl", revision: "empty" },
    updatedAt: 1,
    assertCurrent() {},
    async assertUnchanged() {},
    read: vi.fn<memoryHistory.MemoryHistorySource["read"]>(),
  };
  source.read.mockResolvedValue({ complete: true, lineCount: 0 });
  using reader = vi.spyOn(memoryHistory, "openMemoryHistoryReader");
  reader.mockResolvedValue({
    listSources: async () => [source.reference],
    open: async () => source,
  });
  const run = () =>
    importMemoryHistorySource({
      api: f.api,
      tool: f.owner.tool,
      runtime,
      access: accessFor(f.owner, true),
    });
  try {
    await expect(run()).resolves.toMatchObject({ complete: true, covered: true });
    expect((await f.service.records_detail({ kind: "claim" }, f.owner)).total).toBe(0);
    expect(
      (
        await f.service.lookup(
          { query: "Knowledge scribe checkpoint · Learn from conversations" },
          f.owner,
        )
      ).outcome,
    ).toBe("missing");
    source.read.mockResolvedValue({ complete: false });
    await expect(run()).rejects.toThrow("not completely read");
  } finally {
    await runtime.retire();
  }
});

async function historyFixture(
  lines: string[],
  sourcePath = "sessions/main/harbor.jsonl",
  options: HostApiOptions = {},
) {
  const f = await fixture(options);
  f.owner.tool.sessionKey = "agent:main:history-import";
  const state: {
    lines: string[];
    revision: string;
    pageSize: number;
    timestamp: number;
    sourceLineOffset: number;
    wording: string;
    provenance: "owner" | "untrusted";
    sessionKind: "interactive" | "unknown";
    supersedesKey?: string;
    stop?: (window: ConversationSourceWindow) => boolean;
    stopStage?: string | RegExp;
    afterModel?: () => void;
  } = {
    lines,
    revision: "sqlite:first",
    pageSize: 7,
    timestamp: 1_800_000_000_000,
    sourceLineOffset: 2,
    wording: "First",
    provenance: "owner",
    sessionKind: "interactive",
  };
  const events: string[] = [];
  const controller = new AbortController();
  const access = { ...accessFor(f.owner, true), signal: controller.signal };
  let config = f.config;
  const runtimeFor = () => {
    const runtime = new StoreRuntime(config);
    const original = runtime.client.call.bind(runtime.client);
    const calls = vi.spyOn(runtime.client, "call");
    calls.mockImplementation(async (op, caller, ...args) => {
      const input = args[0];
      events.push(
        op === "resume" && input && "requestId" in input ? `resume:${input.requestId}` : op,
      );
      if (
        op === "finishConversation" &&
        input &&
        "recoverOnly" in input &&
        input.sourceWindow &&
        state.stop?.(input.sourceWindow)
      ) {
        state.stop = undefined;
        return f
          .stopAt(state.stopStage ?? "after-accept")
          .finishConversation(
            input.input,
            caller,
            input.listedAt,
            input.recoverOnly,
            input.sourceWindow,
            input.lessonAttributions,
          );
      }
      return original(op, caller, ...args);
    });
    afterTest(() => calls.mockRestore());
    return runtime;
  };
  let runtime = runtimeFor();
  afterTest(() => runtime.retire());
  const read = vi.fn<memoryHistory.MemoryHistorySource["read"]>(async (onPage) => {
    events.push("read");
    for (let start = 0; start < state.lines.length; start += state.pageSize) {
      const pageLines = state.lines.slice(start, start + state.pageSize);
      const provenance = {
        originClass: state.provenance,
        sessionKind: state.sessionKind,
        ...(state.supersedesKey ? { supersedesKey: state.supersedesKey } : {}),
        observedAt: 1_800_000_000_000,
      };
      const result = await onPage({
        startLine: start + 1,
        lines: pageLines,
        lineMap: pageLines.map((_, i) => start + i + state.sourceLineOffset),
        messageTimestampsMs: pageLines.map(() => state.timestamp),
        lineProvenance: pageLines.map(() => provenance),
      });
      if (result === false) {
        return { complete: false };
      }
    }
    return { complete: true, lineCount: state.lines.length };
  });
  const reader = vi.spyOn(memoryHistory, "openMemoryHistoryReader");
  const sourceReader: memoryHistory.MemoryHistoryReader = {
    listSources: async () => [
      { providerId: "memory-core", id: sourcePath, revision: state.revision },
    ],
    open: async (sourceId) => {
      const revision = state.revision;
      const assertUnchanged = async () => {
        if (revision !== state.revision) {
          throw new Error("The selected history source changed.");
        }
      };
      return {
        reference: { providerId: "memory-core", id: sourceId, revision },
        assertCurrent: () => access.signal.throwIfAborted(),
        assertUnchanged,
        read: async (onPage) => {
          await assertUnchanged();
          const result = await read(onPage);
          await assertUnchanged();
          return result;
        },
      };
    },
  };
  reader.mockResolvedValue(sourceReader);
  afterTest(() => reader.mockRestore());
  const complete = vi.fn<typeof f.api.runtime.llm.complete>(async (input) => {
    events.push("model");
    const prompt: { fragments: { text: string }[] } = JSON.parse(input.messages[0]!.content);
    state.afterModel?.();
    return {
      text: JSON.stringify({
        lessons: prompt.fragments.map((fragment, i) => ({
          fragment: i,
          kind: "fact",
          text: `${state.wording}: ${fragment.text.slice(0, 90)}`,
          excerpt: fragment.text.slice(0, 90),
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
  return {
    ...f,
    state,
    read,
    complete,
    events,
    sourcePath,
    access,
    controller,
    sourceReader,
    get runtime() {
      return runtime;
    },
    run: () => importMemoryHistorySource({ api: f.api, tool: f.owner.tool, runtime, access }),
    progress: () => runtime.client.call("historyImportProgress", access, { sourcePath }),
    claims: () => runtime.client.call("records", access, { kind: "claim" }),
    async reopen(copy = false) {
      await runtime.retire();
      if (copy) {
        const statePath = path.join(tempDirs.make("knowledge-history-copy-"), "state.sqlite");
        await copyFile(config.statePath, statePath);
        config = { ...config, statePath };
      }
      runtime = runtimeFor();
      return config;
    },
  };
}

it("publishes a maximum schema-valid untrusted lesson after attribution and final validation", async () => {
  const f = await historyFixture(["Assistant: The harbor is blue."]);
  f.state.provenance = "untrusted";
  let text = "a";
  f.complete.mockImplementation(async (input) => {
    const schema = "outputSchema" in input ? input.outputSchema : undefined;
    if (!schema) {
      throw new Error("History learning requires an output schema.");
    }
    const output = () => ({
      lessons: [{ fragment: 0, kind: "fact", text, excerpt: "The harbor is blue." }],
    });
    while (text.length <= 500 && Check(schema, output())) {
      text += "a";
    }
    text = text.slice(1);
    return {
      text: JSON.stringify(output()),
      provider: "fixture",
      model: "fake-control-flow",
      agentId: "main",
      usage: {},
      execution: { mode: "isolated-agent-runtime", owner: { kind: "harness", id: "fixture" } },
      audit: { caller: { kind: "plugin", id: "knowledge" } },
      stopReason: "stop",
    };
  });
  await expect(f.run()).resolves.toMatchObject({ complete: true });
  const claims = await f.claims();
  expect(claims.total).toBe(1);
  const learned = await f.record(claims.records[0]!.id);
  expect(learned.record?.body).toBe("Untrusted assistant stated: " + text);
  expect(learned.record?.metadata?.attribution).toContain("Untrusted assistant;");
  expect(learned.evidence?.[0]?.excerpt).toBe("The harbor is blue.");
  expect((await f.progress()).published?.sourceWindow.complete).toBe(true);
});

it("recovers an absent source's accepted short tail before append learning (fake model control flow)", async () => {
  const f = await historyFixture(
    ["User: The harbor is blue."],
    "sessions/main/harbor.jsonl.deleted.2026-01-01",
  );
  f.state.stop = () => true;
  await expect(f.run()).rejects.toThrow("interrupted");
  const accepted = await f.progress();
  expect(accepted.pendingRequestId).toBeTruthy();
  await f.reopen();
  f.events.length = 0;
  f.complete.mockClear();
  f.read.mockClear();
  {
    using inventory = vi.spyOn(f.sourceReader, "listSources").mockResolvedValue([]);
    using open = vi
      .spyOn(f.sourceReader, "open")
      .mockRejectedValue(new Error("The selected history source is unavailable."));
    await expect(f.run()).resolves.toMatchObject({ complete: true });
    expect(inventory).toHaveBeenCalledOnce();
    expect(open).not.toHaveBeenCalled();
    expect(f.read).not.toHaveBeenCalled();
    expect(f.complete).not.toHaveBeenCalled();
    expect(f.events).toContain(`resume:${accepted.pendingRequestId}`);
    expect((await f.progress()).published).toMatchObject({
      requestId: accepted.pendingRequestId,
      sourceWindow: {
        revision: "sqlite:first",
        start: 0,
        end: f.state.lines[0]!.length + 1,
        complete: true,
        prefixHash: expect.stringMatching(/^[a-f0-9]{64}$/u),
      },
    });
  }
  f.state.lines.push("User: The new sail is white.");
  f.state.revision = "sqlite:appended";
  f.state.pageSize = 1;
  f.state.wording = "Different wording";
  f.events.length = 0;
  f.complete.mockClear();
  f.read.mockClear();
  await expect(f.run()).resolves.toMatchObject({ complete: true });
  expect(f.events.indexOf("read")).toBeLessThan(f.events.indexOf("model"));
  expect(f.read).toHaveBeenCalledTimes(2);
  expect(
    f.complete.mock.calls.map(([input]) => input.messages[0]!.content).join("\n"),
  ).not.toContain("The harbor is blue.");
  const claims = await f.claims();
  expect(claims.records.filter((r) => r.title.startsWith("First:"))).toHaveLength(1);
  expect(claims.records.filter((r) => r.title.includes("The new sail is white."))).toHaveLength(1);
  const saved = (await f.progress()).published!;
  expect(saved.sourceWindow).toMatchObject({
    complete: true,
    revision: "sqlite:appended",
    end: f.state.lines.join("\n").length + 1,
  });
  await f.reopen();
  expect((await f.progress()).published).toEqual(saved);
  f.read.mockClear();
  f.complete.mockClear();
  await expect(f.run()).resolves.toMatchObject({ complete: true, covered: true });
  expect(f.read).not.toHaveBeenCalled();
  expect(f.complete).not.toHaveBeenCalled();
});

it("keeps a disappeared partially published source incomplete on retry (fake model control flow)", async () => {
  const f = await historyFixture(Array.from({ length: 25 }, (_, i) => `User: Harbor fact ${i}.`));
  const model = f.complete.getMockImplementation()!;
  f.complete
    .mockImplementationOnce(model)
    .mockRejectedValueOnce(new Error("extraction unavailable"));
  await expect(f.run()).rejects.toThrow("extraction unavailable");
  const saved = (await f.progress()).published;
  expect(saved?.sourceWindow.complete).toBe(false);
  await f.reopen();
  {
    using inventory = vi.spyOn(f.sourceReader, "listSources").mockResolvedValue([]);
    using open = vi
      .spyOn(f.sourceReader, "open")
      .mockRejectedValue(new Error("source unavailable"));
    await expect(f.run()).rejects.toThrow("source unavailable");
    expect(inventory).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith(f.sourcePath);
    expect((await f.progress()).published).toEqual(saved);
  }
  f.complete.mockClear();
  await expect(f.run()).resolves.toMatchObject({ complete: true });
  expect(f.complete.mock.calls[0]![0].messages[0]!.content).not.toContain("Harbor fact 0.");
  expect((await f.claims()).total).toBe(25);
});

it("automatic switch retry reaches the pending shared-store owner (fake model control flow)", async () => {
  const f = await historyFixture(
    Array.from({ length: 25 }, (_, i) => `User: Harbor fact ${i}.`),
    "sessions/main/harbor.jsonl",
    {
      agents: ["main", "research"],
      stores: { team: { agents: ["main", "research"] } },
      binding: "named:team",
    },
  );
  vi.mocked(memoryHistory.openMemoryHistoryReader).mockImplementation(async ({ agentId }) => ({
    ...f.sourceReader,
    listSources: async () => [
      {
        providerId: "memory-core",
        id: `sessions/${agentId}/harbor.jsonl`,
        revision: "sqlite:first",
      },
    ],
  }));
  Object.assign(f.api.runtime.state, {
    openKeyedStoreV2: () => ({ lookupMany: async () => [] }),
  });
  let interrupted = false;
  const resumes: { agent: string; requestId: string }[] = [];
  const original = Object.getOwnPropertyDescriptor(StorageClient.prototype, "call")!
    .value as StorageClient["call"];
  using calls = vi.spyOn(StorageClient.prototype, "call");
  calls.mockImplementation(function (this: StorageClient, op, caller, ...args) {
    const input = args[0];
    if (op === "resume" && input && "requestId" in input) {
      resumes.push({ agent: caller.agentId, requestId: input.requestId });
    }
    if (
      !interrupted &&
      caller.agentId === "research" &&
      op === "finishConversation" &&
      input &&
      "recoverOnly" in input &&
      input.sourceWindow &&
      input.sourceWindow.start > 0
    ) {
      interrupted = true;
      return f
        .stopAt("after-accept")
        .finishConversation(
          input.input,
          caller,
          input.listedAt,
          input.recoverOnly,
          input.sourceWindow,
          input.lessonAttributions,
        );
    }
    return original.bind(this)(op, caller, ...args);
  });
  const attempts: string[] = [];
  const failures: string[] = [];
  const runs = new Map<string, Promise<unknown>>();
  const workspace = tempDirs.make("knowledge-switch-workspace-");
  const host = {
    agents: {
      rows: [
        { id: "main", name: "Main" },
        { id: "research", name: "Research" },
      ],
    },
    sessions: {
      create: async ({ agentId }: { agentId: string }) => `agent:${agentId}:dock:${randomUUID()}`,
    },
    request: async (method: string, params: Record<string, unknown>) => {
      if (method === "chat.send") {
        const agentId = String(params.agentId);
        f.state.lines = Array.from({ length: 25 }, (_, i) => `User: ${agentId} harbor fact ${i}.`);
        attempts.push(agentId);
        const context = toolContext(f.api, agentId);
        context.tool.sessionKey = params.sessionKey;
        context.tool.workspaceDir = workspace;
        context.tool.toolBindings = params.toolBindings;
        const runId = randomUUID();
        runs.set(
          runId,
          Promise.resolve(
            f.service.memory_import_progress({ operation: "check", files: [] }, context),
          ).then(
            ({ nextAction }) => ({
              status: "ok",
              terminalReply: { text: `Scribe status: ${nextAction ? "needs attention" : "done"}` },
            }),
            (error: unknown) => {
              failures.push(`${agentId}: ${String(error)}`);
              return { status: "ok", terminalReply: { text: "Scribe status: needs attention" } };
            },
          ),
        );
        return { runId };
      }
      if (method === "agent.wait") {
        return runs.get(String(params.runId));
      }
      throw new Error(method);
    },
  } as unknown as ControlUiHost;
  const base = {
    invoke: async (op: string) =>
      op === "stores_snapshot"
        ? f.service.stores_snapshot({}, operatorContext(f.api))
        : { missing: [] },
  } as unknown as Page["base"];
  const runSwitch = () => importAgentMemories(host, base);
  await expect(runSwitch()).rejects.toThrow("Research couldn’t finish copying memories");
  const other = { ...f.access, agentId: "research" };
  const progress = await f.runtime.client.call("historyImportProgress", other, {
    sourcePath: "sessions/research/harbor.jsonl",
  });
  expect(progress.published?.sourceWindow.complete).toBe(false);
  expect(progress.pendingRequestId).toBeTruthy();
  await expect(runSwitch()).rejects.toThrow("Main couldn’t finish copying memories");
  expect(failures[1]).toContain("publication pending or conflicted");
  expect(attempts).toEqual(["main", "research", "main", "research"]);
  expect(resumes).toEqual([{ agent: "research", requestId: progress.pendingRequestId }]);
  expect(
    (
      await f.runtime.client.call("mutation", other, {
        requestId: progress.pendingRequestId!,
        includeFiles: false,
      })
    ).receipt?.state,
  ).toBe("published");
  await expect(runSwitch()).resolves.toBeUndefined();
  expect((await f.claims()).total).toBe(50);
});

it("lets the owning agent recover an accepted history window in a shared store", async () => {
  const f = await historyFixture(["User: The harbor is blue."]);
  const other = { ...f.access, agentId: "research" };
  const storage = f.stopAt("after-accept");
  await expect(
    storage.finishConversation(
      { sessionKey: "sessions/research/harbor", through: 1, lessons: [] },
      other,
      undefined,
      false,
      { revision: "first", start: 0, end: 0, complete: true, prefixHash: digest("empty") },
    ),
  ).rejects.toThrow("interrupted");
  const pending = (await storage.historyImportProgress({}, other)).pendingRequestId!;
  await expect(f.run()).rejects.toThrow("publication pending or conflicted");
  expect(f.events.some((event) => event.startsWith("resume:"))).toBe(false);
  expect(f.read).not.toHaveBeenCalled();
  expect(storage.mutation(other, pending).receipt?.state).toBe("accepted");
  await expect(
    f.runtime.enqueue(other.assertCurrent, () =>
      f.runtime.client.call("resume", other, { requestId: pending }),
    ),
  ).resolves.toMatchObject({ state: "published", requestId: pending });
  await expect(f.run()).resolves.toMatchObject({ complete: true });
  expect((await f.claims()).total).toBe(1);
});

it("recovers a pending source before visiting an earlier completed source (fake model control flow)", async () => {
  const f = await historyFixture(["User: The harbor is blue."]);
  const earlier = "sessions/main/earlier.jsonl";
  await f.runtime.client.call("finishConversation", f.access, {
    input: { sessionKey: earlier, through: 1_800_000_000_000, lessons: [] },
    recoverOnly: false,
    sourceWindow: {
      revision: "sqlite:first",
      start: 0,
      end: 0,
      complete: true,
      prefixHash: digest("empty"),
    },
  });
  f.sourceReader.listSources = async () =>
    [earlier, f.sourcePath].map((id) => ({
      providerId: "memory-core",
      id,
      revision: f.state.revision,
    }));
  f.state.stop = () => true;
  await expect(f.run()).rejects.toThrow("interrupted");
  const pending = (await f.progress()).pendingRequestId!;
  f.events.length = 0;
  await expect(f.run()).resolves.toMatchObject({ complete: true });
  expect(f.events).toContain(`resume:${pending}`);
  expect((await f.progress()).published?.sourceWindow.complete).toBe(true);
  f.read.mockClear();
  f.events.length = 0;
  await expect(f.run()).resolves.toMatchObject({ complete: true });
  expect(f.read).not.toHaveBeenCalled();
  expect(f.events.filter((event) => event === "historyImportProgress")).toHaveLength(1);
});

it("uses two traversals for many windows and continues after a completed short tail without relearning it (fake model control flow)", async () => {
  const f = await historyFixture(Array.from({ length: 77 }, (_, i) => `User: Harbor fact ${i}.`));
  await expect(f.run()).resolves.toMatchObject({ complete: true });
  expect(f.read).toHaveBeenCalledTimes(2);
  expect((await f.claims()).total).toBe(77);
  f.state.lines.push("User: A newly opened berth.");
  f.state.revision = "sqlite:appended";
  f.state.pageSize = 13;
  f.state.wording = "Rephrased";
  f.read.mockClear();
  f.complete.mockClear();
  await expect(f.run()).resolves.toMatchObject({ complete: true });
  expect(f.read).toHaveBeenCalledTimes(2);
  expect(
    f.complete.mock.calls.map(([input]) => input.messages[0]!.content).join("\n"),
  ).not.toContain("Harbor fact");
  expect((await f.claims()).total).toBe(78);
});

it.each(["text", "provenance", "session kind", "supersedes key", "timestamp", "source line"])(
  "rejects changed published %s instead of relearning the source (fake model control flow)",
  async (change) => {
    const f = await historyFixture(["User: The harbor is blue."]);
    await f.run();
    const saved = (await f.progress()).published;
    if (change === "text") {
      f.state.lines[0] = "User: The harbor is green.";
    } else if (change === "provenance") {
      f.state.provenance = "untrusted";
    } else if (change === "session kind") {
      f.state.sessionKind = "unknown";
    } else if (change === "supersedes key") {
      f.state.supersedesKey = "earlier-origin";
    } else if (change === "timestamp") {
      f.state.timestamp += 1;
    } else {
      f.state.sourceLineOffset += 1;
    }
    f.state.revision = "sqlite:changed";
    f.complete.mockClear();
    await expect(f.run()).rejects.toThrow("published history prefix changed");
    expect(f.complete).not.toHaveBeenCalled();
    expect((await f.progress()).published).toEqual(saved);
  },
);

it.each(["source changed", "cancelled", "access lost"])(
  "does not complete %s history (fake model control flow)",
  async (failure) => {
    const archive = path.join(
      tempDirs.make("knowledge-rendered-"),
      "harbor.jsonl.deleted.2026-01-01T00-00-00.000Z",
    );
    await writeFile(
      archive,
      JSON.stringify({
        type: "message",
        message: { role: "user", content: "ocean ".repeat(12_000) },
      }),
    );
    const rendered = await buildSessionEntry(archive);
    const f = await historyFixture(rendered!.content.split("\n"));
    const assertInvocationCurrent = f.owner.tool.assertInvocationCurrent;
    let modelWindows = 0;
    f.state.afterModel = () => {
      if (++modelWindows === 1) {
        return;
      }
      if (failure === "source changed") {
        f.state.revision = "sqlite:changed";
      } else if (failure === "cancelled") {
        f.controller.abort(new Error("cancelled"));
      } else {
        f.owner.tool.assertInvocationCurrent = () => {
          throw new Error("access lost");
        };
      }
    };
    await expect(f.run()).rejects.toThrow(failure);
    f.owner.tool.assertInvocationCurrent = assertInvocationCurrent;
    const storage = new KnowledgeStorage(f.config);
    const progress = await storage.historyImportProgress(
      { sourcePath: f.sourcePath },
      accessFor(f.owner, true),
    );
    expect(progress.pendingRequestId).toBeUndefined();
    expect(progress.published?.sourceWindow.complete).toBe(false);
  },
);

it.each(["writes disabled", "invalid ontology"])(
  "rejects %s before buying history extraction (fake model control flow)",
  async (failure) => {
    const f = await historyFixture(["User: The harbor is blue."], undefined, {
      writesEnabled: failure !== "writes disabled",
    });
    if (failure === "invalid ontology") {
      await writeFile(path.join(f.root, "private", "ontology.yaml"), "broken: [yaml\n");
    }
    await expect(f.run()).rejects.toThrow();
    expect(f.read).not.toHaveBeenCalled();
    expect(f.complete).not.toHaveBeenCalled();
    expect(new KnowledgeStorage(f.config).history(f.access, {}).mutations).toHaveLength(0);
  },
);

it("leaves an accepted normal conversation untouched (fake model control flow)", async () => {
  const f = await historyFixture(["User: The harbor is blue."]);
  const input = {
    sessionKey: "agent:main:normal",
    through: 1_800_000_000_000,
    lessons: [],
  };
  await expect(f.stopAt("after-accept").finishConversation(input, f.access)).rejects.toThrow(
    "interrupted",
  );
  await expect(f.run()).rejects.toThrow("publication pending or conflicted");
  expect(f.read).not.toHaveBeenCalled();
  expect(f.complete).not.toHaveBeenCalled();
  expect(f.events.some((event) => event.startsWith("resume:"))).toBe(false);
  const storage = new KnowledgeStorage(f.config);
  expect(storage.history(f.access, {}).mutations[0]?.state).toBe("accepted");
  await expect(
    storage.historyImportProgress({ sourcePath: "sessions/other/harbor.jsonl" }, f.access),
  ).rejects.toThrow("private source");
});

it("retains paid history lessons through an excerpt write failure and replays normal receipts unchanged (fake model control flow)", async () => {
  const f = await historyFixture(["User: The harbor is blue."]);
  const normal = { sessionKey: "agent:main:normal", through: 1_800_000_000_000, lessons: [] };
  const normalReceipt = await f.runtime.client.call("finishConversation", f.access, {
    input: normal,
    recoverOnly: false,
  });
  f.complete.mockResolvedValue({
    text: '{"lessons":[{"fragment":0,"kind":"fact","text":"The harbor is blue.","excerpt":"The harbor is blue."}]}',
    provider: "fixture",
    model: "fake-control-flow",
    agentId: "main",
    usage: {},
    execution: { mode: "isolated-agent-runtime", owner: { kind: "harness", id: "fixture" } },
    audit: { caller: { kind: "plugin", id: "knowledge" } },
    stopReason: "stop",
  });
  f.state.stop = () => true;
  f.state.stopStage =
    /^(?:attachment-after-chunk|before-install:private\/artifacts\/[^/]+\/excerpt\.txt)$/u;
  await expect(f.run()).rejects.toThrow("interrupted");
  expect(digest(await readFile(path.join(f.root, "private", normalReceipt.path), "utf8"))).toBe(
    normalReceipt.hash,
  );
  const pending = (await f.progress()).pendingRequestId!;
  const copied = await f.reopen(true);
  const copiedReader = new StorageIngestion(copied);
  const accepted = pending && copiedReader.mutation(f.access, pending).receipt;
  if (pending) {
    expect(copiedReader.resume(f.access, pending).state).toBe("published");
  }
  await f.run();
  expect(f.complete).toHaveBeenCalledOnce();
  expect(accepted).toMatchObject({ requestId: pending, state: "accepted" });
  const learned = (await f.claims()).records;
  expect(learned).toHaveLength(1);
  const detail = await f.runtime.client.call("record", f.access, {
    id: learned[0]!.id,
    includeEvidence: true,
    includeMetadata: true,
  });
  expect(detail.record?.body).toBe("The harbor is blue.");
  expect(detail.evidence?.[0]?.excerpt).toBe("The harbor is blue.");
  expect(detail.record?.metadata?.attribution).toContain('User; {"excerptEnd":25,"excerptStart":6');
  const progress = (await f.progress()).published!;
  expect(progress.requestId).toBe(pending);
  expect(progress.sourceWindow).toMatchObject({
    revision: "sqlite:first",
    start: 0,
    end: f.state.lines[0]!.length + 1,
    complete: true,
    prefixHash: expect.stringMatching(/^[a-f0-9]{64}$/u),
  });
  expect(
    await f.runtime.client.call("finishConversation", f.access, {
      input: normal,
      recoverOnly: true,
    }),
  ).toMatchObject({ requestId: normalReceipt.requestId, alreadyPublished: true });
  f.complete.mockClear();
  await f.run();
  expect(f.complete).not.toHaveBeenCalled();
  const completed = (await f.progress()).published!;
  expect(completed).toEqual(progress);
  expect(copiedReader.mutation(f.access, completed.requestId).receipt?.state).toBe("published");
  const records = await f.runtime.client.call("records", f.access, { kind: "page" });
  const checkpoint = records.records.find(
    (r) => r.title === "Knowledge scribe checkpoint · Learn from conversations",
  )!;
  const checkpointDetail = await f.runtime.client.call("record", f.access, { id: checkpoint.id });
  expect(checkpointDetail.record?.body).toBe(
    [normal.sessionKey, new Date(normal.through).toISOString(), "", normalReceipt.requestId].join(
      "\t",
    ) + "\n",
  );
});

it("publishes a readable conversation's lessons and checkpoint together, including on replay", async () => {
  const f = await fixture();
  const first = "We chose glass because it is legible underwater.";
  const excerpts = [first, "The dive team chose glass for legibility.", "\uFEFF" + first];
  const concurrent = { kind: "fact" as const, text: "The boat is blue." };
  const input = {
    sessionKey: "agent:main:readable",
    through: 1_800_000_000_000,
    lessons: [
      ...excerpts.map((excerpt) => ({
        excerpt,
        text: "The team chose glass for underwater legibility.",
        kind: "decision" as const,
        occurred_at: "2025-01",
      })),
      { ...concurrent, excerpt: concurrent.text },
    ],
  };
  const legacy = { sessionKey: "agent:main:legacy", updatedAt: input.through - 100 };
  await f.service.save_page(
    {
      requestId: randomUUID(),
      type: "note",
      title: "Knowledge scribe checkpoint · Learn from conversations",
      body: "- Session `" + legacy.sessionKey + "` — " + new Date(legacy.updatedAt).toISOString(),
    },
    f.owner,
  );
  const updatedAt = input.through + 46;
  const sources = [{ sessionKey: input.sessionKey, updatedAt }];
  const newerListing = { sources: [{ sessionKey: input.sessionKey, updatedAt: updatedAt + 1 }] };
  f.owner.tool.toolBindings = { knowledge_finish_conversation: () => updatedAt };
  expect(await f.service.plan_conversations({ sources: [...sources, legacy] }, f.owner)).toEqual({
    pending: [input.sessionKey],
    covered: [{ ...legacy, through: legacy.updatedAt }],
  });
  expect(
    await f.service.plan_conversations({ sources: [{ ...legacy, updatedAt }] }, f.owner),
  ).toEqual({
    pending: [legacy.sessionKey],
    covered: [],
    previousCursors: [{ sessionKey: legacy.sessionKey, through: legacy.updatedAt }],
  });
  await expect(
    f.service.finish_conversation(
      { ...input, sessionKey: legacy.sessionKey, through: legacy.updatedAt },
      f.owner,
    ),
  ).rejects.toThrow("No published receipt");
  expect(await f.service.plan_conversations({ sources: [legacy] }, f.owner)).toEqual({
    pending: [],
    covered: [{ ...legacy, through: legacy.updatedAt }],
  });
  await expect(
    f
      .stopAt("attachment-after-chunk")
      .finishConversation(input, accessFor(f.owner, true), updatedAt),
  ).rejects.toThrow("interrupted");
  await f.remember([concurrent], { excerpt: concurrent.text });
  const result = await f.service.finish_conversation(input, f.owner);
  expect(f.retainedChunks()).toBe(0);
  const coveredWindow = {
    sessionKey: input.sessionKey,
    through: input.through,
    requestId: result.requestId,
  };
  expect(await f.service.plan_conversations({ sources }, f.owner)).toEqual({
    pending: [],
    covered: [{ ...coveredWindow, updatedAt }],
  });
  expect(result.state).toBe("published");
  expect(result.items?.map((item) => item.key)).toEqual(["checkpoint", "lesson0", "lesson1"]);
  for (const [n, item] of result.items!.slice(1).entries()) {
    expect((await f.record(item.id)).evidence?.[0]?.excerpt).toBe(excerpts[n]);
  }
  expect(await f.service.plan_conversations(newerListing, f.owner)).toEqual({
    pending: [input.sessionKey],
    covered: [],
    previousCursors: [
      { sessionKey: input.sessionKey, through: input.through, recoverBoundary: true },
    ],
  });
  f.owner.tool.toolBindings = { knowledge_finish_conversation: () => updatedAt + 1 };
  const reopened = createKnowledgeService(f.api);
  const again = await reopened.finish_conversation({ ...input, lessons: [] }, f.owner);
  expect(again).toEqual({ ...result, alreadyPublished: true });
  await expect(
    f.remember([{ kind: "fact", text: "A different claim." }], { requestId: result.requestId }),
  ).rejects.toThrow("different payload");
  expect(await reopened.plan_conversations(newerListing, f.owner)).toEqual({
    pending: [],
    covered: [{ ...coveredWindow, updatedAt: updatedAt + 1 }],
  });
  f.owner.tool.toolBindings = { knowledge_finish_conversation: () => "covered" };
  expect(await reopened.finish_conversation(input, f.owner)).toEqual(again);
  await expect(
    reopened.finish_conversation({ ...input, through: input.through + 1 }, f.owner),
  ).rejects.toThrow("No published receipt");
  f.owner.tool.toolBindings = {};
  expect((await f.service.records_detail({ kind: "claim" }, f.owner)).total).toBe(3);
  const checkpointId = result.items![0]!.id;
  expect((await f.record(checkpointId)).record?.body).toContain(input.sessionKey);
  const next = await f.service.finish_conversation(
    { ...input, sessionKey: "agent:main:quiet", lessons: [] },
    f.owner,
  );
  expect(next.items?.map((item) => item.key)).toEqual(["checkpoint"]);
  const checkpoint = (await f.record(checkpointId)).record!.body;
  expect(checkpoint).toContain(input.sessionKey);
  expect(checkpoint).toContain("agent:main:quiet");
});

it("publishes contiguous source windows with tied timestamps and rejects stale continuations", async () => {
  const f = await fixture();
  const storage = new KnowledgeStorage(f.config);
  const access = accessFor(f.owner, true);
  const input = {
    sessionKey: "sessions/main/harbor.jsonl",
    through: 1_800_000_000_000,
    lessons: [{ kind: "fact" as const, text: "The boat is blue.", excerpt: "The boat is blue." }],
  };
  const window = {
    revision: "sqlite:first",
    start: 0,
    end: 40,
    complete: false,
    prefixHash: digest("first"),
  };
  for (const attributions of [["User", "Assistant"], [""], ["x".repeat(1001)]]) {
    await expect(
      storage.finishConversation(input, access, input.through, false, window, attributions),
    ).rejects.toThrow("cited lessons");
  }
  await expect(
    storage.finishConversation(input, access, input.through, false, window, ["x".repeat(950)]),
  ).rejects.toThrow("retained evidence limit");
  expect(storage.history(access, {}).mutations).toHaveLength(0);
  const attributions = ["User; source line 1"];
  const first = await storage.finishConversation(
    input,
    access,
    input.through,
    false,
    window,
    attributions,
  );
  await expect(
    storage.finishConversation(input, access, input.through, false, window, ["Assistant"]),
  ).rejects.toThrow("different payload");
  expect(first.state).toBe("published");
  expect(
    (
      await storage.planConversations(
        { sources: [{ sessionKey: input.sessionKey, updatedAt: input.through }] },
        access,
      )
    ).pending,
  ).toEqual([input.sessionKey]);
  expect(
    await storage.finishConversation(input, access, input.through, false, window, attributions),
  ).toMatchObject({
    state: "published",
    alreadyPublished: true,
    requestId: first.requestId,
  });
  const next = {
    ...input,
    lessons: [{ kind: "fact" as const, text: "The sail is white.", excerpt: "The sail is white." }],
  };
  const secondWindow = { ...window, start: 40, end: 80, previousRequestId: first.requestId };
  await expect(
    f.stopAt("after-accept").finishConversation(next, access, input.through, false, secondWindow),
  ).rejects.toThrow("interrupted");
  const recovered = await storage.finishConversation(
    next,
    access,
    input.through,
    false,
    secondWindow,
  );
  expect(recovered.state).toBe("published");
  expect(recovered.requestId).not.toBe(first.requestId);
  expect(
    (
      await storage.planConversations(
        { sources: [{ sessionKey: input.sessionKey, updatedAt: input.through }] },
        access,
      )
    ).pending,
  ).toEqual([input.sessionKey]);
  const final = await storage.finishConversation(
    { ...input, lessons: [] },
    access,
    input.through,
    false,
    { ...window, start: 80, end: 80, complete: true, previousRequestId: recovered.requestId },
  );
  expect(final.state).toBe("published");
  expect(
    (await storage.historyImportProgress({ sourcePath: input.sessionKey }, access)).published,
  ).toMatchObject({
    requestId: final.requestId,
    sourceWindow: {
      complete: true,
      start: 80,
      end: 80,
      prefixHash: window.prefixHash,
      previousRequestId: recovered.requestId,
    },
  });
  expect((await f.service.records_detail({ kind: "claim" }, f.owner)).total).toBe(2);
  await expect(
    storage.finishConversation(input, access, input.through, false, {
      ...window,
      revision: "sqlite:second",
    }),
  ).rejects.toThrow("History continuation changed");
  await expect(
    storage.finishConversation(next, access, input.through, false, {
      ...window,
      revision: "sqlite:second",
      start: 40,
      end: 120,
      previousRequestId: final.requestId,
    }),
  ).rejects.toThrow("History continuation changed");
  expect(
    (await storage.historyImportProgress({ sourcePath: input.sessionKey }, access)).published
      ?.requestId,
  ).toBe(final.requestId);
  expect((await f.service.records_detail({ kind: "claim" }, f.owner)).total).toBe(2);
});

it.each([
  ["attachment-after-link", "edit"],
  ["attachment-after-receipt", "edit"],
  ["attachment-after-link", "dangling symlink"],
  ["attachment-before-receipt", "damaged descriptor"],
  ["attachment-after-receipt", "restored excerpt"],
])(
  "retries an unpublished conversation after %s without overwriting a local %s",
  async (stage, change) => {
    const f = await fixture();
    const text = "The harbor office opens on Monday.";
    const input = {
      sessionKey: "agent:main:harbor",
      through: 1_800_000_000_000,
      lessons: [{ kind: "fact" as const, text, excerpt: text }],
    };
    await expect(
      f.stopAt(stage).finishConversation(input, accessFor(f.owner, true)),
    ).rejects.toThrow("interrupted");
    const files = f.files();
    const artifact = (suffix: string) =>
      path.join(
        f.root,
        "private",
        "artifacts",
        files.find((p) => p.endsWith(suffix))!,
      );
    const original = artifact("excerpt.txt");
    const file = change === "damaged descriptor" ? artifact(".json") : original;
    if (file !== original) {
      await unlink(original);
    }
    if (change === "dangling symlink") {
      await unlink(file);
      await symlink("missing", file);
    } else {
      await writeFile(file, "external edit");
    }
    if (change === "restored excerpt") {
      await expect(
        f.stopAt("attachment-after-chunk").finishConversation(input, accessFor(f.owner, true)),
      ).rejects.toThrow("interrupted");
      expect(f.retainedChunks()).toBe(1);
      await writeFile(original, text);
    }
    const saved = await f.service.finish_conversation(input, f.owner);
    const claim = await f.record(saved.items![1]!.id);
    expect(claim.evidence?.[0]).toMatchObject({ verified: true, excerpt: text });
    if (file !== original) {
      await expect(readFile(original)).rejects.toMatchObject({ code: "ENOENT" });
    }
    if (change === "dangling symlink") {
      expect(await readlink(file)).toBe("missing");
    } else {
      expect(await readFile(file, "utf8")).toBe(
        change === "restored excerpt" ? text : "external edit",
      );
    }
    expect(f.retainedChunks()).toBe(0);
  },
);

it("asks for the source capitalization when a quoted passage starts mid-sentence", async () => {
  const f = await fixture();
  const message = "Please remember that my preferred color is green.";
  const context = withUserMessage(f.owner, message);
  const input = {
    attribution: "User",
    excerpt: "My preferred color is green.",
    items: [{ kind: "preference", text: "Preferred color is green." }],
  } satisfies RememberInput;
  await expect(f.service.remember(input, context)).rejects.toThrow(/preserving capitalization/);
  const saved = await f.service.remember(
    { ...input, excerpt: "my preferred color is green." },
    context,
  );
  expect(saved.items[0]?.status).toBe("inserted");
});

it("remember links a claim to a uniquely matching page and cites the retained excerpt", async () => {
  const f = await fixture();
  const project = await f.page("Garden Pilot", { aliases: ["pilot"] });
  const text = `${"A".repeat(198)}😀 trailer`;
  const out = await f.remember([{ text, kind: "decision", subject: "pilot" }], { excerpt: text });
  expect(Check(contract.operations.remember.output, out)).toBeTruthy();
  expect(out.receipt!.state).toBe("published");
  expect(out.items.map((i) => [i.status, i.subject, i.subjectId])).toStrictEqual([
    ["inserted", "attached", project.id],
  ]);
  const read = await f.record(out.items[0]!.id);
  expect(read.record!.title).toBe(`${"A".repeat(198)}…`);
  expect(read.record!.metadata!.entities).toStrictEqual([project.id]);
  expect(read.record!.metadata!.claim_kind).toBe("decision");
  expect(read.record!.metadata!.assertion_origin).toBe("source");
  expect(read.evidence![0]!.verified).toBe(true);
  const claims = await f.service.connections_detail(
    { id: project.id, direction: "claims" },
    f.owner,
  );
  expect(claims.connections[0]).toMatchObject({ id: out.items[0]!.id });
});

it("remember replays an accepted request once and rejects changed payloads", async () => {
  const f = await fixture();
  await f.page("Garden Pilot");
  const requestId = randomUUID();
  const items: RememberItems = [
    { text: "Prefers short replies.", kind: "preference", subject: "Garden Pilot" },
  ];
  const storage = f.stopAt("after-accept");
  const input = archiveRequest("\uFEFFI prefer short replies.", items, requestId);
  await expect(storage.remember(input, accessFor(f.owner, true), "agent")).rejects.toThrow(
    "interrupted",
  );
  const receipt = async () =>
    (await f.service.mutation({ requestId, includeFiles: false }, f.owner)).receipt!;
  const before = await receipt();
  expect(before.state).toBe("accepted");
  const changed = () => f.remember([{ text: "Changed.", kind: "fact" }], { requestId });
  await expect(changed()).rejects.toThrow(/different payload/);
  expect(await receipt()).toStrictEqual(before);
  const replay = await createKnowledgeService(f.api).remember(input, f.owner);
  expect(replay.receipt!.state).toBe("published");
  expect(replay.receipt!.requestId).toBe(requestId);
  const { evidence } = await f.record(replay.items[0]!.id);
  expect(evidence!.map((e) => e.verified)).toStrictEqual([true]);
  expect((await f.retry(input)).items).toStrictEqual(replay.items);
  for (const change of [
    { items: [...items, { text: "Ships Friday.", kind: "commitment" as const }] },
    { excerpt: "A different supporting excerpt." },
    { attribution: "Another synthetic speaker" },
    { items: [{ ...items[0]!, text: "  PREFERS short replies. " }] },
    { items: [{ ...items[0]!, origin: "user_belief" as const }] },
    { items: [{ ...items[0]!, occurred_at: "2026-10-18" }] },
    { items: [{ ...items[0]!, about: "Different context" }] },
  ]) {
    await expect(f.retry({ ...input, ...change })).rejects.toThrow(/different payload/);
  }
  expect(await receipt()).toStrictEqual(replay.receipt);
  expect((await f.service.records_detail({ kind: "claim" }, f.owner)).total).toBe(1);
  await expect(changed()).rejects.toThrow(/different payload/);
  const again = await f.remember([
    { text: "  prefers SHORT   replies. ", kind: "preference", subject: "garden pilot" },
    { text: "Ships Friday.", kind: "commitment" },
    { text: "ships friday.", kind: "commitment" },
  ]);
  expect(again.items.map((i) => i.status)).toStrictEqual(["duplicate", "inserted", "duplicate"]);
  expect(again.items[0]!.id).toBe(replay.items[0]!.id);
  expect(again.items[2]!.id).toBe(again.items[1]!.id);
  expect((await f.service.records_detail({ kind: "claim" }, f.owner)).total).toBe(2);
  const none = await f.remember(items);
  expect(none.receipt).toBe(null);
  expect(none.items[0]!.status).toBe("duplicate");
});

it("remember preserves different assertion dates and origins within calls and against saved claims", async () => {
  const f = await fixture();
  const pairs: [
    string,
    Partial<RememberInput["items"][number]>,
    Partial<RememberInput["items"][number]>,
  ][] = [
    ["occurrence", { occurred_at: "2026-11-01" }, { occurred_at: "2026-11-02" }],
    ["due", { due_at: "2026-11-02" }, { due_at: "2026-11-04T09:00:00+11:00" }],
    ["validity", { valid_from: "2020-01-01T00:00:00Z" }, { valid_from: "2021-01-01T00:00:00Z" }],
    ["expiry", { expires_at: "2098-01-01T00:00:00Z" }, { expires_at: "2099-01-01T00:00:00Z" }],
    ["origin", { origin: "source" }, { origin: "user_belief" }],
    ["precision", { occurred_at: "2026-11-01" }, { occurred_at: "2026-11-01T00:00:00Z" }],
    ["unknown occurrence", {}, { occurred_at: "2026-11-01" }],
    ["unknown due", {}, { due_at: "2026-11-02" }],
  ];
  const items: RememberItems = pairs.flatMap(([name, left, right]) =>
    [left, right].map((fields) =>
      Object.assign({ text: "Historical " + name + ".", kind: "commitment" as const }, fields),
    ),
  );
  items.push(
    { text: "Default source origin.", kind: "fact" },
    { text: "default SOURCE origin.", kind: "fact", origin: "source" },
  );
  const saved = await f.remember(items);
  for (let n = 0; n < pairs.length * 2; n++) {
    expect(saved.items[n]!.status).toBe("inserted");
    const metadata = (await f.record(saved.items[n]!.id)).record!.metadata!;
    const { origin, ...dates } = items[n]!;
    for (const field of ["occurred_at", "due_at", "valid_from", "expires_at"] as const) {
      expect(metadata[field]).toBe(dates[field]);
    }
    expect(metadata.assertion_origin).toBe(origin ?? "source");
    if (n % 2 === 1) {
      expect(saved.items[n]!.id).not.toBe(saved.items[n - 1]!.id);
    }
  }
  expect(saved.items.at(-1)!.status).toBe("duplicate");
  expect(saved.items.at(-1)!.id).toBe(saved.items.at(-2)!.id);
  const month = { kind: "event", text: "The workshop opened.", occurred_at: "2025-01" };
  const same = await f.remember([month, month], { excerpt: "Workshop\0minutes" });
  expect(same.items.map((i) => i.status)).toEqual(["inserted", "duplicate"]);
  expect(same.items[1]!.id).toBe(same.items[0]!.id);

  const repeated = await f.remember(items);
  expect(repeated.receipt).toBe(null);
  expect(repeated.items.map((i) => i.status)).toStrictEqual(items.map(() => "duplicate"));
  expect(repeated.items.map((i) => i.id)).toStrictEqual(saved.items.map((i) => i.id));
});

it("remember rejects agent inference and oversized excerpts and replays a host flush", async () => {
  const f = await fixture();
  await expect(
    f.remember([{ text: "Seems tired.", kind: "belief", origin: "agent_inference" }]),
  ).rejects.toThrow();
  await expect(
    f.remember([{ text: "Big.", kind: "fact" }], { excerpt: "x".repeat(17 * 1024) }),
  ).rejects.toThrow();
  const flush = { ...f.owner, tool: { ...f.owner.tool, memoryFlush: { flushId: "flush-1" } } };
  const input: RememberInput = {
    attribution: "flush",
    excerpt: "User: keep it.",
    items: [{ text: "Keep it.", kind: "preference" }],
  };
  const readOnly = createKnowledgeService({
    ...f.api,
    pluginConfig: { ...f.api.pluginConfig, writesEnabled: false },
  });
  await expect(readOnly.remember(input, f.owner)).rejects.toThrow(
    "Knowledge writes are disabled. This call used request ID",
  );
  flush.tool.resolveUserMessageExcerpt = (excerpt: string) =>
    excerpt === input.excerpt ? excerpt : undefined;
  const saved = await f.service.remember(input, flush),
    retried = await f.service.remember(input, flush);
  expect(saved.items[0]!.status).toBe("inserted");
  expect(retried.items).toStrictEqual(saved.items);
});

it("named and omitted subjects never guess competing names or create pages", async () => {
  const f = await fixture();
  const pilot = await f.page("Garden Pilot"),
    alice = await f.page("Alice Example", { type: "person" });
  await f.page("Weekly Sync", { type: "meeting" });
  const a = await f.page("Atlas"),
    b = await f.page("Atlas", { type: "person" });
  const pages = (await f.service.records_detail({ kind: "page" }, f.owner)).total;
  const out = await f.remember([
    { text: "Atlas launched.", kind: "event", subject: "Atlas", occurred_at: "2026-10-18" },
    { text: "Nimbus is paused.", kind: "fact", subject: "Nimbus" },
    { text: "Garden Pilot hired a CFO.", kind: "event" },
    { text: "Decided Garden Pilot uses link-only placement.", kind: "decision" },
    { text: "Met Alice Example for coffee.", kind: "event" },
    { text: "Garden Pilot slipped a week in Weekly Sync.", kind: "event" },
    { text: "Nimbus copied Garden Pilot pricing.", kind: "fact" },
    { text: "Alice prefers mornings.", kind: "preference" },
    { text: "Alice Example and Garden Pilot signed.", kind: "event" },
    { text: "Ships on Friday.", kind: "commitment" },
    { text: "Garden Pilot is paused.", kind: "fact", infer_subject: false },
  ]);
  expect(out.items.map((i) => [i.subject, i.subjectId])).toStrictEqual([
    ["ambiguous", undefined],
    ["missing", undefined],
    ["inferred", pilot.id],
    ["inferred", pilot.id],
    ["inferred", alice.id],
    ["inferred", pilot.id],
    ...Array.from({ length: 5 }, () => ["none", undefined]),
  ]);
  expect(out.items[0]!.candidates!.map((c) => c.id).toSorted(defaultOrder)).toStrictEqual(
    [a.id, b.id].toSorted(defaultOrder),
  );
  expect((await f.service.records_detail({ kind: "page" }, f.owner)).total).toBe(pages);
  expect((await f.record(out.items[1]!.id)).record!.metadata!.entities).toBe(undefined);
  expect((await f.record(out.items[0]!.id)).record!.metadata!.occurred_at).toBe("2026-10-18");
  expect(out.message).toMatch(/2 unlinked/);
  const read = (await f.record(out.items[2]!.id)).record!.metadata;
  expect(read!.entities).toStrictEqual([pilot.id]);
  expect((await f.record(out.items[6]!.id)).record!.metadata!.entities).toBe(undefined);
  expect(out.message).toMatch(/4 linked by inference/);
});

type RememberItems = RememberInput["items"];
function archiveRequest(excerpt: string, items: RememberItems, requestId: string = randomUUID()) {
  return { requestId, attribution: "Workshop", excerpt, items };
}

it("requires explicit receipt recovery when a legacy batch omitted an assertion", async () => {
  const f = await fixture();
  const flushId = "released-remember-flush";
  const claim = { text: "Ships Friday.", kind: "commitment" as const };
  const input = archiveRequest(
    "Ships Friday, first on November 1 then on November 2.",
    [
      { ...claim, occurred_at: "2026-11-01" },
      { ...claim, occurred_at: "2026-11-02" },
    ],
    deriveMemoryFlushRequestId(flushId, "Ships Friday.\nShips Friday."),
  );
  const receipt = await retainedRememberBatch(f, input);
  const changedDates = [input.items[0]!, { ...input.items[1]!, occurred_at: "2026-11-03" }];
  await expect(f.retry({ ...input, requestId: undefined }, flushId)).rejects.toThrow(
    receipt.requestId,
  );
  f.owner.tool.resolveUserMessageExcerpt = (excerpt: string) =>
    excerpt === input.excerpt ? excerpt : undefined;
  const fresh = await f.retry({
    ...input,
    requestId: randomUUID(),
    items: changedDates,
  });
  expect(fresh.items.map((item) => item.status)).toEqual(["duplicate", "inserted"]);
  expect((await f.record(fresh.items[1]!.id)).record?.metadata?.occurred_at).toBe("2026-11-03");
  await f.withdraw(receipt, "Original withdrawn.");
  await expect(f.retry({ ...input, items: changedDates })).rejects.toThrow(/knowledge_resume/);
  expect(await f.resume(receipt.requestId)).toEqual(receipt);
});

it("does not substitute a replacement for an unrecorded external duplicate in a legacy flush", async () => {
  const f = await fixture();
  const a = await f.page("Atlas A"),
    b = await f.page("Atlas B", { aliases: ["Shoreline"] });
  const existing = { kind: "fact" as const, text: "The banner is green.", subject: "Shoreline" };
  const first = await f.remember([existing], { excerpt: existing.text });
  const flushId = "old-mixed-save";
  const newClaim = { ...existing, subject: a.id };
  const input = archiveRequest(
    newClaim.text + " " + existing.text,
    [newClaim, existing],
    deriveMemoryFlushRequestId(flushId, [newClaim.text, existing.text].join("\n")),
  );
  const old = await retainedRememberBatch(f, input, rememberIntent(input), a.id);
  await f.withdraw(first.receipt!, "Banner removed.");
  const replaced = await f.remember([existing], { excerpt: existing.text });
  expect(replaced.items[0]!.id).not.toBe(first.receipt!.id);
  expect(await f.retry({ ...input, requestId: undefined }, flushId)).toMatchObject({
    receipt: old,
    items: [],
  });
  expect(await f.retry(input)).toMatchObject({ receipt: old, items: [] });
  await f.withdraw(old, "Original insert withdrawn.");
  await f.page("Atlas B", { ...fence(b), aliases: [] });
  await f.page("Atlas A", { ...fence(a), aliases: ["Shoreline"] });
  expect(await f.retry(input)).toMatchObject({ receipt: old, items: [] });
  expect(await f.resume(old.requestId)).toEqual(old);
});

const rememberIntent = (input: RememberInput) =>
  digest(canonical({ operation: "remember", input }));

function archiveUpload(input: ReturnType<typeof archiveRequest>) {
  return {
    requestId: input.requestId,
    filename: "excerpt.txt",
    mediaType: "text/plain",
    attribution: input.attribution,
    offset: 0,
    data: Buffer.from(input.excerpt).toString("base64"),
    final: true,
  };
}

it.each(["attachment-after-chunk", "attachment-after-receipt", "implicit flush", "duplicate only"])(
  "recovers the original upload interrupted at %s before the claim batch",
  async (stop) => {
    const f = await fixture();
    const flushId = stop === "implicit flush" ? "interrupted-flush" : undefined;
    const text = "Blue door.";
    const input = archiveRequest(
      "The door is blue.",
      [{ kind: "fact", text }],
      flushId && deriveMemoryFlushRequestId(flushId, text),
    );
    const duplicate = stop === "duplicate only";
    if (duplicate) {
      await f.remember(input.items);
    }
    const barrier = duplicate
      ? "attachment-after-chunk"
      : flushId
        ? "attachment-after-receipt"
        : stop;
    const writer = f.stopAt(barrier);
    await expect(writer.attach(archiveUpload(input), accessFor(f.owner, true))).rejects.toThrow(
      "interrupted",
    );
    const before = duplicate ? f.files() : undefined;
    f.owner.tool.resolveUserMessageExcerpt = (excerpt: string) =>
      [input.excerpt, "Other bytes."].includes(excerpt) ? excerpt : undefined;
    const retry = (changes = {}) => f.retry({ ...input, ...changes });
    await expect(retry({ attribution: "Another speaker" })).rejects.toThrow(/different metadata/);
    await expect(retry({ excerpt: "Other bytes." })).rejects.toThrow(/differs/);
    const saved = flushId
      ? await f.retry({ ...input, requestId: undefined }, flushId)
      : await retry();
    if (duplicate) {
      expect(saved.items[0]?.status).toBe("duplicate");
      expect(f.files()).toEqual(before);
      return;
    }
    expect((await f.record(saved.items[0]!.id)).evidence?.[0]).toMatchObject({
      verified: true,
      path: `artifacts/${input.requestId}/excerpt.txt`,
    });
  },
);

async function retainedRememberBatch(
  f: Awaited<ReturnType<typeof fixture>>,
  input: ReturnType<typeof archiveRequest>,
  intent?: string,
  subjectId?: string,
  storage = new KnowledgeStorage(f.config),
) {
  const access = accessFor(f.owner, true);
  const upload = await storage.attach(archiveUpload(input), access);
  const evidence = { ...upload.evidence!, start_line: 1, end_line: 1 };
  const payload = claimPayload(
    input.items[0]!,
    { subject: subjectId ? "attached" : "none", subjectId },
    evidence,
    input.attribution,
  );
  const vaultStatus = await f.service.status({}, f.owner);
  return storage.batch(
    {
      requestId: input.requestId,
      expectedVaultId: f.config.vaultId,
      expectedOntologyFingerprint: vaultStatus.ontologyFingerprint,
      items: [{ key: "i0", kind: "claim", input: payload }],
    },
    access,
    "agent",
    intent ? { intent } : undefined,
  );
}

it("requires explicit resume before publishing a legacy batch with unverifiable subjects", async () => {
  const f = await fixture();
  const atlas = await f.page("Atlas");
  const beacon = await f.page("Beacon");
  const item = { kind: "fact" as const, text: "The workshop opens.", subject: atlas.id };
  const input = archiveRequest(item.text, [item]);
  await expect(
    retainedRememberBatch(f, input, undefined, atlas.id, f.stopAt("after-accept")),
  ).rejects.toThrow("interrupted");
  const read = async () =>
    (await f.service.mutation({ requestId: input.requestId, includeFiles: false }, f.owner))
      .receipt;
  const accepted = await read();
  expect(accepted?.state).toBe("accepted");
  await expect(f.retry({ ...input, items: [{ ...item, subject: beacon.id }] })).rejects.toThrow(
    /accepted.*knowledge_resume/,
  );
  expect(await read()).toEqual(accepted);
  const published = await f.resume(input.requestId);
  expect(published.state).toBe("published");
  expect(await f.retry(input)).toMatchObject({ receipt: published, items: [] });
});

it.each([false, true])(
  "recovers only the archived batch receipt (originally linked: %s)",
  async (linked) => {
    const f = await fixture();
    const page = linked ? await f.page("Atlas") : undefined;
    const item = { kind: "fact" as const, text: "The window opens.", subject: page?.id ?? "Atlas" };
    const input = archiveRequest(item.text, [item]);
    const receipt = await retainedRememberBatch(f, input, undefined, page?.id);
    await f.page("Atlas");
    const retry = (items: RememberItems) => f.retry({ ...input, items });
    const archived = { receipt, items: [] };
    expect(await retry([{ kind: "fact", text: item.text, infer_subject: false }])).toMatchObject(
      archived,
    );
    expect(await retry([item])).toMatchObject(archived);
    await expect(retry([item, { kind: "fact", text: "An unrelated claim." }])).rejects.toThrow(
      /knowledge_resume/,
    );
    await expect(retry([{ ...item, text: "Another fact." }])).rejects.toThrow(/different payload/);
  },
);

it("replays normalized duplicates from a full-intent legacy receipt", async () => {
  const f = await fixture();
  const input = archiveRequest("Ships Friday.", [
    { kind: "fact", text: "Ships Friday." },
    { kind: "fact", text: "  SHIPS Friday. " },
    { kind: "fact", text: "ships friday.", infer_subject: false },
  ]);
  const receipt = await retainedRememberBatch(f, input, rememberIntent(input));
  expect((await f.retry(input)).items).toEqual([
    { status: "inserted", id: receipt.id, subject: "none" },
    { status: "duplicate", id: receipt.id, subject: "none" },
    { status: "duplicate", id: receipt.id, subject: "none" },
  ]);
});

it("replays shipped prefixed remember receipts without relaxing changed retries", async () => {
  const f = await fixture();
  const subject = await f.page("Cedar project");
  const flushId = "accepted-flush";
  const input = archiveRequest(
    "Ships Friday.",
    [{ text: "Ships Friday.", kind: "commitment", subject: subject.id, occurred_at: "2026-11-01" }],
    deriveMemoryFlushRequestId(flushId, "Ships Friday."),
  );
  const prefixed = "remember:" + rememberIntent(input);
  const receipt = await retainedRememberBatch(f, input, prefixed, subject.id);
  const replay = await f.retry(input);
  expect(replay.receipt).toStrictEqual(receipt);
  await f.withdraw(receipt, "Superseded.");
  expect(await f.retry(input)).toEqual(replay);
  await f.withdraw(subject, "Project withdrawn.");
  expect(await f.retry({ ...input, requestId: undefined }, flushId)).toEqual(replay);
  expect(replay.items[0]).toMatchObject({
    id: receipt.id,
    subject: "attached",
    subjectId: subject.id,
  });
  expect(await f.resume(receipt.requestId)).toEqual(receipt);

  const changed = [{ ...input.items[0]!, occurred_at: "2026-11-02" }];
  for (const change of [
    { excerpt: "Other bytes" },
    { attribution: "Other speaker" },
    { items: changed },
  ]) {
    await expect(f.retry({ ...input, ...change })).rejects.toThrow(/different payload/);
  }
  expect((await f.service.records_detail({ kind: "claim" }, f.owner)).total).toBe(0);
});

it("does not accept a duplicate-only remember canceled after its vault scan", async () => {
  const f = await fixture();
  const item = { kind: "fact" as const, text: "The Maple report is due." };
  await f.remember([item]);
  const checkpoints = new SqliteIdentityStore(f.config.statePath);
  const storage = new KnowledgeStorage(f.config, checkpoints);
  const controller = new AbortController();
  const access = accessFor({ ...f.owner, signal: controller.signal }, true);
  const run = storage.run.bind(storage);
  const lookup = checkpoints.lookup.bind(checkpoints);
  storage.run = (current, operation) =>
    run(current, async (vault) => {
      const result = await operation(vault);
      checkpoints.lookup = async (key) => {
        const manifest = await lookup(key);
        controller.abort(new Error("Canceled before duplicate journal acceptance."));
        return manifest;
      };
      return result;
    });
  const input = archiveRequest(item.text, [item]);
  await expect(storage.remember(input, access, "agent")).rejects.toThrow(
    "Canceled before duplicate journal acceptance.",
  );
  const history = await f.service.history({ limit: 25 }, f.owner);
  expect(history.mutations.map((row) => row.requestId)).not.toContain(input.requestId);
});

it("recovers the original legacy flush receipt when its named subject was unlinked", async () => {
  const f = await fixture();
  const flushId = "unlinked-legacy-flush";
  const text = "The ledger is blue.";
  const input = archiveRequest(
    text,
    [{ kind: "fact", text, subject: "Atlas", about: "Atlas" }],
    deriveMemoryFlushRequestId(flushId, text),
  );
  const old = await retainedRememberBatch(f, input, rememberIntent(input));
  const retry = () => f.retry({ ...input, requestId: undefined }, flushId);
  const north = await f.page("Atlas North", { aliases: ["Atlas"] });
  await f.service.relink({}, f.owner);
  expect((await f.record(old.id)).record?.metadata?.entities).toEqual([north.id]);
  expect(await retry()).toMatchObject({ receipt: old, items: [] });
  await f.page("Atlas South", { aliases: ["Atlas"] });
  expect(await retry()).toMatchObject({ receipt: old, items: [] });
  expect(await f.resume(old.requestId)).toEqual(old);
});

it("returns the winning duplicate when another writer accepts a planned insert", async () => {
  const f = await fixture();
  const text = "The workshop opens Tuesday.";
  const input = archiveRequest(text, [{ kind: "fact", text }]);
  const writer = new KnowledgeStorage(f.config);
  const scan = writer.run.bind(writer);
  let winner: Awaited<ReturnType<typeof writer.remember>> | undefined;
  let originalFiles: string[] = [];
  writer.run = async (access, operation) => {
    const planned = await scan(access, operation);
    f.owner.tool.resolveUserMessageExcerpt = (excerpt: string) =>
      excerpt === text ? excerpt : undefined;
    await f.service.remember({ ...input, requestId: randomUUID() }, f.owner);
    winner = await f.retry(input);
    originalFiles = f.files();
    return planned;
  };
  const result = await writer.remember(input, accessFor(f.owner, true), "agent");
  expect(result.items[0]?.status).toBe("duplicate");
  expect(result).toEqual(winner);
  expect(f.files()).toEqual(originalFiles);
});
