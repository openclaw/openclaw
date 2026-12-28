import type { AcpRuntime } from "@openclaw/acp-core/runtime/types";
import { afterEach, expect, it, vi } from "vitest";
import {
  registerAcpRuntimeBackend,
  unregisterAcpRuntimeBackend,
} from "../../acp/runtime/registry.js";
import { buildAcpDatabaseSessionKey } from "../../acp/runtime/session-meta-keys.js";
import * as acpSessionStore from "../../acp/runtime/session-meta-store.js";
import { writeAcpSessionMetaForMigration } from "../../acp/runtime/session-meta.js";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { AGENT_LANE_SUBAGENT } from "../../agents/lanes.js";
import { createSubagentRunRecord } from "../../agents/subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../../agents/subagents/registry/subagent-registry-memory.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import * as storeLookup from "../session-utils-store-lookup.js";
import { resolveAgentRunAdmissionModel } from "./agent-run-admission-model.js";

let state: OpenClawTestState | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await state?.cleanup();
});

const parentKey = "agent:main:dashboard:inherit-parent";
const childKey = "agent:main:dashboard:inherit-child";

async function admit(request: { provider?: string; model?: string } = {}) {
  state = await createOpenClawTestState({ label: "agent-admission-model" });
  const cfg: OpenClawConfig = {
    agents: {
      ownership: "explicit",
      entries: { main: { model: "clawrouter/anthropic/claude-opus-5-5" } },
      defaults: { workspace: state.workspaceDir },
    },
    plugins: { enabled: false },
  };
  await state.writeConfig(cfg);
  setRuntimeConfigSnapshot(cfg);
  await replaceSessionEntry(
    { agentId: "main", sessionKey: parentKey, env: state.env },
    {
      sessionId: "inherit-parent",
      updatedAt: 1,
      providerOverride: "anthropic",
      modelOverride: "claude-opus-5-5",
      modelOverrideSource: "user",
      modelOverrideRouteResolution: "resolved",
    },
  );
  const sessionEntry: SessionEntry = {
    sessionId: "inherit-child",
    updatedAt: 1,
    parentSessionKey: parentKey,
  };
  await replaceSessionEntry(
    { agentId: "main", sessionKey: childKey, env: state.env },
    sessionEntry,
  );
  const emitAcceptance = vi.fn();
  const admission = await resolveAgentRunAdmissionModel({
    cfg,
    request: {},
    sessionEntry,
    resolvedSessionKey: childKey,
    activeSessionAgentId: "main",
    providerOverride: request.provider,
    modelOverride: request.model,
    allowModelOverride: Boolean(request.model),
    lifecycleStorePath: "",
    io: { emitAcceptance },
  });
  expect(emitAcceptance).not.toHaveBeenCalled();
  return admission;
}

it("admits an agent run on the model the session inherits from its parent", async () => {
  const admission = await admit();

  expect(admission?.resolvedRuntime).toMatchObject({
    provider: "anthropic",
    model: "claude-opus-5-5",
  });
  expect(admission?.providerFacts.providerId).toBe("anthropic");
});

it("admits a request naming provider and model without reading the parent session", async () => {
  vi.spyOn(storeLookup, "resolveGatewaySessionStoreTargetWithStoreAsync").mockRejectedValue(
    new Error("parent session database unavailable"),
  );
  const admission = await admit({ provider: "clawrouter", model: "openai/gpt-6-astra" });

  expect(admission?.resolvedRuntime).toMatchObject({
    provider: "clawrouter",
    model: "openai/gpt-6-astra",
  });
});

it("admits a runnable configured ACP agent without a native model; others still need one", async () => {
  state = await createOpenClawTestState({ label: "agent-admission-acp-agent" });
  const cfg: OpenClawConfig = {
    acp: { allowedAgents: ["codex"] },
    agents: {
      ownership: "explicit",
      defaults: { workspace: state.workspaceDir },
      entries: {
        main: {},
        coder: { runtime: { type: "acp", acp: { agent: "codex" } } },
        denied: { runtime: { type: "acp", acp: { agent: "claude" } } },
      },
    },
    plugins: { enabled: false },
  };
  await state.writeConfig(cfg);
  setRuntimeConfigSnapshot(cfg);
  registerAcpRuntimeBackend({ id: "acp-admission-test", runtime: {} as AcpRuntime });
  const admitAgent = async (
    agentId: string,
    lane?: string,
    sessionKey = `agent:${agentId}:main`,
    providerOverride?: string,
  ) => {
    const emitAcceptance = vi.fn();
    const admission = await resolveAgentRunAdmissionModel({
      cfg,
      providerOverride,
      allowModelOverride: providerOverride !== undefined,
      request: { lane },
      sessionEntry: { sessionId: `${agentId}-session`, updatedAt: 1 },
      resolvedSessionKey: sessionKey,
      activeSessionAgentId: agentId,
      lifecycleStorePath: "",
      io: { emitAcceptance },
    });
    return { admission, emitAcceptance };
  };
  try {
    const acp = await admitAgent("coder");
    expect(acp.emitAcceptance).not.toHaveBeenCalled();
    expect(acp.admission).toMatchObject({ resolvedRuntime: undefined, providerFacts: {} });

    const nativeChildKey = "agent:coder:subagent:child";
    const refusals: Array<{
      agentId: string;
      lane?: string;
      sessionKey?: string;
      providerOverride?: string;
    }> = [
      { agentId: "main" },
      { agentId: "denied" },
      { agentId: "coder", lane: AGENT_LANE_SUBAGENT },
      { agentId: "coder", lane: `nested:${nativeChildKey}`, sessionKey: nativeChildKey },
      { agentId: "coder", providerOverride: "openai" },
    ];
    for (const { agentId, lane, sessionKey, providerOverride } of refusals) {
      const refused = await admitAgent(agentId, lane, sessionKey, providerOverride);
      expect(refused.admission).toBeUndefined();
      expect(refused.emitAcceptance).toHaveBeenCalledWith([
        false,
        undefined,
        expect.objectContaining({ message: expect.stringContaining("No model is configured") }),
      ]);
    }
  } finally {
    unregisterAcpRuntimeBackend("acp-admission-test");
  }
});

it("admits a stored ACP session without a native model after its configured backend goes away", async () => {
  state = await createOpenClawTestState({ label: "agent-admission-stored-acp" });
  const cfg: OpenClawConfig = {
    agents: {
      ownership: "explicit",
      defaults: { workspace: state.workspaceDir },
      entries: {
        coder: { runtime: { type: "acp", acp: { agent: "codex", backend: "not-loaded" } } },
      },
    },
    plugins: { enabled: false },
  };
  await state.writeConfig(cfg);
  setRuntimeConfigSnapshot(cfg);
  const resolveAcpStorePath = vi.spyOn(acpSessionStore, "resolveSessionStorePathForAcp");
  const admitSession = async (
    name: string,
    {
      placed,
      modelRun,
      acpSessionId = name,
    }: { placed: boolean; modelRun?: boolean; acpSessionId?: string },
  ) => {
    const sessionKey = `agent:coder:dashboard:${name}`;
    const sessionEntry: SessionEntry = { sessionId: name, updatedAt: 1 };
    await replaceSessionEntry({ agentId: "coder", sessionKey, env: state!.env }, sessionEntry);
    if (placed) {
      writeAcpSessionMetaForMigration({
        sessionKey: buildAcpDatabaseSessionKey(sessionKey, "coder"),
        sessionId: acpSessionId,
        env: state!.env,
        meta: {
          backend: "acpx",
          agent: "codex",
          runtimeSessionName: name,
          mode: "persistent",
          state: "idle",
          lastActivityAt: 1,
        },
      });
    }
    const emitAcceptance = vi.fn();
    const admission = await resolveAgentRunAdmissionModel({
      cfg,
      request: { modelRun },
      sessionEntry,
      resolvedSessionKey: sessionKey,
      activeSessionAgentId: "coder",
      allowModelOverride: false,
      lifecycleStorePath: "",
      io: { emitAcceptance },
    });
    return { admission, emitAcceptance };
  };

  const stored = await admitSession("stored", { placed: true });
  expect(stored.emitAcceptance).not.toHaveBeenCalled();
  expect(stored.admission).toMatchObject({
    resolvedRuntime: undefined,
    providerFacts: {},
    modelSelection: { configuredAcpTarget: undefined },
  });

  for (const refused of [
    await admitSession("unplaced", { placed: false }),
    await admitSession("raw-model-run", { placed: true, modelRun: true }),
    await admitSession("rebound", { placed: true, acpSessionId: "previous-session" }),
  ]) {
    expect(refused.admission).toBeUndefined();
    expect(refused.emitAcceptance).toHaveBeenCalledWith([
      false,
      undefined,
      expect.objectContaining({ message: expect.stringContaining("No model is configured") }),
    ]);
  }
  // Admission reuses the prepared session entry and does not resolve the store path again.
  expect(resolveAcpStorePath).not.toHaveBeenCalled();
});

it("places only a configured ACP agent's session that still follows the configured default", async () => {
  state = await createOpenClawTestState({ label: "agent-admission-acp-native-state" });
  const cfg: OpenClawConfig = {
    acp: { allowedAgents: ["codex"] },
    agents: {
      ownership: "explicit",
      defaults: { workspace: state.workspaceDir, model: "openai/gpt-5.5" },
      entries: { coder: { runtime: { type: "acp", acp: { agent: "codex" } } } },
    },
    plugins: { enabled: false },
  };
  await state.writeConfig(cfg);
  setRuntimeConfigSnapshot(cfg);
  registerAcpRuntimeBackend({ id: "acp-native-state-test", runtime: {} as AcpRuntime });
  const nativeParentKey = "agent:coder:dashboard:native-parent";
  await replaceSessionEntry(
    { agentId: "coder", sessionKey: nativeParentKey, env: state.env },
    {
      sessionId: "native-parent",
      updatedAt: 1,
      providerOverride: "anthropic",
      modelOverride: "claude-opus-5-5",
      modelOverrideSource: "user",
      modelOverrideRouteResolution: "resolved",
    },
  );
  const admitSession = async (
    name: string,
    entry: Partial<SessionEntry> = {},
    request: { model?: string; provider?: string } = {},
  ) => {
    const sessionKey = `agent:coder:dashboard:${name}`;
    const sessionEntry: SessionEntry = { sessionId: name, updatedAt: 1, ...entry };
    await replaceSessionEntry({ agentId: "coder", sessionKey, env: state!.env }, sessionEntry);
    const emitAcceptance = vi.fn();
    const admission = await resolveAgentRunAdmissionModel({
      cfg,
      request: {},
      sessionEntry,
      resolvedSessionKey: sessionKey,
      activeSessionAgentId: "coder",
      providerOverride: request.provider,
      modelOverride: request.model,
      allowModelOverride: Boolean(request.model ?? request.provider),
      lifecycleStorePath: "",
      inputProvenance: { kind: "inter_session", sourceTool: "subagent_settle" },
      io: { emitAcceptance },
    });
    expect(emitAcceptance).not.toHaveBeenCalled();
    return admission?.modelSelection.configuredAcpTarget;
  };
  try {
    expect(await admitSession("fresh")).toMatchObject({ agentId: "coder", acpAgentId: "codex" });
    expect(await admitSession("inherited", { parentSessionKey: nativeParentKey })).toBeUndefined();
    expect(
      await admitSession("saved", {
        providerOverride: "anthropic",
        modelOverride: "claude-opus-5-5",
        modelOverrideSource: "user",
      }),
    ).toBeUndefined();
    expect(
      await admitSession("woken-native-parent", { agentHarnessId: "openclaw" }),
    ).toBeUndefined();
    expect(await admitSession("explicit", {}, { model: "gpt-5.4" })).toBeUndefined();
    expect(await admitSession("provider-only", {}, { provider: "openai" })).toBeUndefined();
    expect(await admitSession("read-only", { permissionMode: "read-only" })).toBeUndefined();
    expect(await admitSession("guarded", { permissionMode: "guarded" })).toBeUndefined();
  } finally {
    unregisterAcpRuntimeBackend("acp-native-state-test");
  }
});

it("admits a subagent settle turn on its spawning run's model when none is configured", async () => {
  state = await createOpenClawTestState({ label: "agent-admission-producing-model" });
  const cfg: OpenClawConfig = {
    agents: { defaults: { workspace: state.workspaceDir } },
    plugins: { enabled: false },
  };
  await state.writeConfig(cfg);
  setRuntimeConfigSnapshot(cfg);
  const requesterKey = "agent:main:main";
  const childSessionKey = "agent:main:subagent:settled-child";
  const child = createSubagentRunRecord({
    runId: "settled-child-run",
    childSessionKey,
    requesterSessionKey: requesterKey,
  });
  const run = <T>(work: () => T): T => work();
  subagentRuns.set(child.runId, child);
  subagentRuns.bindCompletionAuthority(
    child,
    {
      operatorAuthority: createTestOperatorAuthority({
        profileId: "owner",
        scopes: ["operator.write"],
      }),
      scopes: ["operator.write"],
      requesterOrigin: undefined,
      signal: new AbortController().signal,
      assertCurrent() {},
      release() {},
      run,
      runWithRequester: run,
    },
    undefined,
    undefined,
    { provider: "openai", model: "gpt-6.2-sol" },
  );
  const emitAcceptance = vi.fn();
  try {
    const admission = await resolveAgentRunAdmissionModel({
      cfg,
      request: {},
      inputProvenance: {
        kind: "inter_session",
        sourceSessionKey: childSessionKey,
        sourceTool: "subagent_settle",
      },
      sessionEntry: { sessionId: "requester", updatedAt: 1 },
      resolvedSessionKey: requesterKey,
      activeSessionAgentId: "main",
      allowModelOverride: false,
      lifecycleStorePath: "",
      io: { emitAcceptance },
    });

    expect(emitAcceptance).not.toHaveBeenCalled();
    expect(admission?.resolvedRuntime).toMatchObject({ provider: "openai", model: "gpt-6.2-sol" });
  } finally {
    subagentRuns.releaseCompletionAuthority(child);
    subagentRuns.delete(child.runId);
  }
});
