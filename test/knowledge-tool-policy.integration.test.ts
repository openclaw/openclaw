import { createHash, randomUUID } from "node:crypto";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { normalizeToolParameterSchema } from "@openclaw/ai/internal/tool-schema";
import { expectDefined } from "@openclaw/normalization-core";
import { Check } from "typebox/value";
import { expect, it, onTestFinished, vi } from "vitest";
import { loadCodexDynamicToolBuildTestFixture } from "../extensions/codex/test-api.js";
import { createToolResultsFixture } from "../extensions/knowledge/test-api.js";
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
import { createLocalRemoteShellScriptRunner } from "../src/agents/sandbox/remote-fs-bridge.test-helpers.js";
import { createSandboxTestContext } from "../src/agents/sandbox/test-fixtures.js";
import { resolveSandboxToolPolicyForAgent } from "../src/agents/sandbox/tool-policy.js";
import { createReadTool } from "../src/agents/sessions/tools/read.js";
import { createSubagentRunRecord } from "../src/agents/subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../src/agents/subagents/registry/subagent-registry-memory.js";
import { createHostSandboxFsBridge } from "../src/agents/test-helpers/host-sandbox-fs-bridge.js";
import { applyToolPolicyPipeline } from "../src/agents/tool-policy-pipeline.js";
import { replaceWithEffectiveToolAllowlist } from "../src/agents/tool-policy.js";
import { ToolSearchRuntime } from "../src/agents/tool-search-runtime.js";
import {
  createToolSearchCatalogRef,
  registerHeadlessToolSearchCatalog,
  resolveToolSearchConfig,
} from "../src/agents/tool-search.js";
import { prepareAgentToolSurfacePresentation } from "../src/agents/tool-surface-model-plan.js";
import * as inProcessGateway from "../src/agents/tools/in-process-gateway.js";
import type { OpenClawConfig } from "../src/config/config.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../src/config/runtime-snapshot.js";
import { replaceSessionEntrySync } from "../src/config/sessions/session-accessor.js";
import { resolveSessionStorePathForScope } from "../src/config/sessions/session-store-path.js";
import { resolveCronRunToolsAllow } from "../src/cron/tools-allow.js";
import { activateMcpLoopbackClientGrantCapture } from "../src/gateway/mcp-grant-store.js";
import * as mcp from "../src/gateway/mcp-http-request.test-support.js";
import { closeMcpLoopbackServer, ensureMcpLoopbackServer } from "../src/gateway/mcp-http.js";
import { readMcpPayload } from "../src/gateway/mcp-http.test-support.js";
import { createPluginStateRuntimeStores } from "../src/plugin-state/plugin-state-store.js";
import { loadOpenClawPlugins } from "../src/plugins/loader.js";
import { resolveMemoryAudienceFromEntry } from "../src/plugins/memory-audience.js";
import { resetPluginRuntimeStateForTest } from "../src/plugins/runtime.js";
import { shareVitestModuleGraphWithBundledPlugin } from "../src/plugins/test-helpers/vitest-plugin-host-graph.js";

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

async function openImport(text: string, name: "MEMORY.md" | "DREAMS.md" = "MEMORY.md") {
  const f = await register();
  const workspace = f.f.root;
  vi.stubEnv("OPENCLAW_STATE_DIR", f.f.stateDir);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const stores = createPluginStateRuntimeStores("knowledge", () => {});
  Object.assign(f.f.api.runtime.state, stores);
  const sources = name === "DREAMS.md" ? (["dreams"] as const) : (["memory-md"] as const);
  const work = new MemoryScribeWork(sources);
  Object.assign(f.context, {
    workspaceDir: workspace,
    toolBindings: {
      knowledge_scribe: { kind: "memory", sources },
      knowledge_memory_import_progress: work.observe,
    },
  });
  const file = { path: name, sha256: createHash("sha256").update(text).digest("hex") };
  await writeFile(path.join(workspace, file.path), text);
  const checkpoints = stores.openKeyedStoreV2<string>(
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

it("keeps a verified Memory validity window out of current retrieval after expiry", async () => {
  const start = "2025-04-01T00:00:00Z";
  const end = "2025-05-01T00:00:00Z";
  const text = "The gallery pass is valid from " + start + " until it expires on " + end;
  const annual = "The 2025 pass expires on " + end + " (2025-05-01T00:00:00.000Z).";
  const day = "The gallery pass expires on May 1, 2025.";
  const permit = "The permit was issued on 2025-04-01 and expires on " + end + ".";
  const timed = "The pass expires on 2025-05-01 17:00 UTC.";
  const noon = "The gallery pass expires on May 1, 2025 at noon.";
  const old = "The permit expires on May 1, 2025.";
  const original = old + " Keep the receipt.\nAnother note.";
  const clock = "The pass expires at 5pm UTC on May 1, 2025.";
  const long = "Admission terms for visitors, ".repeat(20) + permit;
  const longDay = "Admission terms for visitors, ".repeat(20) + day;
  const note = [text, annual, longDay, long, timed, noon, clock, original].join("\n\n");
  const { f, file, workspace } = await openImport(note);
  type Bounds = { valid_from?: string; expires_at?: string };
  const save = (bounds: Bounds, claim = text, excerpt = claim) =>
    f.tool(progress, {
      operation: "save",
      file: { path: file.path },
      result: { excerpt, items: [{ kind: "fact", text: claim, ...bounds }] },
    });
  const saved = await save({ valid_from: start, expires_at: end });
  const [pass] = (await f.tool("knowledge_records", { kind: "claim", lifecycle: "all" })).records;
  expect((await f.detail(pass.id)).metadata).toMatchObject({ valid_from: start, expires_at: end });
  expect(saved.unresolvedDate).toBeUndefined();
  for (const [claim, source] of [
    [annual, annual],
    [day, longDay],
    [permit, long],
  ] as const) {
    expect((await save({ expires_at: end }, claim, source)).saved).toBe(1);
  }
  expect((await f.tool("knowledge_records", { kind: "claim" })).records).toHaveLength(0);
  await expect(save({ expires_at: end }, "2025.", longDay)).rejects.toThrow(/validity window/);
  await expect(save({ valid_from: start })).rejects.toThrow(/validity window/);
  const wrong = { valid_from: start, expires_at: "2025-06-01T00:00:00Z" };
  await expect(save(wrong)).rejects.toThrow(/validity window/);
  for (const qualified of [timed, noon, clock]) {
    await expect(save({ expires_at: end }, qualified)).rejects.toThrow(/validity window/);
  }
  await save({}, old, original);
  await expect(save({ expires_at: end }, old, original)).rejects.toThrow(/undated claim/);
  const edited = original.replace("Another note.", "Edited note.");
  await writeFile(path.join(workspace, file.path), edited);
  await expect(save({ expires_at: end }, old, edited)).rejects.toThrow(/undated claim/);
});

it("keeps a proposed date on its own Memory sentence and preserves its precision", async () => {
  const year = "The museum opened in 2025.";
  const events = [
    ["The gallery closed.", "2025-04-01", undefined],
    ["Alice and Bob opened the gallery on 2025-04-01.", "2025-04-01", "2025-04-01"],
    ["Gallery2025 reopened in Building 2, Apr 2025.", "2025-04", "2025-04"],
    ["The café opened on\n2025-04-01.", "2025-04-01", "2025-04-01"],
    [year, "2025", "2025"],
    ["Opened on 2025-04-01T00:00:00Z.", "2025-04-01T00:00:00.000Z", "2025-04-01T00:00:00.000Z"],
    ["The library opened in Mar 2025.", "2025", undefined],
    ["The store opened on April 1, 2025.", "2025-04-01", "2025-04-01"],
    ["The pier opened on 1 April 2025.", "2025-04", undefined],
    ["Repairs ended on 31/12/2025.", "2025", undefined],
    ["The gallery opened on 2025.04.01.", "2025", undefined],
    ["The studio opened on April 1st, 2025.", "2025", undefined],
    ["The committee meets at noon.", "12:00", undefined],
    ["The gallery opened on April 1st, 2025.", "2025-04-01", "2025-04-01"],
  ] as const;
  const due = "The annual report is due on 2026-12-16.";
  const start = "The permit has been valid since 2025-01-01T00:00:00Z.";
  const expiry = "The pass expires on 2035-01-01T00:00:00Z.";
  const pass = { kind: "fact", text: expiry, expires_at: "2035-01-01T00:00:00.000Z" };
  const reference = "The audit fixture uses 2025-05-01T00:00:00Z as its reference value.";
  const filename = "The audit filename is 2025-05-01T00:00:00Z.json.";
  const items = [
    ...events.map(([text, occurred_at]) => ({ kind: "event", text, occurred_at })),
    { kind: "commitment", text: due, due_at: "2026-12-16" },
    { kind: "fact", text: start, valid_from: "2025-01-01T00:00:00Z" },
    pass,
    { ...pass, occurred_at: "2025-05-01" },
    { kind: "fact", text: reference },
    { kind: "fact", text: filename },
  ];
  const passage = [...new Set(items.map((item) => item.text))].join(" ");
  const excerpt = passage
    .replace(year, "\n# Year\n" + year)
    .replace(
      "The gallery opened on April 1st, 2025.",
      "\n- 2025-04-01 — The gallery" + " ".repeat(4100) + "opened on April 1st, 2025.\n",
    );
  const { f, file } = await openImport(excerpt);
  const batch = await f.tool(progress, { operation: "save", file, result: { excerpt, items } });
  expect(batch).toMatchObject({ saved: items.length - 1, alreadyKnown: 1, unresolvedDate: true });
  const result = { excerpt, items: [{ ...pass, occurred_at: "2025-05-01" }] };
  const repeat = await f.tool(progress, { operation: "save", file, result });
  expect(repeat).toMatchObject({ alreadyKnown: 1, unresolvedDate: true });
  const hits = (await f.tool("knowledge_records", { kind: "claim", limit: 20 })).records;
  const details = await Promise.all(hits.map(({ id }: { id: string }) => f.detail(id)));
  const dates = Object.fromEntries(
    details.map(({ body, occurredAt, metadata }) => {
      const { due_at, valid_from, expires_at } = metadata;
      return [
        body.trim(),
        { event: occurredAt, due: due_at, start: valid_from, expiry: expires_at },
      ];
    }),
  );
  expect(dates).toEqual({
    ...Object.fromEntries(events.map(([text, , expected]) => [text, { event: expected }])),
    [due]: { due: "2026-12-16" },
    [start]: { start: "2025-01-01T00:00:00Z" },
    [expiry]: { expiry: "2035-01-01T00:00:00.000Z" },
    [reference]: {},
    [filename]: {},
  });
});

it.each(["event", "commitment", "mixed", "dashes"])(
  "distinguishes %s dates across saves and retries",
  async (scenario) => {
    const kind = scenario === "event" || scenario === "mixed" ? "event" : "commitment";
    const text = kind === "event" ? "The gallery opened." : "File the report.";
    const field = kind === "event" ? "occurred_at" : "due_at";
    const first = { kind, text, [field]: "2025-04-01" };
    const second = { kind, text, [field]: "2025-04-02" };
    const extra = { kind: "fact", text: "A new fact." };
    const left = scenario === "dashes" ? "- 2025-04-01 — " : "2025-04-01: ";
    const dash = scenario === "mixed" || scenario === "dashes";
    const right = dash ? "- 2025-04-02 — " : "2025-04-02: ";
    const entry = scenario === "mixed" ? "The gallery\nopened." : text;
    const firstLine = scenario === "dashes" ? "File the" + " ".repeat(4100) + "report." : text;
    let excerpt = [left + firstLine, right + entry, extra.text].join("\n");
    const { f, file, workspace } = await openImport(excerpt);
    const save = (items: { kind: string; text: string }[]) =>
      f.tool(progress, {
        operation: "save",
        file: { path: file.path },
        result: { excerpt, items },
      });
    if (kind === "event") {
      if (scenario === "event") {
        f.context.workspaceDir = undefined;
      }
      expect(await save([first])).toMatchObject({ saved: 1, unresolvedDate: true });
      f.context.workspaceDir = workspace;
      const saved = await save([second]);
      expect(saved.saved).toBe(1);
      expect(saved.unresolvedDate).toBe(scenario === "mixed" ? undefined : true);
    } else {
      expect(await save([first, second])).toMatchObject({ saved: 2, unresolvedDate: true });
    }
    if (scenario === "dashes") {
      excerpt = excerpt.replace(firstLine, "File the\n  report.");
      await writeFile(path.join(workspace, file.path), excerpt);
    }
    expect(await save([first, second, extra])).toMatchObject({ saved: 1, alreadyKnown: 2 });
    expect((await f.tool("knowledge_records", { kind: "claim" })).records).toHaveLength(3);
  },
);

it("reuses an unchanged commitment when a rejected deadline is omitted", async () => {
  const item = { kind: "commitment", text: "File the report." };
  const line = "- 2025-04-01 — " + item.text;
  const { f, file, workspace } = await openImport(line);
  const save = (excerpt: string, entry: typeof item & { due_at?: string }) =>
    f.tool(progress, {
      operation: "save",
      file: { path: file.path },
      result: { excerpt, items: [entry] },
    });
  expect(await save(line, { ...item, due_at: "2025-04-01" })).toMatchObject({
    saved: 1,
    unresolvedDate: true,
  });
  const edited = line + "\nNew note.";
  await writeFile(path.join(workspace, file.path), edited);
  expect(await save(edited, item)).toMatchObject({ saved: 0, alreadyKnown: 1 });
});

it("keeps the date on the exact gallery entry only", async () => {
  const text = "Alice and Bob opened the gallery.";
  const conflict = "The gallery opened on 2025-05-03.";
  const excerpt = `text
${text} Alice smiled.
- 2025-04-01 — ${text}
- 2025-04-02 — ${text}
- 2025-04-01 — ${conflict}
Closing`;
  const { f, file } = await openImport("Preface " + excerpt + " words");
  const save = (items: { kind: string; text: string; occurred_at?: string }[]) =>
    f.tool(progress, { operation: "save", file, result: { excerpt, items } });
  const item = { kind: "event", text };
  await save([item]);
  for (const occurred_at of ["2025-04-01", "2025-04-02"]) {
    const saved = await save([{ ...item, occurred_at }]);
    expect(saved.saved).toBe(1);
    expect(saved.unresolvedDate).toBeUndefined();
  }
  const hits = (await f.tool("knowledge_records", { kind: "claim" })).records;
  const dates = await Promise.all(
    hits.map(async ({ id }: { id: string }) => (await f.detail(id)).occurredAt),
  );
  expect(dates).toHaveLength(3);
  expect(dates).toEqual(expect.arrayContaining([undefined, "2025-04-01", "2025-04-02"]));
  const ambiguous = await save([{ ...item, text: conflict, occurred_at: "2025-04-01" }]);
  expect(ambiguous.unresolvedDate).toBe(true);
});

const opening = "The gallery opened.";
const april = "The gallery opened on 2025-04-01.";
const may = "The gallery opened again in May; the permit was filed on 2025-04-01.";
const amendedApril = "# April\r\n" + april + "\r\nNotes: B.";

const datedOpening = "- 2025-04-01 — " + opening;
const labeled = "Paris — " + opening;
const shared = labeled + " Keep the receipt.";
const repeated = datedOpening + "\n" + opening + " It rained.";
it.each([
  ["undated", shared + "\nOld", shared + "\nNew", false],
  ["wrapped", "- The gallery\n  opened.\n\nOld", "- " + opening + "\n\nNew", false],
  ["identical quote", april, april, false],
  ["unchanged entry", opening + "\r\nNotes: A.", "# April\r\n" + opening + "\r\nNotes: B.", false],
  ["explicit date", datedOpening + "\nOld", "New\n" + datedOpening, false],
  ["two dates", datedOpening, datedOpening + "\n- 2025-04-02 — " + opening, true],
  ["shortened claim", april + "\r\nNotes: A.", amendedApril, true],
  ["another opening", april + "\nNotes: A.", opening + "\nThe gallery opened on 2025-05-01.", true],
  ["ambiguous", opening + "\nNotes: A.", opening + "\nAnother entry\n" + opening, true],
  [
    "unrelated permit date",
    "April 1: We welcomed our first visitors at the gallery.\n" + may,
    may,
    true,
  ],
  ["repeated text", repeated, repeated, true],
  ["removed dated entry", datedOpening + " It rained.\n" + opening, opening, true],
  [
    "quoted elsewhere",
    datedOpening,
    datedOpening + "\nThe newsletter quotes “The gallery opened.” in its headline.",
    false,
  ],
  ["clipped", april, april, true],
] as const)(
  "compares the retained Memory passage on re-import (%s)",
  async (scenario, source, excerpt, different) => {
    const { f, file, workspace } = await openImport(source);
    const occurred = scenario === "undated" || scenario === "wrapped" ? undefined : "2025-04-01";
    const text = scenario === "undated" ? labeled : opening;
    const item = { kind: "event", text, ...(occurred && { occurred_at: occurred }) };
    const bindings = f.context.toolBindings;
    f.context.toolBindings = undefined;
    f.context.resolveUserMessageExcerpt = (quote: string) => (quote === source ? quote : undefined);
    const original = await f.write("knowledge_remember", {
      excerpt: source,
      items: [scenario === "wrapped" ? { ...item, text: "The gallery\n  opened." } : item],
      attribution: file.path,
    });
    f.context.toolBindings = bindings;
    const changed = scenario === "clipped" ? "Correction: " + excerpt : excerpt + "\nAnother note.";
    await writeFile(path.join(workspace, file.path), changed);
    const save = await f.tool(progress, {
      operation: "save",
      file: { path: file.path, sha256: createHash("sha256").update(changed).digest("hex") },
      result: {
        excerpt,
        items: [scenario === "identical quote" ? item : { kind: "event", text }],
      },
    });
    expect(save).toMatchObject(
      different ? { saved: 1, alreadyKnown: 0 } : { saved: 0, alreadyKnown: 1 },
    );
    expect(save.unresolvedDate).toBe(scenario === "identical quote" ? true : undefined);
    const hits = (await f.tool("knowledge_records", { kind: "claim" })).records;
    expect(hits).toHaveLength(different ? 2 : 1);
    const id = original.items[0].id;
    expect((await f.detail(id)).occurredAt).toBe(occurred);
    if (different) {
      const added = hits.find((hit: { id: string }) => hit.id !== id);
      expect((await f.detail(added.id)).occurredAt).toBeUndefined();
    }
  },
);

it("keeps undated events separate across notes and reuses confirmed dates", async () => {
  const text = "The water meter was inspected.";
  const dated = "The gallery opened on 2025-04-01.";
  const excerpt = text + "\n- " + dated;
  const { f, workspace } = await openImport(excerpt);
  f.context.toolBindings.knowledge_scribe = { kind: "memory", sources: ["daily-notes"] };
  await mkdir(path.join(workspace, "memory"), { recursive: true });
  for (const day of ["01", "02"]) {
    const note = "memory/2025-04-" + day + ".md";
    await writeFile(path.join(workspace, note), excerpt);
    const saved = await f.tool(progress, {
      operation: "save",
      file: { path: note },
      result: {
        excerpt,
        items: [
          { kind: "event", text },
          { kind: "event", text: dated, occurred_at: "2025-04-01" },
        ],
      },
    });
    expect(saved.saved).toBe(day === "01" ? 2 : 1);
    expect(saved.unresolvedDate).toBeUndefined();
  }
  const hits = (await f.tool("knowledge_records", { kind: "claim" })).records;
  const dates = await Promise.all(
    hits.map(async ({ id }: { id: string }) => (await f.detail(id)).occurredAt),
  );
  expect(dates).toHaveLength(3);
  expect(dates.filter(Boolean)).toEqual(["2025-04-01"]);
});

it.each(["readable", "unavailable", "lost", "caption"] as const)(
  "recognizes a hashless event in a different batch (workspace: %s)",
  async (access) => {
    const text = "The water meter was inspected.";
    const partial = access === "unavailable" || access === "readable";
    const full =
      access === "lost" ? "2025-04-01: " + text : text + "\n\nThe caption reads “" + text + "”";
    const excerpt = partial ? "the water meter was inspected" : full;
    const { f, file } = await openImport(
      partial ? "At noon, the water meter was inspected and resealed." : excerpt,
    );
    if (access === "unavailable") {
      f.context.workspaceDir = undefined;
    }
    const save = (items: { kind: string; text: string }[]) =>
      f.tool(progress, {
        operation: "save",
        file: { path: file.path },
        result: { excerpt, items },
      });
    const event = {
      kind: "event",
      text,
      infer_subject: false,
      ...(!partial && { occurred_at: "2025-04-01" }),
    };
    expect(await save([event])).toMatchObject({ saved: 1 });
    if (access === "lost") {
      f.context.workspaceDir = undefined;
    }
    const extra = { kind: "fact", text: "There is a water meter." };
    const retry = partial ? { ...event, text: text.toLowerCase() } : event;
    expect(await save([retry, extra])).toMatchObject({ saved: 1, alreadyKnown: 1 });
  },
);

const combined = "The gallery opened. The museum opened on 2025-04-02.";
it.each([
  ["The museum opened.", "- 2025-04-01 — The gallery opened.\n- 2025-04-02 — The museum opened."],
  [combined, "- 2025-04-01 — " + combined],
])("keeps dates from crossing between two verified entries (%#)", async (text, excerpt) => {
  const { f, file } = await openImport(excerpt);
  const result = { excerpt, items: [{ kind: "event", text, occurred_at: "2025-04-01" }] };
  expect(await f.tool(progress, { operation: "save", file, result })).toMatchObject({
    saved: 1,
    unresolvedDate: true,
  });
  const [hit] = (await f.tool("knowledge_records", { kind: "claim" })).records;
  expect((await f.detail(hit.id)).occurredAt).toBeUndefined();
});

it.each([true, false])(
  "recovers a partial Memory save across a change in workspace access (initially available: %s)",
  async (available) => {
    const text = "The gallery opened.";
    const report = "The report is due on 2026-12-16.";
    const excerpt = "- 2025-04-01 — " + text + "\n- " + report;
    const { f, file, workspace } = await openImport("Summary: " + excerpt + "\n" + excerpt);
    const items = [
      { kind: "event", text, occurred_at: "2025-04-01" },
      { kind: "commitment", text: report, due_at: "2026-12-16" },
    ];
    const save = () =>
      f.tool(progress, {
        operation: "save",
        file: { path: file.path },
        result: { excerpt, items },
      });
    const claims = async () => (await f.tool("knowledge_records", { kind: "claim" })).records;
    f.context.workspaceDir = available ? workspace : undefined;
    const initial = await save();
    expect(initial.unresolvedDate).toBe(available ? undefined : true);
    const original = await claims();
    expect(original).toHaveLength(2);
    f.context.workspaceDir = available ? undefined : workspace;
    const replay = await save();
    expect(replay.unresolvedDate).toBe(initial.unresolvedDate);
    expect(await claims()).toEqual(original);
    if (!available) {
      const batch = await f.tool(progress, {
        operation: "save",
        file: { path: file.path },
        result: {
          excerpt,
          items: [...items, { kind: "fact", text: "There is a gallery." }],
        },
      });
      expect(batch).toMatchObject({ saved: 1, alreadyKnown: 2, unresolvedDate: true });
      expect(await claims()).toHaveLength(3);
    }
  },
);

const clippedEntry = "- 2025-04-01 — The gallery opened.";
const wrappedQuote = "The gallery opened on\n2025-04-01";
const mixedEdges = wrappedQuote + "T09:00:00Z.\nCorrection: " + wrappedQuote;
it.each([
  [clippedEntry, "Correction: " + clippedEntry, "The gallery opened."],
  [clippedEntry, clippedEntry + "\rCorrection follows.", "The gallery opened."],
  [wrappedQuote, mixedEdges, wrappedQuote],
])("does not accept a clipped dated entry (%#)", async (excerpt, source, text) => {
  const { f, file } = await openImport(source);
  const result = { excerpt, items: [{ kind: "event", text, occurred_at: "2025-04-01" }] };
  expect(await f.tool(progress, { operation: "save", file, result })).toMatchObject({
    saved: 1,
    unresolvedDate: true,
  });
});

it("keeps a withdrawn claim withdrawn when an unchanged checkpointed note is retried", async () => {
  const fact = "The reference kit is called Copper Wren.";
  const source = `Bench decision: ${fact}`;
  const { f, file, checkpoints, key } = await openImport(source);
  const save = (excerpt: string) =>
    f.tool(progress, {
      operation: "save",
      file,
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

it("refreshes the checked hash when DREAMS.md changes before the final page", async () => {
  const { f, workspace, work } = await openImport("Old diary entry.", "DREAMS.md");
  const read = wrapReadSourceCapture(createReadTool(workspace), workspace, (readPage) =>
    work.observe({ completed: [], readPage }),
  );
  await read.execute("original", { path: "DREAMS.md" });
  await writeFile(path.join(workspace, "DREAMS.md"), "New inventory entry.");
  const inventory = await f.tool(progress, { operation: "check" });
  expect(inventory.nextAction).toContain("Call OpenClaw’s read tool");
  const [file] = inventory.files;
  await writeFile(path.join(workspace, file.path), "Edited diary entry.");
  const page = await read.execute("edited", { path: file.path });
  const readReceipt = expectDefined(
    page.content.find((c) => c.type === "text")?.text.match(/"readReceipt":"([^"]+)"/)?.[1],
    "edited diary receipt",
  );
  const stale = await f.tool(progress, { operation: "complete", file, readReceipt });
  expect(stale.completed).toEqual([]);
  const check = { operation: "check", files: [{ path: file.path }] };
  expect(stale.nextAction).toContain(JSON.stringify(check));
  const refreshed = await f.tool(progress, check);
  expect(refreshed.files[0].sha256).not.toBe(file.sha256);
  expect(
    await f.tool(progress, { operation: "complete", file: refreshed.files[0], readReceipt }),
  ).toMatchObject({ completed: [file.path] });
});

it("discards the receipt when a recheck finds DREAMS.md missing", async () => {
  const text = "Diary entry.";
  const { f, workspace, work } = await openImport(text, "DREAMS.md");
  const check = { operation: "check", files: [{ path: "DREAMS.md" }] };
  const [file] = (await f.tool(progress, check)).files;
  const read = wrapReadSourceCapture(createReadTool(workspace), workspace, (readPage) =>
    work.observe({ completed: [], readPage }),
  );
  const page = await read.execute("diary", { path: file.path });
  const readReceipt = expectDefined(
    page.content.find((c) => c.type === "text")?.text.match(/"readReceipt":"([^"]+)"/)?.[1],
    "diary receipt",
  );
  const diary = path.join(workspace, file.path);
  await unlink(diary);
  expect((await f.tool(progress, check)).files).toEqual([]);
  const stale = await f.tool(progress, { operation: "complete", file, readReceipt });
  await writeFile(diary, text);
  const restored = await f.tool(progress, check);
  expect([stale.completed, restored.completed]).toEqual([[], []]);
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
    const fact = "The gallery opened.";
    const line = "- 2025-04-01 — " + fact;
    const first = "The museum opened.";
    const excerpt = `- 2025-04-02 — ${first}\nThe café reopened.`;
    const source = `${excerpt}\nSummary: ${line}\r\n${line}\r\n${mixedEdges}\n`;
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
      preparedSandbox: bound
        ? createSandboxTestContext({
            overrides: {
              tools: resolveSandboxToolPolicyForAgent(cfg, "main"),
              workspaceDir: guest,
              agentWorkspaceDir: workspace,
              fsBridge: createHostSandboxFsBridge(guest),
              backend: {
                id: "fixture",
                runtimeId: runId,
                runtimeLabel: runId,
                workdir: "/workspace",
                buildExecSpec: async ({ command, env, stdin }) => ({
                  argv: ["sh", "-c", command],
                  env,
                  cwd: guest,
                  stdinMode: stdin ? "pipe-open" : "pipe-closed",
                }),
                runShellCommand: createLocalRemoteShellScriptRunner(),
              },
            },
          })
        : undefined,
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
    const page = await call("read", { path: "/workspace/" + note });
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
    const clipped = await progressCall({
      operation: "save",
      file,
      result: {
        excerpt: "- 2025-04-02 — The museum opened\n",
        items: [{ kind: "event", text: "The museum opened", occurred_at: "2025-04-02" }],
      },
    });
    expect(clipped.error).toBeDefined();
    const mixed = await progressCall({
      operation: "save",
      file,
      result: {
        excerpt: wrappedQuote,
        items: [{ kind: "event", text: wrappedQuote, occurred_at: "2025-04-01" }],
      },
    });
    expect(mixed.unresolvedDate).toBe(true);
    const partial = await progressCall({
      operation: "save",
      file,
      result: { excerpt, items: [{ kind: "event", text: first, occurred_at: "2025-04-02" }] },
    });
    expect(partial.saved).toBe(1);
    expect(partial.unresolvedDate).toBeUndefined();
    const complete = await progressCall({
      operation: "complete",
      file,
      readReceipt,
      result: { excerpt: line, items: [{ kind: "event", text: fact, occurred_at: "2025-04-01" }] },
    });
    expect(complete.unresolvedDate).toBeUndefined();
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
  request.mockResolvedValue({ status: "allowed" });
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
    previousCursors: [{ sessionKey: src, through: 1003 }],
  });
  await expect(fin(s3, [])).rejects.toThrow("No complete read");
});
