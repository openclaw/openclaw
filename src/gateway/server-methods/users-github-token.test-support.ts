import { StatementSync } from "node:sqlite";
import { expect, it } from "vitest";
import { observeSqliteReadSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import {
  readUserGitHubConnectionAsync as readConnection,
  type UserGitHubConnection,
} from "../../state/user-github-connections.js";
import { withoutMainThreadSql } from "../../test-utils/main-thread-sql-spies.test-support.js";
import { bindPersonalGitHubPublicationSelection } from "../github-personal-publication.js";
import type { GatewayClient } from "./types.js";
import { network, tokens } from "./users-github.test-support.js";

/** Reuse the authenticated RPC fixture for supplied-token acceptance and isolation. */
export function registerPersonalGitHubTokenTests(fixture: {
  client: () => GatewayClient;
  other: () => GatewayClient;
  connect: () => Promise<UserGitHubConnection>;
  refresh: () => Promise<void>;
  rpc: (
    client: GatewayClient,
    method: string,
    params?: Record<string, unknown>,
  ) => Promise<{ mock: { calls: unknown[][] } }>;
}) {
  const owner = (client = fixture.client()) => client.authenticatedUserProfile!.profileId;
  const rpc = (method: string, params?: Record<string, unknown>) =>
    fixture.rpc(fixture.client(), method, params);

  it("revokes prepared publication credentials from the disconnect receipt without host reads", async () => {
    const connection = await fixture.connect();
    if (connection.selection.kind !== "connected") {
      throw new Error("Expected connected GitHub account");
    }
    const bound = await bindPersonalGitHubPublicationSelection(
      {
        owner: owner(),
        assertCurrent() {},
        sessionId: "publication-session",
        sessionKey: "agent:main:publication",
        agentId: "main",
        lifecycleRevision: null,
      },
      { generation: connection.generation, account: connection.selection },
    );
    const reads = observeSqliteReadSql(StatementSync.prototype);
    try {
      expect(bound.assertCurrent().accountId).toBe(101);
      expect(reads.queries).toEqual([]);
      expect(await rpc("users.github.disconnect")).toHaveBeenCalledWith(true, {
        disconnected: true,
      });
      // Disconnect also retires profile files under a native SQLite lease.
      reads.queries.length = 0;
      expect(() => bound.assertCurrent()).toThrow();
      expect(reads.queries).toEqual([]);
    } finally {
      reads.restore();
    }
  });

  it("connects a supplied token only to its caller and preserves their publishing preference", async () => {
    const previous = await fixture.connect();
    await rpc("users.github.publishingPreference", { allowConversationalPublishing: true });
    const response = await withoutMainThreadSql(() =>
      rpc("users.github.configureToken", { token: tokens.accessToken }),
    );
    expect(response.mock.calls[0]).toEqual([
      true,
      expect.objectContaining({
        state: "connected",
        account: { accountId: 101, login: "personal-alice" },
        refreshState: "not_applicable",
        accessExpiresAtMs: null,
        allowConversationalPublishing: true,
      }),
    ]);
    const current = await readConnection(owner());
    expect(current?.selection).toMatchObject({
      kind: "connected",
      credentialKind: "token",
      accountId: 101,
    });
    expect(current?.generation).not.toBe(previous.generation);
    expect(await readConnection(owner(fixture.other()))).toBeUndefined();
    await fixture.refresh();
    expect(network.refresh).not.toHaveBeenCalled();
    const status = await rpc("users.github.status");
    expect(status.mock.calls[0]?.[1]).toMatchObject({ personal: { state: "connected" } });
  });

  it("keeps the working connection when a supplied token fails verification", async () => {
    const previous = await fixture.connect();
    const response = await rpc("users.github.configureToken", { token: "invalid-token" });
    expect(response.mock.calls[0]?.[0]).toBe(false);
    expect(await readConnection(owner())).toEqual(previous);
  });

  it("rejects token requests naming another person's profile", async () => {
    const response = await rpc("users.github.configureToken", {
      token: tokens.accessToken,
      profileId: owner(fixture.other()),
    });
    expect(response.mock.calls[0]?.[0]).toBe(false);
    expect(await readConnection(owner(fixture.other()))).toBeUndefined();
  });
}
