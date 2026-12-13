import { isDeepStrictEqual } from "node:util";
import type { ApprovalChannelReviewer } from "../../packages/gateway-protocol/src/index.js";
import {
  prepareCommandOwnerAuthority,
  type PreparedCommandOwnerAuthority,
} from "../auto-reply/command-owner-facts.js";
import {
  getLoadedChannelPlugin,
  resolveChannelApprovalCapability,
} from "../channels/plugins/index.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { captureMemoryExactSessionReader } from "../config/sessions/session-accessor.memory-exact-read.js";
import { retainPreparedSessionEntryPredicate } from "../config/sessions/session-accessor.sqlite-entry-cache-publication-state.js";
import { resolveSqliteSessionKey } from "../config/sessions/session-accessor.sqlite-scope.js";
import { withSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { canChannelEnforcePluginReviewerPolicy } from "../infra/approval-channel-policy-support.js";
import {
  doesApprovalRequestSelectChannelAccountFromDelivery,
  type ApprovalRequestLike,
  type ApprovalRequestSessionDelivery,
} from "../infra/approval-request-account-binding.js";
import { isApprovalRequestKind, type ChannelApprovalKind } from "../infra/approval-types.js";
import { parseAgentSessionKey } from "../routing/session-key.js";

type PreparedApprovalChannelCustody = {
  resolverId: string;
  authorizes: (request: ApprovalRequestLike) => Promise<boolean>;
  isCurrent: (request: ApprovalRequestLike) => boolean;
  [Symbol.dispose]: () => void;
};

function sameDelivery(
  before: Pick<SessionEntry, "sessionId" | "delivery"> | undefined,
  after: Pick<SessionEntry, "sessionId" | "delivery"> | undefined,
) {
  return (
    before?.sessionId === after?.sessionId && isDeepStrictEqual(before?.delivery, after?.delivery)
  );
}

export function prepareApprovalChannelCustody(params: {
  cfg: OpenClawConfig;
  getCfg?: () => OpenClawConfig;
  assertCurrent?: () => void;
  approvalKind: ChannelApprovalKind;
  reviewer: ApprovalChannelReviewer;
}): PreparedApprovalChannelCustody | null {
  const channel = params.reviewer.channel.trim().toLowerCase();
  const accountId = params.reviewer.accountId.trim();
  const senderId = params.reviewer.senderId.trim();
  if (!channel || !accountId || !senderId) {
    return null;
  }
  const plugin = getLoadedChannelPlugin(channel);
  const capability = resolveChannelApprovalCapability(plugin);
  if (
    params.approvalKind === "plugin" &&
    !canChannelEnforcePluginReviewerPolicy(params.cfg, channel, capability)
  ) {
    return null;
  }
  const authorizeActorAction =
    capability?.authorizeActorActionAsync ?? capability?.authorizeActorAction;
  const configCurrent = () =>
    (!params.getCfg || params.getCfg() === params.cfg) &&
    getLoadedChannelPlugin(channel) === plugin;
  if (!authorizeActorAction && params.approvalKind === "system-agent") {
    const prepared = new Map<
      ApprovalRequestLike,
      { authorized: boolean; isCurrent: () => boolean }
    >();
    let active = true;
    const assertCurrent = () => {
      params.assertCurrent?.();
      if (!active || !configCurrent()) {
        throw new Error("approval reviewer policy changed during preparation");
      }
    };
    return {
      resolverId: `${channel}:${accountId}`,
      async authorizes(request) {
        const existing = prepared.get(request);
        if (existing) {
          return active && configCurrent() && existing.authorized && existing.isCurrent();
        }
        assertCurrent();
        const owner = await prepareCommandOwnerAuthority(params.cfg, {
          channel,
          accountId,
          senderId,
        });
        assertCurrent();
        const isCurrent = () =>
          owner.isCurrent(params.getCfg?.() ?? params.cfg) && !owner.signal?.aborted;
        const authorized = Boolean(owner.source) && isCurrent();
        prepared.set(request, { authorized, isCurrent });
        return authorized && isCurrent();
      },
      isCurrent(request) {
        const state = prepared.get(request);
        return active && configCurrent() && state?.authorized === true && state.isCurrent();
      },
      [Symbol.dispose]() {
        active = false;
        prepared.clear();
      },
    };
  }
  if (!plugin || !plugin.config.listAccountIds(params.cfg).includes(accountId)) {
    return null;
  }
  const prepared = new Map<
    ApprovalRequestLike,
    {
      authorized: boolean;
      isCurrent: () => boolean;
      release: () => void;
    }
  >();
  let active = true;
  const assertCurrent = () => {
    params.assertCurrent?.();
    if (!active || !configCurrent()) {
      throw new Error("approval reviewer policy changed during preparation");
    }
  };
  return {
    resolverId: `${channel}:${accountId}`,
    async authorizes(request) {
      const existing = prepared.get(request);
      if (existing) {
        return active && configCurrent() && existing.authorized && existing.isCurrent();
      }
      assertCurrent();
      if (!isApprovalRequestKind(request, params.approvalKind)) {
        return false;
      }
      const sessionKey = request.request.sessionKey?.trim() ?? "";
      const agentId =
        parseAgentSessionKey(sessionKey)?.agentId ?? request.request.agentId ?? "main";
      let delivery: ApprovalRequestSessionDelivery | null = null;
      let isCurrent = () => true;
      let release = () => {};
      const memory =
        sessionKey &&
        captureMemoryExactSessionReader(
          {
            sessionKey,
            agentId,
            storePath: resolveSessionStorePathCore(params.cfg.session?.store, { agentId }),
          },
          assertCurrent,
        );
      try {
        if (memory) {
          const entry = memory.read(sessionKey, "list");
          delivery = entry ?? null;
          isCurrent = () => sameDelivery(entry, memory.read(sessionKey, "list"));
        } else if (
          sessionKey &&
          (!request.request.turnSourceAccountId ||
            (request.request.turnSourceChannel &&
              request.request.turnSourceChannel.trim().toLowerCase() !== channel))
        ) {
          const scope = {
            agentId,
            storePath: resolveSessionStorePathCore(params.cfg.session?.store, { agentId }),
            sessionKey,
            projection: "list" as const,
            hydrateSkillPromptRefs: false,
          };
          await withSessionEntryReadOnlyInWorker(scope, assertCurrent, async (read, owner) => {
            if (!read.ok) {
              throw read.error;
            }
            delivery = read.value ?? null;
            if (owner.source) {
              const retained = retainPreparedSessionEntryPredicate({
                databaseIdentity: `file:${owner.source.databaseIdentity}`,
                sessionKey: resolveSqliteSessionKey(sessionKey, agentId),
                entry: read.value,
                matches: sameDelivery,
              });
              isCurrent = retained.isCurrent;
              release = retained.release;
            }
          });
        }
        const accountIds = plugin.config.listAccountIds(params.cfg);
        const ownerAuthorities = new Map<string, PreparedCommandOwnerAuthority>();
        const eligibleAccountIds = authorizeActorAction
          ? (
              await Promise.all(
                accountIds.map(async (candidateAccountId) => {
                  const result = await authorizeActorAction({
                    cfg: params.cfg,
                    accountId: candidateAccountId,
                    senderId,
                    action: "approve",
                    approvalKind: params.approvalKind,
                    request,
                    conversationId: params.reviewer.conversationId,
                    sessionDelivery: delivery,
                  });
                  return result.authorized ? candidateAccountId : undefined;
                }),
              )
            ).filter((value): value is string => value !== undefined)
          : (
              await Promise.all(
                accountIds.map(async (candidateAccountId) => {
                  const owner = await prepareCommandOwnerAuthority(params.cfg, {
                    channel,
                    accountId: candidateAccountId,
                    senderId,
                  });
                  if (owner.source && owner.isCurrent(params.cfg) && !owner.signal?.aborted) {
                    ownerAuthorities.set(candidateAccountId, owner);
                    return candidateAccountId;
                  }
                  return undefined;
                }),
              )
            ).filter((value): value is string => value !== undefined);
        assertCurrent();
        const accountOwner = ownerAuthorities.get(accountId);
        const deliveryIsCurrent = isCurrent;
        const entryIsCurrent = accountOwner
          ? () =>
              deliveryIsCurrent() &&
              accountOwner.isCurrent(params.getCfg?.() ?? params.cfg) &&
              !accountOwner.signal?.aborted
          : deliveryIsCurrent;
        const authorized =
          eligibleAccountIds.includes(accountId) &&
          doesApprovalRequestSelectChannelAccountFromDelivery(
            {
              cfg: params.cfg,
              request,
              channel,
              accountId,
              defaultAccountId: plugin.config.defaultAccountId?.(params.cfg) ?? "",
              eligibleAccountIds,
            },
            delivery,
          );
        prepared.set(request, { authorized, isCurrent: entryIsCurrent, release });
        return authorized && entryIsCurrent();
      } catch (error) {
        release();
        throw error;
      }
    },
    isCurrent(request) {
      const state = prepared.get(request);
      return active && configCurrent() && state?.authorized === true && state.isCurrent();
    },
    [Symbol.dispose]() {
      active = false;
      for (const state of prepared.values()) {
        state.release();
      }
      prepared.clear();
    },
  };
}
