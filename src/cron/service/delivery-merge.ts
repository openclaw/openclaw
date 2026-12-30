import { omitUndefinedFields } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeOptionalString,
  normalizeOptionalThreadValue,
} from "@openclaw/normalization-core/string-coerce";
import { resolveSessionConversation } from "../../channels/plugins/session-conversation.js";
import { resolveTargetPrefixedChannel } from "../../infra/outbound/channel-target-prefix.js";
import { stripNormalizedTargetProviderPrefixes as stripPrefixes } from "../../infra/outbound/target-normalization.js";
import { normalizeMessageChannel } from "../../utils/message-channel-core.js";
import type {
  CronDelivery,
  CronDeliveryPatch,
  CronFailureAlert,
  CronFailureAlertPatch,
} from "../types.js";

export function clearRetargetedCronDeliveryAccount(
  delivery: CronDelivery | CronFailureAlert | false | undefined,
  patch: CronDeliveryPatch | CronFailureAlertPatch | false | null | undefined,
  before: Pick<CronDelivery, "channel"> | null,
  after: Pick<CronDelivery, "channel"> | null,
  inherited = false,
): boolean {
  if (
    delivery &&
    delivery.accountId &&
    patch &&
    !("accountId" in patch) &&
    (inherited || "channel" in patch || "to" in patch) &&
    before?.channel &&
    before.channel !== "last" &&
    after?.channel &&
    after.channel !== "last" &&
    before.channel !== after.channel
  ) {
    delete delivery.accountId;
    return true;
  }
  return false;
}

function effectiveNestedFailureMode(
  fd: CronDelivery["failureDestination"] | undefined,
  inheritedFailureMode?: "announce" | "webhook",
): "announce" | "webhook" | undefined {
  if (!fd) {
    return inheritedFailureMode;
  }
  const explicit = normalizeOptionalString(fd.mode);
  if (explicit === "announce" || explicit === "webhook") {
    return explicit;
  }
  // Match the planner's implicit-announce rule for a nested channel or prefixed recipient.
  const to = normalizeOptionalString(fd.to);
  const channel =
    normalizeMessageChannel(fd.channel) ?? (to ? resolveTargetPrefixedChannel(to) : undefined);
  return channel !== undefined ? "announce" : inheritedFailureMode;
}

function canKeepRecipientThread(
  before: string,
  after: string,
  channel?: string,
  independentThread = false,
): boolean {
  const prefixes = ["telegram", "tg"];
  const from = stripPrefixes(before, prefixes);
  const to = stripPrefixes(after, prefixes);
  if (channel === "telegram" || from !== before || to !== after) {
    if (independentThread) {
      // The host may not have loaded the Telegram session adapter yet.
      const chat = (id: string) =>
        stripPrefixes(id, ["group"]).replace(/:(?:(?:direct-)?topic:)?\d+$/i, "");
      return chat(from) === chat(to);
    }
    const conversation = (rawId: string) =>
      resolveSessionConversation({
        channel: "telegram",
        kind: "group",
        rawId: stripPrefixes(rawId, ["group"]),
      });
    const previous = conversation(from);
    const next = conversation(to);
    return (
      previous?.baseConversationId === next?.baseConversationId &&
      (!next?.threadId || previous?.threadId === next.threadId)
    );
  }
  return channel
    ? stripPrefixes(before, [channel]) === stripPrefixes(after, [channel])
    : before === after;
}

export function sameFailureAlertRecipient(
  before: { channel?: string; to?: string },
  after: { channel?: string; to?: string },
): boolean {
  return (
    before.channel === after.channel &&
    (before.to === after.to ||
      (before.to !== undefined &&
        after.to !== undefined &&
        canKeepRecipientThread(before.to, after.to, after.channel, true)))
  );
}

export function mergeCronDelivery(
  existing: CronDelivery | undefined,
  patch: CronDeliveryPatch,
  implicitMode: CronDelivery["mode"],
  inheritedFailureMode?: "announce" | "webhook",
): CronDelivery | undefined {
  const hasCompletionDestinationPatch = "completionDestination" in patch;
  const next: CronDelivery = {
    mode: existing ? existing.mode : implicitMode,
    target: existing?.target,
    directPolicy: existing?.directPolicy,
    channel: existing?.channel,
    to: existing?.to,
    threadId: existing?.threadId,
    accountId: existing?.accountId,
    bestEffort: existing?.bestEffort,
    completionDestination: existing?.completionDestination,
    failureDestination: existing?.failureDestination,
  };

  if (typeof patch.mode === "string") {
    const previousMode = next.mode;
    next.mode = patch.mode;
    if (previousMode !== next.mode && (previousMode === "webhook" || next.mode === "webhook")) {
      next.to = undefined;
    }
    if (next.mode === "webhook") {
      next.target = undefined;
      next.directPolicy = undefined;
      next.channel = undefined;
      next.threadId = undefined;
      next.accountId = undefined;
    }
    if (!hasCompletionDestinationPatch && (next.mode === "none" || next.mode === "webhook")) {
      next.completionDestination = undefined;
    }
  }
  if ("channel" in patch) {
    next.channel = normalizeOptionalString(patch.channel);
  }
  if ("target" in patch) {
    next.target = patch.target ?? undefined;
  }
  if ("directPolicy" in patch) {
    next.directPolicy = patch.directPolicy ?? undefined;
  }
  if ("to" in patch) {
    next.to = normalizeOptionalString(patch.to);
  }
  if ("threadId" in patch) {
    next.threadId = normalizeOptionalThreadValue(patch.threadId);
  } else if (
    next.threadId != null &&
    "to" in patch &&
    next.to !== existing?.to &&
    (!next.to ||
      !existing?.to ||
      next.channel !== existing.channel ||
      !canKeepRecipientThread(existing.to, next.to, next.channel))
  ) {
    delete next.threadId;
  }
  if ("accountId" in patch) {
    next.accountId = normalizeOptionalString(patch.accountId);
  }
  if (typeof patch.bestEffort === "boolean") {
    next.bestEffort = patch.bestEffort;
  }
  if (hasCompletionDestinationPatch) {
    if (patch.completionDestination == null) {
      next.completionDestination = undefined;
    } else {
      const to = normalizeOptionalString(patch.completionDestination.to);
      next.completionDestination = {
        mode: "webhook",
        ...(to ? { to } : {}),
      };
    }
  }
  if ("failureDestination" in patch) {
    if (patch.failureDestination == null) {
      next.failureDestination = undefined;
    } else {
      const existingFd = next.failureDestination;
      const patchFd = patch.failureDestination;
      const nextFd: typeof next.failureDestination = {};
      if (existingFd) {
        for (const field of ["channel", "to", "accountId"] as const) {
          if (Object.hasOwn(existingFd, field)) {
            nextFd[field] = existingFd[field];
          }
        }
        if (Object.hasOwn(existingFd, "threadId")) {
          nextFd.threadId = existingFd.threadId;
        }
        if (Object.hasOwn(existingFd, "mode")) {
          nextFd.mode = existingFd.mode;
        }
      }
      if (patchFd) {
        if ("mode" in patchFd) {
          const mode = normalizeOptionalString(patchFd.mode);
          nextFd.mode = mode === "announce" || mode === "webhook" ? mode : undefined;
        }
        for (const field of ["channel", "to", "accountId"] as const) {
          if (field in patchFd) {
            nextFd[field] = normalizeOptionalString(patchFd[field]);
          }
        }
        const previousMode = effectiveNestedFailureMode(existingFd, inheritedFailureMode);
        const nextMode = effectiveNestedFailureMode(nextFd, inheritedFailureMode);
        if (!("to" in patchFd) && previousMode && nextMode && previousMode !== nextMode) {
          delete nextFd.to;
          if (!("threadId" in patchFd)) {
            delete nextFd.threadId;
          }
        }
        if ("threadId" in patchFd) {
          nextFd.threadId = normalizeOptionalThreadValue(patchFd.threadId);
        } else if (nextFd.to !== existingFd?.to) {
          delete nextFd.threadId;
        }
      }
      const hasFailureDestination =
        Object.hasOwn(nextFd, "channel") ||
        Object.hasOwn(nextFd, "to") ||
        Object.hasOwn(nextFd, "threadId") ||
        Object.hasOwn(nextFd, "accountId") ||
        Object.hasOwn(nextFd, "mode");
      next.failureDestination = hasFailureDestination ? nextFd : undefined;
    }
  }

  if (
    existing === undefined &&
    !("mode" in patch) &&
    next.target === undefined &&
    next.directPolicy === undefined &&
    next.channel === undefined &&
    next.to === undefined &&
    next.threadId === undefined &&
    next.accountId === undefined &&
    next.bestEffort === undefined &&
    next.completionDestination === undefined &&
    next.failureDestination === undefined
  ) {
    return undefined;
  }

  return next;
}

export function mergeCronFailureAlert(
  existing: CronFailureAlert | false | undefined,
  patch: CronFailureAlertPatch | false | null | undefined,
): CronFailureAlert | false | undefined {
  if (patch === false) {
    return false;
  }
  if (patch === null) {
    return undefined;
  }
  if (patch === undefined) {
    return existing;
  }
  const base: CronFailureAlert = existing || {};
  const next: CronFailureAlert = { ...base };

  if ("after" in patch) {
    const after = typeof patch.after === "number" && Number.isFinite(patch.after) ? patch.after : 0;
    next.after = after > 0 ? Math.floor(after) : undefined;
  }
  if ("channel" in patch) {
    next.channel = normalizeOptionalString(patch.channel);
  }
  if ("mode" in patch) {
    const mode = normalizeOptionalString(patch.mode);
    next.mode = mode === "announce" || mode === "webhook" ? mode : undefined;
  }
  if ("to" in patch) {
    next.to = normalizeOptionalString(patch.to);
  } else if (base.mode && next.mode && base.mode !== next.mode) {
    delete next.to;
  }
  if ("threadId" in patch) {
    next.threadId = normalizeOptionalThreadValue(patch.threadId);
  } else if (next.to !== base.to) {
    delete next.threadId;
  }
  if ("cooldownMs" in patch) {
    const cooldownMs =
      typeof patch.cooldownMs === "number" && Number.isFinite(patch.cooldownMs)
        ? patch.cooldownMs
        : -1;
    next.cooldownMs = cooldownMs >= 0 ? Math.floor(cooldownMs) : undefined;
  }
  if ("includeSkipped" in patch) {
    next.includeSkipped =
      typeof patch.includeSkipped === "boolean" ? patch.includeSkipped : undefined;
  }
  if ("accountId" in patch) {
    next.accountId = normalizeOptionalString(patch.accountId);
  }

  return omitUndefinedFields(next);
}
