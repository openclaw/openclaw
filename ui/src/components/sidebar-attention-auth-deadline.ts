import type { ModelAuthStatusResult } from "../api/types.ts";
import { t } from "../i18n/index.ts";
import { registerModelProviderAuthEnglish } from "../i18n/locales/en-model-provider-auth.ts";
import { registerSidebarAttentionEnglish } from "../i18n/locales/en-sidebar-attention.ts";
import { formatRelativeTimestamp } from "../lib/format.ts";
import {
  listEffectiveModelAuthProviders,
  modelAccountLabel,
  needsAccountReconnect,
} from "../lib/model-auth.ts";
import type { SidebarAttentionItem } from "./sidebar-attention-entries.ts";
registerModelProviderAuthEnglish();
registerSidebarAttentionEnglish();

const WARNING_WINDOW_MS = 24 * 60 * 60_000;

export function planDeadlineItems(
  status: ModelAuthStatusResult | null,
  agentId: string | null,
  now: number,
): SidebarAttentionItem[] {
  const entries: SidebarAttentionItem[] = [];
  for (const provider of listEffectiveModelAuthProviders(status?.providers ?? [])) {
    for (const profile of provider.profiles) {
      const deadline = profile.refreshExpiresAt;
      if (
        profile.type !== "oauth" ||
        needsAccountReconnect(profile) ||
        deadline === undefined ||
        deadline <= now ||
        deadline - now > WARNING_WINDOW_MS
      ) {
        continue;
      }
      const signature = JSON.stringify([provider.provider, profile.profileId, deadline]);
      const account = modelAccountLabel(profile);
      const label = profile.planLabel || provider.displayName;
      entries.push({
        type: "attention",
        category: "system",
        kind: "modelAuthDeadline",
        dismissal: { kind: "modelAuthDeadline", signature },
        requiresAction: true,
        severity: "warning",
        icon: "plug",
        label,
        detail: t("attention.signInEnds", {
          provider: label,
          account,
          time: formatRelativeTimestamp(deadline),
        }),
        arrivedAtMs: deadline - WARNING_WINDOW_MS,
        inlineAction: { label: t("attention.signIn"), routeId: "model-providers", agentId },
        signature,
        action: { kind: "navigate", routeId: "model-providers" },
      });
    }
  }
  return entries;
}

export function nextChangeAt(status: ModelAuthStatusResult | null, now: number): number {
  let next = Infinity;
  for (const provider of status?.providers ?? []) {
    for (const profile of provider.profiles) {
      if (profile.refreshExpiresAt === undefined) {
        continue;
      }
      for (const at of [profile.refreshExpiresAt - WARNING_WINDOW_MS, profile.refreshExpiresAt]) {
        if (at > now) {
          next = Math.min(next, at);
        }
      }
    }
  }
  return next;
}
