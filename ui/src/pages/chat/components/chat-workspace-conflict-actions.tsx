import { For, Show, createMemo } from "solid-js";
import { hasTerminalControl } from "../../../../../packages/terminal-core/src/safe-text.js";
import { shellEscapeBackslash as shellQuote } from "../../../../../src/shared/shell-quote.js";
import { handleCopyButton } from "../../../components/copy-button-state.ts";
import { registerChatSessionOptionalEnglish } from "../../../i18n/locales/en-chat-session-optional.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import {
  visibleWorkspaceConflictPaths,
  workspaceConflictPathForDisplay,
  type WorkspaceResultConflict,
} from "../workspace-conflict.ts";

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

function ConflictReference(props: { conflict: WorkspaceResultConflict }) {
  return (
    <>
      <span class="chat-workspace-conflict-path-actions" style={{ "grid-area": "2 / 1" }} />
      <span
        style={{
          "grid-area": "2 / 1",
          "align-self": "start",
          "font-size": "11px",
          "line-height": "16px",
        }}
      >
        {t("chat.workspaceConflict.stagedResult")}{" "}
        <code style={{ "font-size": "inherit", "white-space": "normal" }}>
          {props.conflict.stagedResultRef}
        </code>
      </span>
    </>
  );
}

export function WorkspaceConflictPaths(props: { conflict: WorkspaceResultConflict }) {
  const visible = createMemo(() => visibleWorkspaceConflictPaths(props.conflict));
  return (
    <ul class="chat-workspace-conflict-paths">
      <For each={visible().paths}>
        {(entryPath) => (
          <li>
            <code>{workspaceConflictPathForDisplay(entryPath)}</code>
            <Show
              when={workspaceConflictGitCommands(props.conflict, entryPath)}
              fallback={<ConflictReference conflict={props.conflict} />}
            >
              <WorkspaceConflictPathActions conflict={props.conflict} path={entryPath} copyLabels />
            </Show>
          </li>
        )}
      </For>
      <Show when={visible().remaining > 0}>
        <li>
          <code>
            {t("chat.workspaceConflict.morePaths", { count: String(visible().remaining) })}
          </code>
          <ConflictReference conflict={props.conflict} />
        </li>
      </Show>
    </ul>
  );
}
