import { gatewayCredentialScope } from "@openclaw/gateway-client/browser";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { ModelAuthStatusResult, UpdateAvailable, UpdateScheduleState } from "../api/types.ts";
import type { ApplicationGateway } from "../app/gateway.ts";
import { getSafeLocalStorage } from "../local-storage.ts";

const SIDEBAR_ATTENTION_DISMISSAL_KINDS = [
  "outbox",
  "modelAuthExpired",
  "modelAuthDeadline",
  "openClawIdKeys",
  "openClawIdStandby",
  "openClawIdRequest",
  "openClawIdBrowserRequest",
  "openClawIdRecoveryUse",
  "openClawIdUnknownCommands",
  "updateAvailable",
  "automationResult",
  "automationOffer",
] as const;

export type SidebarAttentionKind = (typeof SIDEBAR_ATTENTION_DISMISSAL_KINDS)[number];
export type SidebarAttentionDismissal = {
  kind: SidebarAttentionKind;
  signature: string;
  agentSignature?: string;
  legacySignature?: string;
};

const STORED_DISMISSAL_KINDS = [...SIDEBAR_ATTENTION_DISMISSAL_KINDS, "cronFailed"] as const;
export type SidebarAttentionDismissals = Partial<
  Record<(typeof STORED_DISMISSAL_KINDS)[number], string[]>
>;

const DISMISSED_STORE_PREFIX = "openclaw.control.sidebarAttention.v2:";

export function resolveSidebarAttentionKey(gateway: ApplicationGateway): string | null {
  const snapshot = gateway.snapshot;
  const profileId = snapshot.selfUser?.id;
  return snapshot.phase === "connected" && profileId && gateway.connection.gatewayUrl
    ? `${DISMISSED_STORE_PREFIX}${JSON.stringify([gatewayCredentialScope(gateway.connection.gatewayUrl), profileId])}`
    : null;
}

export function deferredCronFailurePrefix(key: string): string {
  return key + ":pending-failure:";
}

export function hasDeferredCronFailure(key: string): boolean {
  const storage = getSafeLocalStorage();
  if (!storage) {
    return false;
  }
  const prefix = deferredCronFailurePrefix(key);
  try {
    for (let index = 0; index < storage.length; index++) {
      if (storage.key(index)?.startsWith(prefix)) {
        return true;
      }
    }
  } catch {}
  return false;
}

export function loadDismissals(key: string | null): SidebarAttentionDismissals {
  if (!key) {
    return {};
  }
  const storage = getSafeLocalStorage();
  if (!storage) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(storage.getItem(key) ?? "null");
    const record = asNullableRecord(parsed);
    if (!record) {
      return {};
    }
    const result: SidebarAttentionDismissals = {};
    for (const kind of STORED_DISMISSAL_KINDS) {
      const value = record[kind];
      const signatures = Array.isArray(value)
        ? value.filter((entry): entry is string => typeof entry === "string")
        : [];
      if (signatures.length > 0) {
        result[kind] = [...new Set(signatures)];
      }
    }
    return result;
  } catch {
    return {};
  }
}

function saveDismissals(key: string | null, dismissals: SidebarAttentionDismissals) {
  if (!key) {
    return;
  }
  const storage = getSafeLocalStorage();
  if (!storage) {
    return;
  }
  try {
    if (Object.keys(dismissals).length === 0) {
      storage.removeItem(key);
    } else {
      storage.setItem(key, JSON.stringify(dismissals));
    }
  } catch {}
}

export function retireLegacyCronDismissal(key: string, id: string): void {
  const stored = loadDismissals(key);
  if (!stored.cronFailed?.includes(id)) {
    return;
  }
  stored.cronFailed = stored.cronFailed.filter((candidate) => candidate !== id);
  if (!stored.cronFailed.length) {
    delete stored.cronFailed;
  }
  saveDismissals(key, stored);
}

export function dismissSidebarAttention(
  key: string | null,
  dismissal: SidebarAttentionDismissal,
): SidebarAttentionDismissals {
  if (!key) {
    return {};
  }
  const stored = loadDismissals(key);
  const next = {
    ...stored,
    [dismissal.kind]: [...new Set([...(stored[dismissal.kind] ?? []), dismissal.signature])],
  };
  saveDismissals(key, next);
  return next;
}

export function markAutomationResultRead(
  key: string | null,
  jobId: string,
  atMs: number,
): SidebarAttentionDismissals {
  if (!key) {
    return {};
  }
  const stored = loadDismissals(key);
  const signature = automationResultSignature(jobId, atMs);
  const next = {
    ...stored,
    automationResult: [
      ...(stored.automationResult ?? []).filter((entry) => !entry.startsWith(`${jobId}\n`)),
      signature,
    ],
  };
  saveDismissals(key, next);
  return next;
}

export function automationResultSignature(jobId: string, atMs: number): string {
  return `${jobId}\n${atMs}`;
}

export function resolveUpdateAttentionDismissal(params: {
  gatewayBootId?: string | null;
  updateAvailable?: UpdateAvailable | null;
  updateSchedule?: UpdateScheduleState | null;
}): SidebarAttentionDismissal | null {
  const target = params.updateSchedule?.target;
  const version =
    (target?.kind === "package" ? target.version : target?.upstreamSha) ??
    params.updateAvailable?.upstreamSha ??
    params.updateAvailable?.latestVersion;
  const gatewayBootId = params.gatewayBootId?.trim();
  const normalizedVersion = version?.trim();
  return gatewayBootId && normalizedVersion
    ? {
        kind: "updateAvailable",
        signature: JSON.stringify([normalizedVersion, gatewayBootId]),
      }
    : null;
}

export function isUpdateAttentionForced(tone: "danger" | "info" | "warn" | null | undefined) {
  return tone === "warn" || tone === "danger";
}

function matchesDismissal(dismissal: SidebarAttentionDismissal, signature: string) {
  if (dismissal.kind === "openClawIdUnknownCommands") {
    const [access, count] = dismissal.signature.split("\n");
    const [dismissedAccess, dismissedCount] = signature.split("\n");
    return (
      access === dismissedAccess &&
      (count === dismissedCount || Number(count) <= Number(dismissedCount))
    );
  }
  return (
    dismissal.signature === signature ||
    dismissal.agentSignature === signature ||
    dismissal.legacySignature === signature
  );
}

export function isSidebarAttentionDismissed(
  dismissals: SidebarAttentionDismissals,
  dismissal: SidebarAttentionDismissal,
): boolean {
  return (
    dismissals[dismissal.kind]?.some((signature) => matchesDismissal(dismissal, signature)) === true
  );
}

export function accountScope(kind: "personal" | "shared", profileId: string) {
  return `${kind}:${JSON.stringify(profileId)}\n`;
}

export function reconcileSidebarAttentionDismissals(params: {
  active: readonly SidebarAttentionDismissal[];
  key: string | null;
  scope?: { modelAuthAgentId: string; modelAuthStatus?: ModelAuthStatusResult | null };
}): SidebarAttentionDismissals {
  const dismissals = loadDismissals(params.key);
  const active = params.active;
  const scope = params.scope;
  const outsideScope = (signature: string) => {
    if (!scope) {
      return false;
    }
    if (signature.startsWith("agent:")) {
      return !signature.startsWith(`agent:${scope.modelAuthAgentId}\n`);
    }
    if (signature.startsWith("personal:")) {
      return !scope.modelAuthStatus?.personalAccounts?.some(
        ({ profileId, reconnectUnavailable }) =>
          !reconnectUnavailable && signature.startsWith(accountScope("personal", profileId)),
      );
    }
    return (
      signature.startsWith("shared:") &&
      !scope.modelAuthStatus?.providers.some((provider) =>
        provider.profiles.some(
          (profile) =>
            profile.shared && signature.startsWith(accountScope("shared", profile.profileId)),
        ),
      )
    );
  };
  const next: SidebarAttentionDismissals = {};
  if (dismissals.cronFailed) {
    next.cronFailed = dismissals.cronFailed;
  }
  let changed = false;
  for (const kind of SIDEBAR_ATTENTION_DISMISSAL_KINDS) {
    const stored = dismissals[kind];
    if (!stored) {
      continue;
    }
    const current = stored.flatMap((signature) => {
      if (
        kind === "openClawIdRecoveryUse" ||
        kind === "openClawIdUnknownCommands" ||
        kind === "modelAuthDeadline" ||
        kind === "automationResult" ||
        kind === "automationOffer" ||
        (kind === "modelAuthExpired" && outsideScope(signature))
      ) {
        return [signature];
      }
      const match = active.find(
        (dismissal) => dismissal.kind === kind && matchesDismissal(dismissal, signature),
      );
      if (!match) {
        changed = true;
        return [];
      }
      if (match.legacySignature === signature) {
        changed = true;
        return [match.agentSignature ?? match.signature];
      }
      return [signature];
    });
    if (current.length > 0) {
      next[kind] = current;
    }
  }
  const pruned = changed ? next : dismissals;
  if (pruned !== dismissals) {
    saveDismissals(params.key, pruned);
  }
  return pruned;
}
