import type { ChatPageHost } from "./chat-state-host.ts";
import type { ChatProps } from "./chat-view.tsx";

export function workspaceLinkPresentation(
  state: Pick<ChatPageHost, "connected" | "client">,
  reveal: () => void,
  chat: Pick<ChatProps, "onOpenWorkspaceFile" | "onOpenManagedArtifact">,
): Pick<ChatProps, "onOpenWorkspaceFile" | "onOpenManagedArtifact"> {
  return {
    onOpenWorkspaceFile: chat.onOpenWorkspaceFile
      ? (target) => {
          const result = chat.onOpenWorkspaceFile?.(target);
          // The native file owner admits the preview synchronously before its async read.
          if (state.connected && state.client) {
            reveal();
          }
          return result;
        }
      : undefined,
    onOpenManagedArtifact: chat.onOpenManagedArtifact
      ? (href) => {
          const handled = chat.onOpenManagedArtifact?.(href) ?? false;
          if (handled && state.connected && state.client) {
            reveal();
          }
          return handled;
        }
      : undefined,
  };
}
