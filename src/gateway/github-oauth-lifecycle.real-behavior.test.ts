import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { Duplex } from "node:stream";
import { ProxyAgent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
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
  PROXY_FIXTURE_CERTIFICATE,
  PROXY_FIXTURE_KEY,
  PROXY_FIXTURE_SERVER_CERTIFICATE,
} from "../test-helpers/proxy-tls-fixture.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { createGitHubOAuthLifecycle } from "./github-oauth-lifecycle.js";

const NOW = Date.parse("2026-08-19T12:00:00.000Z");
const FAILED_PROFILE = `ghp_${"4".repeat(32)}`;
const RETRY_PROFILE = `ghp_${"5".repeat(32)}`;
const UNSELECTED_PROFILE = `ghp_${"6".repeat(32)}`;
const OLD_ACCESS_TOKEN = "access-token-redacted-fixture";
const OLD_REFRESH_TOKEN = "refresh-token-redacted-fixture";
const ROTATED_ACCESS_TOKEN = "access-token-rotated-fixture";
const ROTATED_REFRESH_TOKEN = "refresh-token-rotated-fixture";
const ACCOUNT = { accountId: 42, login: "roboclaw", avatarUrl: null };
const TOKEN_PATH = "/login/oauth/access_token";
const ACCOUNT_PATH = "/user";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

type TransportMode = "fail" | "succeed";
type LoopbackGitHub = {
  setMode: (mode: TransportMode) => void;
  tokenRequests: () => Array<Record<string, string>>;
  accountRequests: () => number;
  connectTargets: string[];
  stop: () => Promise<void>;
};

/**
 * Real HTTP transport: `fetch` stays the native implementation and the production
 * code keeps its fixed `https://github.com` / `https://api.github.com` origins.
 * A loopback CONNECT proxy tunnels those origins to a local TLS server, so the
 * lifecycle exercises real sockets, TLS, and HTTP framing under controlled
 * failures instead of a mocked `fetch`.
 */
async function startLoopbackGitHub(): Promise<LoopbackGitHub> {
  let mode: TransportMode = "fail";
  const tokenForms: Array<Record<string, string>> = [];
  const connectTargets: string[] = [];
  let accountRequests = 0;
  const sockets = new Set<Duplex>();
  const track = (socket: Duplex) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
  };

  const tlsServer = https.createServer(
    { key: PROXY_FIXTURE_KEY, cert: PROXY_FIXTURE_SERVER_CERTIFICATE },
    (request, response) => {
      void (async () => {
        if (request.method === "POST" && request.url === TOKEN_PATH) {
          const chunks: Buffer[] = [];
          for await (const chunk of request) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          tokenForms.push(
            Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString("utf8"))),
          );
          if (mode === "fail") {
            response.writeHead(500, { "content-type": "application/json" });
            response.end(JSON.stringify({ message: "synthetic GitHub token endpoint outage" }));
            return;
          }
          response.writeHead(200, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              access_token: ROTATED_ACCESS_TOKEN,
              token_type: "bearer",
              scope: "gist read:org repo workflow",
              expires_in: 28_800,
              refresh_token: ROTATED_REFRESH_TOKEN,
              refresh_token_expires_in: 15_897_600,
            }),
          );
          return;
        }
        if (request.method === "GET" && request.url === ACCOUNT_PATH) {
          accountRequests += 1;
          response.writeHead(200, {
            "content-type": "application/json",
            "x-oauth-scopes": "gist, read:org, repo, workflow",
          });
          response.end(JSON.stringify({ id: ACCOUNT.accountId, login: ACCOUNT.login }));
          return;
        }
        response.writeHead(404).end();
      })().catch(() => {
        response.writeHead(500).end();
      });
    },
  );
  tlsServer.on("connection", track);
  await new Promise<void>((resolve, reject) => {
    tlsServer.once("error", reject);
    tlsServer.listen(0, "127.0.0.1", resolve);
  });
  const tlsPort = (tlsServer.address() as net.AddressInfo | null)?.port;
  if (!tlsPort) {
    throw new Error("loopback GitHub TLS server did not bind a port");
  }

  const proxy = http.createServer();
  proxy.on("connect", (request, clientSocket, head) => {
    connectTargets.push(request.url ?? "");
    const upstream = net.connect(tlsPort, "127.0.0.1", () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) {
        upstream.write(head);
      }
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    track(clientSocket);
    track(upstream);
    upstream.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstream.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    proxy.once("error", reject);
    proxy.listen(0, "127.0.0.1", resolve);
  });
  const proxyPort = (proxy.address() as net.AddressInfo | null)?.port;
  if (!proxyPort) {
    throw new Error("loopback GitHub proxy did not bind a port");
  }

  const previousDispatcher = getGlobalDispatcher();
  const agent = new ProxyAgent({
    uri: `http://127.0.0.1:${proxyPort}`,
    requestTls: {
      ca: PROXY_FIXTURE_CERTIFICATE,
      // The fixture leaf is issued for 127.0.0.1; the destination host stays github.com.
      servername: "127.0.0.1",
    },
  });
  setGlobalDispatcher(agent);

  let stopped = false;
  return {
    setMode: (next) => {
      mode = next;
    },
    tokenRequests: () => tokenForms,
    accountRequests: () => accountRequests,
    connectTargets,
    stop: async () => {
      if (stopped) {
        return;
      }
      stopped = true;
      setGlobalDispatcher(previousDispatcher);
      await agent.close().catch(() => undefined);
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => {
        proxy.close(() => {
          resolve();
        });
      });
      proxy.closeAllConnections();
      await new Promise<void>((resolve) => {
        tlsServer.close(() => {
          resolve();
        });
      });
      tlsServer.closeAllConnections();
    },
  };
}

let stateDir: string;
let currentConfig: OpenClawConfig;
let warnings: string[];
let lifecycle: ReturnType<typeof createGitHubOAuthLifecycle> | undefined;
let transport: LoopbackGitHub | undefined;

function oauthRecord(
  profileId: string,
  overrides: Partial<GitHubOAuthRecord> = {},
): GitHubOAuthRecord {
  return {
    version: 1,
    profileId,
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

function selectProfile(profileId: string): OpenClawConfig {
  return {
    tools: { github: { profileId, kind: "oauth" } },
    agents: { defaults: { workspace: process.cwd() } },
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

async function readStatus(sessionKey: string) {
  return statusDetails(
    await withGatewayToolCallerIdentity({ agentId: "main", sessionKey }, async () =>
      statusTool().execute(sessionKey, {}),
    ),
  );
}

beforeEach(async () => {
  closeOpenClawStateDatabaseForTest();
  stateDir = tempDirs.make("openclaw-github-oauth-real-http-");
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  currentConfig = selectProfile(FAILED_PROFILE);
  warnings = [];
  const failedProfileDir = resolveManagedGitHubProfileDir({
    agentId: "main",
    scope: "system",
    profileId: FAILED_PROFILE,
    env: process.env,
  });
  await writeManagedGitHubProfileFiles(failedProfileDir, {
    login: ACCOUNT.login,
    token: OLD_ACCESS_TOKEN,
  });
  await writeGitHubOAuthRecord(oauthRecord(FAILED_PROFILE));
  transport = await startLoopbackGitHub();
  // Guard the premise of this test: the native fetch implementation is in play.
  expect(vi.isMockFunction(globalThis.fetch)).toBe(false);
});

afterEach(async () => {
  await lifecycle?.stop();
  lifecycle = undefined;
  await transport?.stop();
  transport = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  closeOpenClawStateDatabaseForTest();
});

describe("GitHub OAuth lifecycle real HTTP behavior", () => {
  it("reports the retry fence over real transport and recovers after a retryable failure", async () => {
    const activeTransport = transport;
    if (!activeTransport) {
      throw new Error("expected the loopback transport");
    }
    const clock = createGatewaySchedulerClock(NOW);
    let configReads = 0;
    let faultReadAt: number | undefined;
    const getConfig = () => {
      configReads += 1;
      if (faultReadAt !== undefined && configReads === faultReadAt) {
        // One pre-dispatch ownership read sees a different selection, which is the
        // only failure class the lifecycle admits as provably safe to retry.
        return selectProfile(UNSELECTED_PROFILE);
      }
      return currentConfig;
    };
    lifecycle = createGitHubOAuthLifecycle({
      getConfig,
      warn: (message) => warnings.push(message),
      scheduler: createTestGatewayScheduler(clock.clock),
    });

    // 1. Controlled transport fault: the token endpoint is reachable but returns 500.
    await lifecycle.refreshEffectiveIdentity("main");
    const failedStatus = await readStatus("agent:main:github-real-http-fenced");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("failed and cannot be retried safely");
    expect(warnings[0]).toContain("Settings → Profile → GitHub accounts");
    expect(failedStatus.refreshState).toBe("failed");
    expect(failedStatus.refreshOutcome).toBe("refresh_failed");
    const failedRecord = await inspectGitHubOAuthRecord(FAILED_PROFILE);
    if (failedRecord.state !== "valid") {
      throw new Error("expected a valid fenced OAuth record");
    }
    expect(failedRecord.record.refreshFailure).toBe("failed");
    expect(failedRecord.record.refreshToken).toBe(OLD_REFRESH_TOKEN);
    expect(failedRecord.record.refreshClaim).toBeTruthy();

    // 2. The fence is reported once, not replayed: the warning already recorded
    //    for this claim is not repeated and no token exchange is dispatched.
    const tokenPostsAfterFailure = activeTransport.tokenRequests().length;
    await lifecycle.maintain();
    expect(activeTransport.tokenRequests()).toHaveLength(tokenPostsAfterFailure);
    expect(warnings).toHaveLength(1);
    const warningsAfterMaintenance = warnings.length;
    const tokenPostsAfterMaintenance = activeTransport.tokenRequests().length;
    const fencedStatus = await readStatus("agent:main:github-real-http-fenced-after-maintenance");
    expect(fencedStatus.refreshState).toBe("failed");
    expect(fencedStatus.refreshOutcome).toBe("refresh_failed");
    expect(fencedStatus.nextAction).toContain("cannot be retried safely");
    expect(fencedStatus.nextAction).not.toContain("automatic recovery may still succeed");

    // 3. A provably safe (pre-dispatch) failure clears the claim and says it will
    //    retry; the next maintenance pass reaches the real endpoint and recovers.
    // Reconcile retires unselected records, so the retry identity is created only
    // after the fenced identity has been proven.
    const retryProfileDir = resolveManagedGitHubProfileDir({
      agentId: "main",
      scope: "system",
      profileId: RETRY_PROFILE,
      env: process.env,
    });
    await writeManagedGitHubProfileFiles(retryProfileDir, {
      login: ACCOUNT.login,
      token: OLD_ACCESS_TOKEN,
    });
    await writeGitHubOAuthRecord(oauthRecord(RETRY_PROFILE));
    currentConfig = selectProfile(RETRY_PROFILE);
    configReads = 0;
    faultReadAt = 3;
    await lifecycle.refreshEffectiveIdentity("main");
    const retryWarning = warnings.find((warning) => warning.includes("will retry"));
    expect(retryWarning).toContain("GitHub OAuth token refresh failed");
    const retryRecordBeforeMaintenance = await inspectGitHubOAuthRecord(RETRY_PROFILE);
    if (retryRecordBeforeMaintenance.state !== "valid") {
      throw new Error("expected a valid retryable OAuth record");
    }
    expect(retryRecordBeforeMaintenance.record.refreshFailure).toBe("failed");
    expect(retryRecordBeforeMaintenance.record.refreshClaim).toBeUndefined();

    faultReadAt = undefined;
    activeTransport.setMode("succeed");
    await lifecycle.maintain();
    const recoveredStatus = await readStatus("agent:main:github-real-http-recovered");
    expect(recoveredStatus).toEqual({
      credentialState: "available",
      refreshState: "available",
      refreshOutcome: null,
      nextAction: null,
    });
    const retryRecord = await inspectGitHubOAuthRecord(RETRY_PROFILE);
    if (retryRecord.state !== "valid") {
      throw new Error("expected a valid recovered OAuth record");
    }
    expect(retryRecord.record.refreshToken).toBe(ROTATED_REFRESH_TOKEN);
    expect(retryRecord.record.refreshFailure).toBeUndefined();
    expect(retryRecord.record.refreshClaim).toBeUndefined();
    expect(retryRecord.record.pendingRefresh).toBeUndefined();

    const tokenForms = activeTransport.tokenRequests();
    const rotatedForm = tokenForms.at(-1) ?? {};
    const trace = [
      "REAL_HTTP_GITHUB_OAUTH_TRACE",
      `transport: fetch=${vi.isMockFunction(globalThis.fetch) ? "mocked" : "native"} connect=${activeTransport.connectTargets.join(",")}`,
      `failure: token endpoint HTTP 500 over the loopback TLS transport`,
      `warning: ${warnings[0]}`,
      `claim: retained=true refreshFailure=${failedRecord.record.refreshFailure ?? "none"} refreshTokenUnchanged=${failedRecord.record.refreshToken === OLD_REFRESH_TOKEN}`,
      `fenced status: ${JSON.stringify(fencedStatus)}`,
      `maintenance: no duplicate warning for the retained claim; tokenPosts=${tokenPostsAfterMaintenance}; warnings=${warningsAfterMaintenance}`,
      `retryable failure: ${retryWarning ?? "missing"}`,
      `retry: tokenPosts=${tokenForms.length} accountVerifications=${activeTransport.accountRequests()} grant=${rotatedForm.grant_type ?? "none"}`,
      `recovered status: ${JSON.stringify(recoveredStatus)}`,
      "credentials: <redacted>",
    ].join("\n");
    expect(trace).not.toContain(OLD_ACCESS_TOKEN);
    expect(trace).not.toContain(OLD_REFRESH_TOKEN);
    expect(trace).not.toContain(ROTATED_ACCESS_TOKEN);
    expect(trace).not.toContain(ROTATED_REFRESH_TOKEN);
    expect(trace).toContain("credentials: <redacted>");
    expect(trace).toContain("fetch=native");
    expect(activeTransport.connectTargets).toEqual(
      expect.arrayContaining(["github.com:443", "api.github.com:443"]),
    );
    console.log(trace);
  });
});
