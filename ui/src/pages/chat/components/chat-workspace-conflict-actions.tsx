import { For, Show } from "solid-js";
import { hasTerminalControl } from "../../../../../packages/terminal-core/src/safe-text.js";
import { shellEscapeBackslash as shellQuote } from "../../../../../src/shared/shell-quote.js";
import { handleCopyButton } from "../../../components/copy-button-state.ts";
import { registerChatSessionOptionalEnglish } from "../../../i18n/locales/en-chat-session-optional.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import type { WorkspaceResultConflict } from "../workspace-conflict.ts";

registerEnglishCatalog(registerChatSessionOptionalEnglish);

export function workspaceConflictGitCommands(
  conflict: WorkspaceResultConflict,
  requestedPath?: string,
):
  | {
      inspect: string;
      takeCloud: string;
    }
  | undefined {
  const entryPath =
    requestedPath === undefined
      ? conflict.paths.find((candidate) => !hasTerminalControl(candidate))
      : conflict.paths.includes(requestedPath) && !hasTerminalControl(requestedPath)
        ? requestedPath
        : undefined;
  if (!entryPath) {
    return undefined;
  }
  const stagedPath = shellQuote(`${conflict.stagedResultRef}:${entryPath}`);
  const stagedRef = shellQuote(conflict.stagedResultRef);
  const literalPathspec = shellQuote(`:(top,literal)${entryPath}`);
  return {
    inspect: `git show ${stagedPath}`,
    takeCloud: `git checkout ${stagedRef} -- ${literalPathspec}`,
  };
}

function ConflictCopyAction(props: { text: string; label: string }) {
  return (
    <For each={[props.text]}>
      {(text) => {
        let label!: HTMLSpanElement;
        return (
          <button
            class="btn btn--sm chat-copy-btn"
            type="button"
            onClick={(event) => void handleCopyButton(event, text, props.label, { label })}
          >
            <span ref={(element) => (label = element)} data-copy-label>
              {props.label}
            </span>
          </button>
        );
      }}
    </For>
  );
}

export function WorkspaceConflictPathActions(props: {
  conflict: WorkspaceResultConflict;
  path: string;
  copyLabels?: boolean;
}) {
  return (
    <Show when={workspaceConflictGitCommands(props.conflict, props.path)}>
      {(commands) => (
        <span class="chat-workspace-conflict-path-actions">
          <ConflictCopyAction
            text={commands().inspect}
            label={t(
              props.copyLabels
                ? "chat.workspaceConflict.copyInspectCommand"
                : "chat.workspaceConflict.inspectCloud",
            )}
          />
          <ConflictCopyAction
            text={commands().takeCloud}
            label={t(
              props.copyLabels
                ? "chat.workspaceConflict.copyTakeCommand"
                : "chat.workspaceConflict.takeCloud",
            )}
          />
        </span>
      )}
    </Show>
  );
}
