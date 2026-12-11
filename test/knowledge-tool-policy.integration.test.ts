import { createHash, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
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
import { createAgentHarnessPromptToolPolicy } from "../src/agents/harness/prompt-tool-policy.js";
import { createPreparedAgentHarnessToolSurfaceRuntime } from "../src/agents/harness/tool-surface-runtime.js";
import { MemoryScribeWork, wrapReadSourceCapture } from "../src/agents/knowledge-memory-scribe.js";
import * as toolFactory from "../src/agents/openclaw-tools.js";
import { createSandboxTestContext } from "../src/agents/sandbox/test-fixtures.js";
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
import type { OpenClawConfig } from "../src/config/config.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../src/config/runtime-snapshot.js";
import { replaceSessionEntrySync } from "../src/config/sessions/session-accessor.js";
import { resolveCronRunToolsAllow } from "../src/cron/tools-allow.js";
import { activateMcpLoopbackClientGrantCapture } from "../src/gateway/mcp-grant-store.js";
import * as mcp from "../src/gateway/mcp-http-request.test-support.js";
import { closeMcpLoopbackServer, ensureMcpLoopbackServer } from "../src/gateway/mcp-http.js";
import { createPluginStateRuntimeStores } from "../src/plugin-state/plugin-state-store.js";

const register = createToolResultsFixture();
const progress = "knowledge_memory_import_progress";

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
  return { f, workspace, work, file, stores };
}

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
  const { f, file, stores } = await openImport(source);
  const save = (excerpt: string) =>
    f.tool(progress, {
      operation: "save",
      file,
      result: { excerpt, items: [{ kind: "fact", text: fact }] },
    });
  const claims = async () => (await f.tool("knowledge_records", { kind: "claim" })).records;
  await save(source);
  const [original] = await claims();
  const key = JSON.stringify([f.f.manifest.vaultId, "main", "private", file.path]);
  await stores
    .openKeyedStoreV2<string>(
      { namespace: "memory-import-progress", retention: "retained" },
      { assertCurrent() {} },
    )
    .register(key, file.sha256);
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
  "uses only the sandbox bound to a native Memory read grant (bound=%s)",
  async (bound) => {
    const cli = createCliRunnerPrepareFixture(prepareCliRunContext);
    onTestFinished(() => cli.cleanup());
    const workspace = cli.session.dir;
    const file = "MEMORY.md";
    await writeFile(path.join(workspace, file), "The last line of the Memory note.");
    const cfg: OpenClawConfig = {
      agents: { defaults: { workspace, sandbox: { mode: "all" } } },
      plugins: { enabled: false },
      tools: { allow: ["read"] },
    };
    setRuntimeConfigSnapshot(cfg);
    onTestFinished(clearRuntimeConfigSnapshot);
    onTestFinished(closeMcpLoopbackServer);
    await ensureMcpLoopbackServer();
    const runtime = mcp.runtime();
    const runId = "memory-import";
    const admission = mcp.prepareAdmission(runId, runId, { cfg });
    onTestFinished(() => admission.close());
    const turn = await mintCliMcpClientGrant({ sessionId: runId }, "main", {
      runtimeOwnerToken: runtime.ownerToken,
      admittedRunContext: await admission.admit("gateway", runId),
      context: {
        sessionKey: "agent:main:memory-import",
        runId,
        senderIsOwner: true,
        workspaceDir: workspace,
        toolBindings: { knowledge_scribe: { kind: "memory", sources: ["memory-md"] } },
      },
      observeMemoryImport: new MemoryScribeWork().observe,
      mediatedSandbox: bound
        ? createSandboxTestContext({
            overrides: {
              workspaceDir: workspace,
              agentWorkspaceDir: workspace,
              fsBridge: createHostSandboxFsBridge(workspace),
            },
          })
        : undefined,
      bundledTools: [createReadTool(workspace)],
      turnAudience: {},
    });
    onTestFinished(turn.cleanup);
    const grant = { token: turn.grant.token, captureKey: runId };
    activateMcpLoopbackClientGrantCapture({ ...grant, runtimeOwnerToken: runtime.ownerToken });
    const reply = await mcp.json(
      await mcp.request(runtime, mcp.toolCall("read", { path: file }), grant),
    );
    const text = bound
      ? expect.stringMatching(/The last line of the Memory note\.[\s\S]*"readReceipt":"[^"]+"/)
      : "Tool not available: read";
    expect(reply).toMatchObject({ result: { isError: !bound, content: [{ text }] } });
  },
);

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
