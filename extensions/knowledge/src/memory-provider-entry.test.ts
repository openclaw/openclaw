import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, writeFile, readFile, symlink } from "node:fs/promises";
import path from "node:path";
import {
  createWorkspaceMemoryFileClient,
  registerAgentWorkspaceAccess,
} from "openclaw/plugin-sdk/agent-workspace-runtime";
import type { FeatureOperation } from "openclaw/plugin-sdk/feature-contract";
import { listMemoryFiles } from "openclaw/plugin-sdk/memory-core-host-engine-fs";
import { Check } from "typebox/value";
import { expect, it, onTestFinished } from "vitest";
import { contract } from "./contract.js";
import plugin from "./index.js";
import {
  dailyNoteClaims,
  memoryNoteExtraction,
  selectedMemoryFilePage,
} from "./memory-import-sources.js";
import { memoryFixture } from "./memory-provider.test-support.js";
import { deriveMemoryFlushRequestId } from "./publication-request-id.js";
import {
  hostApi,
  sessionActions,
  stopAtTestEnd,
  useTestTempDirs,
  defaultOrder,
} from "./test-support.js";
import { captureToolFactories } from "./tool-results.test-support.js";

const tempDirs = useTestTempDirs();

it.each([
  ["We", "memory/2026-11-09.md"],
  ["May", "custom-memory/nested/2026-11-09-handover.md"],
])(
  "keeps quoted relative dates but rejects filename-only dates: %s in %s",
  (subject, sourcePath) => {
    const quote = `${subject} shipped parcel #204812 and box #2048 today.`;
    const preference = "The team prefers concise handoffs.";
    const relative = {
      kind: "event" as const,
      text: `${subject} shipped parcel #204812 and box #2048.`,
      occurred_at: "2026-11-09",
      sourceRelativeDates: { occurred_at: { quote, expression: "today" } },
    };
    const result = dailyNoteClaims(sourcePath, {
      excerpt: `${quote} ${preference}`,
      items: [relative, { kind: "preference", text: preference, occurred_at: "2026-11-09" }],
    });
    expect(result.items).toEqual([relative]);
  },
);

it("accepts reset-note filenames for checks and checkpoints", () => {
  const file = { path: "memory/2026-12-07-release-review.md", sha256: "a".repeat(64) };
  const schema = contract.operations.memory_import_progress;
  expect(Check(schema.input, { operation: "check", files: [file] })).toBe(true);
  expect(Check(schema.input, { operation: "complete", file })).toBe(true);
  expect(Check(schema.output, { completed: [file.path] })).toBe(true);
});

it("entry retains native tools, denies untrusted provider callers and prompt honors missing capabilities", async () => {
  const base = tempDirs.make("knowledge-entry-");
  let capability;
  const { factories, registerTool } = captureToolFactories();
  plugin.register(
    hostApi(base, {
      extra: {
        registerMemoryCapability(c: any) {
          capability = c;
        },
        ...sessionActions(),
        registerTool,
      },
    }).api,
  );
  expect(factories.size).toBe(
    Object.values<FeatureOperation>(contract.operations).filter((o) => o.tool).length,
  );
  const sessionKey = "agent:main:dock:scribe";
  const listed = (scope?: unknown) =>
    [...factories.values()]
      .flatMap(
        (factory) =>
          factory({
            sessionKey,
            runId: `knowledge:scribe:conversations:${sessionKey}:attempt`,
            toolBindings: scope ? { knowledge_scribe: scope } : undefined,
          }) ?? [],
      )
      .map((tool) => tool.name);
  const names = listed();
  const conversationTools = ["knowledge_finish_conversation", "knowledge_plan_conversations"];
  const memoryTool = "knowledge_memory_import_progress";
  expect(names).not.toContain(memoryTool);
  for (const tool of conversationTools) {
    expect(names).not.toContain(tool);
  }
  expect(listed("conversations").toSorted()).toEqual([...names, ...conversationTools].toSorted());
  expect(listed("memory").toSorted()).toEqual([...names, memoryTool].toSorted());
  expect(listed({ kind: "memory", sources: ["memory-md"] })).toEqual(
    listed("memory").filter((name) => name !== "knowledge_remember"),
  );
  expect(listed("slack")).toEqual(names);
  expect(capability!.recallToolNames).toStrictEqual([
    "knowledge_grep",
    "knowledge_lookup",
    "knowledge_record",
  ]);
  expect(capability!.recallToolNames.every((name: any) => names.includes(name))).toBeTruthy();
  await expect(
    capability!.providerRuntime.open({ cfg: {}, agentId: "main", context: {} }),
  ).rejects.toThrow(/authority/);
  expect(capability!.promptBuilder({ availableTools: new Set() })).toStrictEqual([]);
  const tools = ["knowledge_grep", "knowledge_remember", "knowledge_record", "knowledge_save_page"];
  const prompt = (t: string[]) =>
    capability!.promptBuilder({ availableTools: new Set(t) }).join("\n");
  expect(prompt(tools.slice(0, 2))).not.toContain("knowledge-capture");
  expect(prompt([...tools, "knowledge_status", "knowledge_ontology"])).toContain(
    "knowledge-capture",
  );
  const pageOnly = prompt([
    "knowledge_grep",
    "knowledge_record",
    "knowledge_save_page",
    "knowledge_status",
    "knowledge_ontology",
  ]);
  expect(pageOnly).toContain("knowledge-capture");
  expect(pageOnly).not.toMatch(/knowledge_remember/);
  expect(capability!.providerFlushPlanResolver({}).persistenceToolNames).toStrictEqual([
    "knowledge_remember",
    "knowledge_save_page",
  ]);
});

it("entry registers without reading the host runtime, as CLI metadata loading requires", () => {
  const runtime: any = new Proxy(
    {},
    {
      get(_t, key) {
        throw new Error(`runtime.${String(key)} is unavailable during registration`);
      },
    },
  );
  let capability: any;
  plugin.register({
    id: "knowledge",
    pluginConfig: {},
    runtime,
    registerMemoryCapability(c: any) {
      capability = c;
    },
    registerService: stopAtTestEnd,
    ...sessionActions(),
    registerTool() {},
  } as never);
  expect(capability!.providerRuntime).toBeTruthy();
});

it("flush plan provides tool persistence only for writable real vaults", async () => {
  const f = await memoryFixture(tempDirs);
  const plan = f.capability!.providerFlushPlanResolver({ contextWindowTokens: 8_000 });
  expect(plan.persistenceToolNames).toStrictEqual(["knowledge_remember", "knowledge_save_page"]);
  expect(plan.lookupToolNames).toStrictEqual([
    "knowledge_grep",
    "knowledge_lookup",
    "knowledge_record",
    "knowledge_ontology",
  ]);
  expect(Object.keys(plan).toSorted(defaultOrder)).toStrictEqual([
    "lookupToolNames",
    "persistenceToolNames",
    "prompt",
    "systemPrompt",
  ]);
  const promptText = `${plan.prompt}\n${plan.systemPrompt}`;
  expect(plan.prompt).toMatch(/NO_REPLY/);
  expect([...new Set(promptText.match(/knowledge_[a-z_]+/g))].toSorted(defaultOrder)).toStrictEqual(
    ["knowledge_remember", "knowledge_save_page"],
  );
  expect(f.capability!.providerFlushPlanResolver({ nowMs: 0 }).prompt).toBe(
    f.capability!.providerFlushPlanResolver({ nowMs: Date.UTC(2036, 0, 1) }).prompt,
  );

  const readOnly = await memoryFixture(tempDirs, { writesEnabled: false });
  expect(readOnly.capability!.providerFlushPlanResolver({})).toBe(null);
});

it("flush save derives stable scoped request IDs and preserves exact retry semantics", async () => {
  const f = await memoryFixture(tempDirs);
  const flushContext = (flushId: any, base = f.tool) => ({
    ...base,
    tool: { ...base.tool, memoryFlush: { flushId } },
  });
  const input = {
    expectedVaultId: f.vaultId,
    type: "note",
    title: "Durable project decision",
    body: "The team chose the indexed vault format.",
    source: { text: "We chose the indexed vault format.", attribution: "Conversation excerpt" },
  };
  expect(Check(contract.operations.save_page.input, input)).toBe(true);

  const first = await f.service.save_page(input, flushContext("flush-a"));
  expect(first.requestId).toMatch(
    /^[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,
  );
  expect(await f.service.save_page(input, flushContext("flush-a"))).toStrictEqual(first);
  await expect(
    f.service.save_page({ ...input, body: "A different body." }, flushContext("flush-a")),
  ).rejects.toThrow(/different payload/);

  const anotherFlush = await f.service.save_page(input, flushContext("flush-b"));
  const anotherTitle = await f.service.save_page(
    { ...input, title: "Durable owner preference" },
    flushContext("flush-a"),
  );
  expect(anotherFlush.requestId).not.toBe(first.requestId);
  expect(anotherTitle.requestId).not.toBe(first.requestId);
  expect(deriveMemoryFlushRequestId("flush-a", "  DURABLE   project decision  ")).toBe(
    first.requestId,
  );
  await expect(f.service.save_page({ ...input, title: "Outside flush" }, f.tool)).rejects.toThrow(
    /requires requestId outside a host pre-compaction memory flush/,
  );
  const supplied = randomUUID();
  expect(
    (
      await f.service.save_page(
        { ...input, requestId: supplied, title: "Caller ID" },
        flushContext("flush-a"),
      )
    ).requestId,
  ).toBe(supplied);
});

it("flush save follows delegated owner-private and conversation audiences", async () => {
  const f = await memoryFixture(tempDirs);
  const flushContext = (flushId: any) => ({
    ...f.tool,
    tool: { ...f.tool.tool, memoryFlush: { flushId } },
  });
  const privateReceipt = await f.service.save_page(
    { title: "Private flush page", type: "note", body: "Private durable fact." },
    flushContext("private-flush"),
  );
  expect(await readFile(path.join(f.root, "private", privateReceipt.path), "utf8")).toMatch(
    /Private durable fact/,
  );

  f.setAudience(f.conversation);
  const conversationReceipt = await f.service.save_page(
    { title: "Conversation flush page", type: "note", body: "Conversation durable fact." },
    flushContext("conversation-flush"),
  );
  expect(
    await readFile(
      path.join(f.root, "conversations", f.sessionId, conversationReceipt.path),
      "utf8",
    ),
  ).toMatch(/Conversation durable fact/);
  expect((await f.service.record_detail({ id: privateReceipt.id }, f.tool)).record).toBe(null);
  expect((await f.service.record_detail({ id: conversationReceipt.id }, f.tool)).record!.id).toBe(
    conversationReceipt.id,
  );
});

it("grep and lookup expose empty and usable evidence for Active Memory", async () => {
  const f = await memoryFixture(tempDirs);
  const factories = new Map();
  plugin.register({
    ...f.api,
    session: {
      ...f.api.session,
      controls: { ...f.api.session?.controls, ...sessionActions().session.controls },
    },
    registerTool(factory: any, options: any) {
      factories.set(options!.name, factory);
    },
  });
  const assertCount = async (name: any, input: any, count: any, total: any) => {
    const tool = factories.get(name)(f.tool.tool),
      result = await tool.execute(randomUUID(), input);
    for (const output of [result.details, JSON.parse(result.content[0].text)]) {
      expect(output.resultCount).toBe(count);
      expect(output.hits.length).toBe(count);
      expect(output.total).toBe(total);
    }
  };
  await assertCount("knowledge_grep", { query: "Orchid" }, 0, 0);
  await assertCount("knowledge_lookup", { query: "Orchid decision" }, 0, 0);
  await f.save("Orchid decision");
  await assertCount("knowledge_grep", { query: "Orchid" }, 1, 1);
  await assertCount("knowledge_lookup", { query: "Orchid decision" }, 1, 1);
  await assertCount("knowledge_grep", { query: "Orchid", offset: 1 }, 0, 1);
  await assertCount("knowledge_lookup", { query: "Orchid decision", offset: 1 }, 0, 1);
});

it("large provider reads follow advertised line continuations beyond 100000 and disclose opening excerpts", async () => {
  const f = await memoryFixture(tempDirs),
    saved = await f.save("Many lines");
  const filename = path.join(f.root, "private", saved.path),
    raw = await readFile(filename, "utf8");
  await writeFile(
    filename,
    raw.slice(0, -"Evidence-backed durable note".length) + "short\n".repeat(100300) + "needle",
  );
  const { provider } = await f.open();
  const result = await provider.search({ query: "needle" });
  expect(result.hits[0].excerpt).toMatch(/Opening excerpt \(not the match location\)/);
  const first = await provider.get({
    reference: result.hits[0].reference,
    from: 99950,
    lines: 200,
  });
  expect(first.nextFrom > 100000).toBeTruthy();
  const next = await provider.get({ reference: first.reference, from: first.nextFrom, lines: 200 });
  expect(next.status).toBe("ok");
  expect(next.text).toMatch(/needle/);
  expect(next.truncated).toBe(false);
});

it("recall keys and whole candidate responses stay bounded with honest partial coverage", async () => {
  const { stringify } = await import("yaml");
  const { withinBudget } = await import("./response-budget.js");
  const f = await memoryFixture(tempDirs),
    saved = await f.save("Candidate seed");
  await expect(
    f.recall(saved, { summary: "approved", projects: ["x".repeat(501)] }),
  ).rejects.toThrow(/Invalid automatic recall input/);
  await f.recall(saved, {
    summary: "approved",
    triggers: ["phrase"],
    projects: ["x".repeat(500)],
  });
  const metadata = (await f.current(saved.id, { metadataView: "full" })).metadata;
  const recall = metadata!.recall as Record<string, unknown>;
  for (let n = 0; n < 35; n++) {
    const id = randomUUID();
    const m = {
      ...metadata,
      id,
      title: "Candidate " + n,
      recall: {
        ...recall,
        projects: Array.from({ length: 20 }, (_, i) => String(i) + "é".repeat(498)),
        summary: "Approved " + n,
      },
    };
    await writeFile(
      path.join(f.root, "private", path.dirname(saved.path), id + ".md"),
      "---\n" + stringify(m) + "---\nbody",
    );
  }
  const { provider } = await f.open();
  const result = await provider.candidates({ kind: "trigger", limit: 200 });
  expect(result.hits.length > 0 && result.hits.length < 36).toBeTruthy();
  expect(result.coverage).toBe("partial");
  expect(withinBudget(result)).toBeTruthy();
  expect(result.warning).toMatch(/budget/);
  const limited = await provider.candidates({ kind: "trigger", limit: 1 });
  expect(limited.hits.length).toBe(1);
  expect(limited.coverage).toBe("partial");
  const id = randomUUID(),
    m = {
      ...metadata,
      id,
      recall: { ...recall, projects: ["x".repeat(1000000)] },
    };
  await writeFile(
    path.join(f.root, "private", path.dirname(saved.path), id + ".md"),
    "---\n" + stringify(m) + "---\nbody",
  );
  const invalid = await provider.candidates({ kind: "trigger", limit: 200 });
  expect(invalid.coverage).toBe("partial");
  expect(withinBudget(invalid)).toBeTruthy();
  expect(!invalid.hits.some((h: any) => h.reference.id === id)).toBeTruthy();
});

const unicodeMemoryPath = [
  "custom-memory",
  ...Array<string>(10).fill("😀".repeat(50)),
  "client.md",
].join("/");

for (const { sourcePath, enabled, extraPaths, sandbox, remote } of [
  {
    sourcePath: "memory/2026-12-07.md",
    enabled: true,
    extraPaths: [],
    sandbox: false,
    remote: false,
  },
  {
    sourcePath: "custom-memory/client.md",
    enabled: false,
    extraPaths: ["custom-memory"],
    sandbox: false,
    remote: false,
  },
  {
    sourcePath: "custom-memory/client.md",
    enabled: false,
    extraPaths: ["custom-memory"],
    sandbox: true,
    remote: false,
  },
  {
    sourcePath: "custom-memory/client.md",
    enabled: false,
    extraPaths: ["custom-memory"],
    sandbox: false,
    remote: true,
  },
  {
    sourcePath: ["custom-memory", ...Array<string>(5).fill("n".repeat(200)), "client.md"].join("/"),
    enabled: false,
    extraPaths: ["custom-memory"],
    sandbox: false,
    remote: false,
  },
  {
    sourcePath: unicodeMemoryPath,
    enabled: false,
    extraPaths: ["custom-memory"],
    sandbox: false,
    remote: false,
  },
]) {
  it.runIf((!sandbox && sourcePath.length <= 1000) || process.platform === "linux")(
    `imports ${sourcePath === unicodeMemoryPath ? "a previously valid Unicode path" : sourcePath.length > 1000 ? "a long configured path" : sourcePath} with search enabled=${enabled}, sandbox=${sandbox}, remote=${remote}, refusing unverified completion`,
    async () => {
      const f = await memoryFixture(tempDirs);
      const workspace = tempDirs.make("knowledge-daily-notes-");
      const logicalWorkspace =
        sandbox || remote ? path.join(workspace, "logical-workspace") : workspace;
      const sandboxCwd = sandbox ? path.join(workspace, "working-copy") : workspace;
      const sandboxBin = path.join(workspace, "sandbox-bin");
      if (sandbox) {
        await mkdir(sandboxCwd);
        await mkdir(sandboxBin);
        for (const utility of ["sh", "python3", "stat", "readlink", "sha256sum", "awk"]) {
          const executable = spawnSync("sh", ["-c", 'command -v "$1"', "lookup", utility], {
            encoding: "utf8",
          }).stdout.trim();
          await symlink(executable, path.join(sandboxBin, utility));
        }
        await writeFile(
          path.join(sandboxCwd, "MEMORY.md"),
          "A working copy is not the source corpus.",
        );
      }
      const text = "Orchidglass release notes require two signatures.";
      const drafts = "Orchidglass drafts\nexpire weekly.";
      const note = `${drafts}\n${text}`;
      const file = {
        path: sourcePath,
        sha256: createHash("sha256").update(note).digest("hex"),
      };
      await mkdir(path.dirname(path.join(workspace, file.path)), { recursive: true });
      await writeFile(path.join(workspace, file.path), note);
      const rootNote = "Unselected long-term memory.";
      await writeFile(path.join(workspace, "MEMORY.md"), rootNote);
      const excluded = path.posix.join(path.posix.dirname(sourcePath), "excluded.md");
      await writeFile(path.join(workspace, excluded), "This excluded fact must not be imported.");
      const checkpoints = new Map<string, unknown>();
      const checkedFiles = new Set<string>();
      let denyRemoteRead = false;
      let removeDiscoveredChild = false;
      if (remote) {
        const unexpected = async () => {
          throw new Error("Unexpected remote workspace operation");
        };
        const files = createWorkspaceMemoryFileClient({
          workspaceDir: logicalWorkspace,
          remoteWorkspaceDir: workspace,
          signal: new AbortController().signal,
          request: unexpected,
          subscribe: unexpected,
        });
        onTestFinished(
          registerAgentWorkspaceAccess(logicalWorkspace, {
            bridge: {
              readFile: async ({ filePath }) => {
                if (denyRemoteRead) {
                  throw new Error("Remote workspace read denied");
                }
                return await readFile(
                  path.resolve(workspace, path.relative(logicalWorkspace, filePath)),
                );
              },
              writeFile: unexpected,
              stat: unexpected,
            },
            memoryFiles: {
              ...files,
              listFiles: async (_root, paths, multimodal, skipped, excludedPaths) =>
                (await listMemoryFiles(workspace, paths, multimodal, skipped, excludedPaths)).map(
                  (source) => path.resolve(logicalWorkspace, path.relative(workspace, source)),
                ),
            },
          }),
        );
      }
      Object.assign(f.api.runtime.state, {
        openKeyedStoreV2: () => ({
          lookup: checkpoints.get.bind(checkpoints),
          lookupMany: async (keys: string[]) =>
            keys.map((key) => ({ ok: true, value: checkpoints.get(key) })),
          register: checkpoints.set.bind(checkpoints),
          delete: checkpoints.delete.bind(checkpoints),
        }),
      });
      Object.assign(f.tool.tool, {
        workspaceDir: logicalWorkspace,
        fsPolicy: { root: logicalWorkspace, workspaceOnly: true },
        ...(sandbox
          ? {
              sandbox: {
                workspaceDir: sandboxCwd,
                installedSkillRoots: {},
                run: async ({ argv, input }: { argv: readonly string[]; input?: string }) => {
                  const args = argv.slice(1);
                  if (
                    removeDiscoveredChild &&
                    argv[0] === "python3" &&
                    argv[3] === path.dirname(path.join(workspace, file.path)) &&
                    argv[4] === "1"
                  ) {
                    args.splice(
                      1,
                      0,
                      `import os, sys
from contextlib import contextmanager
script = sys.argv.pop(1)
scan = os.scandir
@contextmanager
def disappearing(target):
    with scan(target) as directory:
        entries = list(directory)
    os.unlink(os.path.join(target, "transient.tmp"))
    yield iter(entries)
os.scandir = disappearing
exec(script)`,
                    );
                  }
                  const command = spawnSync(argv[0]!, args, {
                    cwd: sandboxCwd,
                    input,
                    encoding: "utf8",
                    env: { PATH: sandboxBin },
                    timeout: 5_000,
                    maxBuffer: 4_000_000,
                  });
                  if (command.error) {
                    throw command.error;
                  }
                  if (command.status === null) {
                    throw new Error("The sandbox fixture command did not finish.");
                  }
                  return { code: command.status, stdout: command.stdout, stderr: command.stderr };
                },
              },
            }
          : {}),
        config: { memory: { search: { enabled, extraPaths, excludePaths: [excluded] } } },
        toolBindings: {
          knowledge_scribe: { kind: "memory", sources: ["daily-notes"] },
          ...(sandbox
            ? {
                knowledge_memory_import_workspace: {
                  workspaceDir: logicalWorkspace,
                  resolvePath: (targetPath: string) =>
                    path.resolve(workspace, path.relative(logicalWorkspace, targetPath)),
                },
              }
            : {}),
          knowledge_memory_import_progress: ({
            completion,
            files,
            requireSource,
          }: {
            completion?: { readReceipt?: string };
            files?: { path: string }[];
            requireSource?: { path: string };
          }) => {
            for (const checkedFile of files ?? []) {
              checkedFiles.add(checkedFile.path);
            }
            return requireSource
              ? checkedFiles.has(requireSource.path)
              : completion?.readReceipt === "read";
          },
        },
      });
      const check = { operation: "check" } as const;
      expect(Check(contract.operations.memory_import_progress.input, check)).toBe(true);
      if (sandbox) {
        await writeFile(
          path.join(path.dirname(path.join(workspace, file.path)), "transient.tmp"),
          "Temporary editor file.",
        );
        removeDiscoveredChild = true;
        await expect(f.service.memory_import_progress(check, f.tool)).rejects.toThrow();
        removeDiscoveredChild = false;
      }
      await expect(f.service.memory_import_progress(check, f.tool)).resolves.toMatchObject({
        files: [file],
        completed: [],
      });
      await expect(
        f.service.memory_import_progress(
          { operation: "check", files: [{ path: "MEMORY.md" }] },
          f.tool,
        ),
      ).rejects.toThrow(/not selected/);
      await expect(
        f.service.memory_import_progress(
          { operation: "check", files: [{ path: excluded }] },
          f.tool,
        ),
      ).rejects.toThrow(/not selected/);
      const complete = { operation: "complete" as const, file };
      const result = {
        excerpt: text,
        items: [
          { kind: "fact" as const, text },
          { kind: "fact" as const, text: "Orchidglass drafts expire weekly.", excerpt: drafts },
        ],
      };
      if (remote) {
        await mkdir(path.dirname(path.join(logicalWorkspace, file.path)), { recursive: true });
        await writeFile(
          path.join(logicalWorkspace, file.path),
          "The local shadow is not the source.",
        );
        await expect(f.service.memory_import_progress(check, f.tool)).resolves.toMatchObject({
          files: [file],
          completed: [],
        });
        denyRemoteRead = true;
        await expect(f.service.memory_import_progress(check, f.tool)).rejects.toThrow();
        await expect(
          f.service.memory_import_progress({ operation: "save", file, result }, f.tool),
        ).rejects.toThrow();
        denyRemoteRead = false;
      }
      await expect(f.service.memory_import_progress(complete, f.tool)).rejects.toThrow(
        /without a source outcome/,
      );
      await expect(
        f.service.memory_import_progress(
          { ...complete, result: { ...result, excerpt: "From a different file." } },
          f.tool,
        ),
      ).rejects.toThrow();
      expect(checkpoints.size).toBe(0);
      await expect(
        f.service.memory_import_progress({ ...complete, result }, f.tool),
      ).resolves.toMatchObject({ completed: [] });
      const facts = async () =>
        (await f.service.grep({ query: "Orchidglass", kind: "claim" }, f.tool)).hits;
      expect(await facts()).toHaveLength(0);
      await expect(
        f.service.memory_import_progress({ operation: "save", file, result }, f.tool),
      ).resolves.toMatchObject({ completed: [], saved: 2 });
      await expect(f.service.memory_import_progress(check, f.tool)).resolves.toMatchObject({
        files: [file],
        completed: [],
      });
      const verified = { ...complete, result, readReceipt: "read" };
      await expect(f.service.memory_import_progress(verified, f.tool)).resolves.toMatchObject({
        completed: [file.path],
        saved: 0,
        alreadyKnown: 2,
      });
      expect(await facts()).toHaveLength(2);
      if (sourcePath === unicodeMemoryPath) {
        const [hit] = await facts();
        await expect(
          f.service.record_detail({ id: hit!.record.id }, f.tool),
        ).resolves.toMatchObject({
          record: { attribution: sourcePath },
        });
      }
      await expect(f.service.memory_import_progress(verified, f.tool)).resolves.toMatchObject({
        completed: [file.path],
        unchanged: true,
      });
      expect([...checkpoints.values()]).toEqual([file.sha256]);
      if (sandbox) {
        const unreadable = path.join(workspace, "unreadable");
        await mkdir(unreadable, { mode: 0 });
        f.tool.tool.toolBindings.knowledge_scribe = { kind: "memory", sources: ["memory-md"] };
        f.tool.tool.config.memory.search.extraPaths = ["unreadable"];
        try {
          await expect(f.service.memory_import_progress(check, f.tool)).resolves.toMatchObject({
            files: [
              { path: "MEMORY.md", sha256: createHash("sha256").update(rootNote).digest("hex") },
            ],
            completed: [],
          });
          f.tool.tool.config.memory.search.excludePaths = ["MEMORY.md"];
          await expect(f.service.memory_import_progress(check, f.tool)).resolves.toMatchObject({
            files: [],
            completed: [],
          });
        } finally {
          await chmod(unreadable, 0o700);
        }
      }
    },
  );
}

it.each([
  { limit: "item", width: 20, repeated: 19, sizes: [19, 2] },
  { limit: "byte", width: 1000, repeated: 17, sizes: [16, 3] },
])("keeps a passage whole at the $limit limit of a note import", ({ width, repeated, sizes }) => {
  const passages = Array.from({ length: repeated + 1 }, (_, i) => `${i} `.padEnd(width, "x"));
  const items = passages.map((excerpt) => ({ kind: "fact", excerpt }));
  const { batches } = memoryNoteExtraction.readResult(
    { items: [...items, { kind: "preference", excerpt: passages.at(-1) }] },
    passages.join("\n"),
    "MEMORY.md",
  );
  expect(batches.map((batch) => batch.items.length)).toEqual(sizes);
});

it("continues a selected directory after the last returned filename", async () => {
  const notes = Array.from(
    { length: 101 },
    (_, i) => `memory/${new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10)}.md`,
  );
  const page = (cursor?: string) =>
    selectedMemoryFilePage({ kind: "memory", sources: ["daily-notes"] }, cursor, async () =>
      notes.toReversed(),
    );
  const first = await page();
  expect(first.paths).toHaveLength(100);
  expect(await page(first.nextCursor)).toEqual({ paths: [notes[100]], nextCursor: undefined });
});
