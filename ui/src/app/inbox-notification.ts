import type { MentionInboxItem } from "../../../packages/gateway-protocol/src/index.js";
import { pathForRoute } from "../app-route-paths.ts";
import type { InboxReview } from "../components/sidebar-review-requests.ts";
import { registerSidebarAttentionEnglish } from "../i18n/locales/en-sidebar-attention.ts";
import { handleNavigationClick } from "../lib/navigation-click.ts";
import { registerEnglishCatalog, t } from "../lib/reactive/i18n.ts";
import { sessionViewerPresenceForGateway } from "../lib/session-viewer-presence.ts";
import { sessionNavigationTarget } from "../lib/sessions/route-navigation.ts";
import { showToast } from "../lib/toast.ts";
import { decisionHref } from "./approval-deep-link.ts";
import type { ApplicationContext } from "./context.ts";

registerEnglishCatalog(registerSidebarAttentionEnglish);

const panels = new WeakMap<ApplicationContext["gateway"], () => string>();
export function watchInboxTab(gateway: ApplicationContext["gateway"], tab: () => string) {
  panels.set(gateway, tab);
  return () => {
    if (panels.get(gateway) === tab) {
      panels.delete(gateway);
    }
  };
}
export function inboxReviewLink(review: InboxReview, basePath: string) {
  const target = review.target;
  if (target.route !== "chat") {
    return {
      route: target.route,
      href: pathForRoute(target.route, basePath),
      options: undefined,
      label: t("attention.reviewRequest"),
    };
  }
  return {
    route: target.route,
    ...sessionNavigationTarget({
      face: "chat",
      sessionKey: target.key,
      fallbackAgentId: target.agentId,
      basePath,
      exactKey: true,
      row: { key: target.key, displayName: review.title },
    }),
    label: t("sessionsView.openSession"),
  };
}
export type InboxArrival =
  | { kind: "review"; review: InboxReview }
  | { kind: "mention"; item: MentionInboxItem }
  | { kind: "question" | "approval"; id: string; sessionKey?: string };
export function showInboxNotification(
  context: Pick<ApplicationContext, "gateway" | "basePath" | "navigate">,
  arrival: InboxArrival,
  signal: AbortSignal,
) {
  const sessionKey =
    arrival.kind === "mention"
      ? arrival.item.sessionKey
      : arrival.kind === "review"
        ? arrival.review.target.route === "chat"
          ? arrival.review.target.key
          : undefined
        : arrival.sessionKey;
  if (
    signal.aborted ||
    document.visibilityState === "hidden" ||
    (sessionKey && sessionViewerPresenceForGateway(context.gateway).isViewing(sessionKey))
  ) {
    return;
  }
  const tab = panels.get(context.gateway)?.();
  if (tab === "all" || tab === (arrival.kind === "mention" ? "mentions" : "requests")) {
    return;
  }
  const id =
    arrival.kind === "mention"
      ? arrival.item.id
      : arrival.kind === "review"
        ? arrival.review.id
        : arrival.id;
  const common = {
    placement: "top-right",
    severity: undefined,
    dedupeKey: JSON.stringify([arrival.kind, id]),
    signal,
  } as const;
  if (arrival.kind === "review") {
    const review = arrival.review,
      link = inboxReviewLink(review, context.basePath);
    if (location.pathname === new URL(link.href, location.href).pathname) {
      return;
    }
    showToast({
      ...common,
      message: review.title,
      description: review.detail,
      actionLabel: link.label,
      actionHref: link.href,
      onAction: (event) => {
        if (event) {
          handleNavigationClick(event, () => context.navigate(link.route, link.options));
        }
      },
    });
    return;
  }
  if (arrival.kind !== "mention") {
    showToast({
      ...common,
      message: t(
        arrival.kind === "question" ? "attention.questionTitle" : "attention.approvalTitle",
      ),
      actionLabel: t(
        arrival.kind === "question" ? "attention.answerQuestion" : "attention.reviewRequest",
      ),
      actionHref: decisionHref(context.basePath, arrival.kind, id),
    });
    return;
  }
  const mention = arrival.item;
  const target = sessionNavigationTarget({
    face: "chat",
    sessionKey: mention.sessionKey,
    fallbackAgentId: mention.agentId,
    basePath: context.basePath,
    row: { key: mention.sessionKey, displayName: mention.sessionTitle },
    exactKey: true,
  });
  showToast({
    ...common,
    message: t("attention.mentions.notificationLabel", {
      sender: mention.senderLabel,
      session: mention.sessionTitle,
    }),
    mention,
    durationMs: 5_000,
    actionLabel: t("sessionsView.openSession"),
    actionHref: target.href,
    onAction: (event) => {
      if (event) {
        handleNavigationClick(event, () => context.navigate("chat", target.options));
      }
    },
  });
}
