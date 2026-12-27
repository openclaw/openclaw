import { createHash, randomUUID } from "node:crypto";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { normalizeToolParameterSchema } from "@openclaw/ai/internal/tool-schema";
import { expectDefined, isRecord } from "@openclaw/normalization-core";
import { Check } from "typebox/value";
import { expect, it, onTestFinished, vi } from "vitest";
import { loadCodexDynamicToolBuildTestFixture } from "../extensions/codex/test-api.js";
import { afterTest, createToolResultsFixture } from "../extensions/knowledge/test-api.js";
import {
  captureAgent,
  makeCall,
  user,
} from "../packages/agent-core/src/agent-loop.test-support.js";
import { buildBlockedToolResult } from "../src/agents/agent-tools.before-tool-call.js";
import { createOpenClawReadTool } from "../src/agents/agent-tools.read.js";
import { resolveTurnToolSurface } from "../src/agents/agent-tools.turn-authority.js";
import type { AnyAgentTool } from "../src/agents/agent-tools.types.js";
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
import {
  closePluginTestAdmissions,
  createExecution,
} from "../src/agents/cli-runner/execute-plugin.test-support.js";
import { executePreparedCliRun } from "../src/agents/cli-runner/execute.js";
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
import { IsolatedCompletionError } from "../src/agents/isolated-completion-error.js";
import { createConversationScribeToolBindings } from "../src/agents/knowledge-conversation-scribe.js";
import { MemoryScribeWork, wrapReadSourceCapture } from "../src/agents/knowledge-memory-scribe.js";
import { memoryImportResult } from "../src/agents/knowledge-scribe-scope.js";
import * as pluginTools from "../src/agents/openclaw-plugin-tools.js";
import * as toolFactory from "../src/agents/openclaw-tools.js";
import { resolveOpenClawPluginToolInputs } from "../src/agents/openclaw-tools.plugin-context.js";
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
import { withGatewayToolCallerIdentity } from "../src/agents/tools/gateway-caller-context.js";
import * as inProcessGateway from "../src/agents/tools/in-process-gateway.js";
import { captureUserMessageExcerptResolver } from "../src/agents/tools/user-message-excerpt.js";
import type { OpenClawConfig } from "../src/config/config.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../src/config/runtime-snapshot.js";
import { replaceSessionEntrySync } from "../src/config/sessions/session-accessor.js";
import { resolveSessionStorePathForScope } from "../src/config/sessions/session-store-path.js";
import { resolveCronRunToolsAllow } from "../src/cron/tools-allow.js";
import { sanitizeChatHistoryMessages } from "../src/gateway/chat-display-projection.sanitize.js";
import { activateMcpLoopbackClientGrantCapture } from "../src/gateway/mcp-grant-store.js";
import * as mcp from "../src/gateway/mcp-http-request.test-support.js";
import { closeMcpLoopbackServer, ensureMcpLoopbackServer } from "../src/gateway/mcp-http.js";
import { readMcpPayload } from "../src/gateway/mcp-http.test-support.js";
import { createPluginStateRuntimeStores } from "../src/plugin-state/plugin-state-store.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../src/plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../src/plugins/hooks.test-fixtures.js";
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

function useHostState(stateDir: string) {
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  afterTest(() => cleanupSessionStateForTest({ stateDir }));
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
}

it("prioritizes correction alongside new saves and their supporting reads", async () => {
  const { f } = await register();
  useHostState(f.stateDir);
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
  useHostState(f.f.stateDir);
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
  const checkpoints = stores.openKeyedStoreV2<string>(
    { namespace: "memory-import-progress", retention: "retained" },
    { assertCurrent() {} },
  );
  const key = JSON.stringify([f.f.manifest.vaultId, "main", "private", file.path]);
  function selectSavedMemories(read: () => unknown) {
    const selected = ["memory-md", "lancedb"] as const;
    const saved = new MemoryScribeWork(selected);
    Object.assign(f.context.toolBindings, {
      knowledge_scribe: { kind: "memory", sources: selected },
      knowledge_memory_import_progress: saved.observe,
      knowledge_memory_import_expects_lancedb: true,
      knowledge_memory_import_lancedb: { read },
    });
    return saved;
  }
  function runSelected() {
    const attempt = new MemoryScribeWork(sources);
    Object.assign(f.context.toolBindings, { knowledge_memory_import_progress: attempt.observe });
    const read = wrapReadSourceCapture(createReadTool(workspace), workspace, (readPage) =>
      attempt.observe({ completed: [], readPage }),
    );
    return attempt.runSelected({
      tools: [read, ...f.registeredTools()],
      provider: "test",
      model: "scribe",
      timeoutMs: 10000,
    });
  }
  return { f, workspace, work, file, checkpoints, key, selectSavedMemories, runSelected };
}

it.each(["check", "import_lancedb"])("keeps the hook refusal for %s", async (operation) => {
  const { f, workspace, selectSavedMemories } = await openImport("");
  await unlink(path.join(workspace, "MEMORY.md"));
  const work = selectSavedMemories(() => ({ entries: [] }));
  const reason = "Choose a private workspace before importing notes.";
  const check = expectDefined(
    f.registeredTools().find((tool) => tool.name === progress),
    "import tool",
  );
  const execute = check.execute;
  vi.spyOn(check, "execute").mockImplementation(async (...args) =>
    isRecord(args[1]) && args[1].operation === operation
      ? buildBlockedToolResult({ reason })
      : execute(...args),
  );
  const onResult = vi.fn();
  const result = await memoryImportResult.run(onResult, () =>
    work.runSelected({
      tools: [createReadTool(workspace), check],
      provider: "test",
      model: "scribe",
      timeoutMs: 10000,
    }),
  );
  expect(onResult).toHaveBeenCalledWith(false, reason);
  expect(result.text).toBe(`Scribe status: failed — ${reason}`);
});

it("applies CLI import policy before reading a note or requesting extraction", async () => {
  const { f, workspace, work, checkpoints, key } = await openImport("Pending note.");
  const { context } = await createExecution();
  onTestFinished(closePluginTestAdmissions);
  context.workspaceDir = workspace;
  context.memoryScribe = work;
  const read = createReadTool(workspace);
  const readFile = vi.spyOn(read, "execute");
  context.memoryImportTools = [read, ...f.registeredTools()];
  const complete = vi
    .spyOn(await import("../src/agents/isolated-completion.js"), "runIsolatedCompletion")
    .mockRejectedValue(new Error("Unexpected model call"));
  onTestFinished(() => complete.mockRestore());
  const reason = "Choose a private workspace.";
  const hook = vi.fn(() => ({ block: true, blockReason: reason }));
  initializeGlobalHookRunner(
    createMockPluginRegistry([{ hookName: "before_tool_call", matcher: ["read"], handler: hook }]),
  );
  onTestFinished(resetGlobalHookRunner);
  const result = await executePreparedCliRun(context);
  expect(result.text).toContain(reason);
  expect(hook).toHaveBeenCalledWith(
    expect.objectContaining({ toolName: "read" }),
    expect.objectContaining({ runId: context.params.runId, sessionKey: context.params.sessionKey }),
  );
  expect(readFile).not.toHaveBeenCalled();
  expect(complete).not.toHaveBeenCalled();
  expect(await checkpoints.lookup(key)).toBeUndefined();
});

it("shares the CLI deadline across note extractions", async () => {
  const { f, workspace } = await openImport("");
  const { context } = await createExecution({ timeoutMs: 60_000 });
  onTestFinished(closePluginTestAdmissions);
  const sources = ["daily-notes"] as const;
  const work = new MemoryScribeWork(sources);
  Object.assign(f.context.toolBindings, {
    knowledge_scribe: { kind: "memory", sources },
    knowledge_memory_import_progress: work.observe,
  });
  await mkdir(path.join(workspace, "memory"), { recursive: true });
  for (const day of ["01", "02", "03"]) {
    await writeFile(path.join(workspace, "memory", `2026-03-${day}.md`), "Routine update.");
  }
  const read = wrapReadSourceCapture(
    createReadTool(workspace),
    workspace,
    (readPage) => work.observe({ completed: [], readPage }),
    { sources },
  );
  context.workspaceDir = workspace;
  context.memoryScribe = work;
  context.memoryImportTools = [read, ...f.registeredTools()];
  const complete = vi
    .spyOn(await import("../src/agents/isolated-completion.js"), "runIsolatedCompletion")
    .mockImplementation(async ({ abortSignal }) => {
      vi.advanceTimersByTime(45_000);
      abortSignal?.throwIfAborted();
      return {
        text: '{"items":[],"noDurableFacts":"Routine."}',
        provider: "test",
        model: "scribe",
        owner: { kind: "cli", id: "test-cli" },
      };
    });
  onTestFinished(() => complete.mockRestore());
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await expect(executePreparedCliRun(context)).rejects.toMatchObject({ name: "TimeoutError" });
    expect(complete).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["", "  \n"])("checks off a blank note without asking the model (%j)", async (text) => {
  const { f, workspace, work, checkpoints, key, file } = await openImport(text);
  const read = wrapReadSourceCapture(createReadTool(workspace), workspace, (readPage) =>
    work.observe({ completed: [], readPage }),
  );
  const isolated = await import("../src/agents/isolated-completion.js");
  const complete = vi
    .spyOn(isolated, "runIsolatedCompletion")
    .mockRejectedValue(new Error("Unexpected model call"));
  onTestFinished(() => complete.mockRestore());
  await work.runSelected({
    tools: [read, ...f.registeredTools()],
    provider: "test",
    model: "scribe",
    timeoutMs: 10000,
  });
  expect(complete).not.toHaveBeenCalled();
  expect(await checkpoints.lookup(key)).toBe(file.sha256);
});

it("continues the selected import after a failed read and model reply, then retries only unfinished notes", async () => {
  const { f, workspace, selectSavedMemories } = await openImport("Root note.");
  await mkdir(path.join(workspace, "memory"), { recursive: true });
  const notes = [
    "The lab closes on Mondays. Visitors must be escorted.",
    "The label is Rowan.",
    "2026-03-03: Alice joined the platform team.\nBob moved to Zurich.\nMay shipped parcel #204812 today.\nIris left on March 3,\n2026 at 17:00 UTC.\nThe studio opened in Sept 2025.\nThe printer\narrived yesterday.\nThe pass expires on 2026-03-03T17:00:00+00:00.\nThe permit starts at 2026-03-03T17:00:00Z.\nThe badge starts on March 3, 2026 at 09:00 -05:00 and expires at 12:00 -05:00.",
  ];
  for (const [index, text] of notes.entries()) {
    await writeFile(path.join(workspace, "memory", `2026-03-0${index + 1}.md`), text);
  }
  const isolated = await import("../src/agents/isolated-completion.js");
  const seen: string[] = [];
  const complete = vi
    .spyOn(isolated, "runIsolatedCompletion")
    .mockImplementation(async ({ prompt }) => {
      const { note, guidance } = JSON.parse(prompt);
      expect(guidance).toBe("Keep exact labels.");
      seen.push(note);
      const items =
        note === notes[0]
          ? [
              {
                kind: "fact",
                text: "The lab opens on Mondays.",
                excerpt: "The lab closes on Mondays.",
              },
              { kind: "decision", excerpt: "Visitors must be escorted." },
            ]
          : [
              {
                kind: "event",
                text: "Alice joined the platform team.",
                occurred_at: "2026-03-03",
                excerpt: "2026-03-03: Alice joined the platform team.",
                due_at: "2026-03-03",
                expires_at: "2026-03-03",
              },
              {
                kind: "fact",
                text: "Bob moved to Zurich.",
                occurred_at: "2026-03-03",
                excerpt: "Bob moved to Zurich.",
              },
              {
                kind: "event",
                excerpt: "May shipped parcel #204812 today.",
                occurred_at: "2026-03-03T00:00:00Z",
              },
              {
                kind: "event",
                excerpt: "Iris left on March 3, 2026 at 17:00 UTC.",
                occurred_at: "2026-03-03T17:00:00Z",
              },
              {
                kind: "event",
                excerpt: "The studio opened in Sept 2025.",
                occurred_at: "2025-09-01T00:00:00Z",
              },
              {
                kind: "event",
                excerpt: "The printer arrived yesterday.",
                occurred_at: "2026-03-02",
                sourceRelativeDates: {
                  occurred_at: { quote: "The printer arrived yesterday.", expression: "yesterday" },
                },
              },
              {
                kind: "fact",
                excerpt: "The pass expires on 2026-03-03T17:00:00+00:00.",
                expires_at: "2026-03-03T17:00:00Z",
              },
              {
                kind: "fact",
                excerpt: "The permit starts at 2026-03-03T17:00:00Z.",
                valid_from: "2026-03-03T12:00:00-05:00",
              },
              {
                kind: "fact",
                excerpt:
                  "The badge starts on March 3, 2026 at 09:00 -05:00 and expires at 12:00 -05:00.",
                expires_at: "2026-03-03T17:00:00Z",
              },
            ];
      return {
        text:
          seen.length === 1
            ? "Scribe status: failed"
            : JSON.stringify(
                note === notes[1] ? { noDurableFacts: "No facts to save." } : { items },
              ),
        provider: "test",
        model: "scribe",
        usage: { input: 100, output: 20, cost: { total: 0.003 } },
        owner: { kind: "harness", id: "openclaw" },
      };
    });
  onTestFinished(() => complete.mockRestore());
  const run = async (failRead: boolean, sources: MemoryScribeWork["sources"] = ["daily-notes"]) => {
    const work = new MemoryScribeWork(sources);
    Object.assign(f.context.toolBindings, {
      knowledge_scribe: { kind: "memory", sources },
      knowledge_memory_import_progress: work.observe,
    });
    const read: AnyAgentTool = wrapReadSourceCapture(
      createReadTool(workspace),
      workspace,
      (page) => work.observe({ completed: [], readPage: page }),
      { sources },
    );
    if (failRead) {
      vi.spyOn(read, "execute").mockResolvedValueOnce(
        buildBlockedToolResult({ reason: "Select a private workspace." }),
      );
    }
    return work.runSelected({
      tools: [read, ...f.registeredTools()],
      provider: "test",
      model: "scribe",
      instructions: "Keep exact labels.",
      timeoutMs: 10000,
    });
  };
  const outcomes: boolean[] = [];
  const retryableRun = (failRead: boolean) =>
    memoryImportResult.run(
      (success) => outcomes.push(success),
      () => run(failRead),
    );
  const firstRun = await retryableRun(true);
  expect(firstRun).toMatchObject({
    text: expect.stringMatching(/needs attention.*Processed 1 file.*2 files/),
    usage: { input: 200, output: 40, total: 240, cost: { total: 0.006 } },
    transcriptUsage: { totalTokens: 240, cost: { total: 0.006 } },
  });
  expect.soft(firstRun.text).toContain("Select a private workspace.");
  expect(seen).toEqual(notes.slice(1));
  for (const [query, day] of [
    ["Alice", "2026-03-03"],
    ["Bob", undefined],
    ["parcel", "2026-03-03"],
    ["Iris", "2026-03-03T17:00:00Z"],
    ["studio", "2025-09"],
    ["printer", "2026-03-02"],
  ] as const) {
    const { hits } = await f.ui("grep", { query, kind: "claim" });
    expect(hits).toHaveLength(1);
    expect.soft((await f.detail(hits[0].record.id)).occurredAt).toBe(day);
  }
  for (const [query, field] of [
    ["pass expires", "expires_at"],
    ["permit starts", "valid_from"],
    ["badge", "expires_at"],
  ] as const) {
    const { hits } = await f.ui("grep", { query, kind: "claim", lifecycle: "all" });
    expect(hits).toHaveLength(1);
    const claim = await f.detail(hits[0].record.id);
    expect(Date.parse(claim.metadata[field])).toBe(Date.parse("2026-03-03T17:00:00Z"));
  }

  expect((await retryableRun(false)).text).toMatch(
    /done.*Processed 1 file.*Checked 1 file.*Already imported: 1 file/,
  );
  expect(outcomes).toEqual([false, true]);
  expect(seen.slice(2)).toEqual(notes.slice(0, 2));

  for (const title of ["The lab closes on Mondays.", "Visitors must be escorted."]) {
    const claims = (await f.ui("grep", { query: title, kind: "claim" })).hits;
    expect(claims).toContainEqual(
      expect.objectContaining({ record: expect.objectContaining({ title }) }),
    );
  }
  const unavailable = new IsolatedCompletionError("runtime-unavailable", "Provider unavailable");
  complete.mockRejectedValueOnce(unavailable);
  selectSavedMemories(() => ({
    entries: [{ id: "one", text: "Saved Juniper.", category: "fact", createdAt: 1700000000000 }],
  }));
  await expect(run(false, ["memory-md", "lancedb"])).rejects.toBe(unavailable);
  expect((await f.ui("grep", { query: "Juniper", kind: "claim" })).hits).toHaveLength(1);
});

it.each([
  [
    "changed case and punctuation",
    "Load tests need production data, not synthetic rows.",
    "load tests need production data, not synthetic rows",
  ],
  ["a line wrap", "Smoke tests run every night.", "Smoke tests run every night."],
  ["changed words", "Load tests need staging data.", undefined],
  [
    "joined list items",
    "The sync moved to Tuesdays. - Lesson: load tests need production data",
    undefined,
  ],
  ["joined paragraphs", "Book the lab first. Soak tests need approval.", undefined],
  ["a joined heading", "Load tests Book the lab first.", undefined],
  ["the next heading joined", "Smoke tests run every night. # Archive", undefined],
  ["a dropped sign", "Load tests stop at 5 °C.", undefined],
])("saves only the note’s own wording for a quotation with %s", async (_, quotation, saved) => {
  const { f, runSelected, checkpoints, key, file } = await openImport(
    "# Load tests\nBook the lab first.\n\nSoak tests need approval.\n\n- The sync moved to Tuesdays.\n- Lesson: load tests need production data, not synthetic rows; staging missed a slow query.\n- Load tests stop at -5 °C.\n- Smoke tests run\n  every night.\n# Archive\n",
  );
  const complete = vi
    .spyOn(await import("../src/agents/isolated-completion.js"), "runIsolatedCompletion")
    .mockResolvedValue({
      text: JSON.stringify({ items: [{ kind: "fact", excerpt: quotation }] }),
      provider: "test",
      model: "scribe",
      owner: { kind: "harness", id: "openclaw" },
    });
  onTestFinished(() => complete.mockRestore());

  expect((await runSelected()).text).toContain(saved ? "done" : "needs attention");
  expect(await checkpoints.lookup(key)).toBe(saved ? file.sha256 : undefined);
  const { hits } = await f.ui("grep", { query: "tests", kind: "claim" });
  expect(hits.map((hit: { record: { title: string } }) => hit.record.title)).toEqual(
    saved ? [saved] : [],
  );
});

it.each(["separate passages", "later chunk fails", "shared passage"])(
  "keeps verified facts and retries a rejected excerpt (%s)",
  async (scenario) => {
    const failTail = scenario === "later chunk fails";
    const shared = scenario === "shared passage";
    const alice = "Alice lives in Spain.";
    const birch = "Birch-42 is assigned.";
    const cedar = "Cedar-17 is assigned.";
    const kits = "The assigned kits are Birch-42 and Cedar-17.";
    const note = `Old assignment: Birch-43.\n${alice}\n${shared ? `${birch} ${cedar}` : kits}`;
    const { f, runSelected, checkpoints, key, file } = await openImport(
      failTail ? `${note}\n${"-".repeat(17000)}` : note,
    );
    const isolated = await import("../src/agents/isolated-completion.js");
    const complete = vi.spyOn(isolated, "runIsolatedCompletion");
    onTestFinished(() => complete.mockRestore());
    const run = (retry: boolean) => {
      complete.mockImplementation(async ({ prompt }) => {
        const tail = !JSON.parse(prompt).note.includes(alice);
        const kit = shared ? birch : kits;
        const items = [
          { kind: "fact", excerpt: alice },
          { kind: "fact", excerpt: retry ? kit : kit.replace("Birch-42", "Birch-43") },
        ];
        if (shared) {
          items.push({ kind: "fact", excerpt: cedar });
        }
        return {
          text: JSON.stringify(tail ? { noDurableFacts: "Separator." } : { items }),
          ...(tail && !retry ? { truncated: true as const } : {}),
          provider: "test",
          model: "scribe",
          owner: { kind: "harness", id: "openclaw" },
        };
      });
      return runSelected();
    };
    const claims = async (query: string) => (await f.ui("grep", { query, kind: "claim" })).hits;
    const first = await run(false);
    expect(await claims("Alice")).toHaveLength(1);
    expect(await claims("Birch")).toHaveLength(0);
    expect(await claims("Cedar")).toHaveLength(shared ? 1 : 0);
    expect(await checkpoints.lookup(key)).toBeUndefined();
    expect(first.text).toContain("needs attention");

    expect((await run(true)).text).toContain("Scribe status: done");
    expect(await checkpoints.lookup(key)).toBe(file.sha256);
    expect(await claims("Alice")).toHaveLength(1);
    expect((await claims("Birch"))[0].record.title).toBe(shared ? birch : kits);
    expect(await claims("Cedar")).toHaveLength(1);
  },
);

it.each([false, true])(
  "publishes all 25 facts from one passage and never checkpoints a truncated result (truncated=%s)",
  async (truncated) => {
    const stations = Array.from(
      { length: 25 },
      (_, i) => `Station S${i} opens at ${i + 1} minutes past noon.`,
    );
    const excerpt = stations.join(" ");
    const { f, runSelected, checkpoints, key, file } = await openImport(excerpt);
    const isolated = await import("../src/agents/isolated-completion.js");
    const complete = vi
      .spyOn(isolated, "runIsolatedCompletion")
      .mockImplementation(async ({ outputSchema }) => {
        const items = stations.map((station) => ({
          kind: "fact",
          excerpt: station,
          occurred_at: null,
          due_at: null,
          valid_from: null,
          expires_at: null,
          sourceRelativeDates: null,
        }));
        const response = { items, noDurableFacts: null };
        expect(Check(expectDefined(outputSchema, "extraction schema"), response)).toBe(true);
        const answer = {
          items: items
            .slice(0, truncated ? 20 : 25)
            .map((item) => Object.assign(item, { confidence: 1 })),
          other: "ignored",
        };
        return {
          text: ["```json", JSON.stringify(answer), "```"].join("\n"),
          ...(truncated && { truncated: true as const }),
          provider: "test",
          model: "scribe",
          owner: { kind: "harness", id: "openclaw" },
        };
      });
    onTestFinished(() => complete.mockRestore());
    const result = await runSelected();
    const { hits } = await f.ui("grep", { query: "Station", kind: "claim", limit: 50 });
    if (truncated) {
      expect(await checkpoints.lookup(key)).toBeUndefined();
      expect(result.text).toContain("needs attention");
    } else {
      expect(hits).toHaveLength(25);
      expect(await checkpoints.lookup(key)).toBe(file.sha256);
      expect(result.transcriptUsage.usageReport?.state).toBe("unavailable");
    }
  },
);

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
  const sources = note === "MEMORY.md" ? (["memory-md"] as const) : (["daily-notes"] as const);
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
      kind: string;
      text: string;
      occurred_at?: string;
      due_at?: string;
      subject?: string;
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
      file: inventory.files[0],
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

it("accepts an empty date map on MEMORY.md but rejects an actual relative date", async () => {
  const text = "The reference kit is called Copper Wren.";
  const { submit, note } = await openDailyImport(text, "MEMORY.md");
  const item = { kind: "fact", text };
  await expect(
    submit([
      {
        ...item,
        sourceRelativeDates: { occurred_at: { quote: "Yesterday", expression: "Yesterday" } },
      },
    ]),
  ).rejects.toThrow("Source-relative dates require a dated daily note");
  expect(await submit([{ ...item, sourceRelativeDates: {} }])).toMatchObject({
    completed: [note],
    saved: 1,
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
  expect(await work.observe({ completed: [], requireRead: file })).toContain(JSON.stringify(check));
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
    useHostState(f.f.stateDir);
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

function knowledgeHarness(f: Awaited<ReturnType<typeof register>>) {
  const pluginResolve = vi
    .spyOn(pluginTools, "resolveOpenClawPluginToolsForOptionsAsync")
    .mockImplementation(async ({ options }) => {
      f.context.toolBindings = resolveOpenClawPluginToolInputs({ options }).context.toolBindings;
      return f.registeredTools();
    });
  const { admittedAttempt, closeAdmissions } = admissionFixture();
  const config = { agents: { entries: { main: {} } }, plugins: { enabled: false } };
  setRuntimeConfigSnapshot(config);
  onTestFinished(() => {
    pluginResolve.mockRestore();
    closeAdmissions();
    clearRuntimeConfigSnapshot();
  });
  return async (
    name: string,
    tools: NonNullable<OpenClawConfig["tools"]> = {},
    toolBindings: Record<string, unknown> = {},
  ) => {
    const base = { config: { ...config, tools }, workspaceDir: f.f.stateRoot, cwd: f.f.stateRoot };
    const { attempt } = await admittedAttempt(name, {
      ...base,
      sessionKey: "agent:main:scribe",
      prompt: "- Conversations: active only, from any time.\nUse knowledge_plan_conversations.",
      toolBindings,
    });
    const host = createAgentHarnessHostCapabilities({ attempt, pluginId: "codex" });
    onTestFinished(host.close);
    return host.capabilities.createToolSurfaceAsync!({
      ...base,
      agentId: "main",
      sessionKey: attempt.sessionKey,
      toolBindings,
    });
  };
}

it("does not resume accepted retirement under a new run that denies supersession", async () => {
  const f = await register();
  const old = "The team chose option B.";
  f.context.resolveUserMessageExcerpt = (text: string) => (text === old ? text : undefined);
  const saved = await f.tool("knowledge_remember", {
    attribution: "Alex",
    excerpt: old,
    items: [{ kind: "decision", text: old }],
  });
  const hit = (await f.tool("knowledge_grep", { query: "option B", kind: "claim" })).hits[0];
  const requestId = await f.interruptConversation({
    sessionKey: "agent:main:recovered-correction",
    through: 2000,
    lessons: [
      {
        kind: "decision",
        text: "The team chose option C.",
        excerpt: "We approved option C instead of B.",
        replaces: [{ correctionRef: hit.correctionRef, quote: old }],
      },
    ],
  });
  const open = knowledgeHarness(f);
  const state = async () =>
    (await f.tool("knowledge_mutation", { requestId, includeFiles: false })).receipt.state;
  const resumes: AnyAgentTool[] = [];
  for (const [name, tools] of [
    ["conversation", { deny: ["knowledge_supersede"] }],
    ["gateway", { gatewayPolicy: { allow: ["knowledge_resume"] } }],
  ] satisfies [string, NonNullable<OpenClawConfig["tools"]>][]) {
    const surface = await open("recovery-without-" + name, tools);
    expect(surface.some((tool) => tool.name === "knowledge_supersede")).toBe(false);
    const resume = surface.find((tool) => tool.name === "knowledge_resume")!;
    await expect(resume.execute("resume-denied", { requestId })).rejects.toThrow(
      /supersede|retirement/i,
    );
    expect(await state()).toBe("accepted");
    resumes.push(resume);
  }
  const permitted = await open("recovery-with-retirement", {
    gatewayPolicy: { allow: ["knowledge_resume", "knowledge_supersede"] },
  });
  const result = await permitted
    .find((tool) => tool.name === "knowledge_resume")!
    .execute("resume-allowed", { requestId });
  expect(await state()).toBe("published");
  expect((await f.detail(saved.items[0].id)).lifecycle).toBe("superseded");
  for (const resume of resumes) {
    expect((await resume.execute("resume-published", { requestId })).details).toEqual(
      result.details,
    );
  }
});

async function conversationHarness() {
  const f = await register();
  const old = "Delivery on May 15. We approved May 15.";
  f.context.resolveUserMessageExcerpt = (text: string) => (text === old ? text : undefined);
  await f.tool("knowledge_remember", {
    attribution: "user",
    excerpt: old,
    items: [
      { kind: "decision", text: "Delivery on May 15.", about: "Delivery schedule" },
      { kind: "decision", text: "We approved May 15." },
    ],
  });
  const copies: { id: string; correctionRef: string }[] = (
    await f.tool("knowledge_grep", { query: "May 15", kind: "claim" })
  ).hits;
  expect(copies).toHaveLength(2);
  const replaces = await Promise.all(
    copies.map(async ({ id, correctionRef }) => ({
      correctionRef,
      quote: (await f.detail(id)).body,
    })),
  );
  const snippets = ["Delivery moved to May 22. Use large text.", "We agreed to deliver on May 22."];
  const native = {
    role: "user" as const,
    timestamp: 1001,
    content: snippets[0]!,
    __openclaw: { mirrorOrigin: "codex-app-server", upstreamUserText: snippets[0]! },
  };
  const imported = {
    role: "user" as const,
    timestamp: 1003,
    content: snippets[1]!,
    __openclaw: { mirrorOrigin: "sample-catalog-import", catalogSource: true as const },
  };
  const messages: unknown[] = [native, imported];
  expect(captureUserMessageExcerptResolver([imported])(snippets[1]!)).toBeUndefined();
  const source = { key: "agent:main:readable", updatedAt: 1046 };
  const gateway = vi
    .spyOn(inProcessGateway, "callAgentToolGatewayRequest")
    .mockImplementation(async ({ method, params }) => {
      const {
        offset = 0,
        limit = 2,
        maxChars,
      } = (params ?? {}) as { offset?: number; limit?: number; maxChars?: number };
      const start = Math.max(0, messages.length - offset - limit);
      return method === "sessions.list"
        ? {
            sessions: [{ key: source.key, sessionId: "src-1", updatedAt: source.updatedAt }],
            hasMore: false,
          }
        : method === "sessions.resolve"
          ? { key: source.key, agentId: "main" }
          : {
              messages: sanitizeChatHistoryMessages(
                messages.slice(start, messages.length - offset),
                maxChars,
              ),
              offset,
              nextOffset: messages.length - start,
              hasMore: start > 0,
              totalMessages: messages.length,
            };
    });
  onTestFinished(() => gateway.mockRestore());
  const surface = knowledgeHarness(f);
  const hits = async (query: string) =>
    (await f.tool("knowledge_grep", { query, kind: "claim", mode: "all" })).hits;
  return {
    ...f,
    source,
    messages,
    snippets,
    copies,
    hits,
    lesson: (index = 0) => ({
      kind: "decision",
      text: "Delivery on May 22.",
      excerpt: snippets[index]!,
      replaces,
    }),
    unchanged: async () => {
      for (const copy of copies) {
        expect((await f.detail(copy.id)).lifecycle).toBe("active");
      }
      expect(await hits("May 22")).toHaveLength(0);
    },
    open: async (
      name: string,
      tools: NonNullable<OpenClawConfig["tools"]> = {},
      extra: Record<string, unknown> = {},
    ) => {
      const admitted = await surface(name, tools, { knowledge_scribe: "conversations", ...extra });
      const call = (tool: string, args: Record<string, unknown>) =>
        admitted
          .find((entry) => entry.name === tool)!
          .execute(tool, args)
          .then((result) => result.details);
      await call("sessions_list", {});
      return {
        plan: () =>
          call("knowledge_plan_conversations", {
            sources: [{ sessionKey: source.key, updatedAt: source.updatedAt }],
          }),
        history: (args: Record<string, unknown> = {}) =>
          call("sessions_history", {
            sessionKey: source.key,
            conversationOnly: true,
            offset: 0,
            limit: messages.length,
            ...args,
          }),
        finish: (lessons: unknown[], through = 1003) =>
          call("knowledge_finish_conversation", { sessionKey: source.key, through, lessons }),
      };
    },
  };
}

it("propagates a lost caller grant before examining correction evidence", async () => {
  const interrupted = new Error("The admitted caller is unavailable.");
  await expect(
    withGatewayToolCallerIdentity(
      {
        agentId: "main",
        sessionKey: "agent:main:scribe",
        assertToolAllowed: () => {
          throw interrupted;
        },
      },
      () =>
        createConversationScribeToolBindings(() => undefined).knowledge_finish_conversation(
          "agent:main:source",
          1003,
          ["Delivery moved to May 22."],
        ),
    ),
  ).rejects.toBe(interrupted);
});

it("honors conversation and Gateway policy before publishing retirement", async () => {
  const s = await conversationHarness();
  for (const [name, tools, error] of [
    [
      "conversation",
      { deny: ["knowledge_correct", "knowledge_supersede"] },
      /knowledge_supersede is not allowed.*Nothing was published.*without replaces/,
    ],
    [
      "gateway",
      {
        gatewayPolicy: {
          allow: [
            "sessions_list",
            "sessions_history",
            "knowledge_plan_conversations",
            "knowledge_finish_conversation",
          ],
        },
      },
      /Gateway.*knowledge_supersede/,
    ],
  ] satisfies [string, NonNullable<OpenClawConfig["tools"]>, RegExp][]) {
    s.source.key = "agent:main:" + name;
    const run = await s.open(name, tools);
    await run.plan();
    await run.history();
    await expect(run.finish([s.lesson()])).rejects.toThrow(error);
    await s.unchanged();
    expect(
      await run.finish([
        { kind: "preference", text: "Use large text.", excerpt: "Use large text." },
      ]),
    ).toMatchObject({ state: "published" });
  }
});

it("keeps assistant and synthetic messages out of retirement evidence", async () => {
  const s = await conversationHarness();
  for (const origin of [
    "assistant",
    "widget",
    "catalog-widget",
    "unattributed-mirror",
    "internal",
  ]) {
    s.source.key = "agent:main:" + origin;
    s.messages.splice(0, s.messages.length, {
      role: origin === "assistant" ? "assistant" : "user",
      timestamp: 1003,
      content: s.snippets[0],
      __openclaw:
        origin === "assistant"
          ? undefined
          : {
              widgetPrompt: origin.includes("widget") || undefined,
              catalogSource: origin === "catalog-widget" || undefined,
              mirrorOrigin: origin === "internal" ? "codex-app-server" : "sample-catalog-import",
              upstreamUserText: origin === "unattributed-mirror" ? undefined : s.snippets[0],
            },
      provenance: origin === "internal" ? { kind: "internal_system" } : undefined,
    });
    const run = await s.open(origin);
    await run.plan();
    await run.history();
    await expect(run.finish([s.lesson()])).rejects.toThrow(
      /new user-written message.*without replaces/,
    );
    await s.unchanged();
    expect(
      await run.finish([
        { kind: "fact", text: origin + " discussed large text.", excerpt: "Use large text." },
      ]),
    ).toMatchObject({ state: "published" });
    expect(await run.plan()).toMatchObject({ pending: [] });
  }
});

it("rejects incorrect correction evidence before any partial save", async () => {
  const s = await conversationHarness();
  s.messages.push({ role: "assistant", timestamp: 1003, content: "Use the later delivery date." });
  const run = await s.open("quotes");
  await run.plan();
  await run.history();
  const invalid = [
    { ...s.lesson(), excerpt: "Use the later delivery date." },
    { ...s.lesson(), text: "Delivery on May 2.", excerpt: "We agreed to deliver on May 2" },
  ];
  await expect(run.finish([invalid[1]])).rejects.toThrow(/exact quote/);
  await s.unchanged();
  for (const lessons of [invalid, invalid.toReversed()]) {
    await expect(
      run.finish([
        ...lessons,
        { kind: "preference", text: "Use large text.", excerpt: "Use large text." },
      ]),
    ).rejects.toThrow("A correction needs an exact quote from the new messages.");
    expect(await s.hits("large")).toHaveLength(0);
    await s.unchanged();
    expect(await run.plan()).toMatchObject({ pending: [s.source.key], covered: [] });
  }
});

it.each([0, 1])(
  "persists observed listing activity through the plugin-harness tool surface (%s)",
  async (origin) => {
    const s = await conversationHarness();
    const run = await s.open("readable");
    expect(await run.plan()).toEqual({ pending: [s.source.key], covered: [] });
    for (const args of [
      { offset: 1, limit: 1 },
      { offset: 0, limit: 1, maxChars: 5 },
      { offset: 0, limit: 1 },
    ]) {
      await run.history(args);
      await expect(run.finish([])).rejects.toThrow("No complete read");
    }
    await run.history({ offset: 1, limit: 1 });
    const lesson = s.lesson(origin);
    const pub = (await run.finish([lesson])) as {
      requestId: string;
      items: { key: string; id: string }[];
    };
    expect(pub).toMatchObject({ state: "published", through: 1003 });
    const current = pub.items.find((item) => item.key === "lesson0")!;
    expect((await s.detail(current.id)).metadata.subject_hint).toBe("Delivery schedule");
    for (const copy of s.copies) {
      expect(await s.detail(copy.id)).toMatchObject({
        lifecycle: "superseded",
        metadata: { superseded_by: current.id },
      });
    }
    expect((await s.hits("May 22")).map((hit: { id: string }) => hit.id)).toEqual([current.id]);
    const checkpoint = pub.items.find((item) => item.key === "checkpoint")!;
    expect((await s.detail(checkpoint.id)).body).toContain(
      "\t" + s.source.updatedAt + "\t" + pub.requestId,
    );
    const replay = await s.open("replay", { deny: ["knowledge_correct", "knowledge_supersede"] });
    expect(await replay.plan()).toEqual({
      pending: [],
      covered: [
        {
          sessionKey: s.source.key,
          updatedAt: s.source.updatedAt,
          through: 1003,
          requestId: pub.requestId,
        },
      ],
    });
    expect(await replay.finish([lesson])).toMatchObject({
      requestId: pub.requestId,
      items: pub.items,
      alreadyPublished: true,
    });
    s.source.updatedAt += 1;
    const refreshed = await s.open("refresh", {}, { knowledge_finish_conversation: () => 999_999 });
    expect(await refreshed.plan()).toEqual({
      pending: [s.source.key],
      covered: [],
      previousCursors: [{ sessionKey: s.source.key, through: 1003, recoverBoundary: true }],
    });
    await expect(refreshed.finish([])).rejects.toThrow("No complete read");
  },
);

it.each(["crossed confirmation", "standalone correction"])(
  "keeps correction citations within the selected exchange: %s",
  async (scenario) => {
    const s = await conversationHarness();
    const proposal = "Shall we move delivery to May 22?";
    const crossed = scenario === "crossed confirmation";
    s.messages.splice(
      0,
      s.messages.length,
      ...(crossed
        ? [
            { role: "assistant", timestamp: 1000, content: proposal },
            { role: "user", timestamp: 1001, content: "No. Keep May 15." },
            { role: "assistant", timestamp: 1002, content: "Shall we use a blue box?" },
            { role: "user", timestamp: 1003, content: "yes" },
          ]
        : [
            { role: "user", timestamp: 1000, content: "Use green labels." },
            { role: "assistant", timestamp: 1001, content: "Green labels noted." },
            { role: "user", timestamp: 1003, content: s.snippets[0] },
          ]),
    );
    const run = await s.open("citation-boundary");
    await run.plan();
    await run.history();
    const excerpt = crossed ? proposal + "\n\nyes" : s.snippets[0]!;
    const publication = run.finish([{ ...s.lesson(), excerpt }]);
    if (crossed) {
      await expect(publication).rejects.toThrow(/exact quote/);
      await s.unchanged();
    } else {
      const saved = (await publication) as { items: { key: string; id: string }[] };
      const id = saved.items.find((item) => item.key === "lesson0")!.id;
      s.messages.splice(0);
      const result = await s.tool("knowledge_record", { id, includeEvidence: true });
      expect(result.evidence[0].excerpt).toBe(excerpt);
    }
  },
);

it("retains a checkpointed proposal when the user confirms in a later window", async () => {
  const s = await conversationHarness();
  const proposal = "Shall we move delivery from May 15 to May 22?";
  const earlier = "Keep delivery on May 15.";
  s.messages.splice(
    0,
    s.messages.length,
    { role: "user", timestamp: 999, content: earlier },
    { role: "assistant", timestamp: 1001, content: proposal },
  );
  const pending = await s.open("pending-proposal");
  await pending.plan();
  await pending.history();
  expect(await pending.finish([], 1001)).toMatchObject({ state: "published" });
  s.messages.push({
    role: "user",
    timestamp: 1003,
    content: "yes",
    provenance: { kind: "external_user" },
  });
  s.source.updatedAt += 1;
  const run = await s.open("short-confirmation");
  await run.plan();
  await run.history({ offset: 0, limit: 1 });
  await run.history({ offset: 1, limit: 2 });
  await expect(run.finish([{ ...s.lesson(), excerpt: earlier }])).rejects.toThrow();
  await s.unchanged();
  const receipt = (await run.finish([{ ...s.lesson(), excerpt: proposal + "\n\nyes" }])) as {
    items: { key: string; id: string }[];
  };
  const successor = receipt.items.find((item) => item.key === "lesson0")!;
  for (const copy of s.copies) {
    expect(await s.detail(copy.id)).toMatchObject({
      lifecycle: "superseded",
      metadata: { superseded_by: successor.id },
    });
  }
  s.messages.splice(0);
  const saved = await s.tool("knowledge_record", { id: successor.id, includeEvidence: true });
  expect(saved.record.text).toBe("Delivery on May 22.");
  expect(saved.evidence[0].excerpt).toContain(proposal);
  expect(saved.evidence[0].excerpt).toContain("yes");

  const reference = (await s.hits("May 22"))[0]!;
  const replaces = [{ correctionRef: reference.correctionRef, quote: "Delivery on May 22." }];
  const next = "Shall we move delivery to June 3?";
  s.source.key = "agent:main:assistant-confirmation";
  s.messages.push(
    { role: "assistant", timestamp: 1001, content: next },
    { role: "assistant", timestamp: 1003, content: "yes" },
  );
  const unconfirmed = await s.open("assistant-confirmation");
  await unconfirmed.plan();
  await unconfirmed.history();
  await expect(
    unconfirmed.finish([
      { kind: "decision", text: "Delivery on June 3.", excerpt: next + "\n\nyes", replaces },
    ]),
  ).rejects.toThrow(/new user-written message/);
  expect((await s.detail(successor.id)).lifecycle).toBe("active");

  s.source.key = "agent:main:ambiguous-confirmation";
  s.messages.splice(
    0,
    s.messages.length,
    { role: "assistant", timestamp: 1000, content: "Shall we use June 1 instead?" },
    { role: "user", timestamp: 1001, content: "yes" },
    { role: "assistant", timestamp: 1002, content: next },
    { role: "user", timestamp: 1003, content: "yes" },
  );
  const selected = await s.open("ambiguous-confirmation");
  await selected.plan();
  await selected.history();
  const correction = { kind: "decision", text: "Delivery on June 3.", excerpt: "yes", replaces };
  await expect(selected.finish([correction])).rejects.toThrow(/more than one reply/);
  expect((await s.detail(successor.id)).lifecycle).toBe("active");
  const completed = (await selected.finish([{ ...correction, excerpt: next + "\n\nyes" }])) as {
    items: { key: string; id: string }[];
  };
  s.messages.splice(0);
  const final = await s.tool("knowledge_record", {
    id: completed.items.find((item) => item.key === "lesson0")!.id,
    includeEvidence: true,
  });
  expect(final.record.text).toBe("Delivery on June 3.");
  expect(final.evidence[0].excerpt).toBe(next + "\n\nyes");

  const current = (await s.hits("June 3"))[0]!;
  const question = "Shall we move delivery to July 8?";
  s.source.key = "agent:main:long-confirmation";
  s.messages.push(
    { role: "assistant", timestamp: 1001, content: question + "\n" + "Details ".repeat(7000) },
    { role: "user", timestamp: 1003, content: "yes" },
  );
  const long = await s.open("long-confirmation");
  await long.plan();
  await long.history({ offset: 0, limit: 1, maxChars: 64000 });
  await long.history({ offset: 1, limit: 1, maxChars: 64000 });
  const written = (await long.finish([
    {
      kind: "decision",
      text: "Delivery on July 8.",
      excerpt: question + "\n\nyes",
      replaces: [{ correctionRef: current.correctionRef, quote: "Delivery on June 3." }],
    },
  ])) as { items: { key: string; id: string }[] };
  const id = written.items.find((item) => item.key === "lesson0")!.id;
  s.messages.splice(0);
  const retained = await s.tool("knowledge_record", { id, includeEvidence: true });
  expect(retained.evidence[0].excerpt).toBe(question + "\n\nyes");
  const citation = (await s.detail(id)).metadata.evidence[0];
  const source = { id, path: citation.path, sha256: citation.sha256 };
  expect(
    (await s.tool("knowledge_evidence_read", { ...source, startLine: 1, endLine: 1 })).text,
  ).toContain(question);
  expect(
    (
      await s.tool("knowledge_evidence_read", {
        ...source,
        startLine: citation.end_line,
        endLine: citation.end_line,
      })
    ).text,
  ).toBe("yes");
});
