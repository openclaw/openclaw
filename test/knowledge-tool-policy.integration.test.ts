import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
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
import {
  prepareSessionToolSurface,
  retainEmbeddedSessionPromptState,
} from "../src/agents/embedded-agent-runner/session-prompt-state.js";
import { resolveSessionToolPolicyDigest } from "../src/agents/embedded-agent-runner/session-tool-checkpoint.js";
import { createAgentHarnessHostCapabilities } from "../src/agents/harness/host-capability.js";
import { admissionFixture } from "../src/agents/harness/host-capability.shard.test-support.js";
import { createAgentHarnessPromptToolPolicy } from "../src/agents/harness/prompt-tool-policy.js";
import { createPreparedAgentHarnessToolSurfaceRuntime } from "../src/agents/harness/tool-surface-runtime.js";
import { MemoryScribeWork, wrapReadSourceCapture } from "../src/agents/knowledge-memory-scribe.js";
import type { MemoryScribeSource } from "../src/agents/knowledge-scribe-scope.js";
import * as pluginTools from "../src/agents/openclaw-plugin-tools.js";
import * as toolFactory from "../src/agents/openclaw-tools.js";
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
import { createPluginStateKeyedStoreV2ForTests } from "../src/plugin-sdk/plugin-state-test-runtime.js";
import { buildProviderToolCompatFamilyHooks } from "../src/plugin-sdk/provider-tools.js";
import { createPluginStateRuntimeStores } from "../src/plugin-state/plugin-state-store.js";
import { loadOpenClawPlugins } from "../src/plugins/loader.js";
import { resolveMemoryAudienceFromEntry } from "../src/plugins/memory-audience.js";
import { resetPluginRuntimeStateForTest } from "../src/plugins/runtime.js";
import { shareVitestModuleGraphWithBundledPlugin } from "../src/plugins/test-helpers/vitest-plugin-host-graph.js";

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
  await writeFile(join(workspace, file.path), text);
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

it("refreshes the checked hash when DREAMS.md changes before the final page", async () => {
  const { f, workspace, work } = await openImport("Old diary entry.", "DREAMS.md");
  const read = wrapReadSourceCapture(createReadTool(workspace), workspace, (readPage) =>
    work.observe({ completed: [], readPage }),
  );
  await read.execute("original", { path: "DREAMS.md" });
  await writeFile(join(workspace, "DREAMS.md"), "New inventory entry.");
  const inventory = await f.tool(progress, { operation: "check" });
  expect(inventory.nextAction).toContain("Call OpenClaw’s read tool");
  const [file] = inventory.files;
  await writeFile(join(workspace, file.path), "Edited diary entry.");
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
  const diary = join(workspace, file.path);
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
    const workspace = join(f.f.stateDir, "workspace");
    const sessionId = randomUUID();
    const sessionKey = "agent:main:main";
    const guest = join(workspace, "admitted");
    const note = "memory/2026-12-11.md";
    const fact = "The reference kit is called Copper Wren.";
    const source = `Daily bench check.\n${fact}\n`;
    const file = { path: note, sha256: createHash("sha256").update(source).digest("hex") };
    await mkdir(join(guest, "memory"), { recursive: true });
    await writeFile(join(guest, note), source);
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
  const [geminiWorkspace] = buildProviderToolCompatFamilyHooks("gemini").normalizeToolSchemas({
    provider: "google",
    modelId: "gemini",
    modelApi: "google-generative-ai",
    tools: [legacy],
  });
  expect(
    geminiWorkspace?.description,
    "Workspace roles must remain visible outside a flattened schema",
  ).toMatch(/occurred_at.*due_at/s);
  const scope = {
    knowledge_scribe: { kind: "memory", sources: ["memory-md"] },
    knowledge_memory_import_expects_lancedb: true,
  };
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
    file: { path: file },
    result: { excerpt, items },
  };
  const releasedFile = { path: file, sha256 };
  const mixed = { ...workspace, file: releasedFile, row: { path: row }, items: rowItems };
  expect(Check(legacy.parameters, { operation: "complete", file: releasedFile })).toBe(true);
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
      { ...workspace, file: releasedFile },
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
      { ...workspace, readReceipt: "receipt" },
      { operation: "import", file: { path: "lancedb" } },
      { ...workspace, file: { path: "DREAMS.md" }, result: { excerpt: "", items: [skipped] } },
      { ...workspace, result: { excerpt, items: [preference, skipped] } },
    ]) {
      expect(Check(schema, valid)).toBe(true);
    }
  }
  await expect(tool.execute("model-authored-row", savedRow)).rejects.toThrow();
  await expect(
    tool.execute("supplied-hash", { ...workspace, file: releasedFile }),
  ).rejects.toThrow();
  await expect(
    tool.execute("forged-import", {
      operation: "import",
      file: { path: "lancedb" },
      result: workspace.result,
    }),
  ).rejects.toThrow();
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
  f.context.toolBindings = {
    knowledge_memory_import_expects_lancedb: true,
    knowledge_scribe: { kind: "memory", sources: ["daily-notes"] },
  };
  await expect(f.tool(name, { operation: "check", file: { path: "lancedb" } })).rejects.toThrow(
    /not selected/,
  );
});

async function registerMemoryImport(
  read: (cursor?: string, signal?: AbortSignal) => unknown,
  contextWindow = 8192,
  sources: MemoryScribeSource[] = ["memory-md"],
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
  const work = new MemoryScribeWork(sources);
  Object.assign(f.context, {
    workspaceDir: f.f.root,
    toolBindings: {
      knowledge_scribe: { kind: "memory", sources },
      knowledge_memory_import_context_window: contextWindow,
      knowledge_memory_import_expects_lancedb: sources.includes("memory-md"),
      knowledge_memory_import_lancedb: { read },
      knowledge_memory_import_progress: work.observe,
    },
  });
  const run = (args: Record<string, unknown>) => f.tool("knowledge_memory_import_progress", args);
  const check = (path: string) => run({ operation: "check", file: { path } });
  const key = (path: string) => JSON.stringify([f.f.manifest.vaultId, "main", "private", path]);
  const hits = async (query: string) => (await f.ui("grep", { query, kind: "claim" })).hits;
  const readSource = async (path: string) => {
    const reader = wrapReadSourceCapture(
      createReadTool(f.f.root),
      f.f.root,
      (readPage) => work.observe({ completed: [], readPage }),
      { sources },
    );
    const page = await reader.execute("read", { path });
    return expectDefined(
      page.content.find((c) => c.type === "text")?.text.match(/"readReceipt":"([^"]+)"/)?.[1],
      "final page receipt",
    );
  };
  return { f, checkpoints, work, run, check, key, hits, readSource };
}

it("keeps workspace checkpoints usable while LanceDB is pending or unavailable", async ({
  signal,
}) => {
  const started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<never>();
  const { f, checkpoints, run, check, key, hits, readSource } = await registerMemoryImport(() => {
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
    nextAction: expect.stringContaining(
      "Already imported: 1 file. LanceDB memories were skipped. Import them in the owner’s private chat outside the sandbox.",
    ),
  });
  f.context.sandboxed = false;
  await expect(
    run({ operation: "check", file: { path }, files: [{ path: "DREAMS.md" }] }),
  ).rejects.toThrow(/workspace inventory/i);
  await expect(run({ operation: "check", file: { path }, cursor: path })).rejects.toThrow(
    /workspace inventory/i,
  );
  const fact = "Orchidglass release notes require two signatures.";
  const preference =
    "My standing preference is to use the Cedarorbit notebook for field observations.";
  const excerpt = [fact, preference].join("\n");
  await writeFile(workspace, excerpt);
  const listing = await check("workspace");
  const [file] = listing.files;
  const readReceipt = await readSource(file.path);
  expect(file).toEqual({ path });
  expect(listing.nextAction).not.toContain("sha256");
  const items = [{ kind: "fact", text: fact }];
  const saved = await run({ operation: "save", file: { path }, result: { excerpt, items } });
  expect(saved.nextCall.file).toEqual({ path });
  expect(saved).toMatchObject({
    completed: [],
    saved: 1,
    nextCall: { operation: "complete", file, result: { excerpt, items } },
  });
  await expect(run(saved.nextCall)).resolves.toMatchObject({
    completed: [],
    nextAction: expect.stringContaining("readReceipt"),
  });
  expect(await checkpoints.lookup(key(path))).toBe(hash);
  await writeFile(workspace, excerpt + "\nChanged after listing.");
  await expect(run({ ...saved.nextCall, readReceipt })).rejects.toThrow(/source has changed/i);
  await writeFile(workspace, excerpt);
  const result = {
    excerpt,
    items: [
      ...items,
      { kind: "preference", text: preference },
      { kind: "skip", text: "No additional durable facts." },
    ],
  };
  const completion = { ...saved.nextCall, readReceipt, result };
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

it.each(["TBD", "unknown", "12:00", "2026-12-10", null])(
  "saves an event undated on the first call for %s",
  async (occurred_at) => {
    const { f, checkpoints, check, run, hits, key, readSource } = await registerMemoryImport(
      () => ({
        entries: [],
      }),
    );
    const path = "MEMORY.md",
      excerpt = "The main expedition meets at noon.";
    await writeFile(join(f.f.root, path), excerpt + "\n");
    const [file] = (await check("workspace")).files;
    const readReceipt = await readSource(file.path);
    const saved = await run({
      operation: "save",
      file,
      result: {
        excerpt,
        items: [
          {
            text: excerpt,
            kind: "event",
            subject: "expedition",
            occurred_at,
            date_clause: null,
            due_at: "2026-12-10T12:00:00Z",
            valid_from: "2026-12-10T12:00:00Z",
          },
        ],
      },
    });
    expect(saved).toMatchObject({ completed: [], saved: 1 });
    expect(saved.nextCall.result.items[0]).not.toHaveProperty("occurred_at");
    await expect(run({ ...saved.nextCall, readReceipt })).resolves.toMatchObject({
      completed: [path],
    });
    await expect(run({ ...saved.nextCall, readReceipt })).resolves.toMatchObject({
      completed: [path],
      unchanged: true,
    });
    const records = await hits("expedition");
    expect(records).toHaveLength(1);
    const details = await f.ui("record_detail", {
      id: records[0].record.id,
      metadataView: "full",
      includeEvidence: true,
    });
    expect(details.record.body.trim()).toBe(excerpt);
    expect(details.evidence[0]).toMatchObject({ verified: true, excerpt });
    for (const field of ["occurred_at", "due_at", "valid_from", "expires_at", "claim_occurrence"]) {
      expect(details.record.metadata[field]).toBeUndefined();
    }
    expect(await checkpoints.lookup(key(path))).toBe(
      createHash("sha256")
        .update(excerpt + "\n")
        .digest("hex"),
    );
  },
);

it("copies whole saved rows on the first import and leaves published rows alone on repeat", async () => {
  const first = {
    id: "overlong",
    text: "Orchard " + "copper ".repeat(205),
    category: "decision",
    createdAt: 1700000000000,
  };
  const long = {
    ...first,
    id: "L".repeat(1024),
    text: "Northfield\r\n" + "界\t\r".repeat(27000) + "\nFinal seal Solarrow.",
  };
  const { f, run, hits, checkpoints, key } = await registerMemoryImport((cursor) =>
    cursor ? { entries: [long] } : { entries: [first], nextCursor: first.id },
  );
  await checkpoints.register(
    key("lancedb:" + first.id),
    createHash("sha256")
      .update(JSON.stringify([first.text, first.createdAt, first.category]))
      .digest("hex"),
  );
  const inventory = await run({ operation: "check", file: { path: "lancedb" } });
  expect(inventory.completed).toEqual([]);
  expect(inventory).not.toHaveProperty("lanceDbStatus");
  expect(JSON.stringify(inventory)).not.toContain(first.text);
  await run({ operation: "check", file: { path: "workspace" } });
  const copy = { operation: "import", file: { path: "lancedb" } };
  await expect(run(copy)).resolves.toMatchObject({
    completed: ["lancedb"],
    saved: 2,
    alreadyKnown: 0,
    nextAction: expect.stringContaining("Scribe status: done"),
  });
  expect(await hits("Solarrow")).toHaveLength(1);
  expect(
    execFileSync("git", ["rev-list", "--count", "HEAD", "--", "private/claims"], {
      cwd: f.f.root,
      encoding: "utf8",
    }).trim(),
  ).toBe("1");
  const before = (await f.ui("history", {})).entries;
  await expect(run(copy)).resolves.toMatchObject({
    completed: ["lancedb"],
    saved: 0,
    alreadyKnown: 2,
  });
  expect((await f.ui("history", {})).entries).toEqual(before);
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

it.each([
  [
    "The flight was canceled. The hotel closed on March 2, 2022.",
    "2022-03-02",
    undefined,
    "The airline called off the flight.",
    "The hotel closed on March 2, 2022.",
    "airline",
  ],
  [
    "The team canceled its flight. The team closed the hotel on March 2, 2022.",
    "2022-03-02",
    undefined,
    "The team called off its flight.",
    "The team closed the hotel on March 2, 2022.",
    "flight",
  ],
  ["The Orchard committee met on the second of March, 2022.", "2022-03-02", "2022-03-02"],
  [
    "The Orchard committee met on the second of March, 2022.",
    "2022-03-02",
    "2022-03-02",
    "The Orchard committee met.",
  ],
  [
    "Alice arrived and Bob left Orchard on March 2, 2022.",
    "2022-03-02",
    "2022-03-02",
    "Alice arrived, and Bob left Orchard on March 2, 2022.",
  ],
  [
    "The Orchard committee met in the year 2022.",
    "2022",
    "2022",
    "The Orchard committee met in 2022.",
  ],
  [
    "The Orchard road was closed until 2022-03-02. The Orchard road was closed on 2022-03-02.",
    "2022-03-02",
    "2022-03-02",
    "The Orchard road was closed on 2022-03-02.",
    null,
  ],
  [
    "The Orchard committee met, as planned, on March 2, 2022.",
    "2022-03-02",
    "2022-03-02",
    "The Orchard committee met.",
  ],
  [
    "The Orchard committee met, as planned and announced, on March 2, 2022.",
    "2022-03-02",
    "2022-03-02",
    "The Orchard committee met.",
    "The Orchard committee met, as planned and announced, on March 2, 2022.",
  ],
  [
    "The Orchard committee met before lunch on March 2, 2022.",
    "2022-03-02",
    "2022-03-02",
    "The Orchard committee met.",
    "The Orchard committee met before lunch on March 2, 2022.",
  ],
  [
    "The Orchard committee met before the Bracken hotel closed on March 2, 2022.",
    "2022-03-02",
    undefined,
    "The Orchard committee met.",
  ],
  [
    "The Orchard committee met, as planned or announced, on March 2, 2022.",
    "2022-03-02",
    "2022-03-02",
    "The Orchard committee met.",
    "The Orchard committee met, as planned or announced, on March 2, 2022.",
  ],
  ["The Orchard committee did not meet on March 2, 2022.", undefined, undefined, undefined, null],
  ["The Orchard committee did not meet on March 2, 2022.", "2022-03-02", undefined],
  [
    "The Orchard committee met, as planned and the hotel closed, on March 2, 2022.",
    "2022-03-02",
    undefined,
    "The Orchard committee met.",
  ],
  [
    "The Orchard committee met, as usual, on March 2, 2022.",
    "2022-03-02",
    "2022-03-02",
    "The Orchard committee met.",
  ],
  [
    "The Orchard committee met, at the earliest, on March 2, 2022.",
    "2022-03-02",
    undefined,
    "The Orchard committee met.",
  ],
  [
    "The Orchard committee met, then the Bracken hotel closed three days later, on March 2, 2022.",
    "2022-03-02",
    undefined,
    "The Orchard committee met.",
  ],
  [
    "When the Orchard committee met, the Bracken hotel closed three days later, on March 2, 2022.",
    "2022-03-02",
    undefined,
    "The Orchard committee met.",
  ],
  [
    "The Orchard committee met on the second of March, 2022.",
    "2022-03-02",
    "2022-03-02",
    "The Orchard committee met on March 2, 2022.",
    "on the second of March, 2022",
  ],
  [
    "On March 2, 2022, Alice and Bob met at Orchard.",
    "2022-03-02",
    "2022-03-02",
    "Alice and Bob met on March 2, 2022 at Orchard.",
  ],
  [
    "On March 2, 2022, Alice and Bob met at Orchard.",
    "2022-03-02",
    "2022-03-02",
    "Alice and Bob met at Orchard on March 2, 2022.",
  ],
  [
    "On March 2, 2022, the Orchard committee met.",
    "2022-03-02",
    "2022-03-02",
    "The Orchard committee met on March 2, 2022.",
  ],
  [
    "March 2, 2022 was when the Orchard committee met.",
    "2022-03-02",
    "2022-03-02",
    "The Orchard committee met.",
  ],
  [
    "It was on March 2, 2022 that the Orchard committee met.",
    "2022-03-02",
    "2022-03-02",
    "The Orchard committee met.",
  ],
  [
    "It was on March 2, 2022 that the Orchard committee met.",
    "2022-03-02",
    "2022-03-02",
    "The Orchard committee met.",
    null,
  ],
  [
    "It was not on March 2, 2022 that the Orchard committee met.",
    "2022-03-02",
    undefined,
    "The Orchard committee met.",
  ],
  [
    "March 2, 2022 was not when the Orchard committee met.",
    "2022-03-02",
    undefined,
    "The Orchard committee met.",
  ],
  ["The Orchard committee met after the second of March, 2022.", "2022-03-02", undefined],
  ["Le comité Orchard s’est réuni le 2 mars 2022.", "2022-03-02", "2022-03-02"],
  ["The Orchard committee met on the last Friday of March 2022.", "2022-03-25", undefined],
  ["The Orchard committee meets at noon.", "2022-03-02", undefined],
  ["The Orchard committee meets at noon.", "12:00", undefined],
  ["The Orchard committee met on the fourth of May, 2021.", "2021-05-03", undefined],
  ["The Orchard committee met on the last Friday of March 2022.", undefined, undefined],
] as const)(
  "retains the cited words and reports an unresolved date when needed: %s / %s",
  async (
    quote,
    proposed,
    expected,
    shortened?: string,
    citation?: string | null,
    query?: string,
  ) => {
    const statement = shortened ?? quote;
    const { f, work, run, check, hits, readSource } = await registerMemoryImport(() => ({
      entries: [],
    }));
    const excerpt =
      citation !== undefined ? quote : `A separate event took place on March 2, 2022.\n${quote}`;
    await writeFile(join(f.f.root, "MEMORY.md"), excerpt);
    const [file] = (await check("workspace")).files;
    const readReceipt = await readSource(file.path);
    const input = {
      operation: "complete",
      file,
      readReceipt,
      result: {
        excerpt,
        items: [
          {
            kind: "event",
            text: statement,
            ...(citation !== null && { date_clause: citation ?? quote }),
            ...(proposed && { occurred_at: proposed }),
          },
        ],
      },
    };
    await expect(run(input)).resolves.toMatchObject({ completed: ["MEMORY.md"], saved: 1 });
    const [hit] = await hits(query ?? "Orchard");
    const view = await f.ui("record_detail", {
      id: hit.record.id,
      metadataView: "full",
      includeEvidence: true,
    });
    expect(view.record.body.trim()).toBe(statement);
    if (expected === "2022") {
      expect(view.record.metadata).toMatchObject({ claim_occurrence: { period: expected } });
      expect(view.record.metadata.occurred_at).toBeUndefined();
    } else {
      expect(view.record.metadata.occurred_at).toBe(expected);
    }
    expect(view.evidence[0]).toMatchObject({ verified: true, excerpt: quote });
    expect(work.report().includes("date was unresolved")).toBe(expected === undefined);
    await expect(run(input)).resolves.toMatchObject({ unchanged: true });
  },
);

it("reports a clock-only fact even when the Scribe submits no date fields", async () => {
  const { f, work, run, check, hits, readSource } = await registerMemoryImport(() => ({
    entries: [],
  }));
  const ordinary = "The shelf has twelve notebooks.";
  const clock = "The Orchard committee meets at noon.";
  const path = "MEMORY.md",
    excerpt = ordinary + "\n" + clock;
  await writeFile(join(f.f.root, path), excerpt);
  const [file] = (await check("workspace")).files;
  const readReceipt = await readSource(file.path);
  await run({
    operation: "save",
    file,
    result: { excerpt, items: [{ kind: "fact", text: ordinary }] },
  });
  expect(work.report()).not.toContain("date was unresolved");
  await expect(
    run({
      operation: "complete",
      file,
      readReceipt,
      result: { excerpt, items: [{ kind: "fact", text: clock }] },
    }),
  ).resolves.toMatchObject({ completed: [path], saved: 1 });
  expect(work.report()).toContain("date was unresolved");
  const [record] = await hits("Orchard");
  const view = await f.ui("record_detail", {
    id: record.record.id,
    metadataView: "full",
    includeEvidence: true,
  });
  expect(view.record.metadata.occurred_at).toBeUndefined();
  expect(view.evidence[0]).toMatchObject({ verified: true, excerpt: clock });
});

it.each([
  ["The team must file, as planned, by 2026-12-15.", "The team must file.", "2026-12-15"],
  ["The team must file, as planned, by 2026-12-15.", "The team must file.", undefined],
  [
    "The team committed on 2026-12-01 to file by 2026-12-15.",
    "The team committed to file by 2026-12-15.",
    "2026-12-15",
    "2026-12-01",
  ],
  [
    "The team committed on 2026-12-01 to file by 2026-12-15.",
    "The team committed to file by 2026-12-15.",
    "2026-12-15",
  ],
] as const)(
  "keeps the cited filing deadline in %s with proposal %s / %s",
  async (excerpt, text, due_at, occurred_at?: string) => {
    const { f, run, check, hits, readSource } = await registerMemoryImport(() => ({ entries: [] }));
    await writeFile(join(f.f.root, "MEMORY.md"), excerpt);
    const [file] = (await check("workspace")).files;
    const readReceipt = await readSource(file.path);
    await run({
      operation: "complete",
      file,
      readReceipt,
      result: {
        excerpt,
        items: [
          {
            text,
            kind: "commitment",
            ...(due_at && { due_at }),
            ...(occurred_at && { occurred_at }),
            date_clause: excerpt,
          },
        ],
      },
    });
    const [hit] = await hits("file");
    const detail = await f.ui("record_detail", { id: hit.record.id, metadataView: "full" });
    expect(detail.record.metadata.due_at).toBe("2026-12-15");
    expect(detail.record.metadata.occurred_at).toBe(occurred_at);
  },
);

it("keeps dates in their cited temporal roles", async () => {
  const { f, run, check, readSource } = await registerMemoryImport(() => ({ entries: [] }));
  const due = "The Rowan committee committed to filing its application by 2026-12-15.";
  const summary = "The Rowan committee committed to filing its application by December 15, 2026";
  const window =
    "The Birch pass is valid from 2026-12-01T00:00:00Z and expires at 2026-12-10T12:00:00Z.";
  const windowSummary =
    "The Birch pass can be used at 2026-12-01T02:00:00+02:00 and ends at 2026-12-10T13:00:00+01:00.";
  const partial = "The renewal is due in March 2022.";
  const compound = "The Aster flight was canceled and the Bracken hotel closed on April 18, 2023.";
  const filing = "The committee must file no later than March 2, 2022.";
  const pass =
    "Visitors may enter starting 2026-12-01T00:00:00Z and lose access on 2026-12-10T12:00:00Z.";
  const excerpt = [due, window, partial, compound, filing, pass].join(" ");
  await writeFile(join(f.f.root, "MEMORY.md"), excerpt);
  const [file] = (await check("workspace")).files;
  const readReceipt = await readSource(file.path);
  const completed = await run({
    operation: "complete",
    file,
    readReceipt,
    result: {
      excerpt,
      items: [
        {
          text: summary,
          date_clause: "committed to filing its application by 2026-12-15",
          kind: "commitment",
          due_at: "2026-12-15",
          occurred_at: "2026-12-15",
          expires_at: "2026-12-10T12:00:00Z",
        },
        { text: due, kind: "commitment" },
        { text: partial, kind: "commitment", date_clause: partial },
        { text: compound, kind: "fact", date_clause: compound },
        { text: filing, kind: "commitment", date_clause: filing, due_at: "2022-03-02" },
        {
          text: pass,
          kind: "fact",
          date_clause: pass,
          valid_from: "2026-12-01T00:00:00Z",
          expires_at: "2026-12-10T12:00:00Z",
        },
        {
          text: "The committee promised to file its application.",
          kind: "commitment",
          date_clause: due,
        },
        {
          text: windowSummary,
          date_clause: window,
          kind: "fact",
          valid_from: "2026-12-01T00:00:00Z",
          expires_at: "2026-12-10T12:00:00Z",
        },
      ],
    },
  });
  expect(completed.completed, "Equivalent calendar instants keep their selected roles").toEqual([
    "MEMORY.md",
  ]);
  const { entries } = await f.ui("history", {});
  const records = await Promise.all(
    entries.map(
      async ({ id }: { id: string }) =>
        (await f.ui("record_detail", { id, metadataView: "full" })).record,
    ),
  );
  const metadata = (text: string) =>
    expectDefined(
      records.find((record) => record?.body?.trim() === text),
      "saved claim",
    ).metadata;
  expect
    .soft(
      metadata(compound).occurred_at,
      "A fact must not acquire a default occurrence from its citation",
    )
    .toBeUndefined();
  expect
    .soft(metadata(filing).due_at, "A model-selected deadline needs no recognized cue")
    .toBe("2022-03-02");
  expect(metadata(filing).occurred_at).toBeUndefined();
  expect(metadata(pass)).toMatchObject({
    valid_from: "2026-12-01T00:00:00Z",
    expires_at: "2026-12-10T12:00:00Z",
  });
  expect(metadata(partial).due_at).toBeUndefined();
  expect(metadata(partial).occurred_at).toBeUndefined();
  expect
    .soft(metadata(due).due_at, "A literal commitment must retain its due date")
    .toBe("2026-12-15");
  expect(metadata("The committee promised to file its application.").due_at).toBe("2026-12-15");
  const commitment = metadata(summary);
  expect(commitment.due_at).toBe("2026-12-15");
  expect(commitment.occurred_at).toBeUndefined();
  expect(commitment.expires_at).toBeUndefined();
  expect(metadata(windowSummary)).toMatchObject({
    valid_from: "2026-12-01T00:00:00Z",
    expires_at: "2026-12-10T12:00:00Z",
  });
});

it("keeps the final assertion of a padded original discoverable in an ordinary record read", async () => {
  const marker = "Cedarregister",
    seal = "The final seal for Cedarregister is Sealsparrow.";
  const text = [
    "The field register for Cedarregister lists the following labels.",
    ...Array.from({ length: 8 }, (_, i) => `Label ${i}${"　".repeat(730)}cupboard`),
    seal,
  ].join("\n");
  const row = { id: "padded", text, createdAt: 1700000000000, category: "fact" };
  const { f, run, hits } = await registerMemoryImport(() => ({ entries: [row] }));
  await run({ operation: "import", file: { path: "lancedb" } });
  const found = await hits(marker);
  const inspected = await Promise.all(
    found.map(async (hit: { record: { id: string } }) =>
      f.tool("knowledge_record", { id: hit.record.id, maxChars: 1000 }),
    ),
  );
  expect(inspected.some((record) => record.record.text?.includes(seal))).toBe(true);
  expect((await hits("Sealsparrow")).length).toBeGreaterThan(0);
});

it("keeps the released workspace tool surface when there is no LanceDB source", async () => {
  const { f, run, checkpoints, key, readSource } = await registerMemoryImport(
    () => ({ entries: [] }),
    8192,
    ["dreams"],
  );
  const params = () =>
    expectDefined(
      f.registeredTools().find((t) => t.name === "knowledge_memory_import_progress"),
      "workspace importer",
    ).parameters;
  const selected = f.context.toolBindings;
  f.context.toolBindings = { knowledge_scribe: "memory" };
  const original = params();
  f.context.toolBindings = selected;
  expect(params()).toEqual(original);
  await writeFile(join(f.f.root, "DREAMS.md"), "A diary entry.");
  const [file] = (await run({ operation: "check" })).files;
  const readReceipt = await readSource(file.path);
  await writeFile(join(f.f.root, "DREAMS.md"), "A different entry.");
  await expect(run({ operation: "complete", file, readReceipt })).rejects.toThrow(
    /source has changed/i,
  );
  await writeFile(join(f.f.root, "DREAMS.md"), "A diary entry.");
  await expect(run({ operation: "complete", file, readReceipt })).resolves.toMatchObject({
    completed: ["DREAMS.md"],
  });
  await expect(run({ operation: "check", file: { path: "workspace" } })).rejects.toThrow(
    '{"operation":"check"}',
  );
  expect(await checkpoints.lookup(key("DREAMS.md"))).toBe(file.sha256);
});

it("keeps the inventory error when an import cannot start", async () => {
  const { f, run, work } = await registerMemoryImport(() => ({ entries: [] }));
  f.context.memoryAudience = undefined;
  await expect(run({ operation: "check" })).rejects.toThrow(/Knowledge access unavailable/i);
  const report = work.formatReport("There is no private Knowledge access in this conversation.");
  expect(report).toMatch(/^Scribe status: failed.*Knowledge access unavailable/i);
  expect(work.formatReport("Scribe status: failed — Import stopped.")).toBe(report);
  expect(work.continueIncomplete(report!)).toBeUndefined();
});

it("completes a checked diary and an empty review with saved memories selected", async () => {
  const { f, run, check, key, checkpoints, readSource } = await registerMemoryImport(
    () => ({ entries: [] }),
    8192,
    ["memory-md", "dreams"],
  );
  await writeFile(join(f.f.root, "DREAMS.md"), "A diary entry.");
  await writeFile(join(f.f.root, "MEMORY.md"), "A draft heading.");
  await check("workspace");
  await expect(
    run({
      operation: "complete",
      file: { path: "DREAMS.md" },
      readReceipt: await readSource("DREAMS.md"),
    }),
  ).resolves.toMatchObject({
    completed: ["DREAMS.md"],
  });
  await expect(
    run({
      operation: "complete",
      file: { path: "MEMORY.md" },
      readReceipt: await readSource("MEMORY.md"),
      result: { excerpt: "", items: [{ kind: "skip", text: "Only a heading." }] },
    }),
  ).resolves.toMatchObject({ completed: ["MEMORY.md"], noDurableFacts: "Only a heading." });
  expect(await checkpoints.lookup(key("DREAMS.md"))).toBe(
    createHash("sha256").update("A diary entry.").digest("hex"),
  );
});

it("dates claims in a daily note only from their cited passages", async () => {
  const { f, run, hits, readSource } = await registerMemoryImport(() => ({ entries: [] }), 8192, [
    "daily-notes",
  ]);
  const dated = "The Orchard committee met on March 2, 2022.";
  const paired = "On March 2, 2022, Alice and Bob met at Hillcrest.";
  const undated = "The Elm group meets at noon.";
  const excerpt =
    paired +
    "\n" +
    dated +
    " " +
    undated +
    "\n| 2026-12-10 | Alderboard met |\n| 2026-12-15 | Rowanboard adjourned |";
  const path = "memory/2022-03-02.md";
  await mkdir(join(f.f.root, "memory"), { recursive: true });
  await writeFile(join(f.f.root, path), excerpt);
  const [file] = (await run({ operation: "check", files: [{ path }] })).files;
  const readReceipt = await readSource(file.path);
  await run({
    operation: "complete",
    file,
    readReceipt,
    result: {
      excerpt,
      items: [
        { kind: "event", text: dated, occurred_at: "2022-03-02" },
        {
          kind: "event",
          text: "Alice and Bob met at Hillcrest on March 2, 2022.",
          occurred_at: "2022-03-02",
        },
        { kind: "event", text: undated, occurred_at: "2022-03-02" },
        { kind: "event", text: "Alderboard met", occurred_at: "2026-12-10" },
        { kind: "event", text: "Rowanboard adjourned", occurred_at: "2026-12-10" },
      ],
    },
  });
  for (const [query, date] of [
    ["Orchard", "2022-03-02"],
    ["Alice", "2022-03-02"],
    ["Alderboard", "2026-12-10"],
    ["Rowanboard", undefined],
    ["Elm", undefined],
  ] as const) {
    const [hit] = await hits(query);
    const detail = await f.ui("record_detail", { id: hit.record.id, metadataView: "full" });
    expect(detail.record.metadata.occurred_at).toBe(date);
  }
});

it("saves paraphrases with their own verified date clauses and recovers an older call", async () => {
  const orchard = "The Orchard committee met on March 2, 2022.";
  const flight = "The Aster flight was canceled";
  const hotel = "the Bracken hotel closed on April 18, 2023.";
  const meeting = "Alice and Bob met on March 2, 2022.";
  const cedar = "The Cedar board assembled.";
  const split = flight + ". The Bracken hotel closed on April 18, 2023.";
  const adjacent = flight + ". On April 18, 2023, the Bracken hotel closed.";
  const joined = "Alice arrived on March 2, 2022; Bob left.";
  const trip = "Alice visited Paris on March 2, 2022 and Rome.";
  const employment = "Alice worked at Orchard until 2022-03-02.";

  const excerpt = [
    orchard,
    flight + " and " + hotel,
    meeting,
    cedar,
    split,
    adjacent,
    joined,
    trip,
    employment,
  ].join(" ");
  const { f, run, check, hits, key, checkpoints, readSource } = await registerMemoryImport(() => ({
    entries: [],
  }));
  const path = "MEMORY.md";
  await writeFile(join(f.f.root, path), excerpt);
  const [file] = (await check("workspace")).files;
  const readReceipt = await readSource(file.path);
  const event = (text: string, occurred_at: string, date_clause?: string) => ({
    kind: "event",
    text,
    occurred_at,
    ...(date_clause && { date_clause }),
  });
  const summary = event("The Orchard committee held its meeting.", "2022-03-02");
  const reworded = await run({
    operation: "complete",
    file,
    readReceipt,
    result: {
      excerpt: meeting,
      items: [event("Alice met with Bob.", "2022-03-02", "Alice met with Bob on March 2, 2022")],
    },
  });
  expect(reworded.completed, "A reworded citation must leave the file pending").toEqual([]);
  expect(reworded).toMatchObject({
    excerpt: meeting,
    nextAction: expect.stringContaining("date_clause"),
  });

  for (const item of [
    summary,
    event(summary.text, summary.occurred_at, "on March 2, 2022"),
    event(cedar, "2022-03-02", "The Cedar board met on March 2, 2022."),
  ]) {
    const incomplete = await run({
      operation: "complete",
      file,
      readReceipt,
      result: { excerpt, items: [item] },
    });
    expect(incomplete).toMatchObject({
      completed: [],
      nextAction: expect.stringContaining("date_clause"),
    });
  }
  expect(await checkpoints.lookup(key(path))).toBeUndefined();
  expect(await hits("Orchard")).toHaveLength(0);
  const compound = flight + " and " + hotel;
  await expect(
    run({
      operation: "complete",
      file,
      readReceipt,
      result: {
        excerpt: compound,
        items: [
          { kind: "fact", text: "The Bracken hotel closed on April 18, 2023." },
          { kind: "fact", text: flight + " on April 18, 2023." },
        ],
      },
    }),
  ).resolves.toMatchObject({
    completed: [],
    excerpt: flight,
    nextAction: expect.stringContaining("Item 2"),
  });
  const transferred = `${flight} on April 18, 2023 and the Bracken hotel closed.`;
  for (const [passage, text, quote] of [
    [compound, transferred, "on April 18, 2023"],
    [compound, transferred, compound],
    [joined, "Alice arrived; on March 2, 2022 Bob left.", "on March 2, 2022"],
    [trip, "Alice visited Paris and Rome on March 2, 2022.", "on March 2, 2022"],
    [employment, "Alice worked at Orchard since 2022-03-02.", "until 2022-03-02"],
    [adjacent, transferred.replace(" and the", ". The"), "On April 18, 2023"],
    [
      split,
      "On April 18, 2023, the Aster flight was canceled. The Bracken hotel closed.",
      "on April 18, 2023",
    ],
  ] as const) {
    const result = await run({
      operation: "complete",
      file,
      readReceipt,
      result: {
        excerpt: passage,
        items: [event(text, passage.includes("2022") ? "2022-03-02" : "2023-04-18", quote)],
      },
    });
    expect(result.completed).toEqual([]);
  }
  expect(await hits("Aster")).toHaveLength(0);
  const saved = await run({
    operation: "save",
    file,
    result: {
      excerpt,
      items: [
        { ...summary, date_clause: orchard },
        event("Alice met with Bob.", "2022-03-02", meeting),
        event("The committee held its March 2022 session.", "2022-03-02", orchard),
        event(flight, "2023-04-18", compound),
        event("The Aster flight never departed.", "2023-04-18", flight),
        event("The Bracken hotel closed", "2023-04-18", compound),
        event("Bracken lodging shut its doors.", "2023-04-18", hotel),
        { kind: "event", text: cedar },
      ],
    },
  });
  expect(saved.saved).toBe(8);
  await expect(run({ ...saved.nextCall, readReceipt })).resolves.toMatchObject({
    completed: [path],
  });
  for (const [term, date, citation] of [
    ["Orchard", "2022-03-02", orchard],
    ["session", "2022-03-02", orchard],
    ["Alice", "2022-03-02", meeting],
    ["lodging", "2023-04-18", hotel],
    ["closed", "2023-04-18", compound],
    ["canceled", undefined, compound],
    ["departed", undefined, flight],
    ["Cedar", undefined, excerpt],
  ] as const) {
    const [hit] = await hits(term);
    const detail = await f.ui("record_detail", {
      id: hit.record.id,
      metadataView: "full",
      includeEvidence: true,
    });
    expect(detail.record.metadata.occurred_at).toBe(date);
    expect(detail.evidence[0]).toMatchObject({ verified: true, excerpt: citation });
  }
});

it("attaches an occurrence only to the source assertion that it dates", async () => {
  const { f, run, check, hits, readSource } = await registerMemoryImport(() => ({ entries: [] }));
  const other = "the Maple group meets at noon.";
  const code = "The Birch locker code is 2026.";
  const excerpt = "The Tuesday group met on 2026-12-10 and " + other + " " + code;
  await writeFile(join(f.f.root, "MEMORY.md"), excerpt);
  const [file] = (await check("workspace")).files;
  const readReceipt = await readSource(file.path);
  await run({
    operation: "complete",
    file,
    readReceipt,
    result: {
      excerpt,
      items: [
        { kind: "event", text: other, occurred_at: "2026-12-10" },
        { kind: "fact", text: code, occurred_at: "2026" },
      ],
    },
  });
  for (const term of ["Maple", "Birch"]) {
    const [hit] = await hits(term);
    const detail = await f.ui("record_detail", { id: hit.record.id, metadataView: "full" });
    expect.soft(detail.record.metadata.occurred_at).toBeUndefined();
  }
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
