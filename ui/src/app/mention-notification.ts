import type { MentionInboxItem } from "../../../packages/gateway-protocol/src/index.js";
import { registerSidebarAttentionEnglish } from "../i18n/locales/en-sidebar-attention.ts";
import { handleNavigationClick } from "../lib/navigation-click.ts";
import { registerEnglishCatalog, t } from "../lib/reactive/i18n.ts";
import { sessionViewerPresenceForGateway } from "../lib/session-viewer-presence.ts";
import { sessionNavigationTarget } from "../lib/sessions/route-navigation.ts";
import { showToast } from "../lib/toast.ts";
import type { ApplicationContext } from "./context.ts";

registerEnglishCatalog(registerSidebarAttentionEnglish);

export function showMentionNotification(
  context: Pick<ApplicationContext, "gateway" | "basePath" | "navigate">,
  mention: MentionInboxItem,
  signal: AbortSignal,
) {
  if (
    signal.aborted ||
    sessionViewerPresenceForGateway(context.gateway).isViewing(mention.sessionKey)
  ) {
    return;
  }
  const target = sessionNavigationTarget({
    face: "chat",
    sessionKey: mention.sessionKey,
    fallbackAgentId: mention.agentId,
    basePath: context.basePath,
    row: { key: mention.sessionKey, displayName: mention.sessionTitle },
    exactKey: true,
  });
  showToast({
    severity: undefined,
    placement: "top-right",
    message: t("attention.mentions.notificationLabel", {
      sender: mention.senderLabel,
      session: mention.sessionTitle,
    }),
    mention,
    dedupeKey: mention.id,
    durationMs: 5_000,
    signal,
    actionLabel: t("sessionsView.openSession"),
    actionHref: target.href,
    onAction: (event) => {
      if (event) {
        handleNavigationClick(event, () => context.navigate("chat", target.options));
      }
    },
  });
}
