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
  const scribeKey = "agent:main:scribe";
  const sourceKey = "agent:main:readable";
  const messages = [
    { role: "user", timestamp: 1001, content: "Earlier context." },
    { role: "user", timestamp: 1003, content: "We chose glass for underwater legibility." },
  ];
  let listedAt = 1046;
  const gateway = vi
    .spyOn(inProcessGateway, "callAgentToolGatewayRequest")
    .mockImplementation(async ({ method, params }) => {
      if (method === "sessions.list") {
        return {
          sessions: [{ key: sourceKey, sessionId: "src-1", updatedAt: listedAt }],
          hasMore: false,
        };
      }
      if (method === "sessions.resolve") {
        return { key: sourceKey, agentId: "main" };
      }
      if (method === "chat.history") {
        const { offset = 0, limit = messages.length } = (params ?? {}) as {
          offset?: number;
          limit?: number;
        };
        const start = Math.max(0, messages.length - offset - limit);
        return {
          messages: messages.slice(start, messages.length - offset),
          offset,
          nextOffset: messages.length - start,
          hasMore: start > 0,
          totalMessages: messages.length,
        };
      }
      throw new Error(`Unexpected gateway call: ${method}`);
    });
  onTestFinished(() => gateway.mockRestore());
  const pluginResolve = vi
    .spyOn(pluginTools, "resolveOpenClawPluginToolsForOptionsAsync")
    .mockImplementation(async ({ options }) => {
      f.context.toolBindings = options?.toolBindings;
      return f.registeredTools();
    });
  onTestFinished(() => pluginResolve.mockRestore());
  const { admittedAttempt, closeAdmissions } = admissionFixture();
  onTestFinished(closeAdmissions);
  const config = { agents: { entries: { main: {} } }, plugins: { enabled: false } };
  setRuntimeConfigSnapshot(config);
  onTestFinished(clearRuntimeConfigSnapshot);

  const openSurface = async (runId: string, extraBindings?: Record<string, unknown>) => {
    const { attempt } = await admittedAttempt(runId, {
      config,
      sessionKey: scribeKey,
      workspaceDir: f.f.stateRoot,
      cwd: f.f.stateRoot,
      prompt: "- Conversations: active only, from any time.\nUse knowledge_plan_conversations.",
      toolBindings: { knowledge_scribe: "conversations" },
    });
    const host = createAgentHarnessHostCapabilities({ attempt, pluginId: "codex" });
    onTestFinished(host.close);
    const tools = await host.capabilities.createToolSurfaceAsync!({
      config,
      agentId: "main",
      sessionKey: attempt.sessionKey,
      workspaceDir: f.f.stateRoot,
      cwd: f.f.stateRoot,
      toolConstructionPlan: {
        includeBaseCodingTools: false,
        includeShellTools: false,
        includeChannelTools: false,
        includeOpenClawTools: true,
        includePluginTools: true,
      },
      toolBindings: { knowledge_scribe: "conversations", ...extraBindings },
    });
    return (name: string) =>
      expectDefined(
        tools.find((candidate) => candidate.name === name),
        name,
      );
  };

  const finishInput = {
    sessionKey: sourceKey,
    through: 1003,
    lessons: [
      {
        excerpt: "We chose glass for underwater legibility.",
        text: "The team chose glass for underwater legibility.",
        kind: "decision",
      },
    ],
  };

  const first = await openSurface("codex-scribe-1");
  expect((await first("sessions_list").execute("list-1", {})).details).toMatchObject({
    sessions: [expect.objectContaining({ key: sourceKey, updatedAt: listedAt })],
    hasMore: false,
  });
  expect(
    (
      await first("knowledge_plan_conversations").execute("plan-1", {
        sources: [{ sessionKey: sourceKey, updatedAt: listedAt }],
      })
    ).details,
  ).toEqual({ pending: [sourceKey], covered: [] });

  for (const [args, expected] of [
    [
      { sessionKey: sourceKey, offset: 1, limit: 1, conversationOnly: true },
      { offset: 1, hasMore: false },
    ],
    [
      { sessionKey: sourceKey, limit: 1, conversationOnly: true },
      { offset: 0, nextOffset: 1, hasMore: true },
    ],
    [
      { sessionKey: sourceKey, offset: 0, maxChars: 10, conversationOnly: true },
      { offset: 0, contentTruncated: true },
    ],
    [
      { sessionKey: sourceKey, offset: 0, limit: 1, conversationOnly: true },
      { offset: 0, nextOffset: 1, hasMore: true },
    ],
  ] as const) {
    expect(
      (await first("sessions_history").execute("hist-incomplete", args)).details,
    ).toMatchObject(expected);
    await expect(
      first("knowledge_finish_conversation").execute("finish-incomplete", finishInput),
    ).rejects.toThrow("No complete read");
  }

  expect(
    (
      await first("sessions_history").execute("hist-page-1", {
        sessionKey: sourceKey,
        offset: 1,
        limit: 1,
        conversationOnly: true,
      })
    ).details,
  ).toMatchObject({ offset: 1, hasMore: false, contentTruncated: false });
  const published = await first("knowledge_finish_conversation").execute(
    "finish-complete",
    finishInput,
  );
  expect(published.details).toMatchObject({ state: "published", through: 1003 });
  const { requestId, items } = published.details as {
    requestId: string;
    items: Array<{ key: string; id: string }>;
  };
  const checkpointId = expectDefined(
    items.find((item) => item.key === "checkpoint")?.id,
    "checkpoint item",
  );
  expect((await f.detail(checkpointId)).body).toContain(`\t${listedAt}\t${requestId}`);

  const unchanged = await openSurface("codex-scribe-2");
  await unchanged("sessions_list").execute("list-same", {});
  expect(
    (
      await unchanged("knowledge_plan_conversations").execute("plan-same", {
        sources: [{ sessionKey: sourceKey, updatedAt: listedAt }],
      })
    ).details,
  ).toEqual({
    pending: [],
    covered: [{ sessionKey: sourceKey, updatedAt: listedAt, through: 1003, requestId }],
  });

  listedAt += 1;
  const advanced = await openSurface("codex-scribe-3", {
    knowledge_finish_conversation: () => 999_999,
  });
  await advanced("sessions_list").execute("list-newer", {});
  expect(
    (
      await advanced("knowledge_plan_conversations").execute("plan-newer", {
        sources: [{ sessionKey: sourceKey, updatedAt: listedAt }],
      })
    ).details,
  ).toEqual({
    pending: [sourceKey],
    covered: [],
    previousCursors: [{ sessionKey: sourceKey, through: 1003 }],
  });
  await expect(
    advanced("knowledge_finish_conversation").execute("finish-forged-binding", {
      ...finishInput,
      lessons: [],
    }),
  ).rejects.toThrow("No complete read");

  const incremental = await advanced("sessions_history").execute("hist-incremental", {
    sessionKey: sourceKey,
    offset: 0,
    limit: 1,
    conversationOnly: true,
  });
  expect(incremental.details).toMatchObject({ offset: 0, hasMore: false });
  const refreshed = await advanced("knowledge_finish_conversation").execute("finish-refresh", {
    ...finishInput,
    lessons: [],
  });
  expect(refreshed.details).toMatchObject({
    state: "published",
    requestId,
    alreadyPublished: true,
  });
  expect(
    (
      await advanced("knowledge_plan_conversations").execute("plan-refreshed", {
        sources: [{ sessionKey: sourceKey, updatedAt: listedAt }],
      })
    ).details,
  ).toEqual({
    pending: [],
    covered: [{ sessionKey: sourceKey, updatedAt: listedAt, through: 1003, requestId }],
  });
});
