import fs from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockClaudeManagedSettings } from "../../../test/helpers/claude-managed-settings.js";
import {
  loadSessionEntryReadOnly,
  patchSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { prepareSystemAgentRunAdmission } from "../admitted-run-context.js";
import { testing as cliBackendsTesting } from "../cli-backends.test-support.js";
import {
  buildDefaultTestCliBackend,
  createCliRunnerPrepareFixture,
  createTestMcpLoopbackServer,
} from "../cli-runner.test-helpers.js";
import { SessionManager } from "../sessions/session-manager.js";
import { admitCliHistoryAccount } from "./history-boundary.js";
import {
  mockCliMcpPreparation,
  createJsonlStdinBackendConfig,
  setRawCliBackendForPrepareTest,
} from "./prepare-mcp.test-support.js";
import { prepareCliRunContext } from "./prepare.js";
import { resetCliRunnerPrepareTestDeps } from "./prepare.test-support.js";

// mock-isolation: preparation here needs an empty runtime config, not the host's.
vi.mock("../../config/config.js", async () => ({
  getRuntimeConfig: vi.fn(() => ({})),
  resolveGatewayPort: (await import("../../config/paths.js")).resolveGatewayPort,
}));
// mock-isolation: no sandbox may be provisioned for the temp workspace.
vi.mock("../sandbox.js", () => ({ ensureSandboxWorkspaceForSession: vi.fn(async () => null) }));
// mock-isolation: no global hook runner may observe or alter the prepared run.
vi.mock("../../plugins/hook-runner-global.js", () => ({ getGlobalHookRunner: vi.fn(() => null) }));

const attestNativeLogin: OpenClawConfig = {
  plugins: { entries: { anthropic: { config: { historyRecovery: { attestNativeLogin: true } } } } },
};

describe("native Claude login history on preparation", () => {
  let fixture: ReturnType<typeof createCliRunnerPrepareFixture>;
  const login = (expiresAt = Date.parse("2030-01-01T00:00:00Z"), account = "account-a") => {
    const dir = path.join(fixture.session.dir, "claude-config");
    const writeJson = (name: string, value: unknown) =>
      fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
    vi.stubEnv("CLAUDE_CONFIG_DIR", dir);
    fs.mkdirSync(dir, { recursive: true });
    fs.rmSync(path.join(dir, ".credentials.json"), { force: true });
    writeJson(".claude.json", { oauthAccount: { accountUuid: `uuid:${account}` } });
    writeJson(".credentials.json", {
      claudeAiOauth: { accessToken: `synthetic-token-for-uuid:${account}-${expiresAt}`, expiresAt },
    });
  };
  const profile = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const bearer = new Headers(init?.headers).get("authorization") ?? "";
    const match = /^Bearer synthetic-token-for-(.+)-[^-]+$/u.exec(bearer);
    return match
      ? Response.json({ account: { uuid: match[1] }, organization: { uuid: "org" } })
      : new Response("{}", { status: 401 });
  });

  beforeEach(() => {
    vi.stubGlobal("fetch", profile);
    setRawCliBackendForPrepareTest({
      ...buildDefaultTestCliBackend(),
      id: "claude-cli",
      pluginId: "anthropic",
      authEpochMode: "profile-only",
      autoSelectAuthProfile: false,
      config: {
        ...createJsonlStdinBackendConfig("claude"),
        reseedFromRawTranscriptWhenUncompacted: true,
      },
    });
    mockCliMcpPreparation({
      getActiveMcpLoopbackRuntime: vi.fn(() => undefined),
      ensureMcpLoopbackServer: vi.fn(createTestMcpLoopbackServer),
      resolveMcpLoopbackPolicyTools: vi.fn(() => ({ agentId: "main", tools: [] })),
      resolveMcpLoopbackScopedTools: vi.fn(() => ({ agentId: "main", tools: [] })),
    });
    fixture = createCliRunnerPrepareFixture((params) =>
      prepareCliRunContext({ skillsSnapshot: { prompt: "", skills: [] }, ...params }),
    );
    mockClaudeManagedSettings(path.join(fixture.session.dir, "managed"));
  });

  afterEach(async () => {
    await fixture.settle();
    cliBackendsTesting.resetDepsForTest();
    resetCliRunnerPrepareTestDeps();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await fixture.cleanup();
  });

  async function prepareAfterTurn({
    nextConfig = attestNativeLogin,
    expiresAt,
    firstConfig = attestNativeLogin,
    forkAccount,
  }: {
    nextConfig?: OpenClawConfig;
    expiresAt?: number;
    firstConfig?: OpenClawConfig;
    forkAccount?: string;
  } = {}) {
    const { dir, sessionTarget } = fixture.session;
    const runId = "native-history-run";
    const params = {
      runId,
      provider: "claude-cli",
      model: "sonnet",
      sessionKey: sessionTarget.sessionKey,
    };
    await patchSessionEntryCore(sessionTarget, (entry) => ({ ...entry, activeWriterRunId: runId }));
    const admission = prepareSystemAgentRunAdmission({}, runId, "main", "native-history");
    try {
      login();
      const admitted = await admitCliHistoryAccount(
        {
          admittedRunContext: await admission.admit("embedded"),
          ...params,
          config: firstConfig,
          agentDir: path.join(dir, "agents", "main", "agent"),
          prompt: "seed",
          workspaceDir: dir,
          timeoutMs: 1000,
          sessionId: sessionTarget.sessionId,
          sessionFile: sessionTarget.sessionKey,
          sessionTarget,
        },
        { preparedBackend: { backend: { command: "claude" } } },
      );
      expect(admitted?.replaysHistory).toBe(true);
      fixture.appendTranscript({
        id: "prior",
        parentId: null,
        timestamp: "2020-01-01T00:00:00.000Z",
        message: { role: "user", content: "native canary", timestamp: 1 },
      });
      const sessionManager = forkAccount ? SessionManager.inMemory(dir) : undefined;
      if (sessionManager) {
        await sessionManager.appendMessageAsync({
          role: "user",
          content: "native canary",
          timestamp: 1,
        });
      }
      login(expiresAt, forkAccount);
      profile.mockClear();
      const context = await fixture.prepare({
        config: nextConfig,
        ...params,
        preparedRunAdmission: admission,
        ...(sessionManager
          ? {
              sessionManager,
              cliForkHistorySource: expectDefined(
                loadSessionEntryReadOnly(sessionTarget),
                "source session",
              ),
              controlOperation: "fork" as const,
              cliSessionBinding: { sessionId: "native-session" },
              forkCliSessionOnResume: true,
              cliSessionResumeAt: "native-reply",
            }
          : {}),
      });
      await context.preparedBackend.cleanup?.();
      return context;
    } finally {
      admission.close();
    }
  }

  it("seeds saved history for the same native login with no auth profile", async () => {
    const context = await prepareAfterTurn();
    expect(context.cliHistoryAdmission?.replaysHistory).toBe(true);
    expect(context.openClawHistoryPrompt).toContain("native canary");
  });

  it("seeds saved history for a native login that was never identified", async () => {
    const context = await prepareAfterTurn({ nextConfig: {}, firstConfig: {} });
    expect(context.cliHistoryAdmission?.replaysHistory).toBe(true);
    expect(context.openClawHistoryPrompt).toContain("native canary");
    expect(profile).not.toHaveBeenCalled();
  });

  it("never sends the native token to Anthropic unless the operator opted in", async () => {
    const context = await prepareAfterTurn({
      nextConfig: {},
      expiresAt: Date.parse("2031-01-01T00:00:00Z"),
    });
    expect(context.cliHistoryAdmission?.replaysHistory).toBe(false);
    expect(context.openClawHistoryPrompt).toBeUndefined();
    expect(profile).not.toHaveBeenCalled();
  });

  it("keeps a native fork on its attested account without a saved profile", async () => {
    const context = await prepareAfterTurn({ forkAccount: "account-a" });
    expect(context.cliHistoryAdmission?.replaysHistory).toBe(true);
    expect(context.reusableCliSession).toEqual({ mode: "reuse", sessionId: "native-session" });
    expect(context.effectiveAuthProfileId).toBeUndefined();
  });

  it.each([
    { account: "account-b", config: attestNativeLogin },
    { account: "account-a", config: {} },
  ])(
    "refuses a native fork when its current account cannot read the history ($account)",
    async ({ account, config }) => {
      await expect(
        prepareAfterTurn({ forkAccount: account, nextConfig: config }),
      ).rejects.toMatchObject({
        name: "AgentHarnessPreflightError",
        userMessage: expect.stringContaining("Start a new chat"),
      });
    },
  );
});
