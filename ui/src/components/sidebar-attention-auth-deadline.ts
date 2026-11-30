import type { ModelAuthStatusResult } from "../api/types.ts";
import { t } from "../i18n/index.ts";
import { registerModelProviderAuthEnglish } from "../i18n/locales/en-model-provider-auth.ts";
import { formatRelativeTimestamp } from "../lib/format.ts";
import { listEffectiveModelAuthProviders } from "../lib/model-auth.ts";
import type { SidebarAttentionItem } from "./sidebar-attention-entries.ts";

registerModelProviderAuthEnglish();

/** Loaded only for accounts with a fixed grant deadline, not ordinary token renewal. */
export function items(
  status: ModelAuthStatusResult | null,
  agentId: string | null,
  now: number,
): SidebarAttentionItem[] {
  const entries: SidebarAttentionItem[] = [];
  for (const provider of listEffectiveModelAuthProviders(status?.providers ?? [])) {
    for (const profile of provider.profiles) {
      const deadline = profile.refreshExpiresAt;
      if (deadline === undefined || deadline <= now || deadline - now > 24 * 60 * 60_000) {
        continue;
      }
      const signature = `agent:${agentId ?? ""}\n${provider.provider}\n${profile.profileId}\n${deadline}`;
      const account = profile.email || profile.displayName || profile.profileId;
      const label = profile.planLabel || provider.displayName;
      entries.push({
        type: "attention",
        category: "system",
        kind: "modelAuthExpired",
        dismissal: { kind: "modelAuthExpired", signature },
        requiresAction: false,
        severity: "warning",
        icon: "plug",
        label,
        detail: t("attention.signInEnds", {
          provider: label,
          account,
          time: formatRelativeTimestamp(deadline),
        }),
        arrivedAtMs: deadline - 24 * 60 * 60_000,
        inlineAction: { label: t("attention.signIn"), routeId: "model-providers", agentId },
        signature,
        action: { kind: "navigate", routeId: "model-providers" },
      });
    }
  }
  return entries;
}
