import { randomUUID } from "node:crypto";
import { Check } from "typebox/value";
import { GATEWAY_CLIENT_IDS } from "../../../packages/gateway-protocol/src/client-info.js";
import {
  ErrorCodes,
  errorShape,
  validateUsersChannelIdentityParams,
} from "../../../packages/gateway-protocol/src/index.js";
import {
  GATEWAY_OWNER_PROFILE_ID,
  UserChannelIdentitySchema,
  type UsersChannelIdentityResult,
} from "../../../packages/gateway-protocol/src/schema/users.js";
import { normalizeAllowFromEntry } from "../../auto-reply/sender-identity.js";
import { normalizeChatChannelId } from "../../channels/ids.js";
import { resolveChannelPluginRegistration } from "../../channels/plugins/registry.js";
import {
  resolveChannelConfigActivationFacts,
  resolveChannelConfigRecord,
} from "../../config/channel-config-activation.js";
import { parseAccountQualifiedCommandOwner } from "../../config/command-owner-selectors.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { UserChannelIdentityConflictError } from "../../state/user-channel-identities.js";
import {
  changeCanonicalUserChannelIdentity,
  listCanonicalUserChannelIdentities,
  readCanonicalUserChannelIdentityProfileId,
} from "../../state/user-channel-identity-operations.js";
import type { UserChannelIdentity } from "../../state/user-profiles.types.js";
import { cancelChannelLinkCode, issueChannelLinkCode } from "../channel-link-codes.js";
import { readChannelNotificationUnreachableReason } from "../channel-notification-reachability.js";
import { resolveLinkedRoleDmAccess } from "../channel-operator-authority.js";
import { hasGatewayAdminScope } from "../operator-scopes.js";
import { createProviderBrowserAuthSession } from "../provider-browser-auth.js";
import { preparePersonalProfileAction } from "./personal-profile-authorization.js";
import type { GatewayClient, GatewayRequestHandlers } from "./types.js";
import { defineValidatedGatewayMethod } from "./validation.js";

export async function resolveOwnerChannelSenders(
  cfg: OpenClawConfig,
  profileId: string,
  client: GatewayClient,
) {
  if (
    profileId !== GATEWAY_OWNER_PROFILE_ID ||
    !hasGatewayAdminScope(client) ||
    client.connect.client?.id !== GATEWAY_CLIENT_IDS.CONTROL_UI
  ) {
    return undefined;
  }
  const groups = new Map<string, UserChannelIdentity[]>();
  for (const entry of cfg.commands?.ownerAllowFrom ?? []) {
    const value = String(entry).trim();
    const colon = value.indexOf(":");
    if (value.includes("*") || colon < 1) {
      continue;
    }
    const scoped = parseAccountQualifiedCommandOwner(value);
    const prefix = value.slice(0, colon).toLowerCase();
    const channelId = scoped?.channelId ?? normalizeChatChannelId(prefix) ?? prefix;
    const sender = scoped?.senderId ?? value.slice(colon + 1).trim();
    if (!sender || channelId === "account") {
      continue;
    }
    const plugin = resolveChannelPluginRegistration(channelId, { loadedOnly: true })?.plugin;
    if (!plugin) {
      continue;
    }
    for (const accountId of plugin.config.listAccountIds(cfg)) {
      if (scoped && scoped.accountId !== accountId) {
        continue;
      }
      const ids = plugin.commands?.resolveOwnerSenderIds?.(sender) ?? [
        ...new Set([sender, ...normalizeAllowFromEntry({ cfg, plugin, accountId, value: sender })]),
      ];
      const variants = ids.map((senderId) => ({ channelId, accountId, senderId }));
      if (variants.every((identity) => Check(UserChannelIdentitySchema, identity))) {
        groups.set(JSON.stringify(variants), variants);
      }
    }
  }
  const senders: UserChannelIdentity[] = [];
  for (const variants of groups.values()) {
    const links = await Promise.all(
      variants.map((identity) => readCanonicalUserChannelIdentityProfileId(identity)),
    );
    if (!links.some(Boolean)) {
      senders.push(...variants);
    }
  }
  return senders;
}

type Pending = {
  requestId: string;
  result: UsersChannelIdentityResult;
  close: () => void;
};
const pending = new Map<string, Pending>();
const TIMEOUT_MS = 5 * 60_000;
function cancel(key: string) {
  const flow = pending.get(key);
  pending.delete(key);
  flow?.close();
}

export const usersChannelIdentityHandlers: GatewayRequestHandlers = {
  "users.channelIdentity": defineValidatedGatewayMethod(
    "users.channelIdentity",
    validateUsersChannelIdentityParams,
    async (options) => {
      try {
        const action = await preparePersonalProfileAction(options, "operator.sessions.read");
        if (action.owner === GATEWAY_OWNER_PROFILE_ID) {
          throw new Error("Sign in with your own profile to link a channel account.");
        }
        const { params, context, client } = options;
        const resolveChannelPlugin = (channelId: string) =>
          resolveChannelPluginRegistration(channelId, {
            loadedOnly: resolveChannelConfigRecord(context.getRuntimeConfig(), channelId) === null,
          })?.plugin;
        const links = await listCanonicalUserChannelIdentities(action.owner);
        action.assertCurrent();
        if (params.action === "status") {
          const linksByChannel = new Map<string, Map<string, typeof links>>();
          for (const link of links) {
            const { channelId, accountId } = link.identity;
            if (params.channelId && params.channelId !== channelId) {
              continue;
            }
            let byAccount = linksByChannel.get(channelId);
            if (!byAccount) {
              byAccount = new Map();
              linksByChannel.set(channelId, byAccount);
            }
            const group = byAccount.get(accountId);
            if (group) {
              group.push(link);
            } else {
              byAccount.set(accountId, [link]);
            }
          }
          const channelIds = params.channelId
            ? [params.channelId]
            : [
                ...new Set([
                  ...resolveChannelConfigActivationFacts(context.getRuntimeConfig()),
                  ...linksByChannel.keys(),
                ]),
              ];
          const accounts = await Promise.all(
            channelIds.map(async (channelId) => {
              const channelPlugin = resolveChannelPlugin(channelId);
              const byAccount = linksByChannel.get(channelId);
              const ids = new Set([
                ...(channelPlugin?.config.listAccountIds(context.getRuntimeConfig()) ?? []),
                ...(byAccount?.keys() ?? []),
              ]);
              return await Promise.all(
                [...ids].map(async (accountId) => {
                  const linked = byAccount?.get(accountId) ?? [];
                  const unreachable = linked.flatMap(({ identity }) => {
                    const reason = readChannelNotificationUnreachableReason(
                      context.getRuntimeConfig(),
                      identity,
                    );
                    return reason ? [{ senderId: identity.senderId, reason }] : [];
                  });
                  return {
                    channelId,
                    label: channelPlugin?.meta.label || channelId,
                    accountId,
                    available: Boolean(
                      await channelPlugin?.identityLink?.prepare(
                        context.getRuntimeConfig(),
                        accountId,
                      ),
                    ),
                    senderIds: linked.map((link) => link.identity.senderId),
                    roleDmAccess: linked[0]
                      ? await resolveLinkedRoleDmAccess(
                          context.getRuntimeConfig(),
                          linked[0].identity,
                        )
                      : undefined,
                    unreachable: unreachable.length > 0 ? unreachable : undefined,
                  };
                }),
              );
            }),
          );
          action.assertCurrent();
          options.respond(true, {
            status: "ready",
            accounts: accounts.flat(),
          } satisfies UsersChannelIdentityResult);
          return;
        }
        const { channelId, accountId } = params;
        const resolvePlugin = () => resolveChannelPlugin(channelId);
        const plugin = resolvePlugin();
        const key = JSON.stringify([action.owner, channelId, accountId]);
        if (params.action === "poll" || params.action === "cancel") {
          const flow = pending.get(key);
          if (!flow || flow.requestId !== params.requestId) {
            throw new Error("Account linking expired. Connect again from your profile.");
          }
          if (params.action === "cancel") {
            cancel(key);
            options.respond(true, { status: "cancelled" } satisfies UsersChannelIdentityResult);
          } else {
            options.respond(true, flow.result);
          }
          return;
        }
        const linked = links.filter(
          (link) => link.identity.channelId === channelId && link.identity.accountId === accountId,
        );
        if (params.action === "disconnect") {
          cancel(key);
          cancelChannelLinkCode({ profileId: action.owner, channelId, accountId });
          for (const link of linked) {
            await changeCanonicalUserChannelIdentity("unlink", action.owner, link.identity, {
              assertCurrent: action.assertCurrent,
            });
          }
          options.respond(true, { status: "ready" } satisfies UsersChannelIdentityResult);
          return;
        }
        if (linked.length) {
          throw new Error("Disconnect your linked account before connecting another one.");
        }
        if (params.action === "code") {
          if (!plugin?.config.listAccountIds(context.getRuntimeConfig()).includes(accountId)) {
            throw new Error("This channel account is not configured on this Gateway.");
          }
          const issued = issueChannelLinkCode({ profileId: action.owner, channelId, accountId });
          options.respond(true, {
            status: "pending",
            ...issued,
          } satisfies UsersChannelIdentityResult);
          return;
        }
        const adapter = await plugin?.identityLink?.prepare(context.getRuntimeConfig(), accountId);
        action.assertCurrent();
        if (!adapter) {
          throw new Error(
            "Account linking is not configured for this channel account. Ask your Gateway administrator.",
          );
        }
        const ready = createDeferredCore<string>();
        const session = createProviderBrowserAuthSession({
          signal: action.signal,
          browserOrigin: client?.browserOrigin,
          authPolicy: client?.authPolicy,
          browserBinding: {
            cookieName: "openclaw-channel-link-" + params.browserNonce,
            cookieValue: params.browserNonce,
          },
          openUrl: async (url) => {
            ready.resolve(url);
          },
        });
        cancel(key);
        const requestId = randomUUID();
        const cleanup = setTimeout(() => {
          if (pending.get(key) === flow) {
            cancel(key);
          }
        }, TIMEOUT_MS + 60_000);
        cleanup.unref();
        const flow: Pending = {
          requestId,
          result: { status: "pending", requestId },
          close: () => {
            clearTimeout(cleanup);
            session.close();
          },
        };
        pending.set(key, flow);
        const assertCurrent = () => {
          action.assertCurrent();
          session.assertCurrent();
          if (
            pending.get(key) !== flow ||
            !adapter.isCurrent(context.getRuntimeConfig()) ||
            resolvePlugin() !== plugin
          ) {
            throw new Error("Account linking changed. Connect again from your profile.");
          }
        };
        let redirectUri = "";
        void session
          .authorizePrepared({
            timeoutMs: TIMEOUT_MS,
            prepare: (redirectUrl) => {
              assertCurrent();
              redirectUri = redirectUrl;
              const state = randomUUID();
              return { state, authorizationUrl: adapter.authorizationUrl({ state, redirectUri }) };
            },
          })
          .then(async ({ code }) => {
            const callbackAction = await preparePersonalProfileAction(
              options,
              "operator.sessions.read",
            );
            if (callbackAction.owner !== action.owner) {
              throw new Error("Account linking changed. Connect again from your profile.");
            }
            assertCurrent();
            const identity = await adapter.exchange({
              code,
              redirectUri,
              signal: session.signal,
              assertCurrent,
            });
            assertCurrent();
            await changeCanonicalUserChannelIdentity(
              "link",
              action.owner,
              { channelId, accountId, senderId: identity.senderId },
              { assertCurrent },
            );
            flow.result = { status: "linked", requestId };
          })
          .catch((error: unknown) => {
            const message =
              error instanceof UserChannelIdentityConflictError
                ? "This channel account is already linked to another profile. Disconnect it there first or contact your administrator."
                : "Account linking was not completed. Check your sign-in and try connecting again.";
            flow.result = { status: "failed", requestId, message };
            ready.reject(new Error(message));
          })
          .finally(() => {
            session.close();
          });
        const authorizationUrl = await ready.promise;
        action.assertCurrent();
        options.respond(true, {
          status: "pending",
          requestId,
          authorizationUrl,
        } satisfies UsersChannelIdentityResult);
      } catch (error) {
        options.respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            error instanceof Error ? error.message : "Account linking is unavailable. Try again.",
          ),
        );
      }
    },
  ),
};
