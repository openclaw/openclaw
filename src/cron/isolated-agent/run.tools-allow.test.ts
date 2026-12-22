import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../../agents/test-helpers/fast-coding-tools.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  clearActiveRuntimeWebToolsMetadata,
  setActiveRuntimeWebToolsMetadata,
} from "../../secrets/runtime-web-tools-state.js";
import type { CronStoredJob } from "../types.js";
import { makeIsolatedAgentParamsFixture } from "./job-fixtures.js";
import { setupRunCronIsolatedAgentTurnSuite } from "./run.suite-helpers.js";
import {
  acquirePreparedModelRuntimeMock,
  resolveCronDeliveryPlanMock,
  resolveDeliveryTargetMock,
  callGatewayMock,
  hasUsableWebSearchProviderMock,
  loadModelCatalogMock,
  loadRunCronIsolatedAgentTurn,
  mockRunCronFallbackPassthrough,
  resolveConfiguredModelRefMock,
  runEmbeddedAgentMock,
  runWithModelFallbackMock,
} from "./run.test-harness.js";

const runCronIsolatedAgentTurn = await loadRunCronIsolatedAgentTurn();
const options = { timeout: 300_000 };
const command = "Command to run:\n- command: python3 scripts/check_mail.py";
const policy: NonNullable<CronStoredJob["scheduledToolPolicy"]> = {
  version: 1,
  mode: "account",
  ownerSessionKey: "agent:main:whatsapp:group:team",
  ownerAccountId: "default",
};

function runTurn(
  toolsAllow: string[],
  payload: Partial<Extract<CronStoredJob["payload"], { kind: "agentTurn" }>> = {},
  job: Partial<CronStoredJob> = {},
  cfg: OpenClawConfig = {},
) {
  return runCronIsolatedAgentTurn(
    makeIsolatedAgentParamsFixture({
      cfg,
      message: "check allowed tools",
      sessionKey: "cron:tools-allow",
      job: {
        id: "tools-allow",
        name: "Tools Allow",
        schedule: { kind: "every", everyMs: 60_000 },
        sessionTarget: "isolated",
        delivery: { mode: "none" },
        owner: { agentId: "main", sessionKey: policy.ownerSessionKey, accountId: "default" },
        scheduledToolPolicy: policy,
        toolsAllowProvenance: {
          version: 1,
          source: "final-executable-surface",
          callerOrigin: { kind: "external", channel: "whatsapp" },
        },
        payload: { kind: "agentTurn", message: "check allowed tools", toolsAllow, ...payload },
        ...job,
      },
    }),
  );
}

describe("runCronIsolatedAgentTurn toolsAllow", () => {
  setupRunCronIsolatedAgentTurnSuite({ fast: true });
  beforeEach(() => {
    clearActiveRuntimeWebToolsMetadata();
    mockRunCronFallbackPassthrough();
  });
  afterEach(clearActiveRuntimeWebToolsMetadata);

  it("keeps accountless legacy jobs on the sender-policy path", options, async () => {
    await runTurn(["cron"], {}, { owner: { agentId: "main", sessionKey: policy.ownerSessionKey } });
    const call = runEmbeddedAgentMock.mock.calls[0]?.[0];
    expect(call).toBeDefined();
    expect(call.toolsAllow).toEqual(["cron"]);
    expect(call.prompt).toContain("record_result");
    expect(call.scheduledToolPolicy).toBeUndefined();
  });

  it.each(["knowledge:scribe:conversations", "unrelated-daily-report"])(
    "scopes a detached run by its stored declaration (%s), never its name, message or tool cap",
    options,
    async (declarationKey) => {
      const scribe = declarationKey === "knowledge:scribe:conversations";
      await runTurn(
        ["read"],
        { message: scribe ? "Edited run instructions" : "Use knowledge_plan_conversations" },
        {
          declarationKey,
          name: scribe ? "Renamed automation" : "Knowledge scribe · Learn from conversations",
        },
      );
      const call = runEmbeddedAgentMock.mock.calls[0]?.[0];
      expect(call?.toolsAllow).toEqual(["read"]);
      expect(call?.toolBindings).toEqual(
        scribe ? { knowledge_scribe: "conversations" } : undefined,
      );
    },
  );

  it("preserves local provenance for scheduled message tools", options, async () => {
    await runTurn(
      ["message"],
      { toolsAllowIsDefault: true },
      {
        toolsAllowProvenance: {
          version: 1,
          source: "final-executable-surface",
          callerOrigin: { kind: "local" },
        },
      },
    );
    expect(runEmbeddedAgentMock.mock.calls[0]?.[0]?.scheduledToolPolicy).toEqual({
      ...policy,
      ownerOrigin: { kind: "local" },
    });
  });

  it("runs a command prompt from an automatic snapshot without shell tools", options, async () => {
    const result = await runTurn(["message", "read"], {
      toolsAllowIsDefault: true,
      message: command,
    });
    expect(result.status).toBe("ok");
    const call = runEmbeddedAgentMock.mock.calls[0]?.[0];
    expect(call.toolsAllow).toEqual(["*"]);
    expect(call.prompt).toContain("record_result");
  });

  it.each([
    { label: "runs with its owner's tools", job: {}, expected: ["*"] },
    {
      label: "keeps its list without a valid owner policy",
      job: { owner: { agentId: "main", sessionKey: policy.ownerSessionKey } },
      expected: ["message", "read"],
    },
    {
      label: "keeps its list behind a condition trigger",
      job: { trigger: { script: "return { fire: true }" } },
      expected: ["message", "read"],
    },
  ])("an automatic creator snapshot $label", options, async ({ job, expected }) => {
    await runTurn(["message", "read"], { toolsAllowIsDefault: true }, job);
    expect(runEmbeddedAgentMock.mock.calls[0]?.[0]?.toolsAllow).toEqual(expected);
  });

  it.each([
    ["unavailable shell tools", ["terminal", "node_exec", "node_process"]],
    ["a blank entry", [" "]],
  ])(
    "rejects command prompts with %s before model execution",
    options,
    async (_label, toolsAllow) => {
      const result = await runTurn(toolsAllow, { message: `${command}\n- workdir: /srv/openclaw` });
      expect(result).toMatchObject({
        status: "error",
        admissionDisposition: "rejected",
        error: expect.stringContaining(
          "openclaw automations edit tools-allow --tools exec,process",
        ),
        diagnostics: {
          summary: expect.stringContaining("No command was executed"),
          entries: [expect.objectContaining({ source: "cron-preflight", severity: "error" })],
        },
      });
      expect(runEmbeddedAgentMock).not.toHaveBeenCalled();
      expect(resolveConfiguredModelRefMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    { toolsAllow: ["exec", "read"], message: `${command}\n- workdir: /srv/openclaw` },
    { toolsAllow: ["process"], message: command },
  ])(
    "runs command prompts with the account-bound cap $toolsAllow",
    options,
    async ({ toolsAllow, message }) => {
      const result = await runTurn(toolsAllow, { message });
      expect(result.status).toBe("ok");
      expect(runEmbeddedAgentMock).toHaveBeenCalledTimes(1);
      const call = runEmbeddedAgentMock.mock.calls[0]?.[0];
      expect(call.jobId).toBe("tools-allow");
      expect(call.toolsAllow).toEqual(toolsAllow);
      expect(call.prompt).toContain("NO_REPLY");
      expect(call.prompt).not.toContain("record_result");
      expect(call.scheduledToolPolicy).toEqual({
        ...policy,
        ownerOrigin: { kind: "external", channel: "whatsapp" },
      });
    },
  );

  it(
    "finishes an exec-only quiet check without requesting outcome recording",
    options,
    async () => {
      runEmbeddedAgentMock.mockResolvedValueOnce({
        payloads: [{ text: "NO_REPLY" }],
        meta: { terminalReply: { disposition: "silent" } },
      });
      const result = await runTurn(["exec"], { message: command });
      expect(result.status).toBe("ok");
      expect(result.delivered).not.toBe(true);
      expect(runEmbeddedAgentMock).toHaveBeenCalledTimes(1);
      const call = runEmbeddedAgentMock.mock.calls[0]?.[0];
      expect(call.toolsAllow).toEqual(["exec"]);
      expect(call.prompt).toContain("reply with exactly NO_REPLY");
      expect(call.prompt).toContain("return the requested report even when nothing changed");
      expect(call.prompt).toContain("Do not return NO_REPLY for a required report");
      expect(call.prompt).not.toContain("record_result");
    },
  );

  it("joins diagnostic reads before disposing a failed delivery preparation", options, async () => {
    const diagnostics = Promise.withResolvers<boolean>();
    const delivery = Promise.withResolvers<never>();
    void delivery.promise.catch(() => {});
    hasUsableWebSearchProviderMock.mockReturnValueOnce(diagnostics.promise);
    resolveCronDeliveryPlanMock.mockReturnValue({
      mode: "announce",
      requested: true,
      channel: "messagechat",
      to: "test-target",
    });
    resolveDeliveryTargetMock.mockReturnValueOnce(delivery.promise);
    const acquire = acquirePreparedModelRuntimeMock.getMockImplementation()!;
    const dispose = vi.fn<() => Promise<void>>();
    acquirePreparedModelRuntimeMock.mockImplementationOnce(async (...args) => {
      const lease = await acquire(...args);
      dispose.mockImplementation(() => lease[Symbol.asyncDispose]());
      return { ...lease, [Symbol.asyncDispose]: dispose };
    });
    let settled = false;
    const running = runTurn(["web_search"]).then(
      (result) => {
        settled = true;
        return result;
      },
      (error: unknown) => {
        settled = true;
        return error;
      },
    );
    const failure = new Error("delivery preparation failed");
    try {
      await vi.waitFor(() => expect(hasUsableWebSearchProviderMock).toHaveBeenCalled());
      await vi.waitFor(() => expect(resolveDeliveryTargetMock).toHaveBeenCalled());
      delivery.reject(failure);
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(settled).toBe(false);
      expect(dispose).not.toHaveBeenCalled();
      expect(runEmbeddedAgentMock).not.toHaveBeenCalled();
      diagnostics.resolve(false);
      expect(await running).toBe(failure);
      expect(dispose).toHaveBeenCalledOnce();
    } finally {
      diagnostics.resolve(false);
      delivery.reject(failure);
      await running;
    }
  });

  it("uses the prepared plugin-scoped web search provider", options, async () => {
    setActiveRuntimeWebToolsMetadata({
      search: {
        providerSource: "auto-detect",
        selectedProvider: "brave",
        selectedProviderKeySource: "config",
        diagnostics: [],
      },
      fetch: { providerSource: "none", diagnostics: [] },
      diagnostics: [],
    });
    const result = await runTurn(
      ["web_search"],
      {},
      {},
      {
        plugins: {
          entries: {
            brave: { enabled: true, config: { webSearch: { apiKey: "token-oversized" } } },
          },
        },
      },
    );
    expect(result.status).toBe("ok");
    expect(result.diagnostics).toBeUndefined();
    expect(hasUsableWebSearchProviderMock).toHaveBeenCalledWith(
      expect.objectContaining({
        agentDir: "/tmp/agent-dir",
        runtimeWebSearch: expect.objectContaining({ selectedProvider: "brave" }),
      }),
    );
  });

  it("does not warn when native web_search supplies the tool", options, async () => {
    resolveConfiguredModelRefMock.mockReturnValue({ provider: "gateway", model: "gpt-5.5" });
    loadModelCatalogMock.mockResolvedValue([
      { id: "gpt-5.5", name: "GPT-5.5", provider: "gateway", api: "openai-chatgpt-responses" },
    ]);
    const result = await runTurn(
      ["web_search"],
      {},
      {},
      {
        tools: {
          web: {
            search: { enabled: true, openaiCodex: { enabled: true, mode: "cached" } },
          },
        },
      },
    );
    expect(result.status).toBe("ok");
    expect(result.diagnostics).toBeUndefined();
  });

  it("does not warn about web_search recorded in an automatic snapshot", options, async () => {
    const result = await runTurn(
      ["read", "web_search"],
      { toolsAllowIsDefault: true },
      { trigger: { script: "return { fire: true }" } },
    );
    expect(result.status).toBe("ok");
    expect(result.diagnostics).toBeUndefined();
  });

  it("keeps missing web_search provider diagnostics when the run aborts", options, async () => {
    runWithModelFallbackMock.mockResolvedValueOnce({
      result: { result: { payloads: [], meta: { aborted: true, agentMeta: {} } } },
      provider: "openai",
      model: "gpt-5.4",
      attempts: [],
    });
    const result = await runTurn(["web_search"], {}, { deleteAfterRun: true });
    expect(result).toMatchObject({ status: "error", error: "cron isolated agent run aborted" });
    expect(callGatewayMock).toHaveBeenCalledTimes(1);
    expect(result.diagnostics?.entries.map((entry) => entry.message)).toEqual([
      "web_search tool requested in toolsAllow but no web search provider is selected. Configure one with: openclaw configure --section web, or set tools.web.search.provider.",
      "cron isolated agent run aborted",
    ]);
    expect(result.diagnostics?.entries[0]).toMatchObject({
      source: "cron-preflight",
      severity: "warn",
      toolName: "web_search",
      ts: expect.any(Number),
    });
  });
});
