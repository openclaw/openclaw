import { afterEach, expect, it, vi } from "vitest";
import { createClaudeMcpCliBackend, testing } from "../../agents/cli-backends.test-support.js";
import { cliRuntimeExecutionMetadata } from "../../agents/cli-runtime-execution.js";
import { assertAgentHarnessExecutionEnvironment } from "../../agents/harness/execution-environment.js";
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

function installBackend() {
  testing.setDepsForTest({ resolveRuntimeCliBackends: () => [backend] });
  vi.spyOn(runtimeChoices, "preparePublishedModelRuntimeChoice").mockResolvedValue({
    kind: "ready",
    runtimeId: backend.id,
    validate: () => undefined,
  });
}

it("rejects a model-selected CLI without converting sandbox policy into host authority", async () => {
  installBackend();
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
    await expect(invoke()).resolves.toBe(true);
    await replaceSessionEntry(scope, { ...selected, sandbox: "required" });
    await expect(invoke()).rejects.toThrow("requires a sandbox");
  });
});
