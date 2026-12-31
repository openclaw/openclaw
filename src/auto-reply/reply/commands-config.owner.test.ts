import { readFile } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import {
  operatorMcpOAuthIdentity,
  requesterMcpOAuthIdentity,
} from "../../agents/mcp-oauth-identity.js";
import {
  readMcpOAuthPendingAuthorization,
  readMcpOAuthStore,
  mutateMcpOAuthStore,
  writeMcpOAuthPendingAuthorization,
} from "../../agents/mcp-oauth-store.js";
import * as mcpOAuth from "../../agents/mcp-oauth.js";
import { withMcpOAuthTestLease } from "../../agents/mcp-oauth.test-support.js";
import { withTestChannelRegistry } from "../../channels/message-access/host-ingress.test-support.js";
import { withAdminIngress } from "../../channels/message-access/operator-authority.test-support.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import { setRuntimeConfigSnapshotRefreshHandler } from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  addChannelAllowFromStoreEntry,
  readChannelAllowFromStore,
} from "../../pairing/pairing-store.js";
import { buildLegacyDmAccountAllowlistAdapter } from "../../plugin-sdk/allowlist-config-edit.js";
import { createDeferredCore } from "../../shared/deferred.js";
import {
  linkUserChannelIdentity,
  unlinkUserChannelIdentity,
} from "../../state/user-channel-identities.js";
import { setUserProfileRole } from "../../state/user-profile-writes.worker.js";
import { createChannelTestPluginBase } from "../../test-utils/channel-plugins.js";
import { handleAllowlistCommand } from "./commands-allowlist.js";
import { handleConfigCommand } from "./commands-config.js";
import { handleMcpCommand } from "./commands-mcp.js";
import { buildCommandTestParams } from "./commands.test-harness.js";

type IngressFixture = Parameters<Parameters<typeof withAdminIngress>[0]>[0];
type OAuthIdentity = ReturnType<typeof operatorMcpOAuthIdentity>;

async function adminParams(command: string, { cfg, admins, context, state }: IngressFixture) {
  return buildCommandTestParams(command, cfg, await context(admins[0]!.identity.senderId), {
    workspaceDir: state.workspaceDir,
  });
}

const oauthTokens = (identity: OAuthIdentity) => ({
  access_token: identity.principal,
  token_type: "Bearer",
});
async function expectOAuthState(identity: OAuthIdentity, cleared: boolean) {
  const store = await readMcpOAuthStore(identity.storeKey);
  expect(cleared ? store : store.tokens).toEqual(
    cleared ? { credentialState: "cleared" } : oauthTokens(identity),
  );
  expect(await readMcpOAuthPendingAuthorization(`${identity.principal}-callback`)).toBe(
    cleared ? undefined : identity.storeKey,
  );
}

function blockCommand<T>(start: (pause: () => Promise<void>) => Promise<T>) {
  const entered = createDeferredCore();
  const finish = createDeferredCore();
  const pending = start(async () => {
    entered.resolve();
    await finish.promise;
  }).then(
    (result) => ({ result, error: undefined }),
    (error: unknown) => ({ result: undefined, error }),
  );
  return {
    pending,
    finish: finish.resolve,
    waiting: Promise.race([entered.promise.then(() => true), pending.then(() => false)]),
  };
}

const resolveAccount = (cfg: OpenClawConfig, accountId?: string | null) =>
  cfg.channels?.discord?.accounts?.[accountId ?? "team"] ?? {};
const discord: ChannelPlugin = {
  ...createChannelTestPluginBase({
    id: "discord",
    config: {
      listAccountIds: () => ["team"],
      resolveAccount,
      resolveAllowFrom: ({ cfg, accountId }) => resolveAccount(cfg, accountId).allowFrom,
    },
  }),
  allowlist: buildLegacyDmAccountAllowlistAdapter({
    channelId: "discord",
    resolveAccount: ({ cfg, accountId }) => resolveAccount(cfg, accountId),
    normalize: ({ values }) => values.map(String),
    resolveDmAllowFrom: (account) => account.allowFrom,
  }),
};

const withCommandIngress: typeof withAdminIngress = (run, authority) =>
  withTestChannelRegistry(discord, () => withAdminIngress(run, authority));

const commands = [
  {
    command: '/config set logging.level="debug"',
    handler: handleConfigCommand,
    persistedValue: (cfg: OpenClawConfig) => cfg.logging?.level,
    expected: "debug",
    success: "Config updated",
    revocation: "role",
  },
  {
    command: "/config unset logging.level",
    handler: handleConfigCommand,
    persistedValue: (cfg: OpenClawConfig) => cfg.logging?.level,
    expected: undefined,
    success: "Config updated",
    revocation: "unlink",
  },
  {
    command: '/mcp set fixture={"command":"replacement-mcp"}',
    handler: handleMcpCommand,
    persistedValue: (cfg: OpenClawConfig) => cfg.mcp?.servers?.fixture,
    expected: { command: "replacement-mcp" },
    success: 'MCP server "fixture" saved',
    revocation: "role",
  },
  {
    command: "/mcp unset fixture",
    handler: handleMcpCommand,
    persistedValue: (cfg: OpenClawConfig) => cfg.mcp?.servers?.fixture,
    expected: undefined,
    success: 'MCP server "fixture" removed',
    revocation: "reassign",
  },
  {
    command: "/allowlist add dm --config --account team 200",
    handler: handleAllowlistCommand,
    persistedValue: (cfg: OpenClawConfig) => cfg.channels?.discord?.accounts?.team?.allowFrom,
    expected: ["*", "200"],
    success: "DM allowlist added",
    revocation: "grant",
  },
] as const;

it.each(
  commands.flatMap((command) =>
    (command.command === "/mcp unset fixture" ? [true] : [false, true]).map((revoke) =>
      Object.assign({}, command, { revoke }),
    ),
  ),
)(
  "finishes a started $command after an owner change (revoke=$revoke)",
  async ({ command, handler, persistedValue, expected, success, revocation, revoke }) => {
    await withCommandIngress(
      async (fixture) => {
        const { cfg, admins, state } = fixture;
        cfg.commands = { ...cfg.commands, text: true, config: true, mcp: true };
        cfg.logging = { level: "info" };
        cfg.mcp = { servers: { fixture: { command: "original-mcp" } } };
        await state.writeConfig(cfg);
        const original = await readFile(state.configPath, "utf8");
        const admin = admins[0]!;
        const params = await adminParams(command, fixture);

        const blocked = blockCommand((preflight) => {
          setRuntimeConfigSnapshotRefreshHandler({ preflight, refresh: () => false });
          return handler(params, true);
        });
        try {
          expect(await blocked.waiting).toBe(true);
          expect(await readFile(state.configPath, "utf8")).toBe(original);
          if (revoke) {
            if (revocation === "role") {
              setUserProfileRole(admin.profile.id, "member");
            } else if (revocation === "grant") {
              delete cfg.gateway!.auth!.identityScopes!["ada@example.test"];
            } else {
              unlinkUserChannelIdentity(admin.profile.id, admin.identity);
              if (revocation === "reassign") {
                linkUserChannelIdentity(admins[1]!.profile.id, admin.identity);
              }
            }
          }
          blocked.finish();
          const outcome = await blocked.pending;
          const persisted = await readFile(state.configPath, "utf8");
          expect(outcome.error).toBeUndefined();
          expect(persistedValue(JSON.parse(persisted) as OpenClawConfig)).toEqual(expected);
          expect(outcome.result?.reply?.text).toContain(success);
        } finally {
          blocked.finish();
          await blocked.pending;
          setRuntimeConfigSnapshotRefreshHandler(null);
        }
      },
      revocation === "grant" ? "identity-grant" : "role",
    );
  },
);

it("finishes accepted MCP removal and OAuth cleanup after the original admin is revoked", async () => {
  await withCommandIngress(async (fixture) => {
    const { cfg, admins, state } = fixture;
    const serverUrl = "https://mcp.example.test/rpc";
    cfg.commands = { ...cfg.commands, text: true, mcp: true };
    cfg.mcp = {
      servers: {
        fixture: {
          url: serverUrl,
          transport: "streamable-http",
          auth: "oauth",
          oauth: { identity: "per-requester" },
        },
      },
    };
    await state.writeConfig(cfg);
    const admin = admins[0]!;
    const identities = [
      operatorMcpOAuthIdentity("fixture", serverUrl),
      requesterMcpOAuthIdentity("fixture", serverUrl, {
        requesterSenderId: admin.identity.senderId,
        messageChannel: "discord",
        agentAccountId: "team",
      }),
    ];
    for (const identity of identities) {
      await withMcpOAuthTestLease(identity.storeKey, async (lease, storeContext) => {
        const options = { storeKey: identity.storeKey, lease, context: storeContext };
        await mutateMcpOAuthStore(options, {
          kind: "tokens",
          tokens: oauthTokens(identity),
          tokenExpiresAt: undefined,
        });
        await writeMcpOAuthPendingAuthorization(options, `${identity.principal}-callback`);
      });
    }
    const params = await adminParams("/mcp unset fixture", fixture);
    const clearMcpOAuthServer = mcpOAuth.clearMcpOAuthServer;
    const cleanup = vi.spyOn(mcpOAuth, "clearMcpOAuthServer");
    const blocked = blockCommand((pause) => {
      cleanup.mockImplementation(async (identity) => {
        await pause();
        await clearMcpOAuthServer(identity);
      });
      return handleMcpCommand(params, true);
    });
    try {
      expect(await blocked.waiting).toBe(true);
      const committed = await readFile(state.configPath, "utf8");
      expect((JSON.parse(committed) as OpenClawConfig).mcp?.servers?.fixture).toBeUndefined();
      for (const identity of identities) {
        await expectOAuthState(identity, false);
      }
      setUserProfileRole(admin.profile.id, "member");
      blocked.finish();

      const outcome = await blocked.pending;
      expect(outcome.error).toBeUndefined();
      expect(outcome.result?.reply?.text).toContain('MCP server "fixture" removed');
      expect(await readFile(state.configPath, "utf8")).toBe(committed);
      for (const identity of identities) {
        await expectOAuthState(identity, true);
      }
    } finally {
      blocked.finish();
      await blocked.pending;
      cleanup.mockRestore();
    }
  });
});

it.each([
  {
    name: "a mistyped name",
    command: "/allowlist remove dm 2001",
    reply: "⚠️ 2001 wasn't on the DM allowlist. Nothing changed.",
    configured: ["100"],
    paired: ["200"],
  },
  {
    name: "a mistyped name in the pairing store",
    command: "/allowlist remove dm --store 2001",
    reply: "⚠️ 2001 wasn't on the DM allowlist. Nothing changed.",
    configured: ["100"],
    paired: ["200"],
  },
  {
    name: "a paired person",
    command: "/allowlist remove dm 200",
    reply: "✅ DM allowlist removed: pairing store.",
    configured: ["100"],
    paired: [],
  },
  {
    name: "a configured person from the pairing store",
    command: "/allowlist remove dm --store 100",
    reply:
      "⚠️ 100 wasn't on the DM allowlist. Nothing changed. 100 still has access through the config. To remove it everywhere, send /allowlist remove dm 100.",
    configured: ["100"],
    paired: ["200"],
  },
  {
    name: "a paired person from the config",
    command: "/allowlist remove dm --config 200",
    reply:
      "⚠️ 200 wasn't on the DM allowlist. Nothing changed. 200 still has access through the pairing store. To remove it everywhere, send /allowlist remove dm 200.",
    configured: ["100"],
    paired: ["200"],
  },
  {
    name: "an already paired person",
    command: "/allowlist add dm --store 200",
    reply: "✅ Already allowlisted.",
    configured: ["100"],
    paired: ["200"],
  },
])("reports what /allowlist really changed for $name", async (testCase) => {
  await withTestChannelRegistry({ ...discord, pairing: { idLabel: "discordUserId" } }, () =>
    withAdminIngress(async (fixture) => {
      const { cfg, state } = fixture;
      cfg.commands = { ...cfg.commands, text: true, config: true };
      const team = cfg.channels!.discord!.accounts!.team!;
      const params = await adminParams(testCase.command, fixture);
      team.allowFrom = ["100"];
      await state.writeConfig(cfg);
      await addChannelAllowFromStoreEntry({ channel: "discord", accountId: "team", entry: "200" });

      const result = await handleAllowlistCommand(params, true);

      expect(result?.reply?.text).toBe(testCase.reply);
      expect(await readChannelAllowFromStore("discord", process.env, "team")).toEqual(
        testCase.paired,
      );
      const persisted = JSON.parse(await readFile(state.configPath, "utf8")) as OpenClawConfig;
      expect(persisted.channels?.discord?.accounts?.team?.allowFrom).toEqual(testCase.configured);
    }),
  );
});
