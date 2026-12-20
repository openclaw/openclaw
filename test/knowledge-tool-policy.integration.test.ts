import { createHash, randomUUID } from "node:crypto";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { normalizeToolParameterSchema } from "@openclaw/ai/internal/tool-schema";
import { expectDefined } from "@openclaw/normalization-core";
import { Check } from "typebox/value";
import { expect, it, onTestFinished, vi } from "vitest";
import { loadCodexDynamicToolBuildTestFixture } from "../extensions/codex/test-api.js";
import {
  createToolResultsFixture,
  publicationRequestId,
  type PendingImportDates,
} from "../extensions/knowledge/test-api.js";
import {
  captureAgent,
  makeCall,
  user,
} from "../packages/agent-core/src/agent-loop.test-support.js";
import { createOpenClawReadTool } from "../src/agents/agent-tools.read.js";
import { resolveTurnToolSurface } from "../src/agents/agent-tools.turn-authority.js";
import { testing as cliBackends } from "../src/agents/cli-backends.test-support.js";
import {
  buildDefaultTestCliBackend,
  createCliRunnerPrepareFixture,
  createPersistedCompletionHandoff,
  createTestCliSessionBinding,
} from "../src/agents/cli-runner.test-helpers.js";
import {
  captureCliMcpStartup,
  readCliMcpReplay,
} from "../src/agents/cli-runner/completion-mcp-startup.js";
import { mintCliMcpClientGrant } from "../src/agents/cli-runner/mcp-client-grant.js";
import { prepareCliRunContext } from "../src/agents/cli-runner/prepare.js";
import { applyEmbeddedAttemptToolsAllow } from "../src/agents/embedded-agent-runner/run/attempt-tool-construction-plan.js";
import { gateEmbeddedAttemptToolsAllow } from "../src/agents/embedded-agent-runner/run/attempt-tools-allow-gate.js";
import { listSessionForkTools } from "../src/agents/embedded-agent-runner/session-fork-request.js";
import { resolveSessionToolPolicyDigest } from "../src/agents/embedded-agent-runner/session-tool-checkpoint.js";
import { createAgentHarnessHostCapabilities } from "../src/agents/harness/host-capability.js";
import { admissionFixture } from "../src/agents/harness/host-capability.shard.test-support.js";
import { createAgentHarnessPromptToolPolicy } from "../src/agents/harness/prompt-tool-policy.js";
import { createPreparedAgentHarnessToolSurfaceRuntime } from "../src/agents/harness/tool-surface-runtime.js";
import { MemoryScribeWork, wrapReadSourceCapture } from "../src/agents/knowledge-memory-scribe.js";
import * as pluginTools from "../src/agents/openclaw-plugin-tools.js";
import * as toolFactory from "../src/agents/openclaw-tools.js";
import { holdParticipationTool } from "../src/agents/participation-access-hold.js";
import { requestParticipationToolAccess } from "../src/agents/participation-access-request.js";
import { createSandboxFsBridge } from "../src/agents/sandbox/fs-bridge.js";
import { createLocalRemoteShellScriptRunner } from "../src/agents/sandbox/remote-fs-bridge.test-helpers.js";
import { createSandboxTestContext } from "../src/agents/sandbox/test-fixtures.js";
import { resolveSandboxToolPolicyForAgent } from "../src/agents/sandbox/tool-policy.js";
import { createReadTool } from "../src/agents/sessions/tools/read.js";
import { createSubagentRunRecord } from "../src/agents/subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../src/agents/subagents/registry/subagent-registry-memory.js";
import { applyToolPolicyPipeline } from "../src/agents/tool-policy-pipeline.js";
import { replaceWithEffectiveToolAllowlist } from "../src/agents/tool-policy.js";
import { ToolSearchRuntime } from "../src/agents/tool-search-runtime.js";
import {
  createToolSearchCatalogRef,
  registerHeadlessToolSearchCatalog,
  resolveToolSearchConfig,
} from "../src/agents/tool-search.js";
import { prepareAgentToolSurfacePresentation } from "../src/agents/tool-surface-model-plan.js";
import { selectAlwaysLoadedPluginToolNames } from "../src/agents/tool-surface-plan.js";
import * as inProcessGateway from "../src/agents/tools/in-process-gateway.js";
import type { OpenClawConfig } from "../src/config/config.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../src/config/runtime-snapshot.js";
import { replaceSessionEntrySync } from "../src/config/sessions/session-accessor.js";
import { resolveSessionStorePathForScope } from "../src/config/sessions/session-store-path.js";
import { resolveCronRunToolsAllow } from "../src/cron/tools-allow.js";
import { replaceOversizedChatHistoryMessages } from "../src/gateway/chat-history-budget.js";
import { activateMcpLoopbackClientGrantCapture } from "../src/gateway/mcp-grant-store.js";
import * as mcp from "../src/gateway/mcp-http-request.test-support.js";
import { closeMcpLoopbackServer, ensureMcpLoopbackServer } from "../src/gateway/mcp-http.js";
import { readMcpPayload } from "../src/gateway/mcp-http.test-support.js";
import {
  historyPayload,
  historyRpc,
  seedHistorySession,
  seedHistoryTranscript,
} from "../src/gateway/server-methods/chat-history-fixture.test-support.js";
import { createHistoryReadContext } from "../src/gateway/server-methods/chat-history.test-helpers.js";
import { disposeSessionReadContexts } from "../src/gateway/session-read-contexts.test-support.js";
import { createPluginStateRuntimeStores } from "../src/plugin-state/plugin-state-store.js";
import { loadOpenClawPlugins } from "../src/plugins/loader.js";
import { resolveMemoryAudienceFromEntry } from "../src/plugins/memory-audience.js";
import { resetPluginRuntimeStateForTest } from "../src/plugins/runtime.js";
import { shareVitestModuleGraphWithBundledPlugin } from "../src/plugins/test-helpers/vitest-plugin-host-graph.js";
import { acquireStandalonePluginToolRegistry } from "../src/plugins/tools.js";
import { cleanupSessionStateForTest } from "../src/test-utils/session-state-cleanup.js";

vi.mock("../src/agents/participation-access-request.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/agents/participation-access-request.js")>();
  return {
    ...actual,
    requestParticipationToolAccess: vi.fn(actual.requestParticipationToolAccess),
  };
});

const register = createToolResultsFixture();
const progress = "knowledge_memory_import_progress";

it("prioritizes correction alongside new saves and their supporting reads", async () => {
  const { f } = await register();
  vi.stubEnv("OPENCLAW_STATE_DIR", f.stateDir);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const restore = await shareVitestModuleGraphWithBundledPlugin("knowledge");
  onTestFinished(restore);
  const registry = await acquireStandalonePluginToolRegistry({
    context: {
      agentId: "main",
      workspaceDir: f.root,
      config: { plugins: { allow: ["knowledge"], slots: { memory: "knowledge" } } },
    },
  });
  onTestFinished(registry.release);
  const direct = selectAlwaysLoadedPluginToolNames(registry.resolveTools());
  expect(direct).toEqual(
    expect.arrayContaining([
      "knowledge_grep",
      "knowledge_record",
      "knowledge_lookup",
      "knowledge_status",
      "knowledge_remember",
      "knowledge_correct",
    ]),
  );
});

async function openImport(text: string) {
  const f = await register();
  const workspace = f.f.root;
  vi.stubEnv("OPENCLAW_STATE_DIR", f.f.stateDir);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const stores = createPluginStateRuntimeStores("knowledge", () => {});
  Object.assign(f.f.api.runtime.state, stores);
  const sources = ["memory-md"] as const;
  const work = new MemoryScribeWork(sources);
  Object.assign(f.context, {
    workspaceDir: workspace,
    toolBindings: {
      knowledge_scribe: { kind: "memory", sources },
      knowledge_memory_import_progress: work.observe,
    },
  });
  const file = { path: "MEMORY.md", sha256: createHash("sha256").update(text).digest("hex") };
  await writeFile(path.join(workspace, file.path), text);
  const checkpoints = stores.openKeyedStoreV2<unknown>(
    { namespace: "memory-import-progress", retention: "retained" },
    { assertCurrent() {} },
  );
  const key = JSON.stringify([f.f.manifest.vaultId, "main", "private", file.path]);
  function selectSavedMemories(read: () => unknown) {
    const selected = ["memory-md", "lancedb"] as const;
    Object.assign(f.context.toolBindings, {
      knowledge_scribe: { kind: "memory", sources: selected },
      knowledge_memory_import_progress: new MemoryScribeWork(selected).observe,
      knowledge_memory_import_expects_lancedb: true,
      knowledge_memory_import_lancedb: { read },
    });
  }
  return { f, workspace, work, file, checkpoints, key, selectSavedMemories };
}

it("copies whole saved rows on the first import and leaves published rows alone on repeat", async () => {
  const first = {
    id: "overlong",
    text: "Orchard ".padEnd(12000, "a") + " ",
    category: "decision",
    createdAt: 1700000000000,
  };
  const long = {
    ...first,
    id: "L".repeat(1024),
    text: "Northfield\r\n" + "界\t\r".repeat(27000) + "\nFinal seal Solarrow.",
  };
  const { f, file, checkpoints, key, selectSavedMemories } = await openImport("Already reviewed.");
  await checkpoints.register(key, file.sha256);
  const hits = async (query: string) => (await f.ui("grep", { query, kind: "claim" })).hits;
  const read = vi.fn((cursor?: string) =>
    cursor ? { entries: [long] } : { entries: [first], nextCursor: first.id },
  );
  const run = (args: Record<string, unknown>) => f.tool(progress, args);
  const declaration = () =>
    expectDefined(
      f.registeredTools().find((t) => t.name === progress),
      "Memory import tool",
    );
  const copy = { operation: "import_lancedb" };
  const workspace = declaration();
  expect(Check(workspace.parameters, copy)).toBe(false);
  await expect(run(copy)).rejects.toThrow(/Saved memories weren’t selected/);
  selectSavedMemories(read);
  const selected = declaration();
  expect(Check(selected.parameters, copy)).toBe(true);
  expect(Check(selected.parameters, { operation: "check" })).toBe(true);
  for (const modelProvider of ["openai", "anthropic", "google", "openai-compatible"]) {
    const schema = normalizeToolParameterSchema(selected.parameters, { modelProvider });
    expect(Check(schema, copy), modelProvider).toBe(true);
    expect(Check(schema, { operation: "complete", file, readReceipt: "receipt" })).toBe(true);
  }
  const policy = (sources: string[]) =>
    resolveSessionToolPolicyDigest({}, "main", {
      knowledge_scribe: { kind: "memory", sources },
    });
  expect(policy(["memory-md", "lancedb"])).not.toBe(policy(["memory-md"]));
  const text = "A different workspace fact.";
  const result = { excerpt: text, items: [{ kind: "fact", text }] };
  await expect(run({ ...copy, file, result })).rejects.toThrow();
  await expect(
    run({ operation: "complete", file: { ...file, path: "lancedb" }, result }),
  ).rejects.toThrow();
  const inventory = await run({ operation: "check" });
  expect(inventory.completed).toEqual([file.path]);
  expect(inventory.nextAction).toContain(JSON.stringify(copy));
  expect(read).not.toHaveBeenCalled();
  const saved = await run(copy);
  expect(JSON.stringify(saved)).not.toContain(first.text);
  expect(JSON.stringify(saved)).not.toContain(long.id);
  expect(saved).toMatchObject({
    completed: ["lancedb"],
    saved: 2,
    alreadyKnown: 0,
    nextAction: expect.stringContaining("Scribe status: done"),
  });
  expect(await checkpoints.lookup(key)).toBe(file.sha256);
  expect(await hits("Solarrow")).toHaveLength(1);
  const before = await f.ui("history", {});
  const commits = new Set<string>();
  for (const { git } of before.mutations) {
    commits.add(expectDefined(git?.commit, "claim commit"));
  }
  expect(before.mutations.length).toBeGreaterThan(saved.saved);
  expect(commits.size).toBeLessThanOrEqual(saved.saved);
  const restart = new MemoryScribeWork(["memory-md", "lancedb"]);
  Object.assign(f.context.toolBindings, { knowledge_memory_import_progress: restart.observe });
  expect((await run({ operation: "check" })).completed).toEqual([file.path]);
  await expect(run(copy)).resolves.toMatchObject({
    completed: ["lancedb"],
    saved: 0,
    alreadyKnown: 2,
  });
  expect(await f.ui("history", {})).toEqual(before);
  for (const [row, marker] of [
    [first, "Orchard"],
    [long, "Northfield"],
  ] as const) {
    const records = await hits(marker);
    expect(records).toHaveLength(1);
    const id = records[0].record.id;
    const detail = await f.ui("record_detail", { id, metadataView: "full", includeEvidence: true });
    expect(detail.record.metadata.claim_kind).toBe("decision");
    const ref =
      row === long
        ? "lancedb-sha256:" + createHash("sha256").update(row.id).digest("hex")
        : "lancedb:" + row.id;
    expect(detail.record.metadata.attribution).toBe(
      `${ref} (decision, saved ${new Date(row.createdAt).toISOString()})`,
    );
    expect(detail.record.metadata.occurred_at).toBeUndefined();
    const [source] = detail.evidence;
    expect(source.verified).toBe(true);
    expect(source.sha256).toBe(createHash("sha256").update(row.text).digest("hex"));
    const parts: Buffer[] = [];
    let offset: number | null = 0;
    do {
      const chunk = await f.ui("attachment", {
        id,
        path: source.path,
        sha256: source.sha256,
        offset,
      });
      parts.push(Buffer.from(chunk.data, "base64"));
      offset = chunk.nextOffset;
    } while (offset !== null);
    expect(Buffer.concat(parts).equals(Buffer.from(row.text))).toBe(true);
  }
});

it("resumes a partial transfer without duplicating rows or touching workspace progress", async () => {
  const { f, checkpoints, key, selectSavedMemories } = await openImport("Still pending.");
  const row = { id: "one", text: "The ticket is Blueiris.", category: "fact", createdAt: 1234 };
  const read = vi
    .fn()
    .mockReturnValueOnce({ entries: [row], nextCursor: row.id })
    .mockRejectedValueOnce(new Error("Reader stopped"))
    .mockReturnValue({ entries: [row, { ...row, id: "two", text: "The label is Clearpine." }] });
  selectSavedMemories(read);
  const copy = { operation: "import_lancedb" };
  await expect(f.tool(progress, copy)).resolves.toMatchObject({
    completed: [],
    saved: 1,
    lanceDbStatus: "failed",
  });
  await expect(f.tool(progress, copy)).resolves.toMatchObject({
    completed: ["lancedb"],
    saved: 1,
    alreadyKnown: 1,
  });
  expect(await checkpoints.lookup(key)).toBeUndefined();
  expect((await f.tool(progress, { operation: "check" })).nextAction).toContain("read");
});

async function openDailyImport(excerpt: string, note = "memory/2026-11-09-handover.md") {
  const { f, workspace } = await openImport("");
  const sources = ["daily-notes"] as const;
  f.context.config = { memory: { search: { enabled: false, extraPaths: ["custom-memory"] } } };
  await mkdir(path.dirname(path.join(workspace, note)), { recursive: true });
  await writeFile(path.join(workspace, note), excerpt);
  const check = { operation: "check", files: [{ path: note }] };
  const start = () => {
    const work = new MemoryScribeWork(sources);
    Object.assign(f.context.toolBindings, {
      knowledge_scribe: { kind: "memory", sources },
      knowledge_memory_import_progress: work.observe,
    });
    return wrapReadSourceCapture(
      createReadTool(workspace),
      workspace,
      (page) => work.observe({ completed: [], readPage: page }),
      { workspaceDir: workspace, sources },
    );
  };
  const submit = async (
    batch: {
      kind?: string;
      text: string;
      occurred_at?: string;
      due_at?: string;
      subject?: string;
      pending?: number;
      sourceRelativeDates?: {
        occurred_at?: { quote: string; expression: string };
        due_at?: { quote: string; expression: string };
      };
    }[],
    passage = excerpt,
  ) => {
    const read = start();
    const inventory = await f.tool(progress, check);
    expect(inventory.completed).toEqual([]);
    const page = await read.execute("read-note", { path: note });
    const readReceipt = expectDefined(
      page.content.find((c) => c.type === "text")?.text.match(/"readReceipt":"([^"]+)"/)?.[1],
      "daily note receipt",
    );
    return f.tool(progress, {
      operation: "complete",
      file: { path: note },
      readReceipt,
      result: { excerpt: passage, items: batch },
    });
  };
  return { f, start, check, submit, note };
}

it.each([".", "dreams.md"])(
  "excludes legacy root diaries from configured memory notes for %s",
  async (extraPath) => {
    const { f, start, note } = await openDailyImport("Ordinary note.", "memory/dreams.md");
    for (const name of ["DREAMS.md", "dreams.md"]) {
      await writeFile(path.join(f.f.root, name), "Retired diary.");
    }
    f.context.config = { memory: { search: { enabled: false, extraPaths: [extraPath] } } };
    start();
    expect(await f.tool(progress, { operation: "check" })).toMatchObject({
      files: [{ path: note }],
    });
  },
);

const datedDelivery = "The courier arrived on 2026-11-08.";
const statedVisit = "On 2026-11-09, the courier arrived.";
const labelledVisit = "Nov 9, 2026: The courier arrived on Nov 8, 2026.";

it("imports source-relative dates without dating an undated fact", async () => {
  const today = "May shipped parcel #204812 and box #2048 today.";
  const month = "Le mois dernier, le studio a ouvert.";
  const deadline = "The report is due later this afternoon.";
  const timed = "The release happened yesterday at noon UTC.";
  const offset = "The release shipped today at 09:00:00-05:00.";
  const repair = "Today we fixed the outage reported on 2026-11-08.";
  const undated = "The team prefers short handoffs.";
  const { f, submit, note } = await openDailyImport(
    [today, month, deadline, timed, offset, repair, undated].join("\n"),
    "custom-memory/nested/2026-11-09-handover.md",
  );
  const items = [
    {
      kind: "event",
      text: "May shipped parcel #204812 and box #2048.",
      occurred_at: "2026-11-09",
      sourceRelativeDates: { occurred_at: { quote: today, expression: "today" } },
    },
    {
      kind: "event",
      text: "Le studio a ouvert.",
      occurred_at: "2026-10",
      sourceRelativeDates: { occurred_at: { quote: month, expression: "Le mois dernier" } },
    },
    {
      kind: "commitment",
      text: "Deliver the report.",
      due_at: "2026-11-09",
      sourceRelativeDates: { due_at: { quote: deadline, expression: "later this afternoon" } },
    },
    {
      kind: "event",
      text: "The release happened.",
      occurred_at: "2026-11-08T12:00:00Z",
      sourceRelativeDates: { occurred_at: { quote: timed, expression: "yesterday at noon UTC" } },
    },
    {
      kind: "event",
      text: "The release shipped.",
      occurred_at: "2026-11-09T09:00:00-05:00",
      sourceRelativeDates: {
        occurred_at: { quote: offset, expression: "today at 09:00:00-05:00" },
      },
    },
    {
      kind: "event",
      text: "The outage was fixed.",
      occurred_at: "2026-11-09",
      sourceRelativeDates: {
        occurred_at: { quote: "Today we fixed the outage", expression: "Today" },
      },
    },
    { kind: "preference", text: undated, occurred_at: "2026-11-09" },
  ];
  expect(await submit(items)).toMatchObject({ completed: [], unresolvedDate: true, saved: 6 });
  expect(await submit([{ kind: "preference", text: undated }], undated)).toMatchObject({
    completed: [note],
    saved: 1,
  });
  const { records } = await f.tool("knowledge_records", { kind: "claim" });
  const claims = await Promise.all(records.map(({ id }: { id: string }) => f.detail(id)));
  expect(claims).toHaveLength(7);
  expect(
    claims
      .map((claim) => claim.occurredAt)
      .filter(Boolean)
      .toSorted((left, right) => String(left).localeCompare(String(right))),
  ).toEqual([
    "2026-10",
    "2026-11-08T12:00:00Z",
    "2026-11-09",
    "2026-11-09",
    "2026-11-09T09:00:00-05:00",
  ]);
  expect(
    claims.filter((claim) => claim.metadata.due_at).map((claim) => claim.metadata.due_at),
  ).toEqual(["2026-11-09"]);
});

it("resolves an unsupported filename date using an already-known claim", async () => {
  const quote = "Yesterday, the courier arrived.";
  const { f, submit, note } = await openDailyImport(`${quote} The office is open today.`);
  const item = { kind: "event", text: "The courier arrived.", occurred_at: "2026-11-08" };
  const { ontologyFingerprint } = await f.tool("knowledge_status");
  const evidence = await f.attach("The courier arrived on 2026-11-08.", "Earlier memory");
  const known = await f.write("knowledge_create_claim", {
    expectedOntologyFingerprint: ontologyFingerprint,
    title: "Courier arrival",
    body: item.text,
    claim_kind: item.kind,
    assertion_origin: "source",
    occurred_at: item.occurred_at,
    attribution: "Earlier memory",
    evidence: [evidence],
  });
  expect(await submit([{ ...item, occurred_at: "2026-11-09" }])).toMatchObject({
    completed: [],
    unresolvedDate: true,
  });
  expect(await submit([item])).toMatchObject({
    completed: [],
    unresolvedDate: true,
    saved: 0,
    alreadyKnown: 1,
  });
  expect(await submit([item], quote)).toMatchObject({
    completed: [note],
    saved: 0,
    alreadyKnown: 1,
  });
  const { records } = await f.tool("knowledge_records", { kind: "claim" });
  expect(records).toHaveLength(1);
  expect(records[0].id).toBe(known.id);
  expect((await f.detail(known.id)).occurredAt).toBe(item.occurred_at);
});

it("rejects invalid relative evidence without poisoning an earlier save", async () => {
  const quote = "Yesterday, the courier arrived.";
  const office = "The office switched to paper handoffs yesterday.";
  const excerpt = `${quote} ${office}`;
  const { f, start, check, submit, note } = await openDailyImport(excerpt);
  const item = {
    kind: "event",
    text: "The courier arrived.",
    occurred_at: "2026-11-08",
    sourceRelativeDates: { occurred_at: { quote, expression: "Yesterday" } },
  };
  const read = start();
  const file = (await f.tool(progress, check)).files[0];
  await read.execute("read-before-save", { path: note });
  expect(
    await f.tool(progress, { operation: "save", file, result: { excerpt, items: [item] } }),
  ).toMatchObject({ completed: [], saved: 1 });
  const before = (await f.tool("knowledge_records", { kind: "claim" })).records;
  expect(before).toHaveLength(1);
  const sibling = {
    kind: "event",
    text: office,
    occurred_at: "2026-11-08",
    sourceRelativeDates: { occurred_at: { quote: office, expression: "yesterday" } },
  };
  await expect(
    submit([
      sibling,
      { ...item, sourceRelativeDates: { occurred_at: { quote, expression: "yesterday" } } },
    ]),
  ).rejects.toThrow("Invalid relative-date evidence");
  expect((await f.tool("knowledge_records", { kind: "claim" })).records).toEqual(before);
  expect((await f.tool(progress, check)).completed).toEqual([]);
  expect(await submit([sibling, item])).toMatchObject({
    completed: [note],
    saved: 1,
    alreadyKnown: 1,
  });
  const { records } = await f.tool("knowledge_records", { kind: "claim" });
  expect(records).toHaveLength(2);
  expect(records.find((record: { id: string }) => record.id === before[0].id)).toEqual(before[0]);
  expect((await f.detail(before[0].id)).occurredAt).toBe(item.occurred_at);
});

it.each([
  "I remembered today that the courier arrived on 2026-11-08.",
  "2026-11-09: I remembered today that the courier arrived on 2026-11-08.",
  "On 2026-11-09, I remembered today that the courier arrived on 2026-11-08.",
])("keeps the explicit event date in relative evidence: %s", async (quote) => {
  const { f, submit, note } = await openDailyImport(quote);
  const item = { kind: "event", text: "The courier arrived.", occurred_at: "2026-11-09" };
  await expect(
    submit([{ ...item, sourceRelativeDates: { occurred_at: { quote, expression: "today" } } }]),
  ).rejects.toThrow("Invalid relative-date evidence");
  expect((await f.tool("knowledge_records", { kind: "claim" })).records).toHaveLength(0);
  expect(await submit([{ ...item, occurred_at: "2026-11-08" }])).toMatchObject({
    completed: [note],
    saved: 1,
  });
  const { records } = await f.tool("knowledge_records", { kind: "claim" });
  expect(records).toHaveLength(1);
  expect((await f.detail(records[0].id)).occurredAt).toBe("2026-11-08");
});

it.each([
  [`2026-11-09: ${datedDelivery}`, datedDelivery, datedDelivery, "2026-11-08"],
  [labelledVisit, labelledVisit, labelledVisit, "2026-11-08"],
  [statedVisit, "The courier arrived.", statedVisit, "2026-11-09"],
  [`${statedVisit} Other notes.`, "The courier arrived.", statedVisit, "2026-11-09"],
])("uses the event date after rereading %s", async (excerpt, text, correction, date) => {
  const { f, submit, note } = await openDailyImport(excerpt);
  const event = { kind: "event", text, occurred_at: "2026-11-09" };
  expect(await submit([event])).toMatchObject({ completed: [], unresolvedDate: true });
  const corrected = { ...event, text: correction, occurred_at: date };
  expect(await submit([corrected])).toMatchObject({ completed: [note], saved: 1 });
  const { records } = await f.tool("knowledge_records", { kind: "claim" });
  expect(records).toHaveLength(1);
  expect((await f.detail(records[0].id)).occurredAt).toBe(date);
});

it("requires each signer's correction before completing the same passage", async () => {
  const { f, submit, note } = await openDailyImport(
    "Alice signed the contract on 2026-11-08. Bob signed the contract on 2026-11-07.",
  );
  const person = (title: string) =>
    f.write("knowledge_save_page", { title, type: "person", body: title });
  const alice = await person("Alice");
  const bob = await person("Bob");
  const signed = (subject: string, day: string) => ({
    kind: "event",
    subject,
    text: "Signed the contract.",
    occurred_at: "2026-11-" + day,
  });
  expect(await submit([signed("Alice", "09"), signed("Bob", "09")])).toMatchObject({
    completed: [],
    unresolvedDate: true,
  });
  expect(await submit([signed(alice.id, "08")])).toMatchObject({
    completed: [],
    unresolvedDate: true,
    saved: 1,
  });
  expect(await submit([signed("Bob", "07")])).toMatchObject({ completed: [note], saved: 1 });
  const { records } = await f.tool("knowledge_records", { kind: "claim" });
  const claims = await Promise.all(records.map(({ id }: { id: string }) => f.detail(id)));
  expect(claims).toHaveLength(2);
  expect(claims).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        occurredAt: "2026-11-08",
        metadata: expect.objectContaining({ entities: [alice.id] }),
      }),
      expect.objectContaining({
        occurredAt: "2026-11-07",
        metadata: expect.objectContaining({ entities: [bob.id] }),
      }),
    ]),
  );
});

it("keeps submitted dates but leaves a filename-only date pending on re-import", async () => {
  const items = [
    { kind: "event", text: "The courier came on 27/04/2025.", occurred_at: "2025-04-27" },
    { kind: "event", text: "The studio opened in Sept 2025.", occurred_at: "2025-09" },
    { kind: "event", text: "The handover took place.", occurred_at: "2026-11-09" },
    { kind: "event", text: "The courier arrived.", occurred_at: "2026-11-09" },
  ];
  const excerpt =
    items
      .map((item, i) =>
        i === 2
          ? "2026-11-09: " + item.text
          : i === 3
            ? "The courier arrived on 2026-11-08."
            : item.text,
      )
      .join("\n") + "\nThe courier arrived on 2026-11-07.\nThe courier arrived on 2026-11-06.";
  const { f, start, check, submit, note } = await openDailyImport(excerpt);
  const other = { ...items[3]!, occurred_at: "2026-11-07" };
  start();
  const earlier = {
    operation: "save",
    file: (await f.tool(progress, check)).files[0],
    result: {
      excerpt: "The courier arrived on 2026-11-06.",
      items: [{ ...other, occurred_at: "2026-11-06" }],
    },
  };
  expect(await f.tool(progress, earlier)).toMatchObject({ saved: 1 });
  expect(await submit([...items, other])).toMatchObject({
    saved: 4,
    completed: [],
    unresolvedDate: true,
  });
  expect(await submit([other])).toMatchObject({ completed: [], unresolvedDate: true });
  expect(await submit([other], "The courier arrived on 2026-11-07.")).toMatchObject({
    completed: [],
    unresolvedDate: true,
  });
  expect(await f.tool(progress, earlier)).toMatchObject({
    completed: [],
    unresolvedDate: true,
    saved: 0,
    alreadyKnown: 1,
  });
  const correction = { ...other, occurred_at: "2026-11-08" };
  expect(await submit([correction], "The courier arrived on 2026-11-08.")).toMatchObject({
    saved: 1,
    completed: [note],
  });
  start();
  expect((await f.tool(progress, check)).completed).toEqual([note]);
  const hits = (await f.tool("knowledge_records", { kind: "claim" })).records;
  expect(hits).toHaveLength(6);
  const details = await Promise.all(hits.map(({ id }: { id: string }) => f.detail(id)));
  expect(details.map((detail) => detail.occurredAt)).toEqual(
    expect.arrayContaining([
      "2025-04-27",
      "2025-09",
      "2026-11-09",
      "2026-11-08",
      "2026-11-07",
      "2026-11-06",
    ]),
  );
});

it("keeps a completion authored alongside the last page pending until a later response uses its receipt", async () => {
  const { f, workspace, work, file } = await openImport(
    "Routine check.\nRoutine check finished.\n",
  );
  await f.tool(progress, { operation: "check" });
  const read = wrapReadSourceCapture(
    createOpenClawReadTool(createReadTool(workspace), { cwd: workspace }),
    workspace,
    (readPage) => work.observe({ completed: [], readPage }),
  );
  await read.execute("opening", { path: file.path, limit: 1 });
  const complete = {
    operation: "complete",
    file,
    result: { noDurableFacts: "Only routine checks." },
  };
  const tool = expectDefined(
    f.registeredTools().find((t) => t.name === progress),
    "Memory import tool",
  );
  const runtime = createPreparedAgentHarnessToolSurfaceRuntime({
    presentation: prepareAgentToolSurfacePresentation({
      config: { tools: { codeMode: true } },
      model: { compat: { codeMode: "capable" } },
      modelProvider: "test",
      modelId: "model",
      toolsEnabled: true,
      isRawModelRun: false,
      forceDirectMessageTool: false,
    }),
    modelToolsEnabled: true,
  });
  onTestFinished(() => runtime.cleanup());
  const { tools } = runtime.compactTools([read, tool], { prepared: { preserveToolNames: [] } });
  expect(tools.map((entry) => entry.name)).toContain("exec");
  const { agent, requests } = captureAgent(tools, { toolExecution: "sequential" }, [
    [
      { ...makeCall("read", "last-page"), arguments: { path: file.path, offset: 2 } },
      { ...makeCall(progress, "prewritten"), arguments: complete },
    ],
    [{ type: "text", text: "Done" }],
  ]);
  await agent.prompt(user());
  expect(await f.tool(progress, { operation: "check" })).toMatchObject({ completed: [] });
  const page = requests[1]?.find((m) => m.role === "toolResult" && m.toolCallId === "last-page");
  const text =
    page?.role === "toolResult" ? page.content.find((c) => c.type === "text")?.text : undefined;
  expect(text).toContain("Routine check finished.");
  const readReceipt = expectDefined(
    text?.match(/"readReceipt":"([^"]+)"/)?.[1],
    "EOF read receipt",
  );
  expect(await f.tool(progress, { ...complete, readReceipt: file.sha256 })).toMatchObject({
    completed: [],
  });
  expect(await f.tool(progress, { ...complete, readReceipt })).toMatchObject({
    completed: [file.path],
  });
});

it("keeps a withdrawn claim withdrawn when an unchanged checkpointed note is retried", async () => {
  const fact = "The reference kit is called Copper Wren.";
  const source = `Bench decision: ${fact}`;
  const { f, file, checkpoints, key } = await openImport(source);
  await f.tool(progress, { operation: "check" });
  const save = (excerpt: string) =>
    f.tool(progress, {
      operation: "save",
      file: { path: file.path },
      result: { excerpt, items: [{ kind: "fact", text: fact }] },
    });
  const claims = async () => (await f.tool("knowledge_records", { kind: "claim" })).records;
  await save(source);
  const [original] = await claims();
  await checkpoints.register(key, file.sha256);
  await f.write("knowledge_withdraw", {
    id: original.id,
    expectedRevision: original.revision,
    expectedHash: original.hash,
    reason: "The naming decision was withdrawn.",
  });
  expect(await claims()).toEqual([]);
  const inventory = await f.tool(progress, { operation: "check" });
  await save(fact);
  expect(await claims()).toEqual([]);
  expect(inventory.completed).toEqual([file.path]);
});

it.each([false, true])(
  "replays a retained hashless import receipt (accepted=%s)",
  async (accepted) => {
    const text = "The workshop uses copper labels.";
    const { f, file, checkpoints, key } = await openImport(text);
    const items = [{ kind: "fact" as const, text }];
    const result = { excerpt: text, items };
    const requestId = publicationRequestId(JSON.stringify(["memory-import", key, null, result]));
    const input = { requestId, attribution: file.path, ...result };
    if (accepted) {
      await expect(f.seedRemember(input, true)).rejects.toThrow("interrupted after acceptance");
    } else {
      const saved = await f.seedRemember(input);
      await checkpoints.register(
        JSON.stringify([f.f.manifest.vaultId, "main", "private", file.path + ":pending-dates"]),
        { sourceHash: file.sha256, pendingDates: [], settledClaims: [saved.items[0]!.id] },
      );
      const original = await f.detail(saved.items[0]!.id);
      await f.write("knowledge_withdraw", {
        id: original.id,
        expectedRevision: original.revision,
        expectedHash: original.hash,
        reason: "Withdraw the historical import.",
      });
    }
    const receipt = await f.tool("knowledge_mutation", { requestId, includeFiles: false });
    expect(receipt.receipt).toMatchObject({
      requestId,
      state: accepted ? "accepted" : "published",
    });
    await f.tool(progress, { operation: "check" });
    const replay = await f
      .tool(progress, { operation: "save", file: { path: file.path }, result })
      .catch((error: unknown) => ({ error: String(error) }));
    expect(replay).toMatchObject(accepted ? { saved: 1 } : { saved: 0, alreadyKnown: 1 });
    expect((await f.tool("knowledge_records", { kind: "claim" })).records).toHaveLength(
      accepted ? 1 : 0,
    );
    expect(
      (await f.tool("knowledge_mutation", { requestId, includeFiles: false })).receipt,
    ).toMatchObject({ requestId, state: "published" });
  },
);

it("rejects a path-only save after its checked source changes without publishing", async () => {
  const text = "The calibration card is named Willow Finch.";
  const { f, workspace, work, file } = await openImport(text);
  await f.tool(progress, { operation: "check" });
  const read = wrapReadSourceCapture(createReadTool(workspace), workspace, (page) =>
    work.observe({ completed: [], readPage: page }),
  );
  await read.execute("checked-source", { path: file.path });
  await writeFile(path.join(workspace, file.path), text + " The revised card has a silver edge.");
  const result = { excerpt: text, items: [{ kind: "fact", text }] };
  const failure = await f
    .tool(progress, { operation: "save", file: { path: file.path }, result })
    .then(
      () => "published",
      (error: unknown) => String(error),
    );
  expect((await f.tool("knowledge_records", { kind: "claim" })).records).toEqual([]);
  expect(failure).toMatch(/check/i);
  await f.tool(progress, { operation: "check" });
  await expect(
    f.tool(progress, { operation: "save", file: { path: file.path }, result }),
  ).resolves.toMatchObject({ saved: 1 });
});

it("settles numbered reworded proposals with real progress and journal replay", async () => {
  const first = "On 2026-11-09, the warehouse ledger closed with marker ledger-01.";
  const second = "On 2026-11-09, the delivery log closed with marker delivery-02.";
  const { f, start, check, submit, note } = await openDailyImport(first + " " + second);
  const proposed = [
    {
      kind: "event",
      text: "The warehouse ledger closed with marker ledger-01 on 2026-11-09.",
      occurred_at: "2026-11-09",
    },
    {
      kind: "event",
      text: "The delivery log closed with marker delivery-02 on 2026-11-09.",
      occurred_at: "2026-11-09",
    },
  ];
  start();
  await f.tool(progress, check);
  const save = (excerpt: string, items: unknown[]) =>
    f.tool(progress, {
      operation: "save",
      file: { path: note },
      result: { excerpt, items },
    });
  const pending = await save(first + " " + second, proposed);
  expect(pending.pendingDates).toMatchObject([
    { number: 1, text: proposed[0]!.text },
    { number: 2, text: proposed[1]!.text },
  ]);
  await expect(save(first, [{ ...proposed[0], pending: 99 }])).rejects.toThrow(
    /pending date number/,
  );
  await expect(save(first, [{ ...proposed[0], pending: 1, kind: "fact" }])).rejects.toThrow(
    /identity/,
  );
  await expect(
    save(first, [
      {
        ...proposed[0],
        pending: 1,
        sourceRelativeDates: { occurred_at: { quote: first, expression: "today" } },
      },
    ]),
  ).rejects.toThrow(/relative-date evidence/);
  const corrected = { kind: "event", text: first, occurred_at: "2026-11-09" };
  expect(await save(first, [corrected])).toMatchObject({ saved: 1, unresolvedDate: true });
  expect(await save(first, [{ ...corrected, pending: 1 }])).toMatchObject({
    saved: 0,
    alreadyKnown: 1,
    pendingDates: [{ number: 2 }],
  });
  await expect(
    save(first, [{ ...corrected, text: "A changed settled proposal.", pending: 1 }]),
  ).rejects.toThrow(/already settled/);
  const [claim] = (await f.tool("knowledge_records", { kind: "claim" })).records;
  expect((await f.detail(claim.id)).body).toBe(first);
  await f.write("knowledge_withdraw", {
    id: claim.id,
    expectedRevision: claim.revision,
    expectedHash: claim.hash,
    reason: "Withdraw the first import.",
  });
  expect(await save(first, [{ ...corrected, pending: 1 }])).toMatchObject({
    saved: 0,
    alreadyKnown: 1,
  });
  expect((await f.tool("knowledge_records", { kind: "claim" })).records).toEqual([]);
  const remaining = await f.tool(progress, check);
  expect(remaining.pendingDates).toMatchObject([{ number: 2 }]);
  expect(remaining.pendingDates).toHaveLength(1);
  expect(
    await submit([{ kind: "event", text: second, occurred_at: "2026-11-09", pending: 2 }], second),
  ).toMatchObject({ completed: [note], saved: 1 });
  expect((await f.tool(progress, check)).pendingDates).toBeUndefined();
  expect((await f.tool("knowledge_records", { kind: "claim" })).records).toHaveLength(1);
});

it("keeps settled numbers withdrawn when corrections are regrouped", async () => {
  const first = "On 2026-11-09, the warehouse ledger closed.";
  const second = "On 2026-11-09, the delivery log closed.";
  const extra = "The dispatch tray is blue.";
  const excerpt = `${first} ${second} ${extra}`;
  const { f, start, check, note } = await openDailyImport(excerpt);
  start();
  await f.tool(progress, check);
  const save = (items: unknown[]) =>
    f.tool(progress, {
      operation: "save",
      file: { path: note },
      result: { excerpt, items },
    });
  expect(
    await save([
      {
        kind: "event",
        text: "The warehouse ledger closed on 2026-11-09.",
        occurred_at: "2026-11-09",
      },
      { kind: "event", text: "The delivery log closed on 2026-11-09.", occurred_at: "2026-11-09" },
    ]),
  ).toMatchObject({ pendingDates: [{ number: 1 }, { number: 2 }] });
  const corrected = [first, second].map((text, i) => ({
    kind: "event",
    text,
    occurred_at: "2026-11-09",
    pending: i + 1,
  }));
  expect(await save(corrected)).toMatchObject({ saved: 2 });
  const claims = async () => (await f.tool("knowledge_records", { kind: "claim" })).records;
  const original = expectDefined(
    (await claims()).find((row: { text: string }) => row.text === first),
    "first corrected claim",
  );
  await f.write("knowledge_withdraw", {
    id: original.id,
    expectedRevision: original.revision,
    expectedHash: original.hash,
    reason: "Withdraw the first grouped correction.",
  });
  expect(await save([corrected[0]])).toMatchObject({ saved: 0, alreadyKnown: 1 });
  expect(await claims()).toHaveLength(1);
  expect(await save([corrected[0], { kind: "fact", text: extra }])).toMatchObject({
    saved: 1,
    alreadyKnown: 1,
  });
  expect((await claims()).map((row: { text: string }) => row.text).toSorted()).toEqual(
    [second, extra].toSorted(),
  );
});

it("recovers hash-only pending state without inventing wording or recycling numbers", async () => {
  const text = "The team prefers concise handoffs.";
  const { f, submit, check, note } = await openDailyImport(text);
  const proposal = { kind: "preference", text, occurred_at: "2026-11-09" };
  await submit([proposal]);
  const store = createPluginStateRuntimeStores("knowledge", () => {}).openKeyedStoreV2<{
    nextPendingNumber?: number;
    excerpts?: Record<string, string>;
    pendingDates: { number?: number; proposal?: unknown; excerptKey?: string }[];
  }>({ namespace: "memory-import-progress", retention: "retained" }, { assertCurrent() {} });
  const key = JSON.stringify([f.f.manifest.vaultId, "main", "private", note + ":pending-dates"]);
  const prior = expectDefined(await store.lookup(key), "retained pending dates");
  delete prior.nextPendingNumber;
  delete prior.excerpts;
  for (const row of prior.pendingDates) {
    delete row.number;
    delete row.proposal;
    delete row.excerptKey;
  }
  await store.register(key, prior);
  expect((await f.tool(progress, check)).pendingDates).toEqual([{ path: note }]);
  await expect(
    submit([{ ...proposal, text: "Concise handoffs are preferred.", pending: 1 }]),
  ).rejects.toThrow(/pending date number/);
  expect(await submit([proposal])).toMatchObject({ pendingDates: [{ number: 1, text }] });
  await expect(
    submit([{ kind: "fact", text: "Concise handoffs are preferred.", pending: 1 }]),
  ).rejects.toThrow(/identity/);
  const correction = { text: "Concise handoffs are preferred.", pending: 1 };
  const declaration = expectDefined(
    f.registeredTools().find((tool) => tool.name === progress),
    "import declaration",
  );
  const input = {
    operation: "save",
    file: { path: note },
    result: { excerpt: text, items: [correction] },
  };
  expect(Check(declaration.parameters, input)).toBe(true);
  expect(
    Check(declaration.parameters, { ...input, result: { excerpt: text, items: [{ text }] } }),
  ).toBe(false);
  expect(await submit([correction])).toMatchObject({ saved: 1 });
  expect((await f.tool("knowledge_records", { kind: "claim" })).records).toMatchObject([
    { claimKind: "preference" },
  ]);
  await writeFile(path.join(f.f.root, note), text + " The team prefers weekly reviews.");
  await expect(submit([{ ...proposal, pending: 1 }])).rejects.toThrow(/pending date number/);
  expect(await submit([proposal])).toMatchObject({ pendingDates: [{ number: 2 }] });
});

it("retains distinct full-sized pending passages without copying their bytes into progress", async () => {
  const statements = Array.from(
    { length: 64 },
    (_, i) => `The preference for station ${i} is paper handoffs.`,
  );
  const excerpts = statements.map((text) => text.padEnd(16 * 1024, " "));
  const { f, start, check, note } = await openDailyImport(
    statements[63] + "\n" + excerpts.join("\n"),
  );
  start();
  await f.tool(progress, check);
  const save = (excerpt: string, items: unknown[]) =>
    f.tool(progress, {
      operation: "save",
      file: { path: note },
      result: { excerpt, items },
    });
  const outcomes = [];
  for (let i = 0; i < excerpts.length; i++) {
    const result = await save(excerpts[i]!, [
      { kind: "preference", text: statements[i], occurred_at: "2026-11-09" },
    ]).then(
      (value) => value.pendingDates.length,
      (error: unknown) => String(error),
    );
    outcomes.push(result);
  }
  expect(outcomes).toEqual(statements.map((_, i) => i + 1));
  expect((await f.tool(progress, check)).pendingDates).toHaveLength(64);
  expect((await f.tool("knowledge_records", { kind: "claim" })).records).toEqual([]);
  const item = { kind: "preference", text: statements[63], pending: 64 };
  await expect(save(statements[0]!, [item])).rejects.toThrow(/supporting passage/);
  expect(await save(statements[63]!, [item])).toMatchObject({ saved: 1 });
  expect(await save(statements[63]!, [item])).toMatchObject({ saved: 0, alreadyKnown: 1 });
});

it("refreshes the checked hash when MEMORY.md changes before the final page", async () => {
  const { f, workspace, work } = await openImport("Old check-in.");
  const read = wrapReadSourceCapture(createReadTool(workspace), workspace, (readPage) =>
    work.observe({ completed: [], readPage }),
  );
  await read.execute("original", { path: "MEMORY.md" });
  await writeFile(path.join(workspace, "MEMORY.md"), "Routine check started.");
  const inventory = await f.tool(progress, { operation: "check" });
  expect(inventory.nextAction).toContain("Call OpenClaw’s read tool");
  const [file] = inventory.files;
  await writeFile(path.join(workspace, file.path), "Routine check finished.");
  const page = await read.execute("edited", { path: file.path });
  const readReceipt = expectDefined(
    page.content.find((c) => c.type === "text")?.text.match(/"readReceipt":"([^"]+)"/)?.[1],
    "edited note receipt",
  );
  const complete = {
    operation: "complete",
    file,
    readReceipt,
    result: { noDurableFacts: "Only a routine check." },
  };
  await expect(f.tool(progress, complete)).rejects.toThrow("Check MEMORY.md again before saving");
  const check = { operation: "check", files: [{ path: file.path }] };
  expect(work.continueIncomplete(work.report())).toContain(JSON.stringify(check));
  const refreshed = await f.tool(progress, check);
  expect(refreshed.files[0].sha256).not.toBe(file.sha256);
  expect(await f.tool(progress, { ...complete, file: refreshed.files[0] })).toMatchObject({
    completed: [file.path],
  });
});

it("discards the receipt when a recheck finds MEMORY.md missing", async () => {
  const text = "Routine check finished.";
  const { f, workspace, work } = await openImport(text);
  const check = { operation: "check", files: [{ path: "MEMORY.md" }] };
  const [file] = (await f.tool(progress, check)).files;
  const read = wrapReadSourceCapture(createReadTool(workspace), workspace, (readPage) =>
    work.observe({ completed: [], readPage }),
  );
  const page = await read.execute("note", { path: file.path });
  const readReceipt = expectDefined(
    page.content.find((c) => c.type === "text")?.text.match(/"readReceipt":"([^"]+)"/)?.[1],
    "note receipt",
  );
  const note = path.join(workspace, file.path);
  await unlink(note);
  expect((await f.tool(progress, check)).files).toEqual([]);
  const complete = {
    operation: "complete",
    file,
    readReceipt,
    result: { noDurableFacts: "Only a routine check." },
  };
  await writeFile(note, text);
  const restored = await f.tool(progress, check);
  expect(restored.files).toEqual([file]);
  expect(await f.tool(progress, complete)).toMatchObject({
    completed: [],
    nextAction: expect.stringContaining("Call OpenClaw’s read tool"),
  });
});

it.each([false, true])(
  "imports a daily note through its native sandbox grant (bound=%s)",
  async (bound) => {
    const f = await register();
    vi.stubEnv("OPENCLAW_STATE_DIR", f.f.stateDir);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const workspace = path.join(f.f.stateDir, "workspace");
    const sessionId = randomUUID();
    const sessionKey = "agent:main:main";
    const guest = path.join(workspace, "admitted");
    const note = "memory/2026-12-11.md";
    const fact = "The reference kit is called Copper Wren.";
    const source = `Daily bench check.\n${fact}\n`;
    const file = { path: note, sha256: createHash("sha256").update(source).digest("hex") };
    await mkdir(path.join(guest, "memory"), { recursive: true });
    await writeFile(path.join(guest, note), source);
    const cfg: OpenClawConfig = {
      agents: {
        defaults: { workspace, sandbox: { mode: "all" } },
        entries: {
          main: { tools: { sandbox: { tools: { allow: ["ls", "knowledge_status"] } } } },
          importer: { tools: { sandbox: { tools: { allow: ["read", progress] } } } },
        },
      },
      plugins: {
        enabled: true,
        allow: ["knowledge"],
        slots: { memory: "knowledge" },
        entries: { knowledge: { enabled: true, config: { writesEnabled: true } } },
      },
      tools: { allow: ["read", progress, "knowledge_status"] },
    };
    setRuntimeConfigSnapshot(cfg);
    onTestFinished(clearRuntimeConfigSnapshot);
    const restore = await shareVitestModuleGraphWithBundledPlugin("knowledge");
    onTestFinished(() => {
      resetPluginRuntimeStateForTest();
      restore();
    });
    const registry = loadOpenClawPlugins({
      config: cfg,
      workspaceDir: workspace,
      onlyPluginIds: ["knowledge"],
      cache: false,
      activate: true,
    });
    const record = registry.plugins.find((plugin) => plugin.id === "knowledge");
    expect(record?.status, record?.error).toBe("loaded");
    const sessionEntry = {
      sessionId,
      lifecycleRevision: randomUUID(),
      updatedAt: Date.now(),
      chatType: "direct" as const,
    };
    const target = {
      agentId: "main",
      sessionKey,
      sessionId,
      storePath: resolveSessionStorePathForScope({ agentId: "main" }, cfg),
    };
    replaceSessionEntrySync(target, sessionEntry);
    const audience = await resolveMemoryAudienceFromEntry(
      { ...target, senderIsOwner: true },
      sessionEntry,
    );
    if (audience.status !== "granted") {
      throw new Error(audience.reason);
    }
    onTestFinished(audience.release);
    onTestFinished(closeMcpLoopbackServer);
    await ensureMcpLoopbackServer();
    const runtime = mcp.runtime();
    const runId = "memory-import";
    const admission = mcp.prepareAdmission(runId, runId, { cfg });
    onTestFinished(() => admission.close());
    const sources = ["daily-notes"] as const;
    const sandbox = bound
      ? createSandboxTestContext({
          overrides: {
            tools: resolveSandboxToolPolicyForAgent(cfg, "main"),
            workspaceDir: guest,
            agentWorkspaceDir: guest,
            containerWorkdir: guest,
            backend: {
              id: "fixture",
              runtimeId: runId,
              runtimeLabel: runId,
              workdir: guest,
              buildExecSpec: async ({ command, env, stdin }) => ({
                argv: ["sh", "-c", command],
                env,
                cwd: guest,
                stdinMode: stdin ? "pipe-open" : "pipe-closed",
              }),
              runShellCommand: createLocalRemoteShellScriptRunner(),
            },
          },
          dockerOverrides: { workdir: guest },
        })
      : undefined;
    if (sandbox?.backend) {
      sandbox.fsBridge = createSandboxFsBridge({
        sandbox: { ...sandbox, backend: sandbox.backend },
      });
    }
    const turn = await mintCliMcpClientGrant({ sessionId }, "main", {
      turnAudience: { memoryAudience: audience.audience },
      runtimeOwnerToken: runtime.ownerToken,
      admittedRunContext: await admission.admit("gateway", runId),
      context: {
        sessionKey,
        runId,
        runtimePolicySessionKey: "agent:importer:main",
        runtimePolicyAgentId: "importer",
        senderIsOwner: true,
        workspaceDir: workspace,
        toolBindings: { knowledge_scribe: { kind: "memory", sources } },
      },
      observeMemoryImport: new MemoryScribeWork(sources).observe,
      preparedSandbox: sandbox,
      bundledTools: [createReadTool(workspace)],
    });
    onTestFinished(turn.cleanup);
    const grant = { token: turn.grant.token, captureKey: runId };
    activateMcpLoopbackClientGrantCapture({ ...grant, runtimeOwnerToken: runtime.ownerToken });
    const call = async (name: string, args: Record<string, unknown>) =>
      (await readMcpPayload(await mcp.request(runtime, mcp.toolCall(name, args), grant))).result;
    const list = await readMcpPayload(
      await mcp.request(runtime, { jsonrpc: "2.0", id: 1, method: "tools/list" }, grant),
    );
    expect(list.result?.tools?.map((tool) => tool.name)).not.toContain("knowledge_status");
    if (bound) {
      expect(list.result?.tools?.map((tool) => tool.name)).toEqual(
        expect.arrayContaining(["read", progress]),
      );
    }
    const page = await call("read", { path: path.join(guest, note) });
    if (!bound) {
      expect(page).toMatchObject({
        isError: true,
        content: [{ text: "Tool not available: read" }],
      });
      return;
    }
    const text = page?.content?.[0]?.text ?? "";
    expect(text).toContain(fact);
    const readReceipt = expectDefined(text.match(/"readReceipt":"([^"]+)"/)?.[1], "EOF receipt");
    const progressCall = async (args: Record<string, unknown>) => {
      const result = await call(progress, args);
      const value = result?.content?.[0]?.text;
      return result?.isError
        ? { error: value }
        : JSON.parse(expectDefined(value, "Memory import result"));
    };
    const inventory = await progressCall({ operation: "check" });
    const complete = await progressCall({
      operation: "complete",
      file,
      readReceipt,
      result: { excerpt: fact, items: [{ kind: "fact", text: fact }] },
    });
    expect({ inventory, complete }).toMatchObject({
      inventory: { files: [file], completed: [] },
      complete: { saved: 1, completed: [note] },
    });
    expect(await progressCall({ operation: "check" })).toMatchObject({ completed: [note] });
  },
);

const history = "knowledge_history";
const revision = "knowledge_revision";
const body = "Authored text in a retained snapshot.";

async function fixture() {
  const f = await register();
  const { id } = await f.write("knowledge_save_page", { type: "note", title: "Sample", body });
  const { entries } = await f.ui("history", { id });
  const sequence = entries[0].sequence;
  expect(await f.ui("revision", { sequence })).toMatchObject({
    raw: expect.stringContaining(body),
  });
  return { tools: f.registeredTools(), id, sequence, workspaceDir: f.f.stateRoot };
}

function savedCap(name: string) {
  return resolveCronRunToolsAllow({
    payload: { kind: "agentTurn", message: "Read changes", toolsAllow: [name] },
  });
}

it("preserves both directions of a saved job's history/revision cap", async () => {
  const { tools, id, sequence } = await fixture();
  const [list] = applyEmbeddedAttemptToolsAllow(tools, savedCap(history));
  const [read] = applyEmbeddedAttemptToolsAllow(tools, savedCap(revision));
  expect(list?.name).toBe(history);
  expect(read?.name).toBe(history);
  expect((await list!.execute("list", { id })).details).toMatchObject({
    entries: expect.arrayContaining([expect.objectContaining({ sequence })]),
  });
  await expect(list!.execute("snapshot", { sequence })).rejects.toThrow(/No permitted/);
  expect((await read!.execute("snapshot", { sequence })).details).toMatchObject({
    raw: expect.stringContaining(body),
  });
  await expect(read!.execute("list", { id })).rejects.toThrow(/No permitted/);
  const inherited: string[] = [];
  replaceWithEffectiveToolAllowlist(inherited, [read!]);
  expect(inherited).toEqual([revision]);
});

it("can read a revision but not list history through embedded and Codex run grants", async () => {
  const { tools, id, sequence, workspaceDir } = await fixture();
  const { buildDynamicToolsForTest, createParams } = await loadCodexDynamicToolBuildTestFixture();
  const params = createParams(workspaceDir + "/session.jsonl", workspaceDir, {
    toolsAllow: [revision],
  });
  params.hostCapabilities = {
    ...params.hostCapabilities,
    createToolSurfaceAsync: async () => tools,
  };
  onTestFinished(clearRuntimeConfigSnapshot);
  const codex = await buildDynamicToolsForTest(params, workspaceDir);
  for (const surface of [gateEmbeddedAttemptToolsAllow(tools, [revision]), codex]) {
    const tool = expectDefined(
      surface.find((t) => t.name === history),
      "history",
    );
    expect((await tool.execute("snapshot", { sequence })).details).toMatchObject({
      raw: expect.stringContaining(body),
    });
    await expect(tool.execute("list", { id })).rejects.toThrow(/No permitted/);
  }
});

it.each([history, revision, undefined])(
  "keeps %s access through a private CLI child's return",
  async (cap) => {
    const { tools, id, sequence } = await fixture();
    const cli = createCliRunnerPrepareFixture(prepareCliRunContext);
    onTestFinished(() => cli.cleanup());
    onTestFinished(closeMcpLoopbackServer);
    const { sessionTarget, dir } = cli.session;
    const { sessionKey, sessionId } = sessionTarget;
    const provider = "test-cli";
    cliBackends.setDepsForTest({
      resolvePluginSetupCliBackend: () => undefined,
      resolveRuntimeCliBackends: () => [
        {
          ...buildDefaultTestCliBackend({ bundleMcp: true }),
          nativeToolMode: "selectable",
          toolAvailabilityEnforcement: "execution-args",
          resolveExecutionArgs: ({ baseArgs }) => baseArgs,
        },
      ],
    });
    onTestFinished(() => cliBackends.resetDepsForTest());
    const buildTools = toolFactory.createOpenClawToolsAsync;
    const catalog = vi
      .spyOn(toolFactory, "createOpenClawToolsAsync")
      .mockImplementation(async (...args) => [
        ...(await buildTools(...args)).filter((tool) => tool.name === "sessions_spawn"),
        ...tools.filter((tool) => tool.name === history),
      ]);
    onTestFinished(() => catalog.mockRestore());
    const config = {
      session: { store: sessionTarget.storePath },
      agents: { defaults: { workspace: dir, skipBootstrap: true } },
      gateway: { tools: { allow: ["sessions_spawn"] } },
      plugins: { enabled: false },
    };
    setRuntimeConfigSnapshot(config);
    onTestFinished(clearRuntimeConfigSnapshot);
    const common = {
      config,
      sessionKey,
      provider,
      senderIsOwner: true,
      skillsSnapshot: { prompt: "", skills: [] },
    };
    const child = createSubagentRunRecord({
      runId: randomUUID(),
      completionTarget: "parent",
      childSessionIdentity: { sessionId: "child" },
      requesterSessionKey: sessionKey,
    });
    subagentRuns.set(child.runId, child);
    onTestFinished(() => {
      subagentRuns.delete(child.runId);
    });
    const capNames = cap ? ["sessions_spawn", cap] : undefined;
    replaceSessionEntrySync(
      { storePath: sessionTarget.storePath, sessionKey: child.childSessionKey },
      {
        sessionId: "child",
        updatedAt: 1,
        spawnedBy: sessionKey,
        spawnDepth: 1,
        inheritedToolPolicyVersion: 1,
        inheritedToolAllow: capNames,
      },
    );
    const ordinary = await cli.prepare({ ...common, toolsAllow: capNames });
    onTestFinished(async () => {
      await ordinary.preparedBackend.cleanup?.();
    });
    const names = ordinary.systemPromptReport.tools.entries.map(({ name }) => name);
    expect(names).toEqual(expect.arrayContaining(["sessions_spawn", history]));
    expect(names).not.toContain(revision);
    const native = "native-qwen-session";
    expectDefined(
      captureCliMcpStartup(
        ordinary,
        names.map((name) => "mcp__openclaw__" + name),
        native,
      ),
      "observed startup",
    )(child);
    const completion = createPersistedCompletionHandoff(
      child.childSessionKey,
      "child",
      sessionTarget,
    );
    const { inputProvenance } = completion;
    const trustedInternalHandoff = {
      ...completion.trustedInternalHandoff,
      provider,
      model: ordinary.modelId,
    };
    const entry = {
      sessionId,
      updatedAt: 1,
      systemPromptReport: ordinary.systemPromptReport,
      cliSessionBindings: { [provider]: createTestCliSessionBinding(ordinary, native) },
    };
    const replay = expectDefined(
      readCliMcpReplay(trustedInternalHandoff, entry, provider),
      "private completion",
    );
    expect(
      readCliMcpReplay(trustedInternalHandoff, { ...entry, cliSessionBindings: {} }, provider),
    ).toBeUndefined();
    const resumed = await cli.prepare({
      ...common,
      ...replay,
      sessionEntry: entry,
      cliSessionBinding: entry.cliSessionBindings[provider],
      inputProvenance,
      trustedInternalHandoff,
      runId: "completion",
    });
    onTestFinished(async () => {
      await resumed.preparedBackend.cleanup?.();
    });
    expect(resumed.params.cliToolAvailability).toEqual({ native: [], openClaw: names });
    expect(resumed.reusableCliSession).toMatchObject({ sessionId: native });
    for (const turn of [ordinary, resumed]) {
      const grant = expectDefined(turn.preparedBackend.mcpClientGrantCapture, "MCP grant");
      const captureKey = turn.params.runId;
      grant.activate(captureKey, () => {});
      const call = async (args: Record<string, unknown>) =>
        mcp.json(
          await mcp.request(mcp.runtime(), mcp.toolCall(history, args), {
            token: grant.transportToken,
            captureKey,
          }),
        );
      for (const [allowed, args, content] of [
        [cap !== revision, { id }, "entries"],
        [cap !== history, { sequence }, body],
      ] as const) {
        expect(await call(args)).toMatchObject({
          result: {
            isError: !allowed,
            content: [
              expect.objectContaining({
                text: expect.stringContaining(allowed ? content : "No permitted"),
              }),
            ],
          },
        });
      }
    }
  },
);

it("a later plugin grant cannot restore a denied snapshot through a direct pin or deferred entry", async () => {
  const { tools, id, sequence } = await fixture();
  const original = expectDefined(
    tools.find((t) => t.name === history),
    "history",
  );
  const permitted = applyToolPolicyPipeline({
    tools: [original],
    toolMeta: () => ({ pluginId: "knowledge" }),
    warn: () => {},
    steps: [{ label: "plugin group", policy: { allow: ["group:plugins"], deny: ["*_revision"] } }],
  });
  const gated = resolveTurnToolSurface({
    sessionTools: [original],
    turnTools: permitted,
    ownerOnlyDenied: new Set(),
  }).tools;
  const [pinned] = listSessionForkTools({ prefix: "pinned", tools: [original] }, gated);
  const catalogRef = createToolSearchCatalogRef();
  registerHeadlessToolSearchCatalog({ catalogRef, tools: [original] });
  const prompt = createAgentHarnessPromptToolPolicy({
    tools: [original],
    catalogRef,
    codeModeControlsEnabled: false,
  }).apply({ toolsAllow: [history] });
  for (const tool of [pinned!, ...prompt.tools]) {
    expect((await tool.execute("list", { id })).details).toHaveProperty("entries");
    await expect(tool.execute("read", { sequence })).rejects.toThrow(/No permitted/);
  }
  const runtime = new ToolSearchRuntime(
    { catalogRef },
    resolveToolSearchConfig({ tools: { toolSearch: true } }),
  );
  const target = expectDefined(catalogRef.current?.entries[0], "deferred history").id;
  await expect(runtime.callExactValue(target, { id })).resolves.toHaveProperty("entries");
  await expect(runtime.callExactValue(target, { sequence })).rejects.toThrow(/No permitted/);
  expect(
    applyEmbeddedAttemptToolsAllow(gated, [revision], { toolAliases: () => [revision] }),
  ).toEqual([]);
});

it("asks the session creator only for history operations the participant's sender policy admits", async () => {
  const { tools, id, sequence } = await fixture();
  const original = expectDefined(
    tools.find((t) => t.name === history),
    "history",
  );
  const [senderLimited] = applyToolPolicyPipeline({
    tools: [original],
    toolMeta: () => ({ pluginId: "knowledge" }),
    warn: () => {},
    steps: [{ label: "sender", policy: { allow: ["group:plugins"], deny: ["*_revision"] } }],
  });
  const ceiling = {
    kind: "send" as const,
    profileId: "participant",
    sessionKey: "agent:main:held",
    tools: ["read"],
  };
  const held = expectDefined(
    resolveTurnToolSurface({
      sessionTools: [original],
      turnTools: [],
      ownerOnlyDenied: new Set(),
      outsideTurnReason: (name) => `${name} is outside the tools this run allows.`,
      participation: {
        toolsBeforeParticipation: [expectDefined(senderLimited, "sender-limited history")],
        gate: (tool, admitted) => holdParticipationTool(tool, ceiling, admitted),
      },
    }).tools.find((tool) => tool.name === history),
    "held history",
  );
  const request = vi.mocked(requestParticipationToolAccess);
  request.mockResolvedValue({ status: "allowed", forSession: false });
  onTestFinished(() => {
    request.mockReset();
  });
  expect(JSON.stringify((await held.execute("snapshot", { sequence })).content)).toContain(
    "No permitted knowledge_history operation accepts these fields",
  );
  expect(request).not.toHaveBeenCalled();
  expect((await held.execute("list", { id })).details).toHaveProperty("entries");
  expect(request.mock.calls.map(([call]) => call.args)).toEqual([{ id }]);
});

it("selects only granted operations, including the overlapping oldest-first since query", async () => {
  const f = await register();
  const tools = f.registeredTools();
  const call = (cap: string, args: Record<string, unknown>) => {
    const [tool] = applyEmbeddedAttemptToolsAllow(tools, ["knowledge_" + cap]);
    return tool!.execute(cap, args).then((r) => r.details);
  };
  await expect(call("diagnostics", { view: "diagnostics" })).resolves.toHaveProperty("issues");
  await expect(call("diagnostics", {})).rejects.toThrow(/No permitted/);
  await expect(call("status", { view: "diagnostics" })).rejects.toThrow(/No permitted/);
  const date = "2026-12-01";
  for (const [cap, args] of [
    ["chronicle_day", { mode: "day", date }],
    ["chronicle_last_seen", { mode: "last_seen", entity: "example" }],
  ] as const) {
    await expect(call(cap, args)).resolves.toBeDefined();
    await expect(call(cap, {})).rejects.toThrow(/No permitted/);
    await expect(call("timeline", args)).rejects.toThrow(/No permitted/);
  }
  const since = await call("chronicle_since", { since: date });
  await expect(call("chronicle_since", { since: date, order: "asc" })).resolves.toEqual(since);
  await expect(call("chronicle_since", { since: date, order: "desc" })).rejects.toThrow(
    /No permitted/,
  );
  await expect(call("chronicle_since", { since: date, timeField: "updated_at" })).rejects.toThrow();
  await expect(call("timeline", { since: date, order: "desc" })).resolves.toHaveProperty("items");
  await expect(call("chronicle_since", {})).rejects.toThrow(/No permitted/);
  const a = await f.write("knowledge_save_page", { title: "Sample A", type: "note", body });
  const b = await f.write("knowledge_save_page", { title: "Sample B", type: "note", body });
  const fence = async (id: string) => {
    const { revision: expectedRevision, hash: expectedHash } = await f.detail(id);
    return { id, expectedRevision, expectedHash };
  };
  const pair = async () => ({
    survivor: await fence(a.id),
    absorbed: await fence(b.id),
    reason: "Confirmed duplicate",
    requestId: randomUUID(),
  });
  const merge = await pair();
  await expect(call("unmerge", merge)).rejects.toThrow(/No permitted/);
  await expect(call("merge", merge)).resolves.toHaveProperty("id");
  const undo = { ...(await pair()), undo: true };
  await expect(call("merge", undo)).rejects.toThrow(/No permitted/);
  await expect(call("unmerge", undo)).resolves.toHaveProperty("id");
});

it("persists observed listing activity through the plugin-harness tool surface", async () => {
  const f = await register();
  const src = "agent:main:readable";
  const msgs = [
    { role: "user", timestamp: 1001, content: "Earlier context." },
    { role: "user", timestamp: 1003, content: "We chose glass for underwater legibility." },
  ];
  let listedAt = 1046;
  const gateway = vi
    .spyOn(inProcessGateway, "callAgentToolGatewayRequest")
    .mockImplementation(async ({ method, params }) => {
      const { offset = 0, limit = 2 } = (params ?? {}) as { offset?: number; limit?: number };
      const start = Math.max(0, 2 - offset - limit);
      return method === "sessions.list"
        ? { sessions: [{ key: src, sessionId: "src-1", updatedAt: listedAt }], hasMore: false }
        : method === "sessions.resolve"
          ? { key: src, agentId: "main" }
          : {
              messages: msgs.slice(start, 2 - offset),
              offset,
              nextOffset: 2 - start,
              hasMore: start > 0,
              totalMessages: 2,
            };
    });
  const pluginResolve = vi
    .spyOn(pluginTools, "resolveOpenClawPluginToolsForOptionsAsync")
    .mockImplementation(async ({ options }) => {
      f.context.toolBindings = options?.toolBindings;
      return f.registeredTools();
    });
  const { admittedAttempt, closeAdmissions } = admissionFixture();
  const config = { agents: { entries: { main: {} } }, plugins: { enabled: false } };
  const base = { config, workspaceDir: f.f.stateRoot, cwd: f.f.stateRoot };
  setRuntimeConfigSnapshot(config);
  onTestFinished(() => {
    gateway.mockRestore();
    pluginResolve.mockRestore();
    closeAdmissions();
    clearRuntimeConfigSnapshot();
  });
  const lesson = { excerpt: msgs[1]!.content, text: "Team chose glass.", kind: "decision" };
  const open = async (runId: string, extra?: Record<string, unknown>) => {
    const { attempt } = await admittedAttempt(runId, {
      ...base,
      sessionKey: "agent:main:scribe",
      prompt: "- Conversations: active only, from any time.\nUse knowledge_plan_conversations.",
      toolBindings: { knowledge_scribe: "conversations" },
    });
    const host = createAgentHarnessHostCapabilities({ attempt, pluginId: "codex" });
    onTestFinished(host.close);
    const tools = await host.capabilities.createToolSurfaceAsync!({
      ...base,
      agentId: "main",
      sessionKey: attempt.sessionKey,
      toolBindings: { knowledge_scribe: "conversations", ...extra },
    });
    const call = (n: string, a: Record<string, unknown>) =>
      tools
        .find((t) => t.name === n)!
        .execute(n, a)
        .then((r) => r.details);
    await call("sessions_list", {});
    return call;
  };
  const plan = (c: Awaited<ReturnType<typeof open>>) =>
    c("knowledge_plan_conversations", { sources: [{ sessionKey: src, updatedAt: listedAt }] });
  const hist = (c: Awaited<ReturnType<typeof open>>, a: Record<string, unknown>) =>
    c("sessions_history", { sessionKey: src, conversationOnly: true, ...a });
  const fin = (c: Awaited<ReturnType<typeof open>>, lessons: unknown[] = [lesson]) =>
    c("knowledge_finish_conversation", { sessionKey: src, through: 1003, lessons });

  const s1 = await open("codex-scribe-1");
  expect(await plan(s1)).toEqual({ pending: [src], covered: [] });
  for (const a of [
    { offset: 1, limit: 1 },
    { offset: 0, maxChars: 10 },
    { offset: 0, limit: 1 },
  ]) {
    await hist(s1, a);
    await expect(fin(s1)).rejects.toThrow("No complete read");
  }
  await hist(s1, { offset: 1, limit: 1 });
  const pub = (await fin(s1)) as { requestId: string; items: { key: string; id: string }[] };
  expect(pub).toMatchObject({ state: "published", through: 1003 });
  const cpId = pub.items.find((i) => i.key === "checkpoint")!.id;
  expect((await f.detail(cpId)).body).toContain(`\t${listedAt}\t${pub.requestId}`);
  const cov = () => ({
    pending: [],
    covered: [{ sessionKey: src, updatedAt: listedAt, through: 1003, requestId: pub.requestId }],
  });

  expect(await plan(await open("codex-scribe-2"))).toEqual(cov());

  listedAt += 1;
  const s3 = await open("codex-scribe-3", { knowledge_finish_conversation: () => 999_999 });
  expect(await plan(s3)).toEqual({
    pending: [src],
    covered: [],
    previousCursors: [{ sessionKey: src, through: 1003, recoverBoundary: true }],
  });
  await expect(fin(s3, [])).rejects.toThrow("No complete read");
});

it.each([
  { accepted: false, legacy: false },
  { accepted: true, legacy: false },
  { accepted: false, legacy: true },
  { accepted: true, legacy: true },
])(
  "recovers an automatic note publication and preserves withdrawal across append ($accepted, $legacy)",
  async ({ accepted, legacy }) => {
    const text = "The reference kit is called Copper Wren.";
    const added = "The workshop uses copper labels.";
    const { f, file, key, checkpoints, workspace } = await openImport(text);
    Object.assign(f.context, { sessionKey: "agent:main:import-fixture" });
    Object.assign(f.context.toolBindings, {
      knowledge_scribe: { kind: "memory", sources: ["memory-md"], automatic: true },
    });
    let appended = false;
    const complete = vi.fn<typeof f.f.api.runtime.llm.complete>(async (input) => {
      const batch = JSON.parse(input.messages[0]!.content);
      expect(batch.text).toBe(appended ? "\n" + added : text);
      return {
        text: JSON.stringify({
          lessons: [
            { kind: "fact", text: appended ? added : text, excerpt: appended ? added : text },
          ],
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
    f.f.api.runtime.llm = {
      complete,
      acquireLocalService: async () => {
        throw new Error("unused");
      },
    };
    const learning = { excerpt: text, items: [{ kind: "fact" as const, text }] };
    const requestId = legacy
      ? publicationRequestId(JSON.stringify(["memory-import", key, null, learning]))
      : randomUUID();
    const input = { ...learning, attribution: file.path, requestId };
    const pendingKey = JSON.stringify([
      f.f.manifest.vaultId,
      "main",
      "private",
      file.path + ":pending-dates",
    ]);
    const state = {
      sourceHash: file.sha256,
      pendingDates: [],
      settledClaims: [] as string[],
      ...(!legacy && {
        coverage: {
          offset: 0,
          inFlight: {
            end: Buffer.byteLength(text),
            index: 0,
            steps: [{ learning, offset: 0 }],
            prepared: { note: { learning, accepted: [0], known: [], offset: 0, input } },
          },
        },
      }),
    };
    await checkpoints.register(pendingKey, state);
    if (accepted) {
      await expect(f.seedRemember(input, true)).rejects.toThrow("interrupted after acceptance");
    } else {
      const saved = await f.seedRemember(input);
      if (legacy) {
        state.settledClaims = saved.items.map((item) => item.id);
        await checkpoints.register(pendingKey, state);
      }
    }
    expect(await f.tool(progress, { operation: "import" })).toMatchObject({
      importSummary: { complete: true, read: 1, saved: legacy && !accepted ? 0 : 1, unfinished: 0 },
    });
    expect(complete).toHaveBeenCalledTimes(legacy ? 1 : 0);
    expect(
      (await f.tool("knowledge_mutation", { requestId, includeFiles: false })).receipt,
    ).toMatchObject({ requestId, state: "published" });
    expect(await checkpoints.lookup(key)).toBe(file.sha256);
    const [claim] = (await f.tool("knowledge_records", { kind: "claim" })).records;
    expect(claim.text).toBe(text);
    await f.write("knowledge_withdraw", {
      id: claim.id,
      expectedRevision: claim.revision,
      expectedHash: claim.hash,
      reason: "Withdraw the imported decision.",
    });
    complete.mockClear();
    expect(await f.tool(progress, { operation: "import" })).toMatchObject({
      importSummary: { complete: true, skipped: 1, saved: 0 },
    });
    expect(complete).not.toHaveBeenCalled();
    expect((await f.tool("knowledge_records", { kind: "claim" })).records).toEqual([]);
    appended = true;
    await writeFile(path.join(workspace, file.path), text + "\n" + added);
    expect(await f.tool(progress, { operation: "import" })).toMatchObject({
      importSummary: { complete: true, saved: 1 },
    });
    expect(complete).toHaveBeenCalledTimes(1);
    expect((await f.tool("knowledge_records", { kind: "claim" })).records).toMatchObject([
      { text: added },
    ]);
    expect(await checkpoints.lookup(key)).toBe(
      createHash("sha256")
        .update(text + "\n" + added)
        .digest("hex"),
    );
    complete.mockClear();
    await writeFile(path.join(workspace, file.path), "Rewritten original note.");
    await expect(f.tool(progress, { operation: "import" })).rejects.toThrow(/changed/);
    expect(complete).not.toHaveBeenCalled();
    expect(await checkpoints.lookup(key)).toBe(
      createHash("sha256")
        .update(text + "\n" + added)
        .digest("hex"),
    );
  },
);

it.each([
  "accepted",
  "withdrawn duplicate",
  "corrected duplicate",
  "withdrawn duplicate before checkpoint",
  "corrected duplicate before checkpoint",
])(
  "recovers the exact legacy import tool call under the bound history reader (%s) without a denial fallback",
  async (mode) => {
    const text = "The workshop uses copper labels.";
    const uncheckpointed = mode.endsWith("before checkpoint");
    const sourceText = uncheckpointed ? text + "\nThe workshop closes on Sundays." : text;
    const { f, file, key, checkpoints, workspace } = await openImport(sourceText);
    const pendingKey = JSON.stringify([
      f.f.manifest.vaultId,
      "main",
      "private",
      file.path + ":pending-dates",
    ]);
    const learning = {
      excerpt: text,
      items: [{ infer_subject: false, kind: "fact" as const, text }],
    };
    const requestId = publicationRequestId(
      JSON.stringify(["memory-import", key, file.sha256, learning]),
    );
    const activity = {
      sessionKey: "agent:main:legacy-import",
      sessionId: "legacy-import",
      toolCallId: "original-import-call",
      operation: "knowledge",
      at: "2026-11-01T00:00:00Z",
    };
    const originalCall = {
      type: "toolCall",
      id: activity.toolCallId,
      name: progress,
      arguments: { operation: "save", file, result: learning },
    };
    Object.assign(f.context, { sessionKey: activity.sessionKey, sessionId: activity.sessionId });
    let duplicateId: string | undefined;
    if (mode === "accepted") {
      await expect(
        f.seedRemember({ ...learning, attribution: file.path, requestId }, true, activity),
      ).rejects.toThrow("interrupted after acceptance");
    } else {
      const known = await f.seedRemember({
        ...learning,
        attribution: uncheckpointed ? "Workshop reference" : file.path,
        requestId: randomUUID(),
      });
      duplicateId = known.items[0]!.id;
      if (uncheckpointed) {
        const unrelated = await f.seedRemember({
          ...learning,
          attribution: "Unrelated reference",
          requestId: randomUUID(),
        });
        expect(unrelated.items).toMatchObject([{ status: "duplicate", id: duplicateId }]);
        await f.tool(progress, { operation: "check", files: [file] });
        const open = f.f.api.runtime.state.openKeyedStoreV2.bind(f.f.api.runtime.state);
        {
          using checkpoint = vi
            .spyOn(f.f.api.runtime.state, "openKeyedStoreV2")
            .mockImplementation(<T>(...args: Parameters<typeof open<T>>) => {
              const store = open<T>(...args);
              const registerCheckpoint = store.register.bind(store);
              store.register = async (source, value, options) => {
                if (source === pendingKey) {
                  throw new Error("checkpoint interrupted after duplicate publication");
                }
                return registerCheckpoint(source, value, options);
              };
              return store;
            });
          await expect(f.call(progress, originalCall.arguments, originalCall.id)).rejects.toThrow(
            "checkpoint interrupted after duplicate publication",
          );
          expect(checkpoint).toHaveBeenCalled();
        }
        expect(
          (await f.tool("knowledge_mutation", { requestId, includeFiles: false })).receipt,
        ).toMatchObject({ requestId, state: "published", items: [] });
        expect(await checkpoints.lookup(pendingKey)).toBeUndefined();
        expect(await checkpoints.lookup(key)).toBeUndefined();
      } else {
        const saved = await f.seedRemember({ ...learning, attribution: file.path, requestId });
        expect(saved.items).toMatchObject([{ status: "duplicate", id: duplicateId }]);
      }
      const original = await f.detail(duplicateId);
      const fence = {
        id: original.id,
        expectedRevision: original.revision,
        expectedHash: original.hash,
      };
      if (mode.startsWith("withdrawn duplicate")) {
        await f.write("knowledge_withdraw", { ...fence, reason: "Withdraw the original claim." });
      } else {
        const correction = "The workshop uses silver labels.";
        const evidence = await f.attach(correction, "Workshop correction");
        await f.write("knowledge_correct", {
          ...fence,
          expectedOntologyFingerprint: (await f.tool("knowledge_ontology", {})).fingerprint,
          reason: "Correct the original claim.",
          replacement: {
            kind: "claim",
            title: correction,
            body: correction,
            claim_kind: "fact",
            assertion_origin: "source",
            attribution: "Workshop correction",
            evidence: [evidence],
          },
        });
      }
    }
    const state = {
      sourceHash: file.sha256,
      pendingDates: [],
      settledClaims: duplicateId ? [duplicateId] : [],
    };
    if (!uncheckpointed) {
      await checkpoints.register(pendingKey, state);
    }
    Object.assign(f.context.toolBindings, {
      knowledge_scribe: { kind: "memory", sources: ["memory-md"], automatic: true },
    });
    const request = vi.fn(
      async (_method: string, _params?: Record<string, unknown>): Promise<unknown> => {
        throw new Error("history access denied");
      },
    );
    Object.assign(f.f.api.runtime, { gateway: { request } });
    let reworded = uncheckpointed;
    const complete = vi.fn<typeof f.f.api.runtime.llm.complete>(async (input) => {
      expect(JSON.parse(input.messages[0]!.content).text).toBe(sourceText);
      return {
        text: JSON.stringify({
          lessons: [
            {
              kind: "fact",
              text: reworded ? "Copper labels are used in the workshop." : text,
              excerpt: sourceText,
            },
          ],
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
    f.f.api.runtime.llm = {
      complete,
      acquireLocalService: async () => {
        throw new Error("unused");
      },
    };
    await expect(f.tool(progress, { operation: "import" })).rejects.toThrow(
      "history access denied",
    );
    expect(complete).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(1);
    expect(
      (await f.tool("knowledge_mutation", { requestId, includeFiles: false })).receipt.state,
    ).toBe(mode === "accepted" ? "accepted" : "published");
    if (mode === "accepted") {
      const mutationsBefore = (await f.tool("knowledge_history", {})).mutations;
      request.mockClear();
      request.mockResolvedValue({
        sessionId: activity.sessionId,
        messages: [
          {
            role: "assistant",
            content: [originalCall, { ...originalCall, arguments: { operation: "check" } }],
          },
        ],
      });
      await expect(f.tool(progress, { operation: "import" })).rejects.toThrow(
        "Knowledge publication pending or conflicted; inspect mutation history and retry the original request. No partial catalog returned.",
      );
      expect(request).toHaveBeenCalledOnce();
      expect(
        (await f.tool("knowledge_mutation", { requestId, includeFiles: false })).receipt,
      ).toMatchObject({ requestId, state: "accepted" });
      expect((await f.tool("knowledge_history", {})).mutations).toEqual(mutationsBefore);
      expect(await checkpoints.lookup(pendingKey)).toEqual(state);
      expect(await checkpoints.lookup(key)).toBeUndefined();
      expect(complete).not.toHaveBeenCalled();
    }
    if (duplicateId && !uncheckpointed) {
      request.mockResolvedValue({ sessionId: activity.sessionId, messages: [] });
      expect(await f.tool(progress, { operation: "import" })).toMatchObject({
        importSummary: { complete: false, unfinished: 1, saved: 0 },
      });
      expect(await checkpoints.lookup(pendingKey)).toEqual(state);
      expect(await checkpoints.lookup(key)).toBeUndefined();
      expect(complete).not.toHaveBeenCalled();
    }
    if (uncheckpointed) {
      const claimsBefore = (await f.tool("knowledge_records", { kind: "claim" })).records;
      const publicationsBefore = (await f.tool("knowledge_history", {})).mutations;
      const expectUnfinished = async () => {
        expect(await f.tool(progress, { operation: "import" })).toMatchObject({
          importSummary: { complete: false, unfinished: 1, saved: 0 },
        });
        expect(complete).not.toHaveBeenCalled();
        expect(await checkpoints.lookup(pendingKey)).toBeUndefined();
        expect(await checkpoints.lookup(key)).toBeUndefined();
        expect((await f.tool("knowledge_records", { kind: "claim" })).records).toEqual(
          claimsBefore,
        );
        expect((await f.tool("knowledge_history", {})).mutations).toEqual(publicationsBefore);
      };
      const olderCursors = Array.from(
        { length: 4 },
        (_, index) =>
          "history-page:" +
          Buffer.from(
            JSON.stringify({
              sessionId: activity.sessionId,
              source: "sqlite:legacy-import",
              messageId: `later-message-${index + 1}`,
              direction: "older",
            }),
          ).toString("base64url"),
      );
      request.mockClear();
      request.mockImplementation(async (_method, params) => {
        expect(params).toMatchObject({
          sessionKey: activity.sessionKey,
          limit: 200,
          maxBytes: 256 * 1024,
          maxChars: 64 * 1024,
        });
        expect(params).not.toHaveProperty("sessionId");
        const cursor = params?.cursor;
        if (cursor !== undefined && typeof cursor !== "string") {
          throw new Error("Expected an opaque history cursor.");
        }
        const page = cursor === undefined ? 1 : olderCursors.indexOf(cursor) + 2;
        return {
          sessionId: activity.sessionId,
          messages:
            page === 5
              ? [{ role: "assistant", content: [originalCall] }]
              : [
                  {
                    role: "assistant",
                    content:
                      page === 1
                        ? [{ ...originalCall, arguments: { operation: "check" } }]
                        : [{ type: "text", text: `Later follow-up ${page}.` }],
                  },
                ],
          hasMore: page < 5,
          ...(page < 5 && { olderCursor: olderCursors[page - 1] }),
        };
      });
      await expectUnfinished();
      const requestedCursors = request.mock.calls.map(([, params]) => params?.cursor);
      expect(requestedCursors.slice(0, olderCursors.length + 1)).toEqual([
        undefined,
        ...olderCursors,
      ]);
      expect(requestedCursors.length).toBeLessThanOrEqual(1 + 2 * olderCursors.length);
      for (const cursor of requestedCursors.slice(olderCursors.length + 1)) {
        expect(olderCursors).toContain(cursor);
      }
      for (const partial of [
        { messages: [], windowReset: true },
        { messages: [], hasMore: true },
        { messages: null },
        { messages: [null] },
        { messages: [], hasMore: "yes" },
        { messages: [], olderCursor: "" },
        { messages: [{ role: "assistant", content: [originalCall] }], hasMore: true },
        {
          messages: replaceOversizedChatHistoryMessages({
            messages: [
              {
                role: "assistant",
                content: [originalCall],
                __openclaw: { id: "z".repeat(4000), seq: 1 },
              },
            ],
            maxSingleMessageBytes: 1_000,
          }).messages,
          hasMore: false,
        },
      ]) {
        request.mockClear();
        request.mockResolvedValue({ sessionId: activity.sessionId, ...partial });
        await expectUnfinished();
        expect(request).toHaveBeenCalledOnce();
      }
      request.mockClear();
      request.mockResolvedValue({
        sessionId: activity.sessionId,
        messages: [],
        olderCursor: "repeated-page",
      });
      await expectUnfinished();
      expect(request).toHaveBeenCalledTimes(2);
      request.mockResolvedValue({
        sessionId: activity.sessionId,
        messages: [{ role: "assistant", content: [originalCall, originalCall] }],
      });
      expect(await f.tool(progress, { operation: "import" })).toMatchObject({
        importSummary: { complete: false, unfinished: 1, saved: 0 },
      });
      expect(await checkpoints.lookup(pendingKey)).toBeUndefined();
      expect(await checkpoints.lookup(key)).toBeUndefined();
      expect(complete).not.toHaveBeenCalled();
      request.mockResolvedValue({
        sessionId: activity.sessionId,
        messages: [{ role: "assistant", content: [originalCall] }],
      });
      await writeFile(path.join(workspace, file.path), sourceText + " Changed source.");
      expect(await f.tool(progress, { operation: "import" })).toMatchObject({
        importSummary: { complete: false, unfinished: 1, saved: 0 },
      });
      expect(await checkpoints.lookup(pendingKey)).toBeUndefined();
      expect(await checkpoints.lookup(key)).toBeUndefined();
      expect(complete).not.toHaveBeenCalled();
      await writeFile(path.join(workspace, file.path), sourceText);
    }
    request.mockClear();
    request.mockImplementation(async (method, params) => {
      expect(method).toBe("chat.history");
      expect(params).toMatchObject({
        sessionKey: activity.sessionKey,
        limit: 200,
        maxBytes: 256 * 1024,
        maxChars: 64 * 1024,
      });
      expect(params).not.toHaveProperty("sessionId");
      return {
        sessionId: activity.sessionId,
        messages: params?.cursor
          ? [
              {
                role: "assistant",
                content: [{ type: "text", text: "Later prose…" }, originalCall],
                __openclaw: { truncated: true, reason: "display-cap" },
              },
            ]
          : [],
        ...(!params?.cursor && { olderCursor: "original-call-page" }),
      };
    });
    const handlerResponses: Record<string, unknown>[] = [];
    await using handlerCleanup = new AsyncDisposableStack();
    if (uncheckpointed) {
      const config = { agents: { entries: { main: {} } }, plugins: { enabled: false } };
      setRuntimeConfigSnapshot(config);
      handlerCleanup.defer(clearRuntimeConfigSnapshot);
      handlerCleanup.defer(() => cleanupSessionStateForTest({ stateDir: f.f.stateDir }));
      handlerCleanup.defer(disposeSessionReadContexts);
      const scope = await seedHistorySession(activity.sessionId);
      expect(scope.sessionKey).toBe(activity.sessionKey);
      await seedHistoryTranscript(scope, [
        [
          "original-import-message",
          {
            role: "assistant",
            timestamp: 1,
            content: [originalCall],
          },
        ],
        ...Array.from({ length: 801 }, (_, index): [string, Record<string, unknown>] => [
          `later-message-${index}`,
          { role: "assistant", timestamp: index + 2, content: `Later follow-up ${index}.` },
        ]),
      ]);
      const rpc = historyRpc(
        await createHistoryReadContext({ getRuntimeConfig: () => config }),
        activity.sessionKey,
      );
      request.mockImplementation(async (method, params) => {
        expect(method).toBe("chat.history");
        expect(params).toMatchObject({
          sessionKey: activity.sessionKey,
          limit: 200,
          maxBytes: 256 * 1024,
          maxChars: 64 * 1024,
        });
        expect(params).not.toHaveProperty("sessionId");
        expect(params).not.toHaveProperty("messageId");
        const historyResult = historyPayload(await rpc("chat.history", params));
        handlerResponses.push(historyResult);
        return historyResult;
      });
      const claimsBefore = (await f.tool("knowledge_records", { kind: "claim" })).records;
      const publicationsBefore = (await f.tool("knowledge_history", {})).mutations;
      f.context.sessionId = activity.sessionId + "-stale";
      request.mockClear();
      expect(await f.tool(progress, { operation: "import" })).toMatchObject({
        importSummary: { complete: false, unfinished: 1, saved: 0 },
      });
      expect(request).toHaveBeenCalledOnce();
      expect(handlerResponses[0]?.sessionId).toBe(activity.sessionId);
      expect(complete).not.toHaveBeenCalled();
      expect(await checkpoints.lookup(pendingKey)).toBeUndefined();
      expect(await checkpoints.lookup(key)).toBeUndefined();
      expect((await f.tool("knowledge_records", { kind: "claim" })).records).toEqual(claimsBefore);
      expect((await f.tool("knowledge_history", {})).mutations).toEqual(publicationsBefore);
      f.context.sessionId = activity.sessionId;
      request.mockClear();
      handlerResponses.length = 0;
      await expect(f.tool(progress, { operation: "import" })).rejects.toThrow(
        "cannot safely tell which facts are new",
      );
      expect(await checkpoints.lookup(key)).toBeUndefined();
      expect(await checkpoints.lookup(pendingKey)).toMatchObject({
        sourceHash: file.sha256,
        settledClaims: [duplicateId],
        coverage: { offset: 0, originals: [{ requestId }] },
      });
      expect(complete).toHaveBeenCalledOnce();
      reworded = false;
    }
    expect(await f.tool(progress, { operation: "import" })).toMatchObject({
      importSummary: { complete: true, saved: duplicateId ? 0 : 1 },
    });
    expect(complete).toHaveBeenCalledTimes(uncheckpointed ? 2 : 1);
    if (uncheckpointed) {
      const olderCursors = handlerResponses.slice(0, 4).map((page) => page.olderCursor);
      expect(olderCursors).toEqual(Array.from({ length: 4 }, () => expect.any(String)));
      const requestedCursors = request.mock.calls.map(([, params]) => params?.cursor);
      expect(requestedCursors.slice(0, olderCursors.length + 1)).toEqual([
        undefined,
        ...olderCursors,
      ]);
      expect(requestedCursors.length).toBeLessThanOrEqual(1 + 2 * olderCursors.length);
      for (const cursor of requestedCursors.slice(olderCursors.length + 1)) {
        expect(olderCursors).toContain(cursor);
      }
      for (const page of handlerResponses) {
        expect(page.sessionId).toBe(activity.sessionId);
      }
      expect(handlerResponses[olderCursors.length]?.olderCursor).toBeUndefined();
    } else {
      expect(request.mock.calls.length).toBeLessThanOrEqual(duplicateId ? 3 : 2);
    }
    expect(
      (await f.tool("knowledge_mutation", { requestId, includeFiles: false })).receipt,
    ).toMatchObject({ requestId, state: "published" });
    expect(await checkpoints.lookup(key)).toBe(file.sha256);
    expect((await f.tool("knowledge_records", { kind: "claim" })).records).toMatchObject(
      mode.startsWith("withdrawn duplicate")
        ? []
        : [
            {
              text: mode.startsWith("corrected duplicate")
                ? "The workshop uses silver labels."
                : text,
            },
          ],
    );
  },
);

it("recovers a rejected legacy date beside a reconstructable published preference without reviving either claim", async () => {
  const excerpt = "The team prefers short handoffs. " + datedDelivery;
  const preference = { kind: "preference" as const, text: "The team prefers concise handoffs." };
  const proposal = {
    kind: "event" as const,
    text: "The courier arrived.",
    occurred_at: "2026-11-09",
  };
  const { f, note } = await openDailyImport(excerpt);
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const file = { path: note, sha256: hash(excerpt) };
  const key = JSON.stringify([f.f.manifest.vaultId, "main", "private", note]);
  const pendingKey = JSON.stringify([
    f.f.manifest.vaultId,
    "main",
    "private",
    note + ":pending-dates",
  ]);
  const checkpoints = createPluginStateRuntimeStores("knowledge", () => {}).openKeyedStoreV2<
    string | PendingImportDates
  >({ namespace: "memory-import-progress", retention: "retained" }, { assertCurrent() {} });
  const publication = { excerpt, items: [preference] };
  const requestId = publicationRequestId(
    JSON.stringify(["memory-import", key, file.sha256, publication]),
  );
  const activity = {
    sessionKey: "agent:main:legacy-import",
    sessionId: "legacy-import",
    toolCallId: "mixed-import-call",
    operation: "knowledge",
    at: "2026-11-01T00:00:00Z",
  };
  const original = await f.seedRemember(
    { ...publication, attribution: note, requestId },
    false,
    activity,
  );
  const state: PendingImportDates = {
    sourceHash: file.sha256,
    pendingDates: [
      {
        claim: hash(proposal.text.toLowerCase()),
        subject: hash(JSON.stringify([proposal.kind, null, null])),
        passage: hash(excerpt),
      },
    ],
    settledClaims: original.items.map((item) => item.id),
  };
  await checkpoints.register(pendingKey, state);
  const preferenceRecord = await f.detail(original.items[0]!.id);
  await f.write("knowledge_withdraw", {
    id: preferenceRecord.id,
    expectedRevision: preferenceRecord.revision,
    expectedHash: preferenceRecord.hash,
    reason: "Withdraw the earlier preference.",
  });
  Object.assign(f.context, { sessionKey: "agent:main:import-fixture" });
  Object.assign(f.context.toolBindings, {
    knowledge_scribe: { kind: "memory", sources: ["daily-notes"], automatic: true },
  });
  const complete = vi.fn<typeof f.f.api.runtime.llm.complete>(async (input) => {
    const batch = JSON.parse(input.messages[0]!.content);
    const correction = { text: datedDelivery, occurred_at: "2026-11-08", excerpt: datedDelivery };
    if (batch.proposal) {
      expect(batch.proposal).toEqual({ kind: proposal.kind, text: proposal.text });
    } else {
      expect(batch.text).toBe(excerpt);
    }
    return {
      text: JSON.stringify({
        lessons: batch.proposal
          ? [correction]
          : [
              { ...preference, excerpt },
              { ...correction, kind: "event" },
            ],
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
  f.f.api.runtime.llm = {
    complete,
    acquireLocalService: async () => {
      throw new Error("unused");
    },
  };
  const request = vi.fn(
    async (_method: string, _params?: Record<string, unknown>): Promise<unknown> => {
      throw new Error("history access denied");
    },
  );
  Object.assign(f.f.api.runtime, { gateway: { request } });
  await expect(f.tool(progress, { operation: "import" })).rejects.toThrow("history access denied");
  expect(await checkpoints.lookup(pendingKey)).toEqual(state);
  const call = {
    type: "toolCall",
    id: activity.toolCallId,
    name: progress,
    arguments: { operation: "save", file, result: { excerpt, items: [preference, proposal] } },
  };
  for (const mode of ["missing", "ambiguous", "mismatched", "exact"]) {
    request.mockImplementation(async (method, params) => {
      expect(method).toBe("chat.history");
      expect(params).toMatchObject({
        sessionKey: activity.sessionKey,
      });
      expect(params).not.toHaveProperty("sessionId");
      return {
        sessionId: activity.sessionId,
        messages: [
          {
            role: "assistant",
            content:
              mode === "missing"
                ? []
                : mode === "ambiguous"
                  ? [call, call]
                  : [
                      mode === "mismatched"
                        ? {
                            ...call,
                            arguments: {
                              ...call.arguments,
                              file: { ...file, sha256: "0".repeat(64) },
                            },
                          }
                        : call,
                    ],
          },
        ],
      };
    });
    expect(await f.tool(progress, { operation: "import" })).toMatchObject({
      importSummary: { complete: mode === "exact", saved: mode === "exact" ? 1 : 0 },
    });
    if (mode !== "exact") {
      expect(complete).not.toHaveBeenCalled();
      expect(await checkpoints.lookup(pendingKey)).toEqual(state);
      expect(await checkpoints.lookup(key)).toBeUndefined();
    }
  }
  expect(complete).toHaveBeenCalledTimes(2);
  expect(await checkpoints.lookup(key)).toBe(file.sha256);
  const claims = (await f.tool("knowledge_records", { kind: "claim" })).records;
  expect(claims).toHaveLength(1);
  expect(claims[0]).toMatchObject({ claimKind: "event", text: datedDelivery });
  const recovered = expectDefined(await checkpoints.lookup(pendingKey), "recovered date progress");
  if (typeof recovered === "string") {
    throw new Error("Expected pending date progress");
  }
  expect(recovered.excerpts).toBeUndefined();
  expect(recovered.pendingDates).toMatchObject([
    { settled: true, number: 1, claimId: claims[0].id },
  ]);
  await f.write("knowledge_withdraw", {
    id: claims[0].id,
    expectedRevision: claims[0].revision,
    expectedHash: claims[0].hash,
    reason: "Withdraw the corrected event.",
  });
  await checkpoints.delete(key);
  recovered.pendingDates = [
    {
      number: 2,
      proposal: { kind: "event", text: datedDelivery, occurred_at: "2026-11-08" },
      claim: hash(datedDelivery.toLowerCase()),
      subject: hash(JSON.stringify(["event", null, null])),
      passage: hash(datedDelivery),
      span: [
        Buffer.byteLength(excerpt) - Buffer.byteLength(datedDelivery),
        Buffer.byteLength(excerpt),
      ],
    },
  ];
  recovered.nextPendingNumber = 3;
  await checkpoints.register(pendingKey, recovered);
  complete.mockImplementation(async () => ({
    text: JSON.stringify({
      lessons: [
        {
          text: "The courier reached the workshop.",
          occurred_at: "2026-11-08",
          excerpt: datedDelivery,
        },
      ],
    }),
    provider: "fixture",
    model: "fake-control-flow",
    agentId: "main",
    usage: {},
    execution: { mode: "isolated-agent-runtime", owner: { kind: "harness", id: "fixture" } },
    audit: { caller: { kind: "plugin", id: "knowledge" } },
    stopReason: "stop",
  }));
  await expect(f.tool(progress, { operation: "import" })).rejects.toThrow(
    "cannot safely tell which facts are new",
  );
  expect((await f.tool("knowledge_records", { kind: "claim" })).records).toEqual([]);
  expect(await checkpoints.lookup(pendingKey)).toEqual(recovered);
});

it.each(["withdraw", "correct"])(
  "preserves a completed-only legacy hash after append and %s",
  async (retirement) => {
    const text = "The workshop uses copper labels.";
    const { f, file, key, checkpoints, workspace } = await openImport(text);
    const publication = { excerpt: text, items: [{ kind: "fact" as const, text }] };
    const requestId = publicationRequestId(
      JSON.stringify(["memory-import", key, file.sha256, publication]),
    );
    const saved = await f.seedRemember({ ...publication, attribution: file.path, requestId });
    await checkpoints.register(key, file.sha256);
    const pendingKey = JSON.stringify([
      f.f.manifest.vaultId,
      "main",
      "private",
      file.path + ":pending-dates",
    ]);
    expect(await checkpoints.lookup(pendingKey)).toBeUndefined();
    const original = await f.detail(saved.items[0]!.id);
    const fence = {
      id: original.id,
      expectedRevision: original.revision,
      expectedHash: original.hash,
    };
    const correction = "The workshop uses silver labels.";
    if (retirement === "withdraw") {
      await f.write("knowledge_withdraw", { ...fence, reason: "Withdraw the original material." });
    } else {
      const evidence = await f.attach(correction, "Workshop correction");
      await f.write("knowledge_correct", {
        ...fence,
        reason: "Correct the label material.",
        expectedOntologyFingerprint: (await f.tool("knowledge_ontology", {})).fingerprint,
        replacement: {
          kind: "claim",
          title: correction,
          body: correction,
          claim_kind: "fact",
          assertion_origin: "source",
          attribution: "Workshop correction",
          evidence: [evidence],
        },
      });
    }
    await writeFile(path.join(workspace, file.path), text + "\nThe workshop closes on Sundays.");
    Object.assign(f.context, { sessionKey: "agent:main:import-fixture" });
    Object.assign(f.context.toolBindings, {
      knowledge_scribe: { kind: "memory", sources: ["memory-md"], automatic: true },
    });
    const complete = vi.fn<typeof f.f.api.runtime.llm.complete>();
    f.f.api.runtime.llm = {
      complete,
      acquireLocalService: async () => {
        throw new Error("unused");
      },
    };
    await expect(f.tool(progress, { operation: "import" })).rejects.toThrow(/changed/);
    expect(complete).not.toHaveBeenCalled();
    expect(await checkpoints.lookup(key)).toBe(file.sha256);
    expect(await checkpoints.lookup(pendingKey)).toMatchObject({ sourceHash: file.sha256 });
    const claims = (await f.tool("knowledge_records", { kind: "claim" })).records;
    expect(claims.map((claim: { text: string }) => claim.text)).toEqual(
      retirement === "withdraw" ? [] : [correction],
    );
  },
);

it("recovers full-sized legacy publications without storing their excerpts in coverage", async () => {
  const facts = Array.from(
    { length: 64 },
    (_, index) => `Workshop shelf ${index} uses copper labels.`,
  );
  const passages = facts.map((text) => text.padEnd(16 * 1024 - 2, " ") + "\n\n");
  const { f, file, key, checkpoints } = await openImport(passages.join(""));
  const settledClaims: string[] = [];
  for (const [index, excerpt] of passages.entries()) {
    const publication = { excerpt, items: [{ kind: "fact" as const, text: facts[index]! }] };
    const requestId = publicationRequestId(
      JSON.stringify(["memory-import", key, file.sha256, publication]),
    );
    const saved = await f.seedRemember({ ...publication, attribution: file.path, requestId });
    settledClaims.push(...saved.items.map((item) => item.id));
  }
  const pendingKey = JSON.stringify([
    f.f.manifest.vaultId,
    "main",
    "private",
    file.path + ":pending-dates",
  ]);
  await checkpoints.register(pendingKey, {
    sourceHash: file.sha256,
    pendingDates: [],
    settledClaims,
  });
  Object.assign(f.context, { sessionKey: "agent:main:import-fixture" });
  Object.assign(f.context.toolBindings, {
    knowledge_scribe: { kind: "memory", sources: ["memory-md"], automatic: true },
  });
  const complete = vi.fn<typeof f.f.api.runtime.llm.complete>(async () => {
    throw new Error("stop after recovery checkpoint");
  });
  f.f.api.runtime.llm = {
    complete,
    acquireLocalService: async () => {
      throw new Error("unused");
    },
  };
  await expect(f.tool(progress, { operation: "import" })).rejects.toThrow(
    "stop after recovery checkpoint",
  );
  expect(complete).toHaveBeenCalledTimes(1);
  expect(await checkpoints.lookup(pendingKey)).toMatchObject({
    sourceHash: file.sha256,
    settledClaims,
    coverage: { offset: 0, originals: expect.any(Array) },
  });
  const state = await f.f.api.runtime.state
    .openKeyedStoreV2<PendingImportDates>(
      { namespace: "memory-import-progress", retention: "retained" },
      { assertCurrent() {} },
    )
    .lookup(pendingKey);
  expect(state?.coverage?.originals).toHaveLength(64);
  expect(state?.coverage?.originals?.flatMap((original) => original.claims)).toHaveLength(64);
  expect(JSON.stringify(state)).not.toContain(passages[0]);
  expect(await checkpoints.lookup(key)).toBeUndefined();
});

it("keeps ambiguous legacy note state pending without extracting or discarding it", async () => {
  const { f, file, checkpoints, key } = await openImport("The workshop uses copper labels.");
  Object.assign(f.context, { sessionKey: "agent:main:import-fixture" });
  Object.assign(f.context.toolBindings, {
    knowledge_scribe: { kind: "memory", sources: ["memory-md"], automatic: true },
  });
  const complete = vi.fn<typeof f.f.api.runtime.llm.complete>();
  f.f.api.runtime.llm = {
    complete,
    acquireLocalService: async () => {
      throw new Error("unused");
    },
  };
  const pendingKey = JSON.stringify([
    f.f.manifest.vaultId,
    "main",
    "private",
    file.path + ":pending-dates",
  ]);
  const state = {
    sourceHash: file.sha256,
    pendingDates: [{ claim: "unknown", subject: "unknown", passage: "unknown" }],
    settledClaims: [],
    nextPendingNumber: 7,
  };
  await checkpoints.register(pendingKey, state);
  expect(await f.tool(progress, { operation: "import" })).toMatchObject({
    importSummary: { complete: false, unfinished: 1, saved: 0 },
  });
  expect(complete).not.toHaveBeenCalled();
  expect(await checkpoints.lookup(pendingKey)).toEqual(state);
  expect(await checkpoints.lookup(key)).toBeUndefined();
});

it("rejects oversized instructions, extractor metadata and stale note batches without publishing or checkpointing", async () => {
  const text = "The workshop uses copper labels.";
  const { f, file, key, checkpoints, workspace } = await openImport(text);
  Object.assign(f.context, { sessionKey: "agent:main:import-fixture" });
  let stale = false;
  const complete = vi.fn<typeof f.f.api.runtime.llm.complete>(async (input) => {
    const batch = JSON.parse(input.messages[0]!.content);
    expect(batch).toEqual({ text });
    if (stale) {
      await writeFile(path.join(workspace, file.path), text + " Revised source.");
    }
    return {
      text: JSON.stringify({
        lessons: [
          { kind: "fact", text, excerpt: text, ...(!stale && { requestId: randomUUID() }) },
        ],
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
  f.f.api.runtime.llm = {
    complete,
    acquireLocalService: async () => {
      throw new Error("unused");
    },
  };
  await expect(f.tool(progress, { operation: "import" })).rejects.toThrow(
    "automatic Memory import",
  );
  expect(complete).not.toHaveBeenCalled();
  Object.assign(f.context.toolBindings, {
    knowledge_scribe: { kind: "memory", sources: ["memory-md"], automatic: true },
  });
  await expect(
    f.tool(progress, { operation: "import", instructions: "界".repeat(48 * 1024) }),
  ).rejects.toThrow("extraction bound");
  expect(complete).not.toHaveBeenCalled();
  expect(await checkpoints.lookup(key)).toBeUndefined();
  await expect(f.tool(progress, { operation: "import" })).rejects.toThrow("invalid facts");
  stale = true;
  await expect(f.tool(progress, { operation: "import" })).rejects.toThrow("changed");
  expect((await f.tool("knowledge_records", { kind: "claim" })).records).toEqual([]);
  expect(await checkpoints.lookup(key)).toBeUndefined();
});

it.each(["publication", "completion"])(
  "preserves note publications and corrections across %s interruption, changed instructions and append",
  async (phase) => {
    const facts = Array.from(
      { length: 24 },
      (_, index) => `The workshop shelf ${index + 1} uses copper labels.`,
    );
    const text = facts.join("\n");
    let instructions = "Focus on the workshop shelf materials.";
    const { f, file, checkpoints, key, workspace } = await openImport(text);
    Object.assign(f.context, { sessionKey: "agent:main:import-fixture" });
    Object.assign(f.context.toolBindings, {
      knowledge_scribe: { kind: "memory", sources: ["memory-md"], automatic: true },
    });
    const complete = vi.fn<typeof f.f.api.runtime.llm.complete>(async (input) => {
      const batch = JSON.parse(input.messages[0]!.content) as {
        text: string;
        instructions: string;
      };
      expect(batch.instructions).toBe(instructions);
      expect(Buffer.byteLength(batch.text)).toBeLessThanOrEqual(16 * 1024);
      return {
        text: JSON.stringify({
          lessons: facts
            .filter((fact) => batch.text.includes(fact))
            .slice(0, 20)
            .map((fact) => ({ kind: "fact", text: fact, excerpt: fact })),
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
    f.f.api.runtime.llm = {
      complete,
      acquireLocalService: async () => {
        throw new Error("unused");
      },
    };
    const open = f.f.api.runtime.state.openKeyedStoreV2.bind(f.f.api.runtime.state);
    let interrupted = false;
    const checkpoint = vi
      .spyOn(f.f.api.runtime.state, "openKeyedStoreV2")
      .mockImplementation(<T>(...args: Parameters<typeof open<T>>) => {
        const store = open<T>(...args);
        const registerCheckpoint = store.register.bind(store);
        store.register = async (source, value, options) => {
          const published =
            typeof value === "object" &&
            value !== null &&
            "coverage" in value &&
            typeof value.coverage === "object" &&
            value.coverage !== null &&
            "inFlight" in value.coverage &&
            typeof value.coverage.inFlight === "object" &&
            value.coverage.inFlight !== null &&
            "index" in value.coverage.inFlight &&
            value.coverage.inFlight.index === 1;
          if (!interrupted && (phase === "completion" ? source === key : published)) {
            interrupted = true;
            throw new Error("checkpoint interrupted");
          }
          return registerCheckpoint(source, value, options);
        };
        return store;
      });
    onTestFinished(() => checkpoint.mockRestore());
    await expect(f.tool(progress, { operation: "import", instructions })).rejects.toThrow(
      "checkpoint interrupted",
    );
    expect(await checkpoints.lookup(key)).toBeUndefined();
    const publications = (await f.tool("knowledge_history", {})).mutations;
    expect(complete).toHaveBeenCalledTimes(3);
    const supplied = complete.mock.calls.map(
      ([input]) => JSON.parse(input.messages[0]!.content).text as string,
    );
    expect(supplied[0]).toBe(text);
    expect(supplied.slice(1).join("")).toBe(text);
    expect(
      supplied.slice(1).map((part) => facts.filter((fact) => part.includes(fact)).length),
    ).toEqual([12, 12]);
    expect(publications).toHaveLength(phase === "publication" ? 1 : 2);
    expect(publications.map((row: { items: unknown[] }) => row.items.length)).toEqual(
      phase === "publication" ? [12] : [12, 12],
    );
    const pendingKey = JSON.stringify([
      f.f.manifest.vaultId,
      "main",
      "private",
      file.path + ":pending-dates",
    ]);
    expect(JSON.stringify(await checkpoints.lookup(pendingKey))).not.toContain(instructions);
    instructions = "Focus on workshop opening hours. Re-import the completed notes.";
    expect(await f.tool(progress, { operation: "import", instructions })).toMatchObject({
      importSummary: { complete: true, saved: phase === "publication" ? 24 : 0 },
    });
    expect(await checkpoints.lookup(key)).toBe(file.sha256);
    expect(JSON.stringify(await checkpoints.lookup(pendingKey))).not.toContain(instructions);
    expect(complete).toHaveBeenCalledTimes(3);
    const recovered = (await f.tool("knowledge_history", {})).mutations;
    expect(recovered).toHaveLength(2);
    expect(recovered.map((row: { items: unknown[] }) => row.items.length)).toEqual([12, 12]);
    for (const publication of publications) {
      expect(recovered).toContainEqual(publication);
    }
    const [claim] = (await f.tool("knowledge_records", { kind: "claim" })).records;
    const correction = "The selected workshop shelf now uses silver labels.";
    const evidence = await f.attach(correction, "Workshop correction");
    await f.write("knowledge_correct", {
      id: claim.id,
      expectedRevision: claim.revision,
      expectedHash: claim.hash,
      reason: "Correct the shelf label material.",
      expectedOntologyFingerprint: (await f.tool("knowledge_ontology", {})).fingerprint,
      replacement: {
        kind: "claim",
        title: correction,
        body: correction,
        claim_kind: "fact",
        assertion_origin: "source",
        attribution: "Workshop correction",
        evidence: [evidence],
      },
    });
    const added = "The workshop closes on Sundays.";
    await writeFile(path.join(workspace, file.path), text + "\n" + added);
    complete.mockImplementation(async (input) => {
      expect(JSON.parse(input.messages[0]!.content)).toEqual({ text: "\n" + added, instructions });
      return {
        text: JSON.stringify({ lessons: [{ kind: "fact", text: added, excerpt: added }] }),
        provider: "fixture",
        model: "fake-control-flow",
        agentId: "main",
        usage: {},
        execution: { mode: "isolated-agent-runtime", owner: { kind: "harness", id: "fixture" } },
        audit: { caller: { kind: "plugin", id: "knowledge" } },
        stopReason: "stop",
      };
    });
    expect(await f.tool(progress, { operation: "import", instructions })).toMatchObject({
      importSummary: { complete: true, saved: 1 },
    });
    expect(complete).toHaveBeenCalledTimes(4);
    const claims = (await f.tool("knowledge_records", { kind: "claim", limit: 100 })).records;
    expect(claims).toHaveLength(25);
    expect(claims.some((item: { text: string }) => item.text === claim.text)).toBe(false);
    expect(claims.some((item: { text: string }) => item.text === correction)).toBe(true);
    const coverage = await checkpoints.lookup(pendingKey);
    const published = (await f.tool("knowledge_history", {})).mutations;
    expect(JSON.stringify(coverage)).not.toContain(instructions);
    expect(
      await f.tool(progress, { operation: "import", instructions: "Re-import all shelf facts." }),
    ).toMatchObject({ importSummary: { complete: true, skipped: 1, saved: 0 } });
    expect(complete).toHaveBeenCalledTimes(4);
    expect(await checkpoints.lookup(pendingKey)).toEqual(coverage);
    expect((await f.tool("knowledge_history", {})).mutations).toEqual(published);
  },
);

it("keeps a boundary-spanning note event intact and leaves indivisible passages unfinished", async () => {
  const routine = "Routine check finished. ";
  const prefix = routine.repeat(Math.floor((16 * 1024 - 35) / Buffer.byteLength(routine)));
  const event =
    "On 2026-11-09, the warehouse selected copper labels for the reference kit and scheduled its first inspection for 2026-11-16.";
  const text = "\uFEFF" + prefix + event + " 🦞";
  const { f, file, key, checkpoints, workspace } = await openImport(text);
  Object.assign(f.context, { sessionKey: "agent:main:import-fixture" });
  Object.assign(f.context.toolBindings, {
    knowledge_scribe: { kind: "memory", sources: ["memory-md"], automatic: true },
  });
  const supplied: string[] = [];
  const complete = vi.fn<typeof f.f.api.runtime.llm.complete>(async (input) => {
    const batch = JSON.parse(input.messages[0]!.content);
    supplied.push(batch.text);
    expect(Buffer.byteLength(batch.text)).toBeLessThanOrEqual(16 * 1024);
    return {
      text: JSON.stringify({
        lessons: batch.text.includes(event)
          ? [{ kind: "event", text: event, occurred_at: "2026-11-09", excerpt: event }]
          : [],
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
  f.f.api.runtime.llm = {
    complete,
    acquireLocalService: async () => {
      throw new Error("unused");
    },
  };
  expect(await f.tool(progress, { operation: "import" })).toMatchObject({
    importSummary: { complete: true, saved: 1, unfinished: 0 },
  });
  expect(supplied.join("")).toBe(text);
  expect(supplied.some((batch) => batch.includes(event))).toBe(true);
  const [claim] = (await f.tool("knowledge_records", { kind: "claim" })).records;
  expect(claim.text).toBe(event);
  expect((await f.detail(claim.id)).metadata.occurred_at).toBe("2026-11-09");
  expect(await checkpoints.lookup(key)).toBe(file.sha256);

  await writeFile(path.join(workspace, file.path), text + "\n" + "unsplit ".repeat(4096));
  complete.mockClear();
  await expect(f.tool(progress, { operation: "import" })).rejects.toThrow(
    "without splitting a paragraph or sentence",
  );
  expect(complete).not.toHaveBeenCalled();
  expect(await checkpoints.lookup(key)).toBe(file.sha256);
  expect((await f.tool("knowledge_records", { kind: "claim" })).records).toEqual([claim]);

  const pendingKey = JSON.stringify([
    f.f.manifest.vaultId,
    "main",
    "private",
    file.path + ":pending-dates",
  ]);
  const safePrefix = text + "\n";
  const safeCoverage = {
    offset: Buffer.byteLength(safePrefix),
    prefixHash: createHash("sha256").update(safePrefix).digest("hex"),
  };
  expect(await checkpoints.lookup(pendingKey)).toMatchObject({ coverage: safeCoverage });

  const clauses = Array.from(
    { length: 24 },
    (_, index) => `station ${index + 1} uses copper labels`,
  );
  const atomic = clauses.join("; ") + ".";
  await writeFile(path.join(workspace, file.path), text + "\n" + atomic);
  const publications = (await f.tool("knowledge_history", {})).mutations;
  complete.mockClear();
  complete.mockImplementation(async (input) => {
    expect(JSON.parse(input.messages[0]!.content).text).toBe(atomic);
    return {
      text: JSON.stringify({
        lessons: clauses
          .slice(0, 20)
          .map((clause) => ({ kind: "fact", text: clause, excerpt: atomic })),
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
  await expect(f.tool(progress, { operation: "import" })).rejects.toThrow(
    "The passage remains unfinished",
  );
  expect(complete).toHaveBeenCalledOnce();
  expect(await checkpoints.lookup(key)).toBe(file.sha256);
  expect(await checkpoints.lookup(pendingKey)).toMatchObject({ coverage: safeCoverage });
  expect((await f.tool("knowledge_records", { kind: "claim" })).records).toEqual([claim]);
  expect((await f.tool("knowledge_history", {})).mutations).toEqual(publications);
});

it("covers all inventory pages and rereads no unchanged automatic sources", async () => {
  const { f, workspace, checkpoints, file } = await openImport("Routine workspace check.");
  await mkdir(path.join(workspace, "memory"));
  const sources = Array.from(
    { length: 101 },
    (_, i) => `memory/archive-${String(i).padStart(3, "0")}.md`,
  );
  for (const sourcePath of sources) {
    await writeFile(path.join(workspace, sourcePath), "Routine check.");
  }
  Object.assign(f.context, { sessionKey: "agent:main:import-fixture" });
  Object.assign(f.context.toolBindings, {
    knowledge_scribe: { kind: "memory", sources: ["memory-md", "daily-notes"], automatic: true },
  });
  let included = "";
  const complete = vi.fn<typeof f.f.api.runtime.llm.complete>(async (input) => {
    const batch = JSON.parse(input.messages[0]!.content);
    if (included) {
      expect(batch.text.trim()).toBe(included);
    }
    return {
      text: JSON.stringify({
        lessons: included ? [{ kind: "fact", text: included, excerpt: included }] : [],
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
  f.f.api.runtime.llm = {
    complete,
    acquireLocalService: async () => {
      throw new Error("unused");
    },
  };
  expect(await f.tool(progress, { operation: "import" })).toMatchObject({
    importSummary: { complete: true, read: 102, saved: 0, unfinished: 0 },
  });
  for (const sourcePath of [file.path, ...sources]) {
    expect(
      await checkpoints.lookup(
        JSON.stringify([f.f.manifest.vaultId, "main", "private", sourcePath]),
      ),
    ).toMatch(/^[a-f0-9]{64}$/u);
  }
  complete.mockClear();
  expect(await f.tool(progress, { operation: "import" })).toMatchObject({
    importSummary: { complete: true, skipped: 102, saved: 0 },
  });
  expect(complete).not.toHaveBeenCalled();

  const excluded = "The excluded fixed file must not be learned.";
  await writeFile(path.join(workspace, "MEMORY.md"), excluded);
  await writeFile(path.join(workspace, "DREAMS.md"), excluded);
  f.context.config = { memory: { search: { excludePaths: ["MEMORY.md", "DREAMS.md"] } } };
  Object.assign(f.context.toolBindings, {
    knowledge_scribe: {
      kind: "memory",
      sources: ["memory-md", "daily-notes"],
      automatic: true,
    },
  });
  const added = "The included archive uses copper labels.";
  await writeFile(path.join(workspace, sources[0]!), "Routine check.\n" + added);
  included = added;
  expect(await f.tool(progress, { operation: "import" })).toMatchObject({
    importSummary: { complete: true, read: 1, skipped: 100, saved: 1 },
  });
  expect(complete).toHaveBeenCalledOnce();
  expect((await f.tool("knowledge_records", { kind: "claim" })).records).toMatchObject([
    { text: added },
  ]);
  const key = JSON.stringify([f.f.manifest.vaultId, "main", "private", file.path]);
  expect(await checkpoints.lookup(key)).toBe(file.sha256);
  expect(
    await checkpoints.lookup(
      JSON.stringify([f.f.manifest.vaultId, "main", "private", "DREAMS.md"]),
    ),
  ).toBeUndefined();

  const learning = { excerpt: excluded, items: [{ kind: "fact" as const, text: excluded }] };
  const input = { ...learning, attribution: file.path, requestId: randomUUID() };
  const pendingKey = JSON.stringify([
    f.f.manifest.vaultId,
    "main",
    "private",
    file.path + ":pending-dates",
  ]);
  const state = {
    sourceHash: createHash("sha256").update(excluded).digest("hex"),
    pendingDates: [],
    settledClaims: [],
    coverage: {
      offset: 0,
      inFlight: {
        end: Buffer.byteLength(excluded),
        index: 0,
        steps: [{ learning, offset: 0 }],
        prepared: { note: { learning, accepted: [0], known: [], offset: 0, input } },
      },
    },
  };
  await checkpoints.register(pendingKey, state);
  await expect(f.seedRemember(input, true)).rejects.toThrow("interrupted after acceptance");
  complete.mockClear();
  await expect(f.tool(progress, { operation: "import" })).rejects.toThrow(
    "publication pending or conflicted",
  );
  expect(complete).not.toHaveBeenCalled();
  expect(
    (await f.tool("knowledge_mutation", { requestId: input.requestId, includeFiles: false }))
      .receipt.state,
  ).toBe("accepted");
  expect(await checkpoints.lookup(pendingKey)).toEqual(state);
  expect(await checkpoints.lookup(key)).toBe(file.sha256);
  f.context.workspaceDir = undefined;
  f.context.toolBindings.knowledge_scribe = {
    kind: "memory",
    sources: ["memory-md"],
    automatic: true,
  };
  await expect(f.tool(progress, { operation: "import" })).rejects.toThrow(
    "inventory is unavailable",
  );
});

it.each([false, true])(
  "corrects a note proposal with app-held identity and prior wording (manual=%s)",
  async (manual) => {
    const text = manual
      ? datedDelivery
      : "On 2026-11-09, the warehouse ledger closed with marker ledger-01.";
    const proposal = manual
      ? "The courier arrived on 2026-11-09."
      : "The warehouse ledger closed with marker ledger-01 on 2026-11-09.";
    const instructions = "Only retain preferences from newly read text.";
    const { f, note, check, start } = await openDailyImport(text);
    const checkpoints = createPluginStateRuntimeStores("knowledge", () => {}).openKeyedStoreV2<
      PendingImportDates | string
    >({ namespace: "memory-import-progress", retention: "retained" }, { assertCurrent() {} });
    const key = JSON.stringify([f.f.manifest.vaultId, "main", "private", note]);
    const pendingKey = JSON.stringify([
      f.f.manifest.vaultId,
      "main",
      "private",
      note + ":pending-dates",
    ]);
    if (manual) {
      start();
      await f.tool(progress, check);
      expect(
        await f.tool(progress, {
          operation: "save",
          file: { path: note },
          result: {
            excerpt: text,
            items: [{ kind: "event", text: proposal, occurred_at: "2026-11-09" }],
          },
        }),
      ).toMatchObject({ saved: 0, unresolvedDate: true, completed: [] });
      const rejected = await checkpoints.lookup(pendingKey);
      expect(rejected).toMatchObject({
        sourceHash: createHash("sha256").update(text).digest("hex"),
        pendingDates: [
          {
            number: 1,
            proposal: { kind: "event", text: proposal },
            span: [0, Buffer.byteLength(text)],
          },
        ],
        settledClaims: [],
      });
      expect(typeof rejected === "object" && rejected.coverage).toBeUndefined();
      expect(await checkpoints.lookup(key)).toBeUndefined();
    }
    Object.assign(f.context, { sessionKey: "agent:main:import-fixture" });
    Object.assign(f.context.toolBindings, {
      knowledge_scribe: { kind: "memory", sources: ["daily-notes"], automatic: true },
    });
    const complete = vi.fn<typeof f.f.api.runtime.llm.complete>(async (input) => {
      const batch = JSON.parse(input.messages[0]!.content);
      expect(Object.keys(batch).toSorted()).toEqual(
        batch.proposal
          ? ["proposal", "referenceDate", "text"]
          : manual
            ? ["instructions", "referenceDate", "text"]
            : ["referenceDate", "text"],
      );
      if (manual && !batch.proposal) {
        expect(batch.instructions).toBe(instructions);
      }
      expect(batch.text).toBe(text);
      if (batch.proposal) {
        expect(batch.proposal).toEqual({ kind: "event", text: proposal });
      }
      return {
        text: JSON.stringify({
          lessons: [
            {
              ...(batch.proposal ? {} : { kind: "event" }),
              text: batch.proposal
                ? text
                : manual
                  ? "The courier's arrival was on 2026-11-08."
                  : proposal,
              occurred_at: manual ? "2026-11-08" : "2026-11-09",
              excerpt: text,
            },
          ],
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
    f.f.api.runtime.llm = {
      complete,
      acquireLocalService: async () => {
        throw new Error("unused");
      },
    };
    if (manual) {
      await expect(f.tool(progress, { operation: "import", instructions })).rejects.toThrow(
        "cannot safely tell which facts are new",
      );
      expect(await checkpoints.lookup(key)).toBeUndefined();
      const state = await checkpoints.lookup(pendingKey);
      expect(state).toMatchObject({
        pendingDates: [{ number: 1, settled: true }],
        coverage: { offset: 0, originals: [{ claims: [{ span: [0, Buffer.byteLength(text)] }] }] },
      });
      expect(typeof state === "object" && state.coverage?.inFlight).toBeUndefined();
    } else {
      expect(await f.tool(progress, { operation: "import" })).toMatchObject({
        importSummary: { complete: true, saved: 1, unfinished: 0 },
      });
    }
    expect(complete).toHaveBeenCalledTimes(2);
    const claims = (await f.tool("knowledge_records", { kind: "claim" })).records;
    expect(claims).toMatchObject([{ text, claimKind: "event" }]);
    expect((await f.detail(claims[0].id)).occurredAt).toBe(manual ? "2026-11-08" : "2026-11-09");
    expect(await f.tool(progress, { operation: "check", files: [{ path: note }] })).toMatchObject({
      completed: manual ? [] : [note],
    });
  },
);
