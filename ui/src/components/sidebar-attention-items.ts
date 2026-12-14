import { hasPermanentSignInFailure } from "../../../src/shared/failure-causes.js";
import type { ModelAuthStatusResult } from "../api/types.ts";
import { routeSearch } from "../app-route-paths.ts";
import { t } from "../i18n/index.ts";
import { registerSidebarAttentionEnglish } from "../i18n/locales/en-sidebar-attention.ts";
import { clampText, formatTimeAgo } from "../lib/format.ts";
import {
  hasRoutineOAuthExpiry,
  isOAuthRefreshPending,
  listEffectiveModelAuthProviders,
} from "../lib/model-auth.ts";
import type { SidebarAttentionItem } from "./sidebar-attention-entries.ts";

registerSidebarAttentionEnglish();

const ALERT_QUESTION_MAX_LENGTH = 1_000;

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
    personal: boolean,
  ) => {
    const status = t("attention.signInRequired");
    entries.push({
      type: "attention",
      category: "system",
      kind: "modelAuthExpired",
      dismissal: { kind: "modelAuthExpired", signature },
      signature,
      requiresAction: true,
      severity: "error",
      icon: "plug",
      label,
      detail: account ? `${status} · ${account}` : status,
      meta: { status, context: account },
      arrivedAtMs: params.modelAuthStatus?.ts,
      action: {
        kind: "navigate",
        routeId: personal ? "profile" : "model-providers",
        search: personal
          ? routeSearch({ reconnect: provider })
          : routeSearch({ provider, connect: "1" }),
      },
      ...(!personal && {
        inlineAction: {
          label: t("attention.signIn"),
          routeId: "model-providers" as const,
          agentId: params.modelAuthAgentId ?? null,
        },
      }),
    });
  };
  for (const personal of params.modelAuthStatus?.personalReconnects ?? []) {
    reconnect(
      personal.provider,
      personal.displayName,
      personal.account,
      JSON.stringify([personal.provider, personal.linkedAt]),
      true,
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
    let reconnectShown = false;
    for (const profile of provider.profiles) {
      if (profile.reasonCode === "setup_inactive") {
        continue;
      }
      if (
        !profile.externallyManaged &&
        profile.source !== "external" &&
        (hasPermanentSignInFailure(profile) ||
          (profile.status === "expired" && !isOAuthRefreshPending(profile)))
      ) {
        reconnect(
          provider.provider,
          provider.displayName,
          profile.email || profile.displayName || profile.profileId,
          `${signature}\n${profile.profileId}`,
          false,
        );
        reconnectShown = true;
      } else {
        profiles.push(profile);
      }
    }
    const missing = profiles.find((profile) => profile.status === "missing");
    const actionable =
      provider.status === "missing" ||
      (provider.status === "expired" && !hasRoutineOAuthExpiry("expired", profiles));
    if (reconnectShown ? !missing : !actionable) {
      continue;
    }
    const failed = missing ?? profiles.find((profile) => profile.status === "expired");
    const profile =
      failed && profiles.every((candidate) => candidate.type === failed.type) ? failed : undefined;
    const scope = profile?.profileId ?? params.modelAuthAgentId?.trim();
    const status = t(
      profile?.type === "oauth"
        ? "attention.signInRequired"
        : profile?.type === "api_key"
          ? "attention.apiKeyRequired"
          : "attention.authExpired",
    );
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
      dismissal: { kind: "modelAuthExpired", signature },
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
        label: t(
          profile?.type === "oauth"
            ? "attention.signIn"
            : profile?.type === "api_key"
              ? "attention.updateApiKey"
              : "attention.reconnect",
        ),
        routeId: "model-providers",
        agentId: params.modelAuthAgentId ?? null,
      },
      signature,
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
