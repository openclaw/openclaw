import { lazy } from "solid-js";
import { Icon } from "../../../components/solid/icon.tsx";
import { registerChatSessionEnglish } from "../../../i18n/locales/en-chat-session.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { workspaceConflictCount, type WorkspaceResultConflict } from "../workspace-conflict.ts";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";

registerEnglishCatalog(registerChatSessionEnglish);

const WorkspaceConflictPaths = lazy(() => import("./chat-workspace-conflict-actions.tsx"), {
  export: "WorkspaceConflictPaths",
});

export function WorkspaceConflictTranscriptMessage(props: {
  conflict: WorkspaceResultConflict;
  messageKey: string;
  entryId?: string;
  ref?: (element: HTMLDivElement) => void;
}) {
  const count = () => workspaceConflictCount(props.conflict);
  return (
    <div
      ref={props.ref}
      class="chat-bubble chat-bubble--workspace-conflict"
      data-message-id={props.messageKey}
      data-entry-id={props.entryId || undefined}
    >
      <div class="chat-workspace-conflict-event" role="status">
        <div class="chat-workspace-conflict-event__header">
          <span aria-hidden="true">
            <Icon name="alertTriangle" />
          </span>
          <strong>
            {t(
              count() === 1
                ? "chat.workspaceConflict.eventTitleOne"
                : "chat.workspaceConflict.eventTitleMany",
              { count: String(count()) },
            )}
          </strong>
        </div>
        <p>{t("chat.workspaceConflict.eventDescription")}</p>
        <ChatLazyBoundary>
          <WorkspaceConflictPaths conflict={props.conflict} />
        </ChatLazyBoundary>
      </div>
    </div>
  );
}
