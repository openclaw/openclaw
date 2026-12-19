import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { GatewayClientRequestError } from "../../packages/gateway-client/src/request-error.js";
import { upsertAcpSessionMeta } from "../acp/runtime/session-meta.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/config.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.js";
import { enforceSqliteSessionHistoryDiskBudget } from "../config/sessions/session-history-eviction.js";
import { resolveMaintenanceConfig } from "../config/sessions/store-maintenance-runtime.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { sessionsCommand } from "./sessions.js";
import { createCapturingTestRuntime } from "./test-runtime-config-helpers.js";

const gatewayOwner = { pid: 123, port: 19461, createdAt: "fixture" };
const catalogState = vi.hoisted(() => ({
  callGateway: vi.fn<typeof import("../gateway/call.js").callGateway>(),
  readActiveGatewayLockIdentity:
    vi.fn<typeof import("../infra/gateway-lock.js").readActiveGatewayLockIdentity>(),
}));
// mock-isolation: Supply the admitted Gateway identity and its catalog without a live Gateway.
vi.mock("../gateway/call.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/call.js")>()),
  callGateway: catalogState.callGateway,
  isImplicitLocalGatewayTarget: vi.fn(async () => true),
}));
vi.mock("../infra/gateway-lock.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/gateway-lock.js")>()),
  readActiveGatewayLockIdentity: catalogState.readActiveGatewayLockIdentity,
}));

const model = "gpt-5.3-codex";
const modelProvider = "microsoft-foundry";
const cfg: OpenClawConfig = {
  agents: {
    ownership: "explicit",
    entries: { copilot: {}, reviewer: {} },
    defaults: {
      model: { primary: `${modelProvider}/${model}` },
      models: { [`${modelProvider}/${model}`]: { agentRuntime: { id: "openclaw" } } },
    },
  },
};
type SessionRow = {
  agentId: string;
  model: string;
  modelProvider: string;
  acpRuntime: boolean;
  contextTokens: number | null;
};
afterEach(() => {
  clearRuntimeConfigSnapshot();
  catalogState.callGateway.mockReset();
  catalogState.readActiveGatewayLockIdentity.mockReset();
});

it("asks the Gateway catalog only for providers that own one", () =>
  withOpenClawTestState({ label: "acp-catalog", layout: "state-only" }, async (state) => {
    setRuntimeConfigSnapshot(cfg);
    catalogState.readActiveGatewayLockIdentity.mockResolvedValue(gatewayOwner);
    catalogState.callGateway.mockResolvedValue({ models: [] });
    const acpOwner = {
      agentId: "copilot",
      sessionKey: "agent:copilot:acp:current-session",
      storePath: path.join(state.agentDir("copilot"), "openclaw-agent.sqlite"),
    };
    const ordinaryOwner = {
      agentId: "reviewer",
      sessionKey: "agent:reviewer:main",
      storePath: path.join(state.agentDir("reviewer"), "openclaw-agent.sqlite"),
    };
    replaceSessionEntrySync(acpOwner, { sessionId: "copilot-session", updatedAt: Date.now() });
    replaceSessionEntrySync(ordinaryOwner, {
      sessionId: "reviewer-session",
      model,
      modelProvider,
      updatedAt: Date.now() - 60_000,
    });
    await upsertAcpSessionMeta({
      ...acpOwner,
      cfg,
      mutate: () => ({
        backend: "copilot",
        agent: "copilot",
        runtimeSessionName: "copilot-runtime-session",
        mode: "persistent",
        state: "idle",
        lastActivityAt: Date.now(),
      }),
    });
    const errors: string[] = [];
    const readSessions = async () => {
      const { runtime, logs } = createCapturingTestRuntime();
      runtime.error = runtime.exit = (value: unknown) => {
        errors.push(String(value));
        throw new Error(`Unexpected runtime failure: ${String(value)}`);
      };
      await sessionsCommand({ json: true, allAgents: true }, runtime);
      return (JSON.parse(logs.join("\n")) as { sessions: SessionRow[] }).sessions;
    };
    try {
      const rows = await readSessions();
      const acpRow = rows.find((row) => row.agentId === "copilot");
      expect(acpRow).toMatchObject({
        model: "copilot-acp",
        modelProvider: "acpx",
        acpRuntime: true,
        contextTokens: null,
      });
      expect(rows.find((row) => row.agentId === "reviewer")).toMatchObject({
        model,
        modelProvider,
        acpRuntime: false,
      });
      expect(errors).toEqual([]);
      expect(catalogState.callGateway).toHaveBeenCalledOnce();
      expect(catalogState.callGateway).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "models.list",
          params: expect.objectContaining({ provider: modelProvider }),
        }),
      );
    } finally {
      const maintenance = resolveMaintenanceConfig();
      await Promise.all(
        [acpOwner, ordinaryOwner].map((owner) =>
          enforceSqliteSessionHistoryDiskBudget({ ...owner, mode: maintenance.mode, maintenance }),
        ),
      );
    }
  }));

it.each([
  {
    name: "does not blame the Gateway when it rejects an unknown provider",
    error: new GatewayClientRequestError({
      code: "INVALID_REQUEST",
      message: 'Unknown model catalog provider "removed-provider".',
      details: { code: "UNKNOWN_MODEL_PROVIDER" },
    }),
    warnings: [],
  },
  {
    name: "warns when the Gateway rejects the catalog request for another reason",
    error: new GatewayClientRequestError({
      code: "INVALID_REQUEST",
      message: "invalid models.list params",
    }),
    warnings: [expect.stringContaining("Could not read the active Gateway model catalog")],
  },
  {
    name: "warns when the Gateway connection fails",
    error: new Error("gateway closed"),
    warnings: [expect.stringContaining("Could not read the active Gateway model catalog")],
  },
])("$name", ({ error, warnings }) =>
  withOpenClawTestState({ label: "catalog-failure", layout: "state-only" }, async (state) => {
    setRuntimeConfigSnapshot(cfg);
    catalogState.readActiveGatewayLockIdentity.mockResolvedValue(gatewayOwner);
    catalogState.callGateway.mockRejectedValue(error);
    const owner = {
      agentId: "reviewer",
      sessionKey: "agent:reviewer:main",
      storePath: path.join(state.agentDir("reviewer"), "openclaw-agent.sqlite"),
    };
    replaceSessionEntrySync(owner, {
      sessionId: "reviewer-session",
      model: "retired-model",
      modelProvider: "removed-provider",
      updatedAt: Date.now(),
    });
    const { runtime, logs, errors } = createCapturingTestRuntime();
    try {
      await sessionsCommand({ json: true, allAgents: true }, runtime);
      const { sessions } = JSON.parse(logs.join("\n")) as { sessions: SessionRow[] };
      expect(sessions).toMatchObject([
        { model: "retired-model", modelProvider: "removed-provider", contextTokens: null },
      ]);
      expect(catalogState.callGateway).toHaveBeenCalledOnce();
      expect(errors).toEqual(warnings);
    } finally {
      const maintenance = resolveMaintenanceConfig();
      await enforceSqliteSessionHistoryDiskBudget({
        ...owner,
        mode: maintenance.mode,
        maintenance,
      });
    }
  }),
);
