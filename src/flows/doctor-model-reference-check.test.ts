import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { applyCliProfileEnv } from "../cli/profile.js";
import { UTILITY_MODEL_NOT_OFFERED_NOTE } from "../commands/models/list.status-utility.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import * as gateway from "../gateway/call.js";
import { loadParsedDotEnvFiles } from "../infra/dotenv-global-core.js";
import * as gatewayLock from "../infra/gateway-lock.js";
import { setCurrentPluginMetadataSnapshot } from "../plugins/current-plugin-metadata.test-support.js";
import { resolveInstalledPluginIndexPolicyHash } from "../plugins/installed-plugin-index-policy.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { modelReferenceCheck } from "./doctor-model-reference-check.js";

afterEach(() => vi.restoreAllMocks());
beforeEach(() => {
  vi.spyOn(gateway, "isImplicitLocalGatewayTarget").mockResolvedValue(true);
  vi.spyOn(gatewayLock, "readActiveGatewayLockIdentity").mockResolvedValue({
    pid: 123,
    port: 19568,
    createdAt: "fixture",
  });
});
const detect = (cfg: OpenClawConfig, env?: NodeJS.ProcessEnv) =>
  modelReferenceCheck.detect({
    mode: "lint",
    env,
    cfg,
    runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
  });

it.each(["published", "other-provider", "offline"])(
  "checks runtime-only models against the selected Gateway (%s)",
  async (catalogState) => {
    const call = vi.spyOn(gateway, "callGateway");
    if (catalogState === "offline") {
      call.mockRejectedValue(new Error("Gateway offline"));
    } else {
      call.mockResolvedValue({
        models: [
          {
            provider: catalogState === "published" ? "google" : "ollama",
            id: "doctor-runtime-only-fixture",
            name: "Runtime model",
          },
        ],
      });
    }
    const ref = "google/doctor-runtime-only-fixture";
    const typo = "google/doctor-runtime-only-fixtur";
    const findings = await detect(
      { agents: { defaults: { imageModel: { primary: ref, fallbacks: [typo] } } } },
      {},
    );
    expect(findings.map((finding) => finding.target)).toEqual(
      catalogState === "published" ? [typo] : [ref, typo],
    );
  },
);

it("reports model findings on a multi-agent roster without a system agent", async () => {
  vi.spyOn(gateway, "callGateway").mockResolvedValue({
    models: [],
    utilityModel: { modelRef: "doctor-missing-provider/primary", source: "provider-default" },
    providerOutcomes: [{ provider: "xai", profileId: "xai:work", status: "auth-rejected" }],
  });
  const ref = "doctor-missing-provider/primary";
  const findings = await detect({
    agents: {
      ownership: "explicit",
      entries: { main: {}, ops: {} },
      defaults: { model: ref },
    },
  });
  expect(findings).toEqual([
    expect.objectContaining({
      severity: "warning",
      target: ref,
      message: expect.stringContaining("unknown provider"),
    }),
    expect.objectContaining({
      severity: "warning",
      target: "xai",
      message: expect.stringContaining("authentication was rejected"),
    }),
  ]);
});

it("uses only prepared Gateway warnings in Doctor", async () => {
  vi.mocked(gateway.isImplicitLocalGatewayTarget).mockResolvedValue(false);
  const call = vi.spyOn(gateway, "callGateway").mockResolvedValue({
    models: [],
    providerOutcomes: [
      { provider: "ollama", status: "ready", unlistedConfiguredModelIds: ["qwen3:8bb"] },
      { provider: "xai", profileId: "xai:work", status: "auth-rejected" },
      { provider: "offline", status: "unavailable" },
      { provider: "ollama", status: "unavailable" },
    ],
  });
  const findings = await detect({
    gateway: { mode: "remote", remote: { url: "wss://selected-gateway.example" } },
    models: {
      providers: {
        ollama: { baseUrl: "http://127.0.0.1:11599", models: [] },
        xai: { baseUrl: "https://api.x.ai/v1", models: [] },
      },
    },
  });
  expect(findings).toHaveLength(4);
  expect(findings[0]).toMatchObject({
    target: "ollama/qwen3:8bb",
    severity: "warning",
    fixHint: expect.stringContaining("Pull or download it on that server"),
  });
  expect(findings[1]).toMatchObject({
    checkId: "core/doctor/model-references",
    severity: "warning",
    target: "xai",
    message: "Model discovery authentication was rejected for xai (profile xai:work).",
    fixHint:
      "Open Models in the Control UI to check sign-in and catalog access, then run openclaw models list --refresh.",
  });
  expect(findings[2]).toMatchObject({
    checkId: "core/doctor/model-references",
    severity: "info",
    target: "offline",
    message: "Model discovery is unavailable for offline.",
    fixHint:
      "Check provider credentials and models.providers.offline.baseUrl on the selected Gateway, then run openclaw models list --refresh.",
  });
  expect(findings[3]).toMatchObject({
    checkId: "core/doctor/model-references",
    severity: "info",
    target: "ollama",
    message: "Model discovery is unavailable for ollama.",
    fixHint:
      "Check provider credentials and models.providers.ollama.baseUrl on the selected Gateway, then run openclaw models list --refresh.",
  });
  expect(call).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      method: "models.list",
      sharedStateMode: "read-only",
      params: {
        view: "all",
        includeDetails: true,
        includeDefaultModels: true,
        preparedOnly: true,
      },
    }),
  );
});

it("notes when the Gateway substituted the main model for an unoffered utility model", async () => {
  const cfg: OpenClawConfig = { agents: { defaults: { model: "fixture/primary" } } };
  setCurrentPluginMetadataSnapshot(
    createPluginMetadataSnapshotFixture(
      {
        plugins: [
          {
            id: "fixture",
            modelCatalog: {
              providers: { fixture: { defaultUtilityModel: "small", models: [{ id: "small" }] } },
            },
          },
        ],
      },
      resolveInstalledPluginIndexPolicyHash(cfg),
    ),
    { config: cfg },
  );
  try {
    vi.spyOn(gateway, "callGateway").mockResolvedValue({
      models: [],
      utilityModel: { modelRef: "fixture/primary", source: "provider-default" },
    });
    expect(await detect(cfg)).toContainEqual(
      expect.objectContaining({ severity: "info", message: UTILITY_MODEL_NOT_OFFERED_NOTE }),
    );
  } finally {
    setCurrentPluginMetadataSnapshot(undefined);
  }
});

it("does not execute Gateway secret providers without Doctor's allow-exec opt-in", async () => {
  const call = vi.spyOn(gateway, "callGateway").mockResolvedValue({ models: [] });
  const findings = await detect(
    {
      gateway: {
        auth: {
          mode: "token",
          token: { source: "exec", provider: "fixture", id: "gateway-token" },
        },
      },
    },
    {},
  );
  expect(call).not.toHaveBeenCalled();
  expect(findings).toContainEqual(
    expect.objectContaining({ severity: "info", fixHint: expect.stringContaining("--allow-exec") }),
  );
});

it("keeps the selected config or container in the legacy model migration hint", async () => {
  vi.spyOn(gateway, "callGateway").mockResolvedValue({ models: [] });
  const cfg: OpenClawConfig = {
    agents: { defaults: { model: "openai-codex/gpt-5.6-sol" } },
  };
  const work = { OPENCLAW_PROFILE: "work" };
  const ambient = { ...work };
  const explicitWork = {};
  const explicitDefault = { ...work };
  applyCliProfileEnv({ profile: "work", env: explicitWork });
  applyCliProfileEnv({ profile: "default", env: explicitDefault });
  for (const env of [ambient, explicitWork, explicitDefault]) {
    loadParsedDotEnvFiles(
      [{ filePath: ".env", entries: [{ key: "OPENCLAW_CONFIG_PATH", value: "custom.json" }] }],
      env,
    );
  }
  for (const [env, command] of [
    [work, "openclaw --profile work doctor --fix"],
    [{ OPENCLAW_PROFILE: "default" }, "openclaw --profile default doctor --fix"],
    [ambient, "openclaw doctor --fix"],
    [{ ...work, OPENCLAW_STATE_DIR: "custom-state" }, "openclaw doctor --fix"],
    [explicitWork, "openclaw --profile work doctor --fix"],
    [explicitDefault, "openclaw --profile default doctor --fix"],
    [{ ...ambient, OPENCLAW_CONTAINER_HINT: "demo" }, "openclaw --container demo doctor --fix"],
    [{}, "openclaw doctor --fix"],
  ] as const) {
    const findings = await detect(cfg, env);
    expect(findings).toContainEqual(
      expect.objectContaining({
        target: "openai-codex/gpt-5.6-sol",
        fixHint: `Run \`${command}\` to migrate this model reference to "openai/gpt-5.6-sol".`,
      }),
    );
  }
});
