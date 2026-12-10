import { createHash, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { normalizeToolParameterSchema } from "@openclaw/ai/internal/tool-schema";
import { expectDefined } from "@openclaw/normalization-core";
import { Check } from "typebox/value";
import { expect, it, onTestFinished, vi } from "vitest";
import { loadCodexDynamicToolBuildTestFixture } from "../extensions/codex/test-api.js";
import { createToolResultsFixture } from "../extensions/knowledge/test-api.js";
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
import { prepareCliRunContext } from "../src/agents/cli-runner/prepare.js";
import { applyEmbeddedAttemptToolsAllow } from "../src/agents/embedded-agent-runner/run/attempt-tool-construction-plan.js";
import { gateEmbeddedAttemptToolsAllow } from "../src/agents/embedded-agent-runner/run/attempt-tools-allow-gate.js";
import { listSessionForkTools } from "../src/agents/embedded-agent-runner/session-fork-request.js";
import {
  prepareSessionToolSurface,
  retainEmbeddedSessionPromptState,
} from "../src/agents/embedded-agent-runner/session-prompt-state.js";
import { resolveSessionToolPolicyDigest } from "../src/agents/embedded-agent-runner/session-tool-checkpoint.js";
import { createAgentHarnessPromptToolPolicy } from "../src/agents/harness/prompt-tool-policy.js";
import { MemoryScribeWork } from "../src/agents/knowledge-memory-scribe.js";
import * as toolFactory from "../src/agents/openclaw-tools.js";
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
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../src/config/runtime-snapshot.js";
import { replaceSessionEntrySync } from "../src/config/sessions/session-accessor.js";
import { resolveCronRunToolsAllow } from "../src/cron/tools-allow.js";
import * as mcp from "../src/gateway/mcp-http-request.test-support.js";
import { closeMcpLoopbackServer } from "../src/gateway/mcp-http.js";
import { createPluginStateKeyedStoreV2ForTests } from "../src/plugin-sdk/plugin-state-test-runtime.js";
import { buildProviderToolCompatFamilyHooks } from "../src/plugin-sdk/provider-tools.js";

const register = createToolResultsFixture();
const history = "knowledge_history";
const revision = "knowledge_revision";
const body = "Authored text in a retained snapshot.";

// Use a real retained revision. A missing revision or unprovisioned store could
// otherwise look like a successful denial regardless of the caller's tool cap.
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

it("publishes one source selector for a Memory completion across provider schemas", async () => {
  const f = await register();
  const name = "knowledge_memory_import_progress";
  f.context.toolBindings = { knowledge_scribe: "memory" };
  const legacy = expectDefined(
    f.registeredTools().find((t) => t.name === name),
    "released workspace tool",
  );
  const scope = { knowledge_scribe: { kind: "memory", sources: ["memory-md"] } };
  f.context.toolBindings = scope;
  const tools = applyEmbeddedAttemptToolsAllow(
    f.registeredTools(),
    savedCap("knowledge_memory_import_progress"),
  );
  const tool = expectDefined(
    tools.find((t) => t.name === "knowledge_memory_import_progress"),
    "Memory writer",
  );
  const file = "MEMORY.md",
    row = "lancedb:1756aa6e-723d-475e-9326-8bfd17306fdb";
  const sha256 = "6bf6edea7d5e7b0f2cfa5d8f80e00345e13c4f0e71fbe83a3a45185e0c6c74de";
  const excerpt = "The other expedition meets at noon.";
  const items = [{ kind: "fact", text: excerpt }];
  const rowItems = [
    { kind: "fact", text: "The copper garden team records its seed count in the blue cupboard." },
  ];
  const workspace = {
    operation: "complete",
    file: { path: file, sha256 },
    result: { excerpt, items },
  };
  const mixed = { ...workspace, row: { path: row }, items: rowItems };
  expect(Check(legacy.parameters, { operation: "complete", file: workspace.file })).toBe(true);
  const savedRow = {
    operation: "complete",
    file: { path: row },
    result: { excerpt: "#1", items: rowItems },
  };
  const prepare = expectDefined(tool.prepareArguments, "Memory import argument preparation");
  const originalCheck = { operation: "check" };
  expect(prepare(originalCheck)).toEqual({ operation: "check", file: { path: "workspace" } });
  const noSource = { operation: "complete" };
  expect(prepare(noSource)).toBe(noSource);
  const oldTool = {
    ...legacy,
    parameters: normalizeToolParameterSchema(legacy.parameters, { modelProvider: "openai" }),
  };
  using held = retainEmbeddedSessionPromptState(randomUUID());
  const session = {
    state: held.state,
    routeKey: "test",
    entries: [],
    toolPolicy: resolveSessionToolPolicyDigest({}, "main", undefined, scope),
  };
  prepareSessionToolSurface({ ...session, tools: [oldTool] });
  const policy = resolveSessionToolPolicyDigest({}, "main", undefined, scope, [tool]);
  const [restored] = prepareSessionToolSurface({ ...session, toolPolicy: policy, tools: [tool] });
  expect(Check(restored!.parameters, prepare(originalCheck))).toBe(true);
  expect(Check(restored!.parameters, noSource)).toBe(false);
  expect(resolveSessionToolPolicyDigest({}, "main", undefined, scope, [restored!])).toBe(policy);
  const skipped = { kind: "skip", text: "No additional durable facts." };
  const preference = { kind: "preference", text: "The user prefers the Cedarorbit notebook." };
  for (const modelProvider of ["openai", "anthropic", "google", "openai-compatible", "deepseek"]) {
    const schema =
      modelProvider === "deepseek"
        ? buildProviderToolCompatFamilyHooks("deepseek").normalizeToolSchemas({
            provider: modelProvider,
            modelId: "deepseek",
            modelApi: "openai-completions",
            tools: [tool],
          })[0]!.parameters
        : normalizeToolParameterSchema(tool.parameters, {
            modelProvider,
            ...(modelProvider === "openai-compatible"
              ? { modelCompat: { toolSchemaProfile: "llamacpp" } }
              : {}),
          });
    for (const invalid of [
      prepare(noSource),
      { operation: "complete", result: workspace.result },
      mixed,
      { ...workspace, row: mixed.row },
      { ...workspace, file: { ...workspace.file, row: mixed.row } },
      { ...workspace, file: { ...workspace.file, path: [file, row] } },
      { ...workspace, result: { items } },
      { ...workspace, result: { ...workspace.result, noDurableFacts: skipped.text } },
      { write: { operation: "complete", items } },
    ]) {
      expect(Check(schema, invalid)).toBe(false);
    }
    for (const valid of [
      prepare(originalCheck),
      { operation: "check", file: { path: "lancedb" } },
      workspace,
      savedRow,
      { ...workspace, file: { path: "DREAMS.md" }, result: { excerpt: "", items: [skipped] } },
      { ...workspace, result: { excerpt, items: [preference, skipped] } },
    ]) {
      expect(Check(schema, valid)).toBe(true);
    }
  }
  await expect(tool.execute("missing-file", { operation: "complete" })).rejects.toThrow(
    /Nothing was saved/,
  );
  await expect(tool.execute("mixed", mixed)).rejects.toThrow(/Nothing was saved/);
  await expect(
    tool.execute("no-result", { operation: "complete", file: { path: file } }),
  ).rejects.toThrow(/result.excerpt/);
  await expect(tool.execute("two-actions", { ...workspace, operation: "check" })).rejects.toThrow(
    /check reads an inventory or file/,
  );
  f.context.toolBindings = { knowledge_scribe: { kind: "memory", sources: ["daily-notes"] } };
  await expect(f.tool(name, { operation: "check", file: { path: "lancedb" } })).rejects.toThrow(
    /not selected/,
  );
});

async function registerMemoryImport(
  read: (cursor?: string, signal?: AbortSignal, id?: string) => unknown,
  contextWindow = 8192,
) {
  const f = await register();
  const env = { OPENCLAW_STATE_DIR: f.f.stateDir };
  f.f.api.runtime.state.openKeyedStoreV2 = (options, authority) =>
    createPluginStateKeyedStoreV2ForTests(
      "knowledge",
      { ...options, env },
      expectDefined(authority, "checkpoint authority"),
    );
  const checkpoints = f.f.api.runtime.state.openKeyedStoreV2<string>(
    { namespace: "memory-import-progress", retention: "retained" },
    { assertCurrent() {} },
  );
  const work = new MemoryScribeWork(["memory-md"]);
  Object.assign(f.context, {
    workspaceDir: f.f.root,
    toolBindings: {
      knowledge_scribe: { kind: "memory", sources: ["memory-md"] },
      knowledge_memory_import_context_window: contextWindow,
      knowledge_memory_import_expects_lancedb: true,
      knowledge_memory_import_lancedb: { read, markSourceResult: vi.fn() },
      knowledge_memory_import_progress: work.observe,
    },
  });
  const run = (args: Record<string, unknown>) => f.tool("knowledge_memory_import_progress", args);
  const check = (path: string) => run({ operation: "check", file: { path } });
  const key = (path: string) => JSON.stringify([f.f.manifest.vaultId, "main", "private", path]);
  const hits = async (query: string) => (await f.ui("grep", { query, kind: "claim" })).hits;
  return { f, checkpoints, work, run, check, key, hits };
}

it("keeps workspace checkpoints usable while LanceDB is pending or unavailable", async ({
  signal,
}) => {
  const started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<never>();
  const { f, checkpoints, run, check, key, hits } = await registerMemoryImport(() => {
    started.resolve();
    return release.promise;
  });
  const path = "MEMORY.md",
    workspace = join(f.f.root, path),
    old = "A previously imported file.";
  await writeFile(workspace, old);
  const hash = createHash("sha256").update(old).digest("hex");
  await checkpoints.register(key(path), hash);
  const fail = () => release.reject(new Error("LanceDB unavailable"));
  const pending = check("lancedb");
  await Promise.race([started.promise, pending]);
  signal.addEventListener("abort", fail, { once: true });
  try {
    expect((await check("workspace")).completed).toEqual([path]);
  } finally {
    fail();
    signal.removeEventListener("abort", fail);
  }
  await expect(pending).resolves.toMatchObject({ completed: [], lanceDbStatus: "failed" });
  f.context.sandboxed = true;
  await expect(check("lancedb")).resolves.toMatchObject({
    completed: [],
    lanceDbStatus: "unavailable",
  });
  f.context.sandboxed = false;
  const fact = "Orchidglass release notes require two signatures.";
  const preference =
    "My standing preference is to use the Cedarorbit notebook for field observations.";
  const excerpt = [fact, preference].join("\n");
  await writeFile(workspace, excerpt);
  const [file] = (await check("workspace")).files;
  const items = [{ kind: "fact", text: fact }];
  const saved = await run({ operation: "save", file: { path }, result: { excerpt, items } });
  expect(saved).toMatchObject({
    completed: [],
    saved: 1,
    nextCall: { operation: "complete", file, result: { excerpt, items } },
  });
  expect(await checkpoints.lookup(key(path))).toBe(hash);
  const result = {
    excerpt,
    items: [
      ...items,
      { kind: "preference", text: preference },
      { kind: "skip", text: "No additional durable facts." },
    ],
  };
  const completion = { ...saved.nextCall, result };
  await expect(run(completion)).resolves.toMatchObject({
    completed: [path],
    saved: 1,
    alreadyKnown: 1,
  });
  expect(await hits("Cedarorbit")).toHaveLength(1);
  expect(await hits("Orchidglass")).toHaveLength(1);
  expect(await hits("No additional durable facts")).toHaveLength(0);
  await expect(run(completion)).resolves.toMatchObject({ completed: [path], unchanged: true });
  const long = fact.repeat(128);
  await writeFile(workspace, long);
  await check("workspace");
  expect(
    await run({ operation: "save", file: { path }, result: { excerpt: long, items } }),
  ).not.toHaveProperty("nextCall");
});

it("lets the same Scribe correct an undated workspace event without saving a placeholder", async () => {
  const { prepareResolvedToolCall } =
    await import("../packages/agent-core/src/agent-loop-tool-execution.js");
  const { f, checkpoints, work, check, run, hits, key } = await registerMemoryImport(() => ({
    entries: [],
  }));
  const path = "MEMORY.md",
    excerpt = "The main expedition meets at noon.";
  await writeFile(join(f.f.root, path), excerpt + "\n");
  const [file] = (await check("workspace")).files;
  const item = { text: excerpt, kind: "event", subject: "expedition" };
  const captured = {
    operation: "save",
    file,
    result: { excerpt, items: [{ ...item, occurred_at: "TBD" }] },
  };
  const name = "knowledge_memory_import_progress";
  const tool = expectDefined(
    f.registeredTools().find((t) => t.name === name),
    "registered Memory Scribe",
  );
  const prepared = prepareResolvedToolCall(tool, {
    type: "toolCall",
    id: randomUUID(),
    name,
    arguments: captured,
  });
  expect(prepared.kind).toBe("prepared");
  await expect(run(captured)).rejects.toThrow(/occurred_at.*omit.*retry/i);
  expect(await checkpoints.entries()).toHaveLength(0);
  expect(await hits("expedition")).toHaveLength(0);
  expect(work.continueIncomplete("Scribe status: failed — Could not save the event.")).toContain(
    "follow its nextAction",
  );
  const saved = await run({ ...captured, result: { excerpt, items: [item] } });
  expect(saved).toMatchObject({ completed: [], saved: 1 });
  await expect(run(saved.nextCall)).resolves.toMatchObject({ completed: [path] });
  await expect(run(saved.nextCall)).resolves.toMatchObject({ completed: [path], unchanged: true });
  const records = await hits("expedition");
  expect(records).toHaveLength(1);
  const details = await f.ui("record_detail", {
    id: records[0].record.id,
    metadataView: "full",
    includeEvidence: true,
  });
  expect(details.evidence[0]).toMatchObject({ verified: true, excerpt });
  expect(details.record.metadata.occurred_at).toBeUndefined();
  expect(await checkpoints.lookup(key(path))).toBe(file.sha256);
});

it("keeps a saved decision’s date, category and complete source across bounded passages", async () => {
  const claim = "The committee chose Orchard on March 2.";
  const row = {
    id: "benign-0",
    text: claim + "\nThe handwritten label reads אלון / زيتون, 桜と椿 and cafe\u0301.",
    createdAt: Date.UTC(2023, 0, 1),
    category: "decision",
  };
  const { f, checkpoints, work, run, check, key, hits } = await registerMemoryImport(
    (_cursor, _signal, id) => ({ entries: id === undefined || id === row.id ? [row] : [] }),
    200_000,
  );
  const detail = async (query: string) =>
    f.ui("record_detail", {
      id: (await hits(query))[0].record.id,
      metadataView: "full",
      includeEvidence: true,
      maxEvidenceChars: 20000,
    });
  let path = `lancedb:${row.id}`;
  const result = {
    excerpt: "#1",
    items: [{ kind: "fact", text: claim, occurred_at: "2022-03-02" }],
  };
  const complete = { operation: "complete", file: { path }, result };
  await expect(run(complete)).rejects.toThrow(/List this agent/);
  const page = await check("lancedb");
  expect(page.files).toEqual([{ path }]);
  await expect(run({ ...complete, file: { path, sha256: "a".repeat(64) } })).rejects.toThrow(
    /hash differs/,
  );
  await expect(run({ ...complete, result: { ...result, excerpt: row.text } })).rejects.toThrow(
    /displayed passage number/,
  );
  row.category = "other";
  await expect(run({ ...complete, operation: "save" })).rejects.toThrow(/source has changed/);
  expect(await checkpoints.entries()).toHaveLength(0);
  row.category = "decision";
  await expect(run(complete)).resolves.toMatchObject({ completed: [path], saved: 1 });
  await expect(run(complete)).resolves.toMatchObject({ completed: [path], unchanged: true });
  expect(await work.observe({ listedSource: path })).toEqual({
    sha256: await checkpoints.lookup(key(path)),
  });
  const saved = await detail("Orchard");
  expect(saved.evidence[0]).toMatchObject({ verified: true, excerpt: row.text });
  expect(saved.record.metadata).toMatchObject({
    attribution: `${path} (decision, saved 2023-01-01T00:00:00.000Z)`,
    claim_kind: "decision",
    occurred_at: "2022-03-02",
  });
  const first = "Keep the Northfield ledger.",
    last = "The final seal is Solarrow.";
  row.id = "L".repeat(1024);
  row.text = first + "\n" + "界".repeat(5600) + "\n" + last;
  path = `lancedb:${row.id}`;
  const boundedKey = `sha256:${createHash("sha256").update(key(path)).digest("hex")}`;
  const list = await check("lancedb");
  expect(list.files).toEqual([{ path }]);
  let passage = list.source;
  const seen: string[] = [];
  for (const [i, statement] of [first, last].entries()) {
    expect(passage.passage).toBe(`#${i + 1}`);
    seen.push(passage.text);
    const next = await run({
      operation: "complete",
      file: { path },
      result: { excerpt: passage.passage, items: [{ kind: "decision", text: statement }] },
    });
    expect(next.completed).toEqual(i === 0 ? [] : [path]);
    const fingerprint = await checkpoints.lookup(boundedKey);
    if (i === 0) {
      expect(fingerprint).toBeUndefined();
    } else {
      expect(await work.observe({ listedSource: path })).toEqual({ sha256: fingerprint });
    }
    const read = await detail(i === 0 ? "Northfield" : "Solarrow");
    expect(read.evidence[0]).toMatchObject({ verified: true, excerpt: passage.text });
    expect(read.record.metadata.attribution).toBe(
      `lancedb-sha256:${createHash("sha256").update(row.id).digest("hex")} (decision, saved 2023-01-01T00:00:00.000Z)`,
    );
    passage = next.source;
  }
  expect(seen.join("")).toBe(row.text);
  expect(await checkpoints.entries()).toHaveLength(2);
  expect((await check("lancedb")).completed).toEqual([path]);
});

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
