import { randomUUID } from "node:crypto";
import { expectDefined } from "@openclaw/normalization-core";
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
import { createAgentHarnessHostCapabilities } from "../src/agents/harness/host-capability.js";
import { admissionFixture } from "../src/agents/harness/host-capability.shard.test-support.js";
import { createAgentHarnessPromptToolPolicy } from "../src/agents/harness/prompt-tool-policy.js";
import * as pluginTools from "../src/agents/openclaw-plugin-tools.js";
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
import * as inProcessGateway from "../src/agents/tools/in-process-gateway.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../src/config/runtime-snapshot.js";
import { replaceSessionEntrySync } from "../src/config/sessions/session-accessor.js";
import { resolveCronRunToolsAllow } from "../src/cron/tools-allow.js";
import * as mcp from "../src/gateway/mcp-http-request.test-support.js";
import { closeMcpLoopbackServer } from "../src/gateway/mcp-http.js";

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
  await hist(s3, { offset: 0, limit: 1 });
  expect(await fin(s3, [])).toMatchObject({
    state: "published",
    requestId: pub.requestId,
    alreadyPublished: true,
  });
  expect(await plan(s3)).toEqual(cov());
});
