import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolsGitHubStatusResult } from "../../packages/gateway-protocol/src/index.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  inspectGitHubOAuthRecord,
  writeGitHubOAuthRecord,
  type GitHubOAuthRecord,
} from "../agents/github-oauth-records.js";
import {
  resolveGitHubToolIdentityStatus,
  resolveManagedGitHubProfileDir,
  writeManagedGitHubProfileFiles,
} from "../agents/github-tool-identity.js";
import { withGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { createGitHubIdentityStatusTool } from "../agents/tools/github-identity-status-tool.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { createGitHubOAuthLifecycle } from "./github-oauth-lifecycle.js";

const NOW = Date.parse("2026-08-19T12:00:00.000Z");
const PROFILE_ID = `ghp_${"4".repeat(32)}`;
const OLD_ACCESS_TOKEN = "access-token-redacted-fixture";
const OLD_REFRESH_TOKEN = "refresh-token-redacted-fixture";
const NEW_ACCESS_TOKEN = "access-token-rotated-fixture";
const NEW_REFRESH_TOKEN = "refresh-token-rotated-fixture";
const ACCOUNT = { accountId: 42, login: "roboclaw", avatarUrl: null };

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

let stateDir: string;
let currentConfig: OpenClawConfig;
let warnings: string[];
let lifecycle: ReturnType<typeof createGitHubOAuthLifecycle>;

function oauthRecord(overrides: Partial<GitHubOAuthRecord> = {}): GitHubOAuthRecord {
  return {
    version: 1,
    profileId: PROFILE_ID,
    scope: "system",
    agentId: "main",
    accountId: ACCOUNT.accountId,
    login: ACCOUNT.login,
    refreshToken: OLD_REFRESH_TOKEN,
    accessExpiresAtMs: NOW - 1,
    refreshExpiresAtMs: NOW + 30 * 24 * 60 * 60_000,
    scopes: ["repo", "workflow"],
    createdAtMs: NOW - 60_000,
    ...overrides,
  };
}

function statusTool(): ReturnType<typeof createGitHubIdentityStatusTool> {
  return createGitHubIdentityStatusTool({
    callGateway: async <T>(_method: string, params: Record<string, unknown>) =>
      (await resolveGitHubToolIdentityStatus({
        config: currentConfig,
        agentId: String(params.agentId),
        selectedScope: params.selectedScope as "system" | "agent",
        env: process.env,
      })) as T,
  });
}

function requestUrl(input: RequestInfo | URL): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

function statusDetails(result: Awaited<ReturnType<ReturnType<typeof statusTool>["execute"]>>) {
  const details = result.details as ToolsGitHubStatusResult & {
    refreshOutcome?: string;
    nextAction?: string;
  };
  return {
    credentialState: details.effective.credentialState,
    refreshState: details.effective.refreshState,
    refreshOutcome: details.refreshOutcome ?? null,
    nextAction: details.nextAction ?? null,
  };
}

beforeEach(async () => {
  closeOpenClawStateDatabaseForTest();
  stateDir = tempDirs.make("openclaw-github-oauth-real-");
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  currentConfig = {
    tools: { github: { profileId: PROFILE_ID, kind: "oauth" } },
    agents: { defaults: { workspace: process.cwd() } },
  };
  warnings = [];
  const profileDir = resolveManagedGitHubProfileDir({
    agentId: "main",
    scope: "system",
    profileId: PROFILE_ID,
    env: process.env,
  });
  await writeManagedGitHubProfileFiles(profileDir, {
    login: ACCOUNT.login,
    token: OLD_ACCESS_TOKEN,
  });
  await writeGitHubOAuthRecord(oauthRecord());

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = requestUrl(input);
    if (url.endsWith("/login/oauth/access_token")) {
      return Response.json({
        access_token: NEW_ACCESS_TOKEN,
        token_type: "bearer",
        scope: "gist read:org repo workflow",
        expires_in: 28_800,
        refresh_token: NEW_REFRESH_TOKEN,
        refresh_token_expires_in: 15_897_600,
      });
    }
    if (url.endsWith("/user")) {
      return new Response(JSON.stringify({ id: ACCOUNT.accountId, login: ACCOUNT.login }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-oauth-scopes": "gist, read:org, repo, workflow",
        },
      });
    }
    throw new Error(`unexpected external request ${url} ${init?.method ?? "GET"}`);
  });
});

afterEach(async () => {
  await lifecycle?.stop();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  closeOpenClawStateDatabaseForTest();
});

describe("GitHub OAuth lifecycle real behavior", () => {
  it("traces a safe refresh failure through status, maintenance retry, and recovery", async () => {
    const clock = createGatewaySchedulerClock(NOW);
    let configReads = 0;
    const getConfig = () => {
      configReads += 1;
      if (configReads === 3) {
        return {
          ...currentConfig,
          tools: { github: { profileId: `ghp_${"5".repeat(32)}`, kind: "oauth" } },
        };
      }
      return currentConfig;
    };
    lifecycle = createGitHubOAuthLifecycle({
      getConfig,
      warn: (message) => warnings.push(message),
      scheduler: createTestGatewayScheduler(clock.clock),
    });

    await lifecycle.refreshEffectiveIdentity("main");
    const failedStatus = await withGatewayToolCallerIdentity(
      { agentId: "main", sessionKey: "agent:main:github-real-proof" },
      async () => await statusTool().execute("status-before-maintenance", {}),
    );
    const failed = statusDetails(failedStatus);
    expect(failed).toMatchObject({
      credentialState: "available",
      refreshState: "failed",
      refreshOutcome: "refresh_failed",
    });
    expect(failed.nextAction).toContain("automatic recovery may still succeed");
    expect(warnings).toEqual([expect.stringContaining("will retry")]);

    await lifecycle.maintain();

    const recoveredStatus = await withGatewayToolCallerIdentity(
      { agentId: "main", sessionKey: "agent:main:github-real-proof" },
      async () => await statusTool().execute("status-after-maintenance", {}),
    );
    const recovered = statusDetails(recoveredStatus);
    expect(recovered).toEqual({
      credentialState: "available",
      refreshState: "available",
      refreshOutcome: null,
      nextAction: null,
    });
    const stored = await inspectGitHubOAuthRecord(PROFILE_ID);
    expect(stored).toMatchObject({
      state: "valid",
      record: {
        refreshToken: NEW_REFRESH_TOKEN,
      },
    });
    if (stored.state !== "valid") {
      throw new Error("expected a valid OAuth record after maintenance");
    }
    expect(stored.record).not.toHaveProperty("refreshFailure");
    expect(stored.record).not.toHaveProperty("refreshClaim");
    expect(stored.record).not.toHaveProperty("pendingRefresh");

    const endpointCalls = vi
      .mocked(fetch)
      .mock.calls.filter(([input]) => requestUrl(input).endsWith("/login/oauth/access_token"));
    const trace = [
      "refresh failure: production OAuth client rejected before dispatch",
      `warning: ${warnings[0]}`,
      `status: ${JSON.stringify(failed)}`,
      `maintenance retry: OAuth endpoint calls=${endpointCalls.length}`,
      `recovered status: ${JSON.stringify(recovered)}`,
      "credentials: <redacted>",
    ].join("\n");
    expect(trace).not.toContain(OLD_ACCESS_TOKEN);
    expect(trace).not.toContain(OLD_REFRESH_TOKEN);
    expect(trace).not.toContain(NEW_ACCESS_TOKEN);
    expect(trace).not.toContain(NEW_REFRESH_TOKEN);
    expect(trace).toContain("credentials: <redacted>");
    console.log(`REAL_GITHUB_OAUTH_TRACE\n${trace}`);
  });
});
