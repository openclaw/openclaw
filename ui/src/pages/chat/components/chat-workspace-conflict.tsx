import { For, lazy } from "solid-js";
import { Icon } from "../../../components/solid/icon.tsx";
import { registerChatSessionEnglish } from "../../../i18n/locales/en-chat-session.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import {
  visibleWorkspaceConflictPaths,
  workspaceConflictCount,
  workspaceConflictPathForDisplay,
  type WorkspaceResultConflict,
} from "../workspace-conflict.ts";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";

registerEnglishCatalog(registerChatSessionEnglish);

const WorkspaceConflictPaths = lazy(() => import("./chat-workspace-conflict-actions.tsx"), {
  export: "WorkspaceConflictPaths",
});

function PendingConflictPaths(props: { conflict: WorkspaceResultConflict }) {
  const rows = () => {
    const { paths, remaining } = visibleWorkspaceConflictPaths(props.conflict);
    return remaining > 0 ? [...paths, "…"] : paths;
  };
  return (
    <ul class="chat-workspace-conflict-paths">
      <For each={rows()}>
        {(entryPath) => (
          <li>
            <code>{workspaceConflictPathForDisplay(entryPath)}</code>
            <span class="chat-workspace-conflict-path-actions" />
          </li>
        )}
      </For>
    </ul>
  );
}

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
        <ChatLazyBoundary
          fallback={<PendingConflictPaths conflict={props.conflict} />}
          errorContent={<PendingConflictPaths conflict={props.conflict} />}
        >
          <WorkspaceConflictPaths conflict={props.conflict} />
        </ChatLazyBoundary>
        <p>{t("chat.workspaceConflict.folderCopyNote")}</p>
      </div>
    </div>
  );
}
