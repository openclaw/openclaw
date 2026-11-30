import { createMemo, createSignal, createUniqueId, Errored, For, Loading, Show } from "solid-js";
import type {
  ProjectsMoveSessionOptionsResult,
  ProjectsMoveSessionResult,
} from "../../../../../packages/gateway-protocol/src/index.js";
import type { GatewayBrowserClient } from "../../../api/gateway.ts";
import { withPromiseModalHost } from "../../../components/promise-modal-host.ts";
import { Picker } from "../../../components/select-picker.ts";
import { DialogHeader } from "../../../components/solid/dialog-header.tsx";
import { Icon, type IconName } from "../../../components/solid/icon.tsx";
import { InlineAlert } from "../../../components/solid/inline-alert.tsx";
import { registerChatMoveToProjectEnglish } from "../../../i18n/locales/en-chat-move-to-project.ts";
import { formatUiError } from "../../../lib/format-error.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { showToast } from "../../../lib/toast.ts";

registerEnglishCatalog(registerChatMoveToProjectEnglish);

export type MoveToProjectRequest = {
  client: GatewayBrowserClient;
  key: string;
  agentId?: string;
  signal?: AbortSignal;
};

let active = false;
const summaryIconStyle = {
  width: "16px",
  height: "16px",
  flex: "none",
  "margin-top": "2px",
  opacity: "0.7",
};
const summaryRowStyle = { display: "flex", "align-items": "flex-start", gap: "10px" };

/** One dialog at a time; its options request lives and dies with the dialog. A move ends with a toast. */
export function showMoveToProjectDialog(request: MoveToProjectRequest): Promise<boolean> {
  if (active) {
    return Promise.resolve(false);
  }
  active = true;
  return withPromiseModalHost<boolean>({ signal: request.signal, value: false }, (modal) =>
    modal.render(() => renderMoveToProjectDialog(request, modal.finish)),
  ).finally(() => {
    active = false;
  });
}

function renderMoveToProjectDialog(
  request: MoveToProjectRequest,
  finish: (moved: boolean) => void,
) {
  const { client, key, agentId } = request;
  const scope = agentId ? { sessionKey: key, agentId } : { sessionKey: key };
  const options = createMemo(() =>
    client.request<ProjectsMoveSessionOptionsResult>("projects.moveSessionOptions", scope),
  );
  const [projectChoice, setProjectChoice] = createSignal<string>();
  const [moving, setMoving] = createSignal(false);
  const [error, setError] = createSignal<string>();
  const project = createMemo(() => {
    const projects = options().projects;
    return projects.find((entry) => entry.id === projectChoice()) ?? projects[0];
  });
  // When several clones match, preview and carry the same first checkout.
  const checkout = () => project()?.checkouts[0];
  const pickerId = createUniqueId();
  const summaryId = createUniqueId();
  const startLine = (name: string) => {
    const source = checkout();
    if (!source) {
      return t("chat.sessionHeader.moveToProject.startsFromLatest", { project: name });
    }
    if (source.unsavedFiles === 0) {
      return t("chat.sessionHeader.moveToProject.startsFromFolder", { folder: source.path });
    }
    return source.unsavedFiles === 1
      ? t("chat.sessionHeader.moveToProject.bringsOneFile", { folder: source.path })
      : t("chat.sessionHeader.moveToProject.bringsFiles", {
          count: String(source.unsavedFiles),
          folder: source.path,
        });
  };
  const summaryRows = (): { icon: IconName; text: string }[] => {
    const name = project()?.name ?? "";
    return [
      { icon: "messageSquare", text: t("chat.sessionHeader.moveToProject.sameChat") },
      { icon: "gitBranch", text: t("chat.sessionHeader.moveToProject.ownCopy", { project: name }) },
      { icon: "fileText", text: startLine(name) },
      { icon: "folder", text: t("chat.sessionHeader.moveToProject.filesStay") },
      {
        icon: "lock",
        text: t("chat.sessionHeader.moveToProject.staysInProject", { project: name }),
      },
    ];
  };
  const close = () => {
    if (!moving()) {
      finish(false);
    }
  };
  async function move(event: SubmitEvent) {
    event.preventDefault();
    const target = project();
    if (moving() || !target) {
      return;
    }
    const folder = checkout()?.path;
    setMoving(true);
    setError(undefined);
    try {
      await client.request<ProjectsMoveSessionResult>("projects.moveSession", {
        ...scope,
        projectId: target.id,
        ...(folder ? { checkout: folder } : {}),
      });
      finish(true);
      showToast({
        severity: "success",
        message: t("chat.sessionHeader.moveToProject.moved", { project: target.name }),
      });
    } catch (failure) {
      setError(formatUiError(failure, t("chat.sessionHeader.moveToProject.failed")));
      setMoving(false);
    }
  }
  const title = t("chat.sessionHeader.moveToProject.title");
  return (
    <openclaw-modal-dialog
      class="move-to-project-dialog"
      label={title}
      onModal-cancel={(event: Event) => {
        if (moving()) {
          event.preventDefault();
        } else {
          finish(false);
        }
      }}
    >
      <form class="oc-dialog" onSubmit={(event) => void move(event)}>
        <DialogHeader title={title} closeDisabled={moving()} onClose={close} />
        <Errored
          fallback={(failure) => (
            <>
              <div class="oc-dialog__body">
                <InlineAlert tone="danger" role="alert">
                  {formatUiError(failure(), t("chat.sessionHeader.moveToProject.failed"))}
                </InlineAlert>
              </div>
              <openclaw-modal-actions class="oc-dialog__footer">
                <button type="button" class="btn primary" onClick={close}>
                  {t("common.close")}
                </button>
              </openclaw-modal-actions>
            </>
          )}
        >
          <Loading
            fallback={
              <div class="oc-dialog__body" role="status">
                {t("common.loading")}
              </div>
            }
          >
            <Show
              when={options().available && project()}
              fallback={
                <>
                  <div class="oc-dialog__body">
                    <p>{options().reason ?? t("chat.sessionHeader.moveToProject.noProjects")}</p>
                  </div>
                  <openclaw-modal-actions class="oc-dialog__footer">
                    <button type="button" class="btn primary" onClick={close}>
                      {t("common.close")}
                    </button>
                  </openclaw-modal-actions>
                </>
              }
            >
              <div class="oc-dialog__body">
                <div class="field">
                  <label for={pickerId} class="muted">
                    {t("chat.sessionHeader.moveToProject.project")}
                  </label>
                  <Picker
                    params={{
                      id: pickerId,
                      label: t("chat.sessionHeader.moveToProject.project"),
                      describedBy: summaryId,
                      disabled: moving(),
                      value: project()?.id ?? null,
                      options: options().projects.map(({ id, name, originUrl }) => ({
                        value: id,
                        label: name,
                        description: originUrl,
                      })),
                      renderLeading: () => <Icon name="folder" style="width:16px;height:16px" />,
                      onChange: setProjectChoice,
                    }}
                  />
                </div>
                <div id={summaryId} style={{ display: "grid", gap: "8px" }}>
                  <p
                    class="muted"
                    style={{
                      margin: "0",
                      "font-size": "12px",
                      "font-weight": "600",
                      "text-transform": "uppercase",
                      "letter-spacing": "0.04em",
                    }}
                  >
                    {t("chat.sessionHeader.moveToProject.whatHappens")}
                  </p>
                  <ul
                    style={{
                      display: "grid",
                      gap: "8px",
                      margin: "0",
                      padding: "0",
                      "list-style": "none",
                    }}
                  >
                    <For each={summaryRows()}>
                      {(row) => (
                        <li style={summaryRowStyle}>
                          <Icon name={row.icon} style={summaryIconStyle} />
                          <span>{row.text}</span>
                        </li>
                      )}
                    </For>
                  </ul>
                </div>
                <Show when={moving()}>
                  <p role="status">
                    {t("chat.sessionHeader.moveToProject.moving", {
                      project: project()?.name ?? "",
                    })}
                  </p>
                </Show>
                <Show when={!moving() && error()}>
                  <InlineAlert tone="danger" role="alert">
                    {error()}
                  </InlineAlert>
                </Show>
              </div>
              <openclaw-modal-actions class="oc-dialog__footer">
                <button type="submit" class="btn primary" disabled={moving()}>
                  {t("chat.sessionHeader.moveToProject.move", { project: project()?.name ?? "" })}
                </button>
              </openclaw-modal-actions>
            </Show>
          </Loading>
        </Errored>
      </form>
    </openclaw-modal-dialog>
  );
}
