import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockClaudeManagedSettings } from "../../../test/helpers/claude-managed-settings.js";
import type { CliSessionBinding, SessionEntry } from "../../config/sessions.js";
import { patchSessionEntryCore } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { prepareSystemAgentRunAdmission } from "../admitted-run-context.js";
import { testing as cliBackendsTesting } from "../cli-backends.test-support.js";
import {
  buildDefaultTestCliBackend,
  createCliRunnerPrepareFixture,
  createTestMcpLoopbackServer,
} from "../cli-runner.test-helpers.js";
import { getCliSessionBinding, setCliSessionBinding } from "../cli-session.js";
import { SessionManager } from "../sessions/session-manager.js";
import { makeAgentUserMessage } from "../test-helpers/agent-message-fixtures.js";
import { buildCliSessionBinding } from "./cli-run-settlement.js";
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
  let profileUnavailable = false;
  const login = (expiresAt = Date.parse("2030-01-01T00:00:00Z"), account = "a") => {
    const dir = path.join(fixture.session.dir, "claude-config");
    const writeJson = (name: string, value: unknown) =>
      fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
    vi.stubEnv("CLAUDE_CONFIG_DIR", dir);
    fs.mkdirSync(dir, { recursive: true });
    fs.rmSync(path.join(dir, ".credentials.json"), { force: true });
    writeJson(".claude.json", { oauthAccount: { accountUuid: `uuid:account-${account}` } });
    writeJson(".credentials.json", {
      claudeAiOauth: {
        accessToken: `synthetic-token-for-uuid:account-${account}-${expiresAt}-${path.basename(fixture.session.dir)}`,
        expiresAt,
      },
    });
  };
  const profile = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    if (profileUnavailable) {
      return new Response("{}", { status: 503 });
    }
    const bearer = new Headers(init?.headers).get("authorization") ?? "";
    const match = /^Bearer synthetic-token-for-(uuid:account-[ab])-/u.exec(bearer);
    return match
      ? Response.json({ account: { uuid: match[1] }, organization: { uuid: "org" } })
      : new Response("{}", { status: 401 });
  });

  beforeEach(() => {
    profile.mockClear();
    profileUnavailable = false;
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

  async function prepareAfterTurn(
    nextConfig: OpenClawConfig = attestNativeLogin,
    expiresAt?: number,
    firstConfig: OpenClawConfig = attestNativeLogin,
    forkAccount?: "a" | "b",
    unavailableProfile = false,
    deniedBoundary?: "mixed" | "unknown",
  ) {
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
      login(expiresAt, forkAccount);
      profileUnavailable = unavailableProfile;
      profile.mockClear();
      const manager = forkAccount ? SessionManager.inMemory(dir) : undefined;
      if (manager) {
        await manager.appendMessageAsync(makeAgentUserMessage({ content: "native canary" }));
      }
      const context = await fixture.prepare({
        config: nextConfig,
        ...params,
        preparedRunAdmission: admission,
        ...(manager
          ? {
              sessionManager: manager,
              controlOperation: "fork" as const,
              enforceKnownForkAccount: true as const,
              cliForkHistorySource: {
                sessionId: sessionTarget.sessionId,
                ...(deniedBoundary
                  ? {
                      cliHistoryBoundary: {
                        version: 1 as const,
                        state: deniedBoundary,
                        sessionId: sessionTarget.sessionId,
                      },
                    }
                  : admitted?.accountFingerprint
                    ? {
                        cliHistoryBoundary: {
                          version: 1 as const,
                          state: "known" as const,
                          sessionId: sessionTarget.sessionId,
                          authFingerprint: admitted.accountFingerprint,
                        },
                      }
                    : {}),
              },
            }
          : {}),
      });
      await context.preparedBackend.cleanup?.();
      return context;
    } finally {
      admission.close();
    }
  }

  it.each([
    { account: "a", legacy: false, attest: true, resumes: true },
    { account: "b", legacy: false, attest: true, resumes: false },
    { account: "a", legacy: true, attest: true, resumes: true },
    { account: "b", legacy: true, attest: true, resumes: false },
    { account: "b", legacy: true, attest: false, resumes: true },
  ] as const)(
    "prepares ordinary native turns for $account with legacy binding $legacy and attestation $attest",
    async ({ account, legacy, attest, resumes }) => {
      const config = attest ? attestNativeLogin : {};
      const { dir, sessionTarget } = fixture.session;
      const entry: SessionEntry = { sessionId: sessionTarget.sessionId, updatedAt: 1 };
      const prepare = (binding?: CliSessionBinding) =>
        fixture.prepare({
          config,
          provider: "claude-cli",
          model: "sonnet",
          sessionKey: sessionTarget.sessionKey,
          cliSessionBinding: binding,
        });
      const settle = async (context: Awaited<ReturnType<typeof prepare>>, id: string) => {
        const project = path.join(
          dir,
          "claude-config",
          "projects",
          dir.replace(/[^a-zA-Z0-9]/g, "-"),
        );
        fs.mkdirSync(project, { recursive: true });
        fs.writeFileSync(
          path.join(project, id + ".jsonl"),
          JSON.stringify({
            type: "assistant",
            message: { role: "assistant", content: [{ type: "text", text: "prior native reply" }] },
          }) + "\n",
        );
        setCliSessionBinding(entry, "claude-cli", buildCliSessionBinding(context, id, {}));
        await context.preparedBackend.cleanup?.();
        return getCliSessionBinding(entry, "claude-cli");
      };
      login();
      const binding = await settle(await prepare(), "native-a");
      expect(binding).toBeDefined();
      if (legacy) {
        delete binding!.nativeLoginFingerprint;
      }
      fixture.appendTranscript({
        id: "prior",
        parentId: null,
        timestamp: "2020-01-01T00:00:00.000Z",
        message: { role: "user", content: "native canary", timestamp: 1 },
      });
      login(Date.parse("2031-01-01T00:00:00Z"), account);
      const next = await prepare(binding);
      if (resumes) {
        expect(next.reusableCliSession).toMatchObject({ sessionId: "native-a" });
        await next.preparedBackend.cleanup?.();
      } else {
        expect(next.reusableCliSession).toEqual({
          mode: "invalidate",
          invalidatedReason: "auth-epoch",
        });
        expect(next.openClawHistoryPrompt).toBeUndefined();
        const replacement = await settle(next, "native-b");
        login(Date.parse("2032-01-01T00:00:00Z"), "b");
        const continued = await prepare(replacement);
        expect(continued.reusableCliSession).toMatchObject({ sessionId: "native-b" });
        expect(continued.openClawHistoryPrompt).toBeUndefined();
        await continued.preparedBackend.cleanup?.();
        login();
        const switchedBack = await prepare(replacement);
        expect(switchedBack.reusableCliSession).toEqual({
          mode: "invalidate",
          invalidatedReason: "auth-epoch",
        });
        expect(switchedBack.openClawHistoryPrompt).toBeUndefined();
        await switchedBack.preparedBackend.cleanup?.();
      }
      if (!attest) {
        expect(profile).not.toHaveBeenCalled();
      }
    },
  );

  it("seeds saved history for the same native login with no auth profile", async () => {
    const context = await prepareAfterTurn();
    expect(context.cliHistoryAdmission?.replaysHistory).toBe(true);
    expect(context.openClawHistoryPrompt).toContain("native canary");
  });

  it("seeds saved history for a native login that was never identified", async () => {
    const context = await prepareAfterTurn({}, undefined, {});
    expect(context.cliHistoryAdmission?.replaysHistory).toBe(true);
    expect(context.openClawHistoryPrompt).toContain("native canary");
    expect(profile).not.toHaveBeenCalled();
  });

  it("never sends the native token to Anthropic unless the operator opted in", async () => {
    const context = await prepareAfterTurn({}, Date.parse("2031-01-01T00:00:00Z"));
    expect(context.cliHistoryAdmission?.replaysHistory).toBe(false);
    expect(context.openClawHistoryPrompt).toBeUndefined();
    expect(profile).not.toHaveBeenCalled();
  });

  it.each([
    { account: "a", owner: "known", unavailable: false, refused: false },
    { account: "b", owner: "known", unavailable: false, refused: true },
    { account: "b", owner: "none", unavailable: false, refused: false },
    { account: "b", owner: "known", unavailable: true, refused: true },
    { account: "b", owner: "none", unavailable: true, refused: false },
    { account: "b", owner: "mixed", unavailable: false, refused: true },
    { account: "b", owner: "unknown", unavailable: false, refused: true },
  ] as const)(
    "checks selected native fork account $account with $owner history and unavailable profile $unavailable",
    async ({ account, owner, unavailable, refused }) => {
      const prepared = prepareAfterTurn(
        attestNativeLogin,
        undefined,
        owner === "none" ? {} : attestNativeLogin,
        account,
        unavailable,
        owner === "mixed" || owner === "unknown" ? owner : undefined,
      );
      if (refused) {
        await expect(prepared).rejects.toThrow(
          "The current Claude account cannot read the selected conversation.",
        );
      } else {
        expect((await prepared).cliHistoryAdmission?.replaysHistory).toBe(true);
      }
      if (unavailable) {
        expect(profile).toHaveBeenCalled();
      }
    },
  );
});
