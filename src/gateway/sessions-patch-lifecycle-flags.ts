import type { ErrorShape, SessionsPatchParams } from "../../packages/gateway-protocol/src/index.js";
import { SessionsPatchMutationSchema } from "../../packages/gateway-protocol/src/schema/sessions-patch.js";
import { isPinnableSessionEntry } from "../config/sessions/session-pin-policy.js";
import type { InternalSessionEntry as SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  isIncognitoSessionKey,
  isSubagentSessionKey,
  parseAgentSessionKey,
} from "../routing/session-key.js";
import {
  isCronSessionDisplayKey,
  isSubagentSessionRow,
} from "../shared/session-list-visibility.js";
import {
  isAgentMainSessionKey,
  resolveProtectedSessionVisibilityError,
} from "./server-methods/sessions-shared.js";
import { invalidSessionRequest as invalid } from "./session-request-error.js";

export function isPersistentSidebarSession(cfg: OpenClawConfig, key: string, entry: SessionEntry) {
  return (
    Boolean(entry.sessionId) &&
    entry.archivedAt === undefined &&
    !entry.incognito &&
    !entry.pluginOwnerId &&
    !isIncognitoSessionKey(key) &&
    !isSubagentSessionRow(key, entry) &&
    !isCronSessionDisplayKey(key) &&
    Boolean(parseAgentSessionKey(key)) &&
    !isAgentMainSessionKey(cfg, key)
  );
}

export function preservesSessionRecency(patch: SessionsPatchParams): boolean {
  const fields = Object.entries(patch)
    .filter(
      ([key, value]) =>
        value !== undefined && Object.hasOwn(SessionsPatchMutationSchema.properties, key),
    )
    .map(([key]) => key);
  if (fields.length === 1) {
    const [field] = fields;
    if (
      field === "unread" ||
      field === "pinned" ||
      (field === "archived" && patch.archived === true)
    ) {
      return true;
    }
  }
  return fields.length > 0 && fields.every((field) => field === "icon" || field === "color");
}

export function resolveSessionSnoozeError(
  cfg: OpenClawConfig,
  storeKey: string,
  entry: SessionEntry,
  until: number,
  now: number,
) {
  const protectedError = resolveProtectedSessionVisibilityError(cfg, storeKey, "snooze");
  if (protectedError) {
    return protectedError;
  }
  if (entry.archivedAt !== undefined) {
    return invalid("cannot snooze an archived session; restore it first").error;
  }
  if (!(until > now)) {
    return invalid("snooze wake time must be in the future").error;
  }
  return undefined;
}

function leaveSideChat(entry: SessionEntry) {
  if (entry.createdSurface === "side-chat") {
    delete entry.createdSurface;
  }
}

export function applySessionPatchLifecycleFlags(params: {
  cfg: OpenClawConfig;
  patch: SessionsPatchParams;
  next: SessionEntry;
  existingEntry?: SessionEntry;
  storeKey: string;
  now: number;
  archivedBy?: SessionEntry["archivedBy"];
  archivedWithParent?: boolean;
}): ErrorShape | undefined {
  const { patch, next, existingEntry, storeKey, now, archivedBy } = params;
  if (patch.reportsToParent && patch.sidebarParentKey === undefined) {
    return invalid("Choose the chat to hand this one over to.").error;
  }
  if (patch.sidebarParentKey !== undefined) {
    const parent = patch.sidebarParentKey.trim();
    if (
      !existingEntry ||
      !isPersistentSidebarSession(params.cfg, storeKey, next) ||
      parseAgentSessionKey(parent)?.agentId !== parseAgentSessionKey(storeKey)?.agentId ||
      parent === storeKey ||
      patch.sidebarRoot !== undefined ||
      patch.archived !== undefined ||
      (next.category?.trim() && !patch.reportsToParent) ||
      patch.category !== undefined
    ) {
      return invalid(
        "Move an active ungrouped chat under another active session in the same agent.",
      ).error;
    }
    next.$sidebarParentKey = parent;
    delete next.sidebarRoot;
    if (patch.reportsToParent) {
      next.$reportsToParent = parent;
      delete next.category;
    } else {
      delete next.$reportsToParent;
    }
    leaveSideChat(next);
  }
  if ("sidebarRoot" in patch) {
    if (patch.sidebarRoot === true) {
      if (isSubagentSessionKey(storeKey)) {
        return invalid("cannot promote a hidden subagent run; use a persistent session instead")
          .error;
      }
      next.sidebarRoot = true;
      delete next.$sidebarParentKey;
      delete next.$reportsToParent;
      leaveSideChat(next);
    } else {
      delete next.sidebarRoot;
    }
  }
  if (
    typeof patch.category === "string" &&
    next.$sidebarParentKey &&
    next.$sidebarParentKey !== next.parentSessionKey
  ) {
    return invalid("Chat placement changed. Refresh before moving it to a group.").error;
  }
  if ("archived" in patch) {
    if (patch.archived === true) {
      if (next.archivedAt === undefined) {
        next.archivedAt = now;
        next.archiveReason = "manual";
        if (params.archivedWithParent) {
          next.$archivedWithParentAt = now;
        } else {
          delete next.$archivedWithParentAt;
        }
        if (archivedBy) {
          next.archivedBy = archivedBy;
        } else {
          delete next.archivedBy;
        }
      }
      delete next.pinnedAt;
      delete next.snoozedUntil;
      delete next.snoozedAt;
    } else {
      delete next.archivedAt;
      delete next.archivedBy;
      delete next.archiveReason;
      delete next.$archivedWithParentAt;
    }
  }

  const pinnable = isPinnableSessionEntry(storeKey, next);
  if (!pinnable) {
    delete next.pinnedAt;
  }
  if ("snoozedUntil" in patch) {
    const snoozedUntil = patch.snoozedUntil;
    if (snoozedUntil === null) {
      delete next.snoozedUntil;
      delete next.snoozedAt;
    } else if (snoozedUntil !== undefined) {
      const error = resolveSessionSnoozeError(params.cfg, storeKey, next, snoozedUntil, now);
      if (error) {
        return error;
      }
      if (next.snoozedUntil !== snoozedUntil) {
        next.snoozedUntil = snoozedUntil;
        next.snoozedAt = now;
      }
    }
  }
  if ("pinned" in patch) {
    if (patch.pinned === true) {
      if (next.archivedAt !== undefined) {
        return invalid("cannot pin an archived session; restore it first").error;
      }
      if (!pinnable) {
        return invalid("cannot pin a child session; pin its parent session instead").error;
      }
      next.pinnedAt ??= now;
      delete next.snoozedUntil;
      delete next.snoozedAt;
    } else {
      delete next.pinnedAt;
    }
  }

  if (patch.queuePausedAt === null) {
    delete next.queuePausedAt;
    delete next.queuePausedFor;
  }
  if (patch.queueOrder) {
    next.queueOrder = [...new Set([...patch.queueOrder, ...(next.queueOrder ?? [])])].slice(0, 100);
  }

  if ("unread" in patch) {
    if (patch.unread === true) {
      next.markedUnreadAt = Math.max(now, (existingEntry?.markedUnreadAt ?? 0) + 1);
    } else {
      next.lastReadAt = now;
      delete next.markedUnreadAt;
      delete next.agentStatus;
    }
  }

  return undefined;
}
