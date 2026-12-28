import { onTestFinished, vi } from "vitest";
import * as processExec from "../../process/exec.js";
import type { UserProfile } from "../../state/user-profiles.types.js";
import { gatewayConnect, gatewayProfile } from "../server/client-fixtures.test-support.js";
import type { GatewayClient } from "./types.js";

const network = vi.hoisted(() => ({
  assertCli: vi.fn(),
  start: vi.fn(),
  poll: vi.fn(),
  refresh: vi.fn(),
  verify: vi.fn<typeof import("../../agents/github-oauth-client.js").verifyGitHubCredential>(),
  command: vi.fn(),
}));
export { network };
// mock-isolation: Keep OAuth HTTP requests synthetic while exercising the real RPC and storage owners.
vi.mock("../../agents/github-oauth-client.js", () => ({
  clearGitHubCredentialVerificationCache: vi.fn(),
  requestGitHubOAuthDeviceCode: network.start,
  pollGitHubOAuthDeviceToken: network.poll,
  refreshGitHubOAuthToken: network.refresh,
  verifyGitHubCredential: network.verify,
}));
vi.mock("../github-cli-preflight.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../github-cli-preflight.js")>();
  return { ...actual, assertGitHubCliAvailable: network.assertCli };
});

export const tokens = {
  accessToken: "synthetic-access",
  tokenType: "bearer" as const,
  scopes: ["gist", "read:org", "repo", "workflow"],
  expiresInSeconds: 28800,
  refreshToken: "synthetic-refresh",
  refreshTokenExpiresInSeconds: 15552000,
};

export function resetPersonalGitHubNetwork() {
  network.assertCli.mockReset();
  network.start.mockReset().mockResolvedValue({
    deviceCode: "d".repeat(40),
    userCode: "ABCD-1234",
    verificationUri: "https://github.com/login/device",
    expiresInSeconds: 900,
    intervalSeconds: 5,
  });
  network.poll.mockReset().mockResolvedValue({ status: "authorized", tokens });
  network.refresh.mockReset().mockResolvedValue({
    status: "refreshed",
    tokens: {
      ...tokens,
      accessToken: "synthetic-rotated-access",
      refreshToken: "synthetic-rotated-refresh",
    },
  });
  network.verify.mockReset().mockImplementation(async (token) => {
    const native = token === "synthetic-native";
    const personalTokens = [tokens.accessToken, "synthetic-rotated-access", "new-access"];
    if (!native && !personalTokens.includes(token)) {
      return { status: "unavailable" };
    }
    return {
      status: "available",
      account: {
        accountId: native ? 303 : 101,
        login: native ? "system-bot" : "personal-alice",
        avatarUrl: null,
      },
      scopes: [],
    };
  });
  vi.stubGlobal(
    "fetch",
    vi.fn().mockRejectedValue(new Error("Unexpected credential HTTP request")),
  );
  // The identity reader may already have imported exec before this suite registered its mocks.
  const command = vi.spyOn(processExec, "runCommandBuffered").mockImplementation(network.command);
  onTestFinished(() => command.mockRestore());
  network.command.mockReset().mockImplementation(async (argv: string[]) => {
    if (argv[0] === "gh" && argv.join(" ") !== "gh auth token --hostname github.com") {
      throw new Error("Unexpected GitHub CLI operation");
    }
    return {
      code: argv[0] === "git" ? 1 : 0,
      stdout: Buffer.from(argv[0] === "gh" ? "synthetic-native\n" : ""),
      stderr: Buffer.alloc(0),
    };
  });
}

export function createGitHubTestClient(
  profile: UserProfile,
  email: string,
  scopes: string[],
): GatewayClient {
  return {
    connId: `connection-${profile.id}`,
    authenticatedUserId: email,
    authenticatedUserProfile: gatewayProfile(profile.id, profile.displayName, profile.updatedAt),
    connect: gatewayConnect(scopes, { id: "test", mode: "test", version: "1" }),
  };
}
