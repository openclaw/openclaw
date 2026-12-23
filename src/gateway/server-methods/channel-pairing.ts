import { asOptionalRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  errorShape,
  type ChannelsPairingApproveResult,
  type ChannelsPairingRequest,
  validateChannelsPairingApproveParams,
  validateChannelsPairingDismissParams,
  validateChannelsPairingListParams,
} from "../../../packages/gateway-protocol/src/index.js";
import {
  describeChannelAccount,
  resolveChannelAccount,
  resolvePluginDmPolicy,
} from "../../channels/account-resolution.js";
import { resolveChannelDmPolicy } from "../../channels/plugins/dm-access.js";
import { listChannelPlugins } from "../../channels/plugins/index.js";
import { notifyPairingApproved } from "../../channels/plugins/pairing.js";
import type { AnyChannelPlugin as ChannelPlugin } from "../../channels/plugins/types.plugin.js";
import { hasConfiguredCommandOwners } from "../../commands/doctor-command-owner.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { bootstrapCommandOwnerFromPairing } from "../../pairing/command-owner.js";
import {
  approveChannelPairingCode,
  approveChannelPairingRequest,
  CHANNEL_PAIRING_PENDING_MAX,
  CHANNEL_PAIRING_PENDING_TTL_MS,
  dismissChannelPairingRequest,
  listChannelPairingRequests,
  resolveChannelPairingRequestId,
} from "../../pairing/pairing-store.js";
import { UserChannelIdentityConflictError } from "../../state/user-channel-identities.js";
import { changeCanonicalUserChannelIdentity } from "../../state/user-channel-identity-operations.js";
import { hasGatewayAdminScope } from "../operator-scopes.js";
import { formatForLog } from "../ws-log.js";
import { captureLocalStateMutationGuard } from "./local-state-owner.js";
import { respondError, respondUnavailable, respondUnavailableOnThrow } from "./response.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandlerOptions, GatewayRequestHandlers, RespondFn } from "./types.js";
import { prepareUserProfileAdministration } from "./users-profile-access.js";
import { defineValidatedGatewayHandler } from "./validation.js";

type PairingAccount = {
  plugin: ChannelPlugin;
  pairing: NonNullable<ChannelPlugin["pairing"]>;
  accountId: string;
  accountLabel?: string;
};

class InvalidPairingTargetError extends Error {}

async function listPairingAccounts(params: {
  cfg: OpenClawConfig;
  channel?: string;
  accountId?: string;
}): Promise<PairingAccount[]> {
  const requestedChannel = normalizeOptionalLowercaseString(params.channel);
  const requestedAccount = normalizeOptionalLowercaseString(params.accountId);
  const pairingPlugins = listChannelPlugins().flatMap((plugin) =>
    plugin.pairing ? [{ plugin, pairing: plugin.pairing }] : [],
  );
  if (requestedChannel && !pairingPlugins.some(({ plugin }) => plugin.id === requestedChannel)) {
    throw new InvalidPairingTargetError(`unknown pairing channel: ${params.channel}`);
  }

  const accounts: PairingAccount[] = [];
  for (const { plugin, pairing } of pairingPlugins) {
    if (requestedChannel && plugin.id !== requestedChannel) {
      continue;
    }
    for (const accountId of plugin.config.listAccountIds(params.cfg)) {
      if (requestedAccount && accountId.toLowerCase() !== requestedAccount) {
        continue;
      }
      const account = await resolveChannelAccount({ plugin, cfg: params.cfg, accountId });
      const configured = plugin.config.isConfigured
        ? await plugin.config.isConfigured(account, params.cfg)
        : asRecord(account)?.configured !== false;
      if (!configured) {
        continue;
      }
      const record = asRecord(account);
      const policy =
        (await resolvePluginDmPolicy({ plugin, cfg: params.cfg, accountId, account }))?.policy ||
        resolveChannelDmPolicy({
          account: record,
          parent: asRecord(record?.config),
          defaultPolicy: "pairing",
        });
      if (policy !== "pairing") {
        continue;
      }
      const described = await describeChannelAccount({ plugin, account, cfg: params.cfg });
      const accountLabel =
        normalizeOptionalString(described?.name) ??
        normalizeOptionalString(asRecord(account)?.name);
      accounts.push({
        plugin,
        pairing,
        accountId,
        ...(accountLabel ? { accountLabel } : {}),
      });
    }
  }
  return accounts;
}

async function resolvePairingAccount(params: {
  cfg: OpenClawConfig;
  channel: string;
  accountId: string;
  respond: RespondFn;
}): Promise<PairingAccount | null> {
  try {
    const accounts = await listPairingAccounts(params);
    if (accounts.length === 1) {
      return accounts[0] ?? null;
    }
    invalidPairingRequest(
      params.respond,
      `channel account does not use DM pairing: ${params.channel}:${params.accountId}`,
    );
  } catch (error) {
    respondPairingFailure(params.respond, error);
  }
  return null;
}

function publicAccount(account: PairingAccount) {
  return {
    channel: account.plugin.id,
    channelLabel: account.plugin.meta.label,
    accountId: account.accountId,
    ...(account.accountLabel ? { accountLabel: account.accountLabel } : {}),
    notifySupported: Boolean(account.pairing.notifyApproval || account.plugin.outbound?.sendText),
  };
}

function publicRequest(params: {
  account: PairingAccount;
  request: Awaited<ReturnType<typeof listChannelPairingRequests>>[number];
}): ChannelsPairingRequest {
  const metadata = params.request.meta
    ? Object.fromEntries(
        Object.entries(params.request.meta).filter(
          ([key, value]) => key !== "accountId" && key !== "senderId" && value,
        ),
      )
    : undefined;
  const createdAtMs = Date.parse(params.request.createdAt);
  const senderId = params.request.meta?.senderId ?? params.request.id;
  return {
    requestId: resolveChannelPairingRequestId(params.account.plugin.id, params.request),
    ...publicAccount(params.account),
    senderId,
    senderLabel: params.account.pairing.idLabel,
    ...(metadata && Object.keys(metadata).length > 0 ? { metadata } : {}),
    createdAt: params.request.createdAt,
    lastSeenAt: params.request.lastSeenAt,
    expiresAt: new Date(createdAtMs + CHANNEL_PAIRING_PENDING_TTL_MS).toISOString(),
  };
}

function invalidPairingRequest(respond: RespondFn, message: string): void {
  respondError(respond, ErrorCodes.INVALID_REQUEST, message);
}

function respondPairingFailure(respond: RespondFn, error: unknown): void {
  respondError(
    respond,
    error instanceof InvalidPairingTargetError
      ? ErrorCodes.INVALID_REQUEST
      : ErrorCodes.UNAVAILABLE,
    formatForLog(error),
  );
}

function capturePairingCliGuard(expectedOwnerId: string, opts: GatewayRequestHandlerOptions) {
  if (!hasGatewayAdminScope(opts.client)) {
    opts.respond(
      false,
      undefined,
      errorShape(ErrorCodes.FORBIDDEN, "missing scope: operator.admin", {
        details: { mutationAccepted: false },
      }),
    );
    return null;
  }
  try {
    return captureLocalStateMutationGuard(expectedOwnerId, opts);
  } catch (error) {
    opts.respond(
      false,
      undefined,
      errorShape(ErrorCodes.UNAVAILABLE, formatForLog(error), {
        details: { reason: "STATE_OWNER_CHANGED", mutationAccepted: false },
        retryable: false,
      }),
    );
    return null;
  }
}

export const channelPairingHandlers: GatewayRequestHandlers = {
  "channels.pairing.list": defineValidatedGatewayHandler(
    "channels.pairing.list",
    validateChannelsPairingListParams,
    async (opts) => {
      const { params, respond, context } = opts;
      if ("format" in params) {
        const assertCurrent = capturePairingCliGuard(params.expectedOwnerId, opts);
        if (!assertCurrent) {
          return;
        }
        await respondUnavailableOnThrow(respond, async () => {
          const requests = await listChannelPairingRequests(
            params.channel,
            process.env,
            params.accountId,
            assertCurrent,
          );
          respond(true, requests, undefined);
        });
        return;
      }
      try {
        const cfg = context.getRuntimeConfig();
        const accounts = await listPairingAccounts({
          cfg,
          ...(params.channel ? { channel: params.channel } : {}),
          ...(params.accountId ? { accountId: params.accountId } : {}),
        });
        const requests: ChannelsPairingRequest[] = [];
        for (const account of accounts) {
          const pending = await listChannelPairingRequests(
            account.plugin.id,
            process.env,
            account.accountId,
          );
          requests.push(...pending.map((request) => publicRequest({ account, request })));
        }
        respond(
          true,
          {
            accounts: accounts.map(publicAccount),
            requests,
            commandOwnerConfigured: hasConfiguredCommandOwners(cfg),
            limits: {
              pendingPerAccount: CHANNEL_PAIRING_PENDING_MAX,
              ttlMs: CHANNEL_PAIRING_PENDING_TTL_MS,
            },
          },
          undefined,
        );
      } catch (error) {
        respondPairingFailure(respond, error);
      }
    },
  ),

  "channels.pairing.approve": defineValidatedGatewayHandler(
    "channels.pairing.approve",
    validateChannelsPairingApproveParams,
    async (opts) => {
      const { params, respond, context } = opts;
      if ("code" in params) {
        const assertCurrent = capturePairingCliGuard(params.expectedOwnerId, opts);
        if (!assertCurrent) {
          return;
        }
        await respondUnavailableOnThrow(respond, async () => {
          const approved = await approveChannelPairingCode({
            channel: params.channel,
            code: params.code,
            accountId: params.accountId,
            assertCurrent,
          });
          respond(true, approved, undefined);
        });
        return;
      }
      const cfg = context.getRuntimeConfig();
      const account = await resolvePairingAccount({ ...params, cfg, respond });
      if (!account) {
        return;
      }
      if (params.linkProfileId !== undefined) {
        try {
          await prepareUserProfileAdministration(opts);
        } catch (error) {
          respondError(respond, ErrorCodes.FORBIDDEN, formatForLog(error));
          return;
        }
      }
      try {
        const approved = await approveChannelPairingRequest({
          channel: account.plugin.id,
          accountId: account.accountId,
          requestId: params.requestId,
          pairingAdapter: account.pairing,
        });
        if (!approved) {
          invalidPairingRequest(respond, "pending DM access request no longer exists");
          return;
        }

        let commandOwnerBootstrap: ChannelsPairingApproveResult["commandOwnerBootstrap"] =
          "not-requested";
        if (params.bootstrapCommandOwner === true) {
          try {
            commandOwnerBootstrap = (
              await bootstrapCommandOwnerFromPairing({
                channel: account.plugin.id,
                accountId: account.accountId,
                id: approved.id,
              })
            ).status;
          } catch (error) {
            context.logGateway.warn(
              `DM pairing command-owner bootstrap failed channel=${account.plugin.id} account=${account.accountId}: ${formatForLog(error)}`,
            );
            commandOwnerBootstrap = "unavailable";
          }
        }

        const senderId = approved.entry.meta?.senderId ?? approved.id;
        let identityLink: ChannelsPairingApproveResult["identityLink"] = "not-requested";
        if (params.linkProfileId !== undefined) {
          try {
            await changeCanonicalUserChannelIdentity("link", params.linkProfileId, {
              channelId: account.plugin.id,
              accountId: account.accountId,
              senderId,
            });
            identityLink = "linked";
          } catch (error) {
            if (error instanceof UserChannelIdentityConflictError) {
              identityLink = "linked-elsewhere";
            } else {
              context.logGateway.warn(
                `DM pairing identity link failed channel=${account.plugin.id} account=${account.accountId}: ${formatForLog(error)}`,
              );
              identityLink = "unavailable";
            }
          }
        }

        let notification: ChannelsPairingApproveResult["notification"] = "not-requested";
        if (params.notify === true) {
          try {
            notification = await notifyPairingApproved({
              channelId: account.plugin.id,
              accountId: account.accountId,
              id: approved.id,
              cfg,
              pairingAdapter: account.pairing,
              gatewayOwnedDelivery: true,
              ...(approved.entry.meta ? { meta: approved.entry.meta } : {}),
            });
          } catch (error) {
            context.logGateway.warn(
              `DM pairing approval notification failed channel=${account.plugin.id} account=${account.accountId}: ${formatForLog(error)}`,
            );
            notification = "failed";
          }
        }

        respond(
          true,
          {
            requestId: params.requestId,
            senderId,
            notification,
            commandOwnerBootstrap,
            identityLink,
          },
          undefined,
        );
      } catch (error) {
        respondUnavailable(respond, error);
      }
    },
  ),

  "channels.pairing.dismiss": defineValidatedGatewayHandler(
    "channels.pairing.dismiss",
    validateChannelsPairingDismissParams,
    async (request) => {
      const { params, respond, context } = request;
      const account = await resolvePairingAccount({
        ...params,
        cfg: context.getRuntimeConfig(),
        respond,
      });
      if (!account) {
        return;
      }
      await respondUnavailableOnThrow(respond, async () => {
        const { assertCurrent } = readGatewayRequestMutationAuthority(request);
        assertCurrent();
        if (account.pairing.onDismiss && hasGatewayAdminScope(request.client)) {
          const pending = await listChannelPairingRequests(
            account.plugin.id,
            process.env,
            account.accountId,
            assertCurrent,
          );
          const entry = pending.find(
            (item) => resolveChannelPairingRequestId(account.plugin.id, item) === params.requestId,
          );
          if (!entry) {
            invalidPairingRequest(respond, "pending DM access request no longer exists");
            return;
          }
          assertCurrent();
          await account.pairing.onDismiss({ id: entry.id, meta: entry.meta, assertCurrent });
          assertCurrent();
        }
        const dismissed = await dismissChannelPairingRequest({
          channel: account.plugin.id,
          accountId: account.accountId,
          requestId: params.requestId,
        });
        if (!dismissed) {
          invalidPairingRequest(respond, "pending DM access request no longer exists");
          return;
        }
        respond(
          true,
          {
            requestId: params.requestId,
            senderId: dismissed.entry.meta?.senderId ?? dismissed.id,
          },
          undefined,
        );
      });
    },
  ),
};
