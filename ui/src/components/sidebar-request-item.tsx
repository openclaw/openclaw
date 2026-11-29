import { decisionHref } from "../app/approval-deep-link.ts";
import type { ApplicationContext } from "../app/context.ts";
import { inboxReviewLink } from "../app/inbox-notification.ts";
import { handleNavigationClick } from "../lib/navigation-click.ts";
import { t } from "../lib/reactive/i18n.ts";
import type { SidebarInboxEntry } from "./sidebar-attention-entries.ts";
import { SidebarNotificationCard } from "./sidebar-notification-card.tsx";
import { Icon } from "./solid/icon.tsx";

export function SidebarRequestItem(props: {
  entry: Extract<SidebarInboxEntry, { type: "question" | "review" }>;
  basePath: string;
  navigate: ApplicationContext["navigate"];
  dismiss: () => void;
}) {
  const view = () => {
    const entry = props.entry;
    if (entry.type === "question") {
      return {
        title: t("attention.questionTitle"),
        detail: entry.question.questions[0]?.question ?? "",
        stamp: entry.question.createdAtMs,
        icon: "hand" as const,
        label: t("attention.answerQuestion"),
        href: decisionHref(props.basePath, "question", entry.question.id),
        navigate: undefined,
      };
    }
    const r = entry.review,
      link = inboxReviewLink(r, props.basePath);
    return {
      title: r.title,
      detail: r.detail,
      stamp: r.createdAt,
      icon: r.target.route === "chat" ? ("messageSquare" as const) : ("shieldQuestion" as const),
      label: link.label,
      href: link.href,
      navigate: () => props.navigate(link.route, link.options),
    };
  };
  return (
    <SidebarNotificationCard
      title={view().title}
      detail={view().detail}
      timestampMs={view().stamp}
      icon={<Icon name={view().icon} />}
      onDismiss={props.entry.dismissal ? props.dismiss : undefined}
      body={
        <a
          class="sidebar-issues-panel__action"
          href={view().href}
          onClick={(event) => {
            const navigate = view().navigate;
            if (navigate) {
              handleNavigationClick(event, navigate);
            }
          }}
        >
          {view().label}
        </a>
      }
    />
  );
}
