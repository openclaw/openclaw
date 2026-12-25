import { randomUUID } from "node:crypto";
import { copyFile, readFile, readlink, symlink, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { listDirectoryTreeStrictSync } from "openclaw/plugin-sdk/file-access-runtime";
import * as memoryHistory from "openclaw/plugin-sdk/memory-host-search";
import { Check } from "typebox/value";
import { expect, it, vi } from "vitest";
import { contract } from "./contract.js";
import { SqliteIdentityStore } from "./identity-store.js";
import { importMemoryHistorySource } from "./memory-history-import.js";
import { deriveMemoryFlushRequestId } from "./publication-request-id.js";
import type { RememberInput } from "./remember-contract.js";
import { claimPayload } from "./remember.js";
import { createKnowledgeService } from "./service.js";
import type { ConversationSourceWindow } from "./storage-conversations.js";
import { canonical } from "./storage-types.js";
import { KnowledgeStorage } from "./storage.js";
import { StoreRuntime } from "./store-runtime.js";
import {
  accessFor,
  afterTest,
  defaultOrder,
  type HostApiOptions,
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

async function historyFixture(
  lines: string[],
  sourcePath = "sessions/main/harbor.jsonl",
  options: HostApiOptions = {},
) {
  const f = await fixture(options);
  f.owner.tool.sessionKey = "agent:main:history-import";
  const state: {
    lines: string[];
    timestamps?: number[];
    sessionKey?: string;
    revision: string;
    provenance: "owner" | "untrusted";
    stop?: (window: ConversationSourceWindow) => boolean;
    stopStage?: string | RegExp;
    afterModel?: () => void;
  } = {
    lines,
    revision: "sqlite:first",
    provenance: "owner",
  };
  const controller = new AbortController();
  const access = { ...accessFor(f.owner, true), signal: controller.signal };
  let config = f.config;
  const runtimeFor = () => {
    const runtime = new StoreRuntime(config);
    const original = runtime.client.call.bind(runtime.client);
    const calls = vi.spyOn(runtime.client, "call");
    calls.mockImplementation(async (op, caller, ...args) => {
      const input = args[0];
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
    for (let start = 0; start < state.lines.length; start += 7) {
      const pageLines = state.lines.slice(start, start + 7);
      const provenance = {
        originClass: state.provenance,
        sessionKind: "interactive" as const,
        observedAt: 1_800_000_000_000,
      };
      await onPage({
        startLine: start + 1,
        lines: pageLines,
        lineMap: pageLines.map((_, i) => start + i + 2),
        messageTimestampsMs: pageLines.map(
          (_, i) => state.timestamps?.[start + i] ?? 1_800_000_000_000,
        ),
        lineProvenance: pageLines.map(() => provenance),
      });
    }
    return { lineCount: state.lines.length };
  });
  const reader = vi.spyOn(memoryHistory, "openMemoryHistoryReader");
  const sourceReader: memoryHistory.MemoryHistoryReader = {
    close() {},
    assertCurrent: () => access.signal.throwIfAborted(),
    listSources: async () => [sourcePath],
    isEligible: async () => true,
    open: async (sourceId) => {
      const revision = state.revision;
      const assertUnchanged = async () => {
        if (revision !== state.revision) {
          throw new Error("The selected history source changed.");
        }
      };
      return {
        ...(state.sessionKey
          ? { conversation: { sessionKey: state.sessionKey, updatedAt: 1_800_000_000_001 } }
          : {}),
        reference: { providerId: "memory-core", id: sourceId, revision },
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
  const recoveryReader = vi
    .spyOn(memoryHistory, "openMemoryHistoryRecovery")
    .mockImplementation(async () => {
      let open = true;
      return {
        ...sourceReader,
        close() {
          open = false;
        },
        assertCurrent() {
          sourceReader.assertCurrent();
          if (!open) {
            throw new Error("Memory request ended");
          }
        },
      };
    });
  afterTest(() => recoveryReader.mockRestore());
  const complete = vi.fn<typeof f.api.runtime.llm.complete>(async (input) => {
    const prompt: { fragments: { text: string }[] } = JSON.parse(input.messages[0]!.content);
    state.afterModel?.();
    return {
      text: JSON.stringify({
        lessons: prompt.fragments.map((fragment, i) => ({
          fragment: i,
          kind: "fact",
          text: `Fact: ${fragment.text.slice(0, 90)}`,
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
    sourcePath,
    access,
    controller,
    sourceReader,
    get runtime() {
      return runtime;
    },
    run: () => importMemoryHistorySource({ api: f.api, tool: f.owner.tool, runtime, access }),
    progress: () => runtime.client.call("historyImportProgress", access),
    claims: () => runtime.client.call("records", access, { kind: "claim" }),
    async reopen() {
      await runtime.retire();
      const statePath = path.join(tempDirs.make("knowledge-history-copy-"), "state.sqlite");
      await copyFile(config.statePath, statePath);
      config = { ...config, statePath };
      runtime = runtimeFor();
      return config;
    },
  };
}

it.each([true, false])(
  "uses only this chat’s existing Scribe cursor without losing newer or undated lines (matched=%s)",
  async (matched) => {
    const stamp = 1_800_000_000_000;
    const lines = [
      "User: Previously reviewed greeting.",
      "User: Print 25 programmes by 10 January 2027.",
      "User: Keep the green notebook.",
      "User: The undated sail is white.",
    ];
    const f = await historyFixture(lines);
    const key = "agent:main:previously-read";
    f.state.sessionKey = matched ? key : "agent:main:unread";
    f.state.timestamps = [stamp - 1, stamp, stamp + 1, 0];
    await f.runtime.client.call("finishConversation", f.access, {
      input: {
        sessionKey: key,
        through: stamp,
        lessons: [
          {
            kind: "commitment",
            text: lines[1]!,
            excerpt: lines[1]!,
            due_at: "2027-01-10",
          },
        ],
      },
      listedAt: stamp,
      recoverOnly: false,
    });
    await expect(f.run()).resolves.toEqual({ complete: true });
    const prompt: { fragments: { text: string }[] } = JSON.parse(
      f.complete.mock.calls[0]![0].messages[0]!.content,
    );
    expect(prompt.fragments.map((line) => line.text)).toEqual(
      (matched ? lines.slice(2) : lines).map((line) => line + "\n"),
    );
    const claims = await f.claims();
    const learned = claims.records.find((row) => row.title.includes("green notebook"))!;
    const detail = await f.record(learned.id);
    const attribution = detail.record!.metadata!.attribution!;
    const locator = JSON.parse(attribution.slice(attribution.indexOf("{")));
    expect(locator.excerptStart).toBe(lines[0]!.length + lines[1]!.length + 2);
    f.complete.mockClear();
    await expect(f.run()).resolves.toEqual({ complete: true });
    expect(f.complete).not.toHaveBeenCalled();
    expect((await f.claims()).records).toHaveLength(claims.records.length);
  },
);

it("keeps history admission alive until manual publication settles", async () => {
  const f = await historyFixture(["User: The harbor is blue."]);
  f.state.stop = () => true;
  await expect(f.run()).rejects.toThrow("interrupted");
  const requestId = (await f.progress()).pendingRequestId!;
  await expect(f.service.resume({ requestId }, f.owner)).resolves.toMatchObject({
    requestId,
    state: "published",
  });
  expect((await f.claims()).records).toHaveLength(1);
  expect(f.complete).toHaveBeenCalledOnce();
});

it.each(["text", "provenance"])(
  "rejects changed published %s instead of relearning the source (fake model control flow)",
  async (change) => {
    const f = await historyFixture(["User: The harbor is blue."]);
    await f.run();
    const saved = (await f.progress()).sources?.[f.sourcePath];
    if (change === "text") {
      f.state.lines[0] = "User: The harbor is green.";
    } else {
      f.state.provenance = "untrusted";
    }
    f.state.revision = "sqlite:changed";
    f.complete.mockClear();
    await expect(f.run()).resolves.toEqual({ complete: false });
    expect(f.complete).not.toHaveBeenCalled();
    expect((await f.progress()).sources?.[f.sourcePath]).toEqual(saved);
  },
);

it.each(["source changed", "cancelled", "access lost"])(
  "does not complete %s history (fake model control flow)",
  async (failure) => {
    const f = await historyFixture(Array.from({ length: 25 }, (_, i) => `User: Harbor fact ${i}.`));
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
    if (failure === "source changed") {
      await expect(f.run()).resolves.toEqual({ complete: false });
    } else {
      await expect(f.run()).rejects.toThrow(failure);
    }
    f.owner.tool.assertInvocationCurrent = assertInvocationCurrent;
    const storage = new KnowledgeStorage(f.config);
    const progress = await storage.historyImportProgress(accessFor(f.owner, true));
    expect(progress.pendingRequestId).toBeUndefined();
    expect(progress.sources?.[f.sourcePath]?.sourceWindow.complete).toBe(false);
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

it("retains paid history lessons for their shared-store owner and preserves normal receipts (fake model control flow)", async () => {
  const f = await historyFixture(["User: The harbor is blue."], undefined, {
    agents: ["main", "research"],
    stores: { team: { agents: ["main", "research"] } },
    binding: "named:team",
  });
  const normal = { sessionKey: "agent:main:normal", through: 1_800_000_000_000, lessons: [] };
  const storage = f.stopAt("after-accept");
  await expect(
    storage.finishConversation(
      { ...normal, sessionKey: "sessions/other/harbor.jsonl" },
      f.access,
      undefined,
      false,
      { revision: "sqlite:foreign", start: 0, end: 0, prefixHash: digest(""), complete: true },
    ),
  ).rejects.toThrow("private, fully read conversation");
  await expect(storage.finishConversation(normal, f.access)).rejects.toThrow("interrupted");
  const pendingNormal = storage.history(f.access, {}).mutations[0]!;
  await expect(f.run()).rejects.toThrow("publication pending or conflicted");
  expect(f.read).not.toHaveBeenCalled();
  expect(f.complete).not.toHaveBeenCalled();
  expect(storage.mutation(f.access, pendingNormal.requestId).receipt?.state).toBe("accepted");
  const normalReceipt = await f.runtime.client.call("resume", f.access, {
    requestId: pendingNormal.requestId,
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
  f.state.stopStage = /^before-install:private\/artifacts\/[^/]+\/excerpt\.txt$/u;
  await expect(f.run()).rejects.toThrow("interrupted");
  expect(digest(await readFile(path.join(f.root, "private", normalReceipt.path), "utf8"))).toBe(
    normalReceipt.hash,
  );
  const pending = (await f.progress()).pendingRequestId!;
  const retained = storage.mutation(f.access, pending).receipt;
  await expect(f.runtime.client.call("resume", f.access, { requestId: pending })).rejects.toThrow(
    "current permission",
  );
  {
    using _ = vi.spyOn(f.sourceReader, "isEligible").mockResolvedValue(false);
    await expect(f.run()).rejects.toThrow("source is excluded");
    await expect(f.service.resume({ requestId: pending }, f.owner)).rejects.toThrow(
      "source is excluded",
    );
    expect(storage.mutation(f.access, pending).receipt).toEqual(retained);
  }
  const other = toolContext(f.api, "research");
  other.tool.sessionKey = "agent:research:history-import";
  await expect(f.service.resume({ requestId: pending }, other)).rejects.toThrow("original agent");
  expect(storage.mutation(f.access, pending).receipt).toEqual(retained);
  const copied = await f.reopen();
  const copiedReader = new KnowledgeStorage(copied);
  const accepted = pending && copiedReader.mutation(f.access, pending).receipt;
  await expect(
    importMemoryHistorySource({
      api: f.api,
      tool: other.tool,
      runtime: f.runtime,
      access: accessFor(other, true),
    }),
  ).rejects.toThrow("publication pending or conflicted");
  expect(copiedReader.mutation(f.access, pending).receipt).toEqual(accepted);
  vi.spyOn(memoryHistory, "openMemoryHistoryReader").mockRejectedValueOnce(
    new Error("Current history grant refused"),
  );
  await expect(f.run()).rejects.toThrow("Current history grant refused");
  expect(copiedReader.mutation(f.access, pending).receipt).toEqual(accepted);
  {
    using _ = vi.spyOn(f.sourceReader, "open").mockRejectedValue(new Error("source unavailable"));
    await expect(f.run()).rejects.toThrow("source unavailable");
    expect(copiedReader.mutation(f.access, pending).receipt?.state).toBe("published");
  }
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
  const progress = (await f.progress()).sources![f.sourcePath]!;
  expect(progress.sourceWindow).toMatchObject({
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
  const completed = (await f.progress()).sources![f.sourcePath]!;
  expect(completed).toEqual(progress);
  expect(copiedReader.mutation(f.access, pending).receipt?.state).toBe("published");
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
  const tabbed = { ...legacy, sessionKey: "agent:main:tabbed" };
  const colon = { ...legacy, sessionKey: "agent:main:colon" };
  const period = { ...legacy, sessionKey: "agent:main:period" };
  const stamp = new Date(legacy.updatedAt).toISOString();
  await f.service.save_page(
    {
      requestId: randomUUID(),
      type: "note",
      title: "Knowledge scribe checkpoint · Learn from conversations",
      body: [
        `- Session \`${legacy.sessionKey}\` — ${stamp}`,
        `- Session \`${tabbed.sessionKey}\`\t${stamp}`,
        `${colon.sessionKey}:\t${stamp}`,
        `${period.sessionKey}.\t${stamp}`,
        "x".repeat(9400),
      ].join("\n"),
    },
    f.owner,
  );
  const updatedAt = input.through + 46;
  const sources = [{ sessionKey: input.sessionKey, updatedAt }];
  const newerListing = { sources: [{ sessionKey: input.sessionKey, updatedAt: updatedAt + 1 }] };
  f.owner.tool.toolBindings = { knowledge_finish_conversation: () => updatedAt };
  for (const previous of [legacy, tabbed, colon, period]) {
    expect(
      await f.service.plan_conversations({ sources: [...sources, previous] }, f.owner),
    ).toEqual({
      pending: [input.sessionKey],
      covered: [{ ...previous, through: previous.updatedAt }],
    });
    expect(
      await f.service.plan_conversations({ sources: [{ ...previous, updatedAt }] }, f.owner),
    ).toEqual({
      pending: [previous.sessionKey],
      covered: [],
      previousCursors: [{ sessionKey: previous.sessionKey, through: previous.updatedAt }],
    });
  }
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
  const reopened = createKnowledgeService(f.api);
  const previousCursors = [
    { sessionKey: input.sessionKey, through: input.through, recoverBoundary: true },
  ];
  f.owner.tool.toolBindings = {
    knowledge_conversation_inventory: () => ({
      sources: [],
      outstanding: [input.sessionKey],
      previousCursors,
      batchLimit: 7,
    }),
  };
  expect(await reopened.plan_conversations({ sources: [] }, f.owner)).toMatchObject({
    pending: [input.sessionKey],
    previousCursors,
  });
  f.owner.tool.toolBindings = { knowledge_finish_conversation: () => updatedAt + 1 };
  const again = await reopened.finish_conversation({ ...input, lessons: [] }, f.owner);
  const { checkpointReceipt, ...replay } = again;
  expect(replay).toEqual({ ...result, alreadyPublished: true });
  expect(checkpointReceipt?.items?.map((item) => item.key)).toEqual(["checkpoint"]);
  await expect(
    f.remember([{ kind: "fact", text: "A different claim." }], { requestId: result.requestId }),
  ).rejects.toThrow("different payload");
  expect(await reopened.plan_conversations(newerListing, f.owner)).toEqual({
    pending: [],
    covered: [{ ...coveredWindow, updatedAt: updatedAt + 1 }],
  });
  f.owner.tool.toolBindings = { knowledge_finish_conversation: () => "covered" };
  expect(await reopened.finish_conversation(input, f.owner)).toEqual(replay);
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
  const chats = Array.from({ length: 18 }, (_, i) => ({
    sessionKey: `agent:main:batch-${i}`,
    createdAt: updatedAt + i,
    updatedAt: updatedAt + i,
  }));
  for (const [start, end] of [
    [0, 8],
    [8, 16],
    [16, 18],
  ] as const) {
    if (start <= 9) {
      chats[9]!.updatedAt += 100;
    }
    const inventory = chats.slice(0, start === 0 ? 17 : 18).toReversed();
    f.owner.tool.toolBindings = {
      knowledge_conversation_inventory: () => ({ sources: inventory, batchLimit: 8 }),
      knowledge_finish_conversation: (key: string) =>
        inventory.find((row) => row.sessionKey === key)?.updatedAt,
    };
    const plan = await reopened.plan_conversations({ sources: [] }, f.owner);
    expect(plan.pending).toEqual(chats.slice(start, end).map((row) => row.sessionKey));
    expect(plan.remaining).toBe(inventory.length - end);
    for (const sessionKey of plan.pending) {
      await reopened.finish_conversation(
        { sessionKey, through: input.through, lessons: [] },
        f.owner,
      );
    }
  }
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
