// Channel-neutral chat message for one notification: a presentation that channels render
// natively, and authored fallback text with the same content for channels without it.
import type { MessagePresentation } from "../interactive/payload.js";
import type { NotificationIntent } from "./notification-intent.js";

function openLabel(category: NotificationIntent["category"]): string {
  if (category === "agent-question") {
    return "Answer";
  }
  return category === "approval-requested" ? "Review approval" : "Open in OpenClaw";
}

/** Bold title, the body, and a link button into the Control UI. Nothing in it acts on the claw. */
export function buildNotificationChatPayload(params: {
  category: NotificationIntent["category"];
  copy: { title: string; body: string };
  url?: string;
}): { text: string; presentation: MessagePresentation; presentationTextMode: "fallback" } {
  const { copy, url } = params;
  const label = openLabel(params.category);
  return {
    text: [copy.title, copy.body, url ? `${label}: ${url}` : undefined].filter(Boolean).join("\n"),
    presentation: {
      title: copy.title,
      blocks: [
        { type: "text", text: copy.body },
        ...(url
          ? [
              {
                type: "buttons" as const,
                buttons: [{ label, action: { type: "url" as const, url } }],
              },
            ]
          : []),
      ],
    },
    presentationTextMode: "fallback",
  };
}
