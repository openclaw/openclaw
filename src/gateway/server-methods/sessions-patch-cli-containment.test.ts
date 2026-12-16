import { afterEach, expect, it, vi } from "vitest";
import { createClaudeMcpCliBackend, testing } from "../../agents/cli-backends.test-support.js";
import { cliRuntimeExecutionMetadata } from "../../agents/cli-runtime-execution.js";
import {
  assertAgentHarnessExecutionEnvironment,
  resolveAgentHarnessSessionExecutionRestriction,
} from "../../agents/harness/execution-environment.js";
import * as runtimeChoices from "../../agents/model-runtime-choice.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { prepareSessionPatchRuntimeSelection } from "./sessions-patch-model-selection.js";

const sessionKey = "agent:main:direct:cli-containment";
const backend = { ...createClaudeMcpCliBackend(), modelProvider: "anthropic", bundleMcp: true };
const model = { provider: "anthropic", model: "claude-sonnet-4-6" };
const entry: SessionEntry = {
  sessionId: "contained",
  updatedAt: 1,
  providerOverride: model.provider,
  modelOverride: model.model,
  agentRuntimeOverride: backend.id,
};
const cfg: OpenClawConfig = {
  tools: { profile: "full" },
  agents: { defaults: { sandbox: { mode: "all" } } },
};

afterEach(() => {
  testing.resetDepsForTest();
  vi.restoreAllMocks();
});

function installBackend(selectedBackend = backend) {
  testing.setDepsForTest({ resolveRuntimeCliBackends: () => [selectedBackend] });
  vi.spyOn(runtimeChoices, "preparePublishedModelRuntimeChoice").mockResolvedValue({
    kind: "ready",
    runtimeId: backend.id,
    validate: () => undefined,
  });
}

it("rejects a model-selected CLI without converting sandbox policy into host authority", async () => {
  installBackend({ ...backend, bundleMcp: false });
  const select = async (callerCanConsent: boolean, selected = entry) => {
    const result = await prepareSessionPatchRuntimeSelection({
      cfg,
      agentId: "main",
      patch: { key: sessionKey, model: `${model.provider}/${model.model}` },
      entry: { ...selected },
      expectedEntry: selected,
      callerCanConsent,
      hydrateThinkingCatalog: false,
    });
    if (result.ok) {
      result.release?.();
    }
    return result;
  };
  const modelCaller = await select(false);
  expect(modelCaller).toMatchObject({
    ok: false,
    error: {
      details: { code: "AGENT_RUNTIME_RESTRICTED", runtimeId: backend.id, reason: "sandbox" },
    },
  });
  if (!modelCaller.ok) {
    expect(modelCaller.error.details).not.toHaveProperty("recovery");
  }
  expect(await select(true)).toMatchObject({
    ok: false,
    error: {
      details: { recovery: { action: "use-native-permissions", sessionId: entry.sessionId } },
    },
  });
  expect(await select(true, { ...entry, sandbox: "required" })).toMatchObject({
    ok: false,
    error: { details: { reason: "sandbox-required" } },
  });
});

it("requires exact MCP command mediation for a local CLI using node execution", () => {
  const selectedBackend = { ...backend, id: "fixture-cli" };
  const restriction = (nativeTools?: readonly string[]) =>
    resolveAgentHarnessSessionExecutionRestriction({
      harness: cliRuntimeExecutionMetadata(selectedBackend, { nativeTools }),
      cfg: { tools: { profile: "full", exec: { host: "node" } } },
      agentId: "main",
      sessionKey,
      entry,
    });
  expect(restriction()).toMatchObject({ reason: "remote-execution" });
  expect(restriction(["Bash"])).toMatchObject({ reason: "remote-execution" });
  expect(restriction([])).toBeUndefined();
});

it.each([true, false])(
  "selects a local CLI for node commands only with exact MCP mediation (%s)",
  async (bundleMcp) => {
    installBackend({ ...backend, bundleMcp });
    const result = await prepareSessionPatchRuntimeSelection({
      cfg: { tools: { profile: "full", exec: { host: "node" } } },
      agentId: "main",
      patch: { key: sessionKey, model: `${model.provider}/${model.model}` },
      entry: { ...entry },
      expectedEntry: entry,
      callerCanConsent: false,
      hydrateThinkingCatalog: false,
    });
    if (result.ok) {
      result.release?.();
    }
    if (bundleMcp) {
      expect(result.ok).toBe(true);
    } else {
      expect(result).toMatchObject({
        ok: false,
        error: { details: { reason: "remote-execution" } },
      });
    }
  },
);

it("preserves workspace-only CLI selection and invocation only with local exact MCP mediation", async () => {
  const workspaceCfg: OpenClawConfig = {
    tools: { profile: "full", fs: { workspaceOnly: true } },
  };
  await withOpenClawTestState({ label: "cli-workspace-mediation" }, async (state) => {
    setRuntimeConfigSnapshot(workspaceCfg);
    const scope = { agentId: "main", sessionKey, env: state.env };
    for (const scenario of [
      { backend, selected: entry, allowed: true },
      { backend: { ...backend, bundleMcp: false }, selected: entry, allowed: false },
      {
        backend: { ...backend, toolAvailabilityEnforcement: undefined },
        selected: entry,
        allowed: false,
      },
      {
        backend,
        selected: { ...entry, execHost: "node" as const, execNode: "fixture-node" },
        allowed: false,
      },
    ]) {
      installBackend(scenario.backend);
      await replaceSessionEntry(scope, scenario.selected);
      const selected = await prepareSessionPatchRuntimeSelection({
        cfg: workspaceCfg,
        agentId: "main",
        patch: { key: sessionKey, model: `${model.provider}/${model.model}` },
        entry: { ...scenario.selected },
        expectedEntry: scenario.selected,
        callerCanConsent: false,
        hydrateThinkingCatalog: false,
      });
      if (selected.ok) {
        selected.release?.();
      }
      const invoked = assertAgentHarnessExecutionEnvironment(
        cliRuntimeExecutionMetadata(scenario.backend, {
          nativeTools: scenario.allowed ? [] : undefined,
          nodePlacement: scenario.selected.execHost === "node",
        }),
        {
          config: workspaceCfg,
          agentId: "main",
          sessionId: entry.sessionId,
          sessionKey,
          execOverrides: { host: scenario.selected.execHost === "node" ? "node" : "auto" },
        },
      );
      if (scenario.allowed) {
        expect(selected.ok).toBe(true);
        await expect(invoked).resolves.toMatchObject({ consented: false });
      } else {
        expect(selected).toMatchObject({
          ok: false,
          error: { details: { reason: "workspace-only" } },
        });
        await expect(invoked).rejects.toThrow("workspace-only file access");
      }
    }
  });
});

it.each(["auto", "node"] as const)(
  "refuses unsupported workspace-only %s placement before selecting a tool-free CLI",
  async (execHost) => {
    installBackend({ ...backend, nativeToolMode: "none", bundleMcp: false });
    const selected = { ...entry, execHost, execNode: "fixture-node" };
    const result = await prepareSessionPatchRuntimeSelection({
      cfg: { tools: { profile: "full", fs: { workspaceOnly: true } } },
      agentId: "main",
      patch: { key: sessionKey, model: `${model.provider}/${model.model}` },
      entry: { ...selected },
      expectedEntry: selected,
      callerCanConsent: false,
      hydrateThinkingCatalog: false,
    });
    if (result.ok) {
      result.release?.();
    }
    expect(result).toMatchObject({
      ok: false,
      error: { details: { reason: "workspace-only" } },
    });
  },
);

it("admits an explicitly consented chat and refuses a required sandbox at invocation", async () => {
  installBackend();
  await withOpenClawTestState({ label: "cli-native-consent" }, async (state) => {
    setRuntimeConfigSnapshot(cfg);
    const selected: SessionEntry = {
      ...entry,
      permissionMode: "full",
      sandboxMode: "off",
      nativeRuntimeConsent: backend.id,
    };
    const scope = { agentId: "main", sessionKey, env: state.env };
    await replaceSessionEntry(scope, selected);
    const result = await prepareSessionPatchRuntimeSelection({
      cfg,
      agentId: "main",
      patch: { key: sessionKey, nativeRuntimeConsent: backend.id },
      entry: { ...selected },
      expectedEntry: selected,
      callerCanConsent: true,
      hydrateThinkingCatalog: false,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      result.release?.();
    }
    const invoke = () =>
      assertAgentHarnessExecutionEnvironment(cliRuntimeExecutionMetadata(backend), {
        config: cfg,
        agentId: "main",
        sessionId: entry.sessionId,
        sessionKey,
        permissionMode: "full",
        senderIsOwner: true,
      });
    await expect(invoke()).resolves.toMatchObject({ consented: true });
    await replaceSessionEntry(scope, { ...selected, sandbox: "required" });
    await expect(invoke()).rejects.toThrow("requires a sandbox");
  });
});
