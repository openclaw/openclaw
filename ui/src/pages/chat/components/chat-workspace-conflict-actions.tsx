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
      saveCopy: string;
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
  const nameStart = entryPath.lastIndexOf("/") + 1;
  const parent = entryPath.slice(0, Math.max(0, nameStart - 1));
  const name = entryPath.slice(nameStart);
  const folder = `${entryPath}.cloud-${conflict.stagedResultRef.slice(-8)}`;
  const saveCopy = [
    "export MSYS_NO_PATHCONV=1; root=$(git rev-parse --show-toplevel)",
    'cd "$root"',
    `git cat-file -e ${stagedPath}`,
    `tree=$(git rev-parse --verify ${shellQuote(`${conflict.stagedResultRef}:${parent}`)})`,
    ...(parent ? [`mkdir -p -- ${shellQuote(parent)}`] : []),
    `mkdir -- ${shellQuote(folder)}`,
    `GIT_INDEX_FILE="$root"/${shellQuote(`${folder}/.index`)} git -c core.autocrlf=false -c core.sparseCheckout=false -c core.hooksPath=/dev/null --work-tree=${shellQuote(folder)} restore --source="$tree" -- ${shellQuote(`:(literal)${name}`)}`,
    `ls -d "$PWD"/${shellQuote(`${folder}/${name}`)}`,
  ].join(" && ");
  return {
    inspect: `git show ${stagedPath}`,
    saveCopy: `(${saveCopy})`,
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
}) {
  return (
    <Show when={workspaceConflictGitCommands(props.conflict, props.path)}>
      {(commands) => (
        <span class="chat-workspace-conflict-path-actions">
          <ConflictCopyAction
            text={commands().inspect}
            label={t("chat.workspaceConflict.copyInspectCommand")}
          />
          <ConflictCopyAction
            text={commands().saveCopy}
            label={t("chat.workspaceConflict.copySaveCommand")}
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
              <WorkspaceConflictPathActions conflict={props.conflict} path={entryPath} />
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
