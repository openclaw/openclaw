import { afterEach, describe, expect, it, vi } from "vitest";
import { withGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import { createGitHubIdentityStatusTool } from "./github-identity-status-tool.js";
import * as gateway from "./in-process-gateway.js";

afterEach(() => vi.restoreAllMocks());

describe("github_identity_status tool", () => {
  it("returns status and an operator next action", async () => {
    const callGatewayMock = vi.spyOn(gateway, "callInProcessGatewayTool").mockResolvedValue({
      agentId: "main",
      selectedScope: "agent" as const,
      selected: { scope: "agent" as const, configured: false, identity: null },
      effective: {
        source: "system-configured" as const,
        credentialKind: "managed-oauth" as const,
        credentialState: "configured_unavailable" as const,
        account: { login: "roboclaw-bot" },
        gitAuthor: { name: "roboclaw-bot", email: null },
        evidence: "none" as const,
        accessExpiresAtMs: 1_900_000_000_000,
        refreshState: "expired" as const,
        oauthScopes: ["repo", "workflow"],
        repositoryGrants: "unknown" as const,
      },
    });
    const tool = createGitHubIdentityStatusTool({ clientCaps: ["ui-agent-github-settings"] });

    const result = await withGatewayToolCallerIdentity(
      { agentId: "main", sessionKey: "agent:main:status" },
      async () => await tool.execute("status-1", {}),
    );

    expect(callGatewayMock).toHaveBeenCalledWith("tools.github.status", {
      agentId: "main",
      selectedScope: "agent",
    });
    expect(JSON.stringify(result)).toContain("github_identity_settings");
  });

  it("gives manual guidance for an older Control UI", async () => {
    vi.spyOn(gateway, "callInProcessGatewayTool").mockResolvedValue({
      agentId: "main",
      selectedScope: "agent" as const,
      selected: { scope: "agent" as const, configured: false, identity: null },
      effective: {
        source: "system-configured" as const,
        credentialKind: "managed-oauth" as const,
        credentialState: "configured_unavailable" as const,
        account: null,
        gitAuthor: null,
        evidence: "none" as const,
        accessExpiresAtMs: null,
        refreshState: "unavailable" as const,
        oauthScopes: [],
        repositoryGrants: "unknown" as const,
      },
    });
    const tool = createGitHubIdentityStatusTool();

    const result = await withGatewayToolCallerIdentity(
      { agentId: "main", sessionKey: "agent:main:status" },
      async () => await tool.execute("status-2", {}),
    );

    expect(JSON.stringify(result)).toContain("Settings → Profile → GitHub accounts");
    expect(JSON.stringify(result)).not.toContain("github_identity_settings");
  });

  it.each([
    ["expired", "expired", "expired — reconnect needed"],
    ["failed", "refresh_failed", "refresh failed"],
  ] as const)(
    "distinguishes refreshState %s from a failed refresh attempt",
    async (refreshState, expectedOutcome, expectedGuidance) => {
      vi.spyOn(gateway, "callInProcessGatewayTool").mockResolvedValue({
        agentId: "main",
        selectedScope: "agent" as const,
        selected: { scope: "agent" as const, configured: false, identity: null },
        effective: {
          source: "system-configured" as const,
          credentialKind: "managed-oauth" as const,
          credentialState: "configured_unavailable" as const,
          account: null,
          gitAuthor: null,
          evidence: "none" as const,
          accessExpiresAtMs: null,
          refreshState,
          oauthScopes: [],
          repositoryGrants: "unknown" as const,
        },
      });
      const tool = createGitHubIdentityStatusTool();

      const result = await withGatewayToolCallerIdentity(
        { agentId: "main", sessionKey: "agent:main:status" },
        async () => await tool.execute("status-3", {}),
      );

      const details = (result as { details: { refreshOutcome?: string; nextAction?: string } })
        .details;
      expect(details.refreshOutcome).toBe(expectedOutcome);
      expect(details.nextAction).toContain(expectedGuidance);
      expect(details.nextAction).toContain("Settings → Profile → GitHub accounts");
    },
  );
});
