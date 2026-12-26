import type { ModelAuthStatusProfile, ModelAuthStatusResult } from "../api/types.ts";
import { routeSearch } from "../app-route-paths.ts";
import { t } from "../i18n/index.ts";
import { registerModelProviderAuthEnglish } from "../i18n/locales/en-model-provider-auth.ts";
import { clampText, formatTimeAgo } from "../lib/format.ts";
import { modelAccountLabel } from "../lib/model-account-label.ts";
import {
  hasDirectAccountRecovery,
  hasRoutineOAuthExpiry,
  needsAccountReconnect,
  listEffectiveModelAuthProviders,
} from "../lib/model-auth.ts";
import { accountScope } from "./sidebar-attention-dismissals.ts";
import type { SidebarAttentionItem } from "./sidebar-attention-entries.ts";

registerModelProviderAuthEnglish();

const ALERT_QUESTION_MAX_LENGTH = 1_000;

function accountRecovery(type?: ModelAuthStatusProfile["type"]) {
  switch (type) {
    case "oauth":
      return { status: t("attention.signInRequired"), label: t("attention.signIn") };
    case "api_key":
      return { status: t("attention.apiKeyRequired"), label: t("attention.updateApiKey") };
    default:
      return { status: t("attention.authExpired"), label: t("attention.reconnect") };
  }
}

export function buildSidebarAttentionEntries(params: {
  modelAuthStatus: ModelAuthStatusResult | null;
  modelAuthAgentId?: string | null;
  canManageProviders?: boolean;
  now: number;
}): SidebarAttentionItem[] {
  const entries: SidebarAttentionItem[] = [];
  const reconnect = (
    provider: string,
    label: string,
    account: string | undefined,
    signature: string,
    type: ModelAuthStatusProfile["type"],
    shared?: ModelAuthStatusProfile,
    agentSignature?: string,
    legacySignature?: string,
  ) => {
    const canConnect = shared && hasDirectAccountRecovery(shared);
    const { status, label: actionLabel } = accountRecovery(type);
    entries.push({
      type: "attention",
      category: "system",
      kind: "modelAuthExpired",
      dismissal: { kind: "modelAuthExpired", signature, agentSignature, legacySignature },
      signature,
      recurring: true,
      requiresAction: true,
      severity: "error",
      icon: "plug",
      label,
      detail: account ? `${status} · ${account}` : status,
      meta: { status, context: account },
      arrivedAtMs: params.modelAuthStatus?.ts,
      action: {
        kind: "navigate",
        routeId: shared ? "model-providers" : "profile",
        search: shared
          ? routeSearch({
              provider,
              connect: canConnect ? "1" : undefined,
              connectProfile: canConnect ? shared.profileId : undefined,
              connectAgent: canConnect ? params.modelAuthAgentId : undefined,
            })
          : routeSearch({ reconnect: provider }),
      },
      ...(shared && {
        inlineAction: {
          label: canConnect ? actionLabel : t("attention.reconnect"),
          routeId: "model-providers" as const,
          agentId: params.modelAuthAgentId ?? null,
        },
      }),
    });
  };
  for (const { profileId, reconnect: personal } of params.modelAuthStatus?.personalAccounts ?? []) {
    if (!personal) {
      continue;
    }
    reconnect(
      personal.provider,
      personal.displayName,
      personal.account,
      accountScope("personal", profileId) + (personal.lastUsedAt ?? ""),
      personal.type,
    );
  }
  if (params.canManageProviders === false) {
    return entries;
  }
  for (const provider of listEffectiveModelAuthProviders(params.modelAuthStatus?.providers ?? [])) {
    const signature = params.modelAuthAgentId
      ? `agent:${params.modelAuthAgentId}\n${provider.provider}`
      : provider.provider;
    const fact = `${provider.displayName}: ${provider.status}`;
    const profiles = [];
    const reconnects = [];
    for (const profile of provider.profiles) {
      if (profile.reasonCode === "setup_inactive") {
        continue;
      }
      if (needsAccountReconnect(profile)) {
        reconnects.push(profile);
      } else {
        profiles.push(profile);
      }
    }
    const missing = profiles.find((profile) => profile.status === "missing");
    for (const profile of reconnects) {
      const account = profile.shared
        ? accountScope("shared", profile.profileId) + (profile.lastUsedAt ?? "")
        : JSON.stringify([profile.profileId, profile.lastUsedAt]);
      const agentSignature = `${signature}\n${account}`;
      reconnect(
        provider.provider,
        provider.displayName,
        modelAccountLabel(profile, provider.profiles),
        profile.shared ? account : agentSignature,
        profile.type,
        profile,
        profile.status === "expired" ? agentSignature : undefined,
        provider.status === "expired" &&
          profile.status === "expired" &&
          !missing &&
          (provider.profiles.length === 1 ||
            (provider.profileOrder?.length === 1 && provider.profileOrder[0] === profile.profileId))
          ? signature
          : undefined,
      );
    }
    const actionable =
      provider.status === "missing" ||
      (provider.status === "expired" && !hasRoutineOAuthExpiry("expired", profiles));
    if (reconnects.length ? !missing : !actionable) {
      continue;
    }
    const failed = missing ?? profiles.find((profile) => profile.status === "expired");
    const profile =
      failed && profiles.every((candidate) => candidate.type === failed.type) ? failed : undefined;
    const scope = profile
      ? modelAccountLabel(profile, provider.profiles)
      : params.modelAuthAgentId?.trim();
    const { status, label: actionLabel } = accountRecovery(profile?.type);
    const expiredAt = provider.expiry?.at;
    const arrivedAtMs =
      expiredAt !== undefined && expiredAt <= params.now
        ? expiredAt
        : (params.modelAuthStatus?.ts ?? params.now);
    const time = formatTimeAgo(Math.max(0, params.now - arrivedAtMs), { suffix: false });
    const detail = scope
      ? t("attention.modelAuthExpiredWithScope", { scope, status, time })
      : t("attention.modelAuthExpiredState", { status, time });
    const alertTitle = t("attention.modelAuthExpired", { providers: provider.displayName });
    entries.push({
      type: "attention",
      category: "system",
      kind: "modelAuthExpired",
      dismissal: {
        kind: "modelAuthExpired",
        signature: `${signature}\nprovider:${JSON.stringify(failed?.profileId ?? null)}`,
        legacySignature: signature,
      },
      requiresAction: true,
      severity: "error",
      icon: "plug",
      label: provider.displayName,
      detail,
      meta: {
        ...(scope ? { context: scope } : {}),
        status,
      },
      arrivedAtMs,
      inlineAction: {
        label: actionLabel,
        routeId: "model-providers",
        agentId: params.modelAuthAgentId ?? null,
      },
      signature,
      recurring: true,
      action: {
        kind: "askCustodian",
        alert: {
          id: `modelAuthExpired:${signature}`,
          title: alertTitle,
          facts: [fact],
          question: clampText(
            t("attention.alerts.modelAuthExpiredQuestion", { facts: fact }),
            ALERT_QUESTION_MAX_LENGTH,
          ),
          action: {
            label: t("routeTitles.modelProviders"),
            target: { kind: "navigate", routeId: "model-providers" },
          },
        },
      },
    });
  }
  return entries;
}
