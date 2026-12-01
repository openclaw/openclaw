import { Show } from "solid-js";
import { readProjectMoveNotice } from "../../../../../src/shared/project-move-notice.js";
import { registerChatMoveToProjectEnglish } from "../../../i18n/locales/en-chat-move-to-project.ts";
import type { ChatItem } from "../../../lib/chat/chat-types.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { ChatDivider } from "./chat-divider.tsx";

registerEnglishCatalog(registerChatMoveToProjectEnglish);

/** The divider a chat keeps after it continued in a project. */
export function ChatProjectMoveNotice(props: { item: Extract<ChatItem, { kind: "notice" }> }) {
  return (
    <Show when={readProjectMoveNotice(props.item.projectMove)}>
      {(notice) => {
        const count = () => notice().unsavedFiles;
        return (
          <ChatDivider
            item={{
              kind: "divider",
              key: props.item.key,
              icon: "folder",
              label: t("chat.sessionHeader.moveToProject.continued", {
                project: notice().projectName,
              }),
              description:
                count() === undefined
                  ? t("chat.sessionHeader.moveToProject.filesStayed")
                  : count() === 1
                    ? t("chat.sessionHeader.moveToProject.copiedOneFile")
                    : t("chat.sessionHeader.moveToProject.copiedFiles", { count: String(count()) }),
              timestamp: Number(props.item.projectMove?.timestamp) || 0,
            }}
          />
        );
      }}
    </Show>
  );
}
