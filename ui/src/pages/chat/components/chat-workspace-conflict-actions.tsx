import { For, Show, createMemo } from "solid-js";
import { hasTerminalControl } from "../../../../../packages/terminal-core/src/safe-text.js";
import { shellEscapeBackslash as shellQuote } from "../../../../../src/shared/shell-quote.js";
import { handleCopyButton } from "../../../components/copy-button-state.ts";
import { registerChatSessionOptionalEnglish } from "../../../i18n/locales/en-chat-session-optional.ts";
import { registerChatSessionEnglish } from "../../../i18n/locales/en-chat-session.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import {
  visibleWorkspaceConflictPaths,
  workspaceConflictPathForDisplay,
  type WorkspaceResultConflict,
} from "../workspace-conflict.ts";

registerEnglishCatalog(registerChatSessionEnglish);
registerEnglishCatalog(registerChatSessionOptionalEnglish);

export function RemainingConflictPaths(props: { count: number }) {
  return (
    <Show when={props.count > 0}>
      <div class="chat-workspace-conflict-more">
        {t("chat.workspaceConflict.morePaths", { count: String(props.count) })}
      </div>
    </Show>
  );
}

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

export function WorkspaceConflictPaths(props: { conflict: WorkspaceResultConflict }) {
  const visible = createMemo(() => visibleWorkspaceConflictPaths(props.conflict));
  const needsReference = () =>
    visible().remaining > 0 ||
    visible().paths.some((entryPath) => workspaceConflictPathForDisplay(entryPath) !== entryPath);
  return (
    <>
      <ul class="chat-workspace-conflict-paths">
        <For each={visible().paths}>
          {(entryPath) => (
            <li>
              <code>{workspaceConflictPathForDisplay(entryPath)}</code>
              <WorkspaceConflictPathActions conflict={props.conflict} path={entryPath} copyLabels />
            </li>
          )}
        </For>
      </ul>
      <RemainingConflictPaths count={visible().remaining} />
      <Show when={needsReference()}>
        <div class="chat-workspace-conflict-ref">
          <span>{t("chat.workspaceConflict.stagedResult")}</span>
          <code>{props.conflict.stagedResultRef}</code>
        </div>
      </Show>
    </>
  );
}
