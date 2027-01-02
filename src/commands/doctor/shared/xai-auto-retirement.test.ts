import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createAgentPatchedSessionModelFallback } from "../../../config/sessions/session-model-fallback.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import type { ModelDefinitionConfig } from "../../../config/types.models.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { clearPluginMetadataLifecycleCaches } from "../../../plugins/plugin-metadata-lifecycle.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../../test-utils/openclaw-test-state.js";
import { createTestModelDefinition } from "../../test-runtime-config-helpers.js";
import {
  createRetiredModelRefRepairResolver as createResolver,
  repairRetiredConfigModelRefs as repairConfig,
} from "./retired-model-ref-repair.js";
import { repairRetiredSessionModelRef as repairSession } from "./retired-session-model-repair.js";

let state: OpenClawTestState;
let cfg: OpenClawConfig;
beforeEach(async () => {
  state = await createOpenClawTestState({ label: "xai-auto-retirement" });
  clearPluginMetadataLifecycleCaches();
  await state.writeAuthProfiles({
    version: 1,
    profiles: {
      "xai:fixture": { type: "token", provider: "xai", token: "synthetic-subscription-token" },
    },
  });
  cfg = configForRoute("https://cli-chat-proxy.grok.com/v1");
  await state.writeConfig(cfg);
});
afterEach(async () => {
  clearPluginMetadataLifecycleCaches();
  await state.cleanup();
});

function configForRoute(baseUrl: string, models: ModelDefinitionConfig[] = []): OpenClawConfig {
  return {
    agents: {
      defaults: {
        workspace: state.workspaceDir,
        model: { primary: "xai/auto", fallbacks: ["xai/grok-4.3"] },
        models: { "xai/auto": { alias: "Grok", params: { temperature: 0.25 } } },
      },
      entries: { main: {} },
    },
    auth: { profiles: { "xai:fixture": { provider: "xai", mode: "token" } } },
    models: { providers: { xai: { baseUrl, api: "openai-responses", auth: "token", models } } },
    plugins: { allow: ["xai"], entries: { xai: { enabled: true } } },
  };
}

function resolver(options: Omit<Parameters<typeof createResolver>[0], "cfg" | "env"> = {}) {
  return createResolver({ cfg, env: state.env, ...options });
}

function session(sessionId: string): SessionEntry {
  return {
    sessionId,
    updatedAt: 1,
    providerOverride: "xai",
    modelOverride: "auto",
    authProfileOverride: "xai:fixture",
    authProfileOverrideSource: "user",
  };
}

it("repairs the subscription selector while preserving fallbacks and model settings", () => {
  const repaired = repairConfig(cfg, resolver());
  expect(repaired.config.agents?.defaults?.model).toEqual({
    primary: "xai/grok-4.7",
    fallbacks: ["xai/grok-4.3"],
  });
  const defaults = repaired.config.agents?.defaults;
  expect(defaults?.models?.["xai/grok-4.7"]?.params).toEqual({ temperature: 0.25 });
  expect(cfg.agents?.defaults?.model).toEqual({ primary: "xai/auto", fallbacks: ["xai/grok-4.3"] });
  const nextResolver = createResolver({ cfg: repaired.config, env: state.env });
  expect(repairConfig(repaired.config, nextResolver).changes).toEqual([]);
});

it("repairs a session override without changing its selected profile", () => {
  const entry = session("xai-upgrade-session");
  expect(repairSession(entry, "main", resolver(), "xai/grok-4.7", [])).toBe(true);
  expect(entry).toMatchObject({
    modelOverride: "grok-4.7",
    authProfileOverride: "xai:fixture",
    authProfileOverrideSource: "user",
  });
});

it("keeps a pending rollback when it replaces the retired model", () => {
  const modelFallback = createAgentPatchedSessionModelFallback({
    provider: "openai",
    model: "gpt-5.4",
    entry: {},
    ts: 1,
  });
  const entry: SessionEntry = { ...session("xai-pending-rollback"), modelFallback };
  expect(repairSession(entry, "main", resolver(), "xai/grok-4.7", [])).toBe(true);
  expect(entry).toMatchObject({ modelOverride: "grok-4.7", modelFallback });
});

it("preserves a custom endpoint's explicit auto model", async () => {
  cfg = configForRoute("https://custom-models.example/v1", [
    createTestModelDefinition("auto", {
      name: "Custom automatic model",
      contextWindow: 1024,
      maxTokens: 256,
    }),
  ]);
  await state.writeConfig(cfg);
  const resolve = resolver();
  expect(resolve({ modelRef: "xai/auto", agentId: "main" })).toEqual({ kind: "unchanged" });
  expect(repairConfig(cfg, resolve).config).toBe(cfg);
});

it("repairs an unpinned config for its declared owner without credentials", async () => {
  await state.writeAuthProfiles({ version: 1, profiles: {} });
  const warnings: string[] = [];
  const resolve = resolver({ warnings });
  expect(resolve({ modelRef: "xai/auto", agentId: "main" })).toEqual({
    kind: "replace",
    modelRef: "xai/grok-4.7",
    reason: "retirement",
    retirementScope: "owner",
  });
  expect(warnings).toEqual([]);
});

it("retains a missing pinned account instead of substituting the available profile", () => {
  const warnings: string[] = [];
  const resolve = resolver({ warnings });
  expect(
    resolve({
      modelRef: "xai/auto",
      agentId: "main",
      authProfileId: "xai:missing",
      authProfileSource: "user",
    }),
  ).toEqual({ kind: "unchanged" });
  expect(warnings).toEqual([expect.stringContaining("authentication route is unavailable")]);
});

it("keeps a pinned session when its successor is outside the allowed models", async () => {
  cfg.agents!.defaults!.modelPolicy = { allow: ["xai/auto"] };
  await state.writeConfig(cfg);
  const warnings: string[] = [];
  const entry = session("restricted-xai-session");
  const resolve = resolver({ warnings, checkModelPolicy: true });
  expect(repairSession(entry, "main", resolve, "xai/grok-4.7", warnings)).toBe(false);
  expect(entry).toMatchObject({ modelOverride: "auto", authProfileOverride: "xai:fixture" });
  expect(warnings).toEqual([expect.stringContaining("not permitted")]);
  const profileWarnings: string[] = [];
  const profileResolve = createResolver({
    cfg,
    env: { ...state.env, OPENCLAW_PROFILE: "work", OPENCLAW_CONTAINER_HINT: undefined },
    warnings: profileWarnings,
    checkModelPolicy: true,
  });
  expect(repairSession(entry, "main", profileResolve, "xai/grok-4.7", profileWarnings)).toBe(false);
  profileResolve({
    modelRef: "xai/auto",
    agentId: "main",
    authProfileId: "xai:missing",
    authProfileSource: "user",
  });
  expect(profileWarnings).toHaveLength(2);
  expect(
    profileWarnings.every((line) => line.includes("openclaw --profile work doctor --fix")),
  ).toBe(true);
});

it("removes a Decision selection its provider manifest retires", () => {
  const subq = fileURLToPath(new URL("../../../../extensions/subq", import.meta.url));
  const plugins = { load: { paths: [subq] }, entries: { subq: { enabled: true } } };
  const decision = { agents: { defaults: { decisionModel: "subq/subq-snap-preview" } }, plugins };
  const { config, changes } = repairConfig(
    decision,
    createResolver({ cfg: decision, env: state.env }),
  );
  expect(config.agents?.defaults).toEqual({});
  expect(changes).toEqual([
    'Removed retired agents.defaults.decisionModel "subq/subq-snap-preview"; decisions use the inherited Decision model, or stay off without one.',
  ]);
});

it("moves saved Nace Decision selections from retired Drex Max v1.1 to drex-max-v2.5", () => {
  const nace = fileURLToPath(new URL("../../../../extensions/nace", import.meta.url));
  const plugins = { load: { paths: [nace] }, entries: { nace: { enabled: true } } };
  const decision: OpenClawConfig = {
    agents: {
      defaults: { decisionModel: "nace/drex-max-v1.1" },
      entries: { reviewer: { decisionModel: "nace/drex-max-v1.1" } },
    },
    plugins,
  };
  const { config, changes } = repairConfig(
    decision,
    createResolver({ cfg: decision, env: state.env }),
  );
  expect(config.agents?.defaults?.decisionModel).toBe("nace/drex-max-v2.5");
  expect(config.agents?.entries?.reviewer?.decisionModel).toBe("nace/drex-max-v2.5");
  expect(changes).toHaveLength(2);
  expect(repairConfig(config, createResolver({ cfg: config, env: state.env })).changes).toEqual([]);
});
