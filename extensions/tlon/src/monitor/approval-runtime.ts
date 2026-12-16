import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime";
import type { TlonClubPolicy, TlonClubRules } from "../config-schema.js";
import {
  putTlonSetting,
  TLON_PENDING_APPROVAL_LIMIT,
  type PendingApproval,
  type TlonSettingsStore,
} from "../settings.js";
import { normalizeShip } from "../targets.js";
import { sendDm } from "../urbit/send.js";
import type { UrbitSSEClient } from "../urbit/sse-client.js";
import {
  findPendingApproval,
  formatApprovalConfirmation,
  requiresResendAfterApproval,
  formatApprovalRequest,
  formatBlockedList,
  formatPendingList,
  parseAdminCommand,
  parseApprovalResponse,
  removePendingApproval,
} from "./approval.js";

type TlonApprovalApi = Pick<UrbitSSEClient, "poke" | "scry">;

export function createTlonApprovalRuntime(params: {
  api: TlonApprovalApi;
  runtime: RuntimeEnv;
  botShipName: string;
  state: {
    pendingApprovals: PendingApproval[];
    currentSettings: TlonSettingsStore;
    effectiveDmAllowlist: string[];
    effectiveClubPolicy: TlonClubPolicy;
    effectiveClubRules: TlonClubRules;
    effectiveOwnerShip: string | null;
  };
  processApprovedMessage: (approval: PendingApproval) => Promise<void>;
  refreshWatchedChannels: () => Promise<number>;
}) {
  const { api, runtime, botShipName, state, processApprovedMessage, refreshWatchedChannels } =
    params;

  let approvalOverflowNoticeSent = false;
  let approvalOverflowNoticeAttempts = 0;

  const savePendingApprovals = async (required = false): Promise<void> => {
    try {
      await putTlonSetting(api, "pendingApprovals", JSON.stringify(state.pendingApprovals));
    } catch (err) {
      runtime.error?.(`[tlon] Failed to save pending approvals: ${String(err)}`);
      if (required) {
        throw err;
      }
    }
  };

  const addToDmAllowlist = async (ship: string): Promise<boolean> => {
    const normalizedShip = normalizeShip(ship);
    const previous = state.effectiveDmAllowlist;
    const next = previous.includes(normalizedShip) ? previous : [...previous, normalizedShip];
    try {
      await putTlonSetting(api, "dmAllowlist", next);
      if (state.effectiveDmAllowlist === previous) {
        state.effectiveDmAllowlist = next;
      }
      runtime.log?.(`[tlon] Added ${normalizedShip} to dmAllowlist`);
      return true;
    } catch (err) {
      runtime.error?.(`[tlon] Failed to update dmAllowlist: ${String(err)}`);
      return false;
    }
  };

  const addToChannelAllowlist = async (ship: string, channelNest: string): Promise<boolean> => {
    const normalizedShip = normalizeShip(ship);
    const currentSettings = state.currentSettings;
    const channelRules = currentSettings.channelRules ?? {};
    const rule = channelRules[channelNest] ?? { mode: "restricted", allowedShips: [] };
    const allowedShips = [...(rule.allowedShips ?? [])];

    if (!allowedShips.includes(normalizedShip)) {
      allowedShips.push(normalizedShip);
    }

    const updatedRules = {
      ...channelRules,
      [channelNest]: { ...rule, allowedShips },
    };
    try {
      await putTlonSetting(api, "channelRules", JSON.stringify(updatedRules));
      if (state.currentSettings.channelRules === currentSettings.channelRules) {
        state.currentSettings = { ...state.currentSettings, channelRules: updatedRules };
      }
      runtime.log?.(`[tlon] Added ${normalizedShip} to ${channelNest} allowlist`);
      return true;
    } catch (err) {
      runtime.error?.(`[tlon] Failed to update channelRules: ${String(err)}`);
      return false;
    }
  };

  const setClubRule = async (clubId: string, rule: "allow" | "deny"): Promise<void> => {
    const clubRules = { ...state.effectiveClubRules, [clubId]: rule };
    // Publish the grant only after the settings owner accepts it. A failed write leaves it pending.
    await putTlonSetting(api, "clubRules", JSON.stringify(clubRules));
    state.effectiveClubRules = clubRules;
    state.currentSettings = { ...state.currentSettings, clubRules };
  };

  const setShipBlocked = async (ship: string, blocked: boolean): Promise<boolean> => {
    const normalizedShip = normalizeShip(ship);
    const action = blocked ? "block" : "unblock";
    try {
      await api.poke({
        app: "chat",
        mark: `chat-${action}-ship`,
        json: { ship: normalizedShip },
      });
      runtime.log?.(`[tlon] ${blocked ? "Blocked" : "Unblocked"} ship ${normalizedShip}`);
      return true;
    } catch (err) {
      runtime.error?.(`[tlon] Failed to ${action} ship ${normalizedShip}: ${String(err)}`);
      return false;
    }
  };

  const isShipBlocked = async (ship: string): Promise<boolean> => {
    const normalizedShip = normalizeShip(ship);
    try {
      const blocked = (await api.scry("/chat/blocked.json")) as string[] | undefined;
      return (
        Array.isArray(blocked) && blocked.some((item) => normalizeShip(item) === normalizedShip)
      );
    } catch (err) {
      runtime.log?.(`[tlon] Failed to check blocked list: ${String(err)}`);
      return false;
    }
  };

  const getBlockedShips = async (): Promise<string[]> => {
    try {
      const blocked = (await api.scry("/chat/blocked.json")) as string[] | undefined;
      return Array.isArray(blocked) ? blocked : [];
    } catch (err) {
      runtime.log?.(`[tlon] Failed to get blocked list: ${String(err)}`);
      return [];
    }
  };

  const sendOwnerNotification = async (message: string): Promise<boolean> => {
    const ownerShip = state.effectiveOwnerShip;
    if (!ownerShip) {
      runtime.log?.("[tlon] No ownerShip configured, cannot send notification");
      return false;
    }
    try {
      await sendDm({
        api,
        fromShip: botShipName,
        toShip: ownerShip,
        text: message,
      });
      runtime.log?.(`[tlon] Sent notification to owner ${ownerShip}`);
      return true;
    } catch (err) {
      runtime.error?.(`[tlon] Failed to send notification to owner: ${String(err)}`);
      return false;
    }
  };

  const queueApprovalRequestUnqueued = async (approval: PendingApproval): Promise<boolean> => {
    if (approval.clubId === undefined && (await isShipBlocked(approval.requestingShip))) {
      runtime.log?.(`[tlon] Ignoring request from blocked ship ${approval.requestingShip}`);
      return false;
    }

    const approvals = state.pendingApprovals;
    const existing = approvals.find((item) => {
      if (approval.type === "club") {
        return (
          item.type === "club" &&
          item.clubId === approval.clubId &&
          item.clubMode === approval.clubMode &&
          (approval.clubMode === "once" ||
            item.originalMessage?.messageId === approval.originalMessage?.messageId)
        );
      }
      return (
        item.type === approval.type &&
        item.requestingShip === approval.requestingShip &&
        item.clubId === approval.clubId &&
        (approval.type !== "channel" || item.channelNest === approval.channelNest) &&
        (approval.type !== "group" || item.groupFlag === approval.groupFlag)
      );
    });

    if (existing) {
      // One conversation prompt retains the first message and does not notify on every new claim.
      if (approval.type === "club") {
        return true;
      }
      if (approval.originalMessage) {
        existing.originalMessage = approval.originalMessage;
        existing.messagePreview = approval.messagePreview;
        // The stored message now comes from this request, so its provenance must follow it.
        if (approval.verifiedDirect === true) {
          existing.verifiedDirect = true;
        } else {
          delete existing.verifiedDirect;
        }
      }
      runtime.log?.(
        `[tlon] Updated existing approval for ${approval.requestingShip} (${approval.type}) - re-sending notification`,
      );
      await savePendingApprovals(true);
      await sendOwnerNotification(formatApprovalRequest(existing));
      return true;
    }

    if (approvals.length >= TLON_PENDING_APPROVAL_LIMIT) {
      runtime.log?.(
        `[tlon] Pending approval limit reached; ignoring ${approval.type} request from ${approval.requestingShip}`,
      );
      if (!approvalOverflowNoticeSent && approvalOverflowNoticeAttempts < 3) {
        approvalOverflowNoticeAttempts += 1;
        approvalOverflowNoticeSent = await sendOwnerNotification(
          `Pending approval queue is full (${approvals.length}). Resolve existing requests by replying with approve, deny, or block followed by the request ID before asking rejected requesters to retry.`,
        );
      }
      return false;
    }

    approvalOverflowNoticeSent = false;
    approvalOverflowNoticeAttempts = 0;
    const nextApprovals = [...approvals, approval];
    await putTlonSetting(api, "pendingApprovals", JSON.stringify(nextApprovals));
    state.pendingApprovals = nextApprovals;
    await sendOwnerNotification(formatApprovalRequest(approval));
    runtime.log?.(
      `[tlon] Queued approval request: ${approval.id} (${approval.type} from ${approval.requestingShip})`,
    );
    return true;
  };

  // Different ingress lanes can request approval together; serialize their shared settings row.
  let pendingRequestWrite = Promise.resolve();
  const queueApprovalRequest = (approval: PendingApproval): Promise<boolean> => {
    const result = pendingRequestWrite.then(() => queueApprovalRequestUnqueued(approval));
    pendingRequestWrite = result.then(
      () => {},
      () => {},
    );
    return result;
  };

  const handleApprovalResponse = async (text: string): Promise<boolean> => {
    const parsed = parseApprovalResponse(text);
    if (!parsed) {
      return false;
    }

    const approval = findPendingApproval(state.pendingApprovals, parsed.id);
    if (!approval) {
      await sendOwnerNotification(
        parsed.id
          ? `No pending approval found for ID: ${parsed.id}`
          : state.pendingApprovals.length > 1
            ? `Multiple approvals are pending. Include an approval ID with your decision.\n\n${formatPendingList(state.pendingApprovals)}`
            : "No pending approval found.",
      );
      return true;
    }

    // A queued decision checks the current policy when it starts. In-flight work may finish.
    if (
      approval.clubId !== undefined &&
      (state.effectiveClubPolicy === "disabled" ||
        state.effectiveClubRules[approval.clubId] === "deny")
    ) {
      await sendOwnerNotification(
        `Group DM ${approval.clubId} is disabled. No message was processed.`,
      );
      state.pendingApprovals = removePendingApproval(state.pendingApprovals, approval.id);
      await savePendingApprovals();
      return true;
    }

    const reportUnconfirmedAction = async () => {
      await sendOwnerNotification(
        `Could not confirm "${parsed.action} ${approval.id}". The request is still pending. Check the ship before retrying.`,
      );
      return true;
    };

    if (parsed.action === "approve") {
      switch (approval.type) {
        case "club":
          if (
            approval.clubId &&
            approval.clubMode === "once" &&
            state.effectiveClubPolicy === "approve-once"
          ) {
            await setClubRule(approval.clubId, "allow");
          } else if (approval.clubMode === "once") {
            await sendOwnerNotification(
              "The club policy changed. Send a new club message to request approval under the current policy.",
            );
            state.pendingApprovals = removePendingApproval(state.pendingApprovals, approval.id);
            await savePendingApprovals();
            return true;
          }
          if (approval.originalMessage) {
            await processApprovedMessage(approval);
          }
          break;
        case "dm":
          if (approval.clubId === undefined && !(await addToDmAllowlist(approval.requestingShip))) {
            return await reportUnconfirmedAction();
          }
          if (requiresResendAfterApproval(approval)) {
            runtime.log?.(
              `[tlon] Not replaying pre-upgrade DM request from ${approval.requestingShip}: sender provenance unknown; owner told to request a resend`,
            );
          } else if (approval.originalMessage) {
            runtime.log?.(
              `[tlon] Processing original message from ${approval.requestingShip} after approval`,
            );
            await processApprovedMessage(approval);
          }
          break;
        case "channel":
          if (approval.channelNest) {
            if (!(await addToChannelAllowlist(approval.requestingShip, approval.channelNest))) {
              return await reportUnconfirmedAction();
            }
            if (approval.originalMessage) {
              runtime.log?.(
                `[tlon] Processing original message from ${approval.requestingShip} in ${approval.channelNest} after approval`,
              );
              await processApprovedMessage(approval);
            }
          }
          break;
        case "group":
          if (approval.groupFlag) {
            try {
              await api.poke({
                app: "groups",
                mark: "group-join",
                json: {
                  flag: approval.groupFlag,
                  "join-all": true,
                },
              });
              runtime.log?.(`[tlon] Joined group ${approval.groupFlag} after approval`);
              setTimeout(() => {
                void (async () => {
                  try {
                    const newCount = await refreshWatchedChannels();
                    if (newCount > 0) {
                      runtime.log?.(
                        `[tlon] Discovered ${newCount} new channel(s) after joining group`,
                      );
                    }
                  } catch (err) {
                    runtime.log?.(
                      `[tlon] Channel discovery after group join failed: ${String(err)}`,
                    );
                  }
                })();
              }, 2000);
            } catch (err) {
              runtime.error?.(`[tlon] Failed to join group ${approval.groupFlag}: ${String(err)}`);
              return await reportUnconfirmedAction();
            }
          }
          break;
      }
    } else if (approval.type === "club" && approval.clubId) {
      await setClubRule(approval.clubId, "deny");
    } else if (parsed.action === "block" && approval.clubId === undefined) {
      if (!(await setShipBlocked(approval.requestingShip, true))) {
        return await reportUnconfirmedAction();
      }
    }
    await sendOwnerNotification(formatApprovalConfirmation(approval, parsed.action));

    state.pendingApprovals = removePendingApproval(state.pendingApprovals, approval.id);
    await savePendingApprovals();
    return true;
  };

  const handleAdminCommand = async (text: string): Promise<boolean> => {
    const command = parseAdminCommand(text);
    if (!command) {
      return false;
    }

    switch (command.type) {
      case "blocked": {
        const blockedShips = await getBlockedShips();
        await sendOwnerNotification(formatBlockedList(blockedShips));
        runtime.log?.(`[tlon] Owner requested blocked ships list (${blockedShips.length} ships)`);
        return true;
      }
      case "pending":
        await sendOwnerNotification(formatPendingList(state.pendingApprovals));
        runtime.log?.(
          `[tlon] Owner requested pending approvals list (${state.pendingApprovals.length} pending)`,
        );
        return true;
      case "unblock": {
        const shipToUnblock = command.ship;
        if (!(await isShipBlocked(shipToUnblock))) {
          await sendOwnerNotification(`${shipToUnblock} is not blocked.`);
          return true;
        }
        const success = await setShipBlocked(shipToUnblock, false);
        await sendOwnerNotification(
          success ? `Unblocked ${shipToUnblock}.` : `Failed to unblock ${shipToUnblock}.`,
        );
        return true;
      }
    }
    throw new Error("Unsupported Tlon admin command");
  };

  return {
    queueApprovalRequest,
    handleApprovalResponse,
    handleAdminCommand,
  };
}
