import { createMemo, createSignal, For, Show } from "solid-js";
import { foldSearchCase } from "../../../../src/shared/search-case.js";
import type { WebPushAgentSelection } from "../../app/web-push.runtime.ts";
import { ModalDialog } from "../../components/modal-dialog.tsx";
import { Checkbox } from "../../components/solid/checkbox.tsx";
import { DialogHeader } from "../../components/solid/dialog-header.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import { SettingsSelect } from "../../components/solid/settings-select.tsx";
import { SettingsRow, type SettingIdentifier } from "../../components/solid/settings-ui.tsx";
import { normalizeAgentLabel } from "../../lib/agents/display.ts";
import type { AgentCapability } from "../../lib/agents/index.ts";
import { t } from "../../lib/reactive/i18n.ts";

export type NotificationAgentCatalog = Pick<
  AgentCapability["state"],
  "agentsList" | "agentsLoading" | "agentsError"
>;
export type NotificationAgentOptions = {
  agentCatalog?: NotificationAgentCatalog;
  onLoadAgents?: () => void;
  presentationScope?: Promise<void>;
  writePending?: boolean;
  submission?: WebPushAgentSelection;
};
type Selection = { mode: "inherit" | "all" | "specific"; ids: string[] };
type AgentRowProps = NotificationAgentOptions & {
  setting: SettingIdentifier;
  agentIds: string[] | undefined;
  inheritedAgentIds?: string[];
  inherit?: boolean;
  disabled?: boolean;
  onChange: (ids: string[] | undefined) => Promise<void> | void;
};

export function NotificationAgentsRow(props: AgentRowProps) {
  const scope = createMemo(() => ({ retired: props.presentationScope }), {
    equals: (previous, next) => previous.retired === next.retired,
  });
  const [draft, setDraft] = createSignal<Selection | undefined>(() => {
    scope();
    return undefined;
  });
  const submit = (selection: Selection) => {
    setDraft(undefined);
    void Promise.resolve(
      props.onChange(
        selection.mode === "inherit" ? undefined : selection.mode === "all" ? [] : selection.ids,
      ),
    ).catch(() => {});
  };
  const displayedIds = () =>
    props.submission?.state === "pending" ? props.submission.agentIds : props.agentIds;
  const summary = createMemo(() => {
    const ids = displayedIds() ?? props.inheritedAgentIds ?? [];
    const agents = props.agentCatalog?.agentsList?.agents;
    const selected = ids.map((id) => {
      const agent = agents?.find((entry) => entry.id === id);
      const name = agent ? normalizeAgentLabel(agent) : id;
      const duplicate = agents?.some(
        (entry) => entry.id !== id && normalizeAgentLabel(entry) === name,
      );
      return { name, full: duplicate ? `${name} (${id})` : name };
    });
    const full =
      selected.map((agent) => agent.full).join(", ") || t("configView.notifications.allAgents");
    const compact =
      selected.length > 1
        ? t("configView.notifications.agentsSelected", { count: String(selected.length) })
        : (selected[0]?.name ?? full);
    const scoped = (names: string) =>
      displayedIds() === undefined
        ? t("configView.notifications.inheritAgents", { agents: names })
        : names;
    return { full: scoped(full), compact: scoped(compact) };
  });
  return (
    <>
      <SettingsRow
        setting={props.setting}
        title={t("configView.notifications.agents")}
        description={
          <Show when={props.submission?.state === "pending"}>
            <span role="status">{t("common.saving")}</span>
          </Show>
        }
        control={
          <button
            type="button"
            class="btn notification-agents__trigger"
            disabled={props.disabled}
            aria-label={t("configView.notifications.chooseAgents")}
            aria-description={summary().full}
            title={summary().full}
            onClick={() => {
              const ids = props.submission ? props.submission.agentIds : props.agentIds;
              setDraft({
                mode: ids === undefined ? "inherit" : ids.length ? "specific" : "all",
                ids: ids ?? [],
              });
              props.onLoadAgents?.();
            }}
          >
            <span>{summary().compact}</span>
            <Icon name="chevronDown" />
          </button>
        }
      />
      <Show when={draft()}>
        {(selection) => (
          <AgentSelectionDialog
            {...props}
            selection={selection()}
            onSave={submit}
            onDraft={setDraft}
            onClose={() => setDraft(undefined)}
          />
        )}
      </Show>
    </>
  );
}

function normalizeAgentSearchText(value: string): string {
  return foldSearchCase(value.normalize("NFC").toLocaleLowerCase());
}

function AgentSelectionDialog(
  props: AgentRowProps & {
    selection: Selection;
    onDraft: (selection: Selection) => void;
    onSave: (selection: Selection) => void;
    onClose: () => void;
  },
) {
  const [query, setQuery] = createSignal("");
  const selectedIds = createMemo(() => new Set(props.selection.ids));
  const roster = createMemo(() => {
    const rows = (props.agentCatalog?.agentsList?.agents ?? []).map((agent) => ({
      id: agent.id,
      name: normalizeAgentLabel(agent),
      available: true,
    }));
    return { rows, ids: new Set(rows.map((row) => row.id)) };
  });
  const options = createMemo(() => {
    const { rows, ids } = roster();
    const missing = [...new Set([...(props.agentIds ?? []), ...props.selection.ids])]
      .filter((id) => !ids.has(id))
      .map((id) => ({ id, name: id, available: false }));
    return missing.length ? rows.concat(missing) : rows;
  });
  const rows = createMemo(() => {
    const trimmed = query().trim();
    if (!trimmed) {
      return options();
    }
    const rawSearch = trimmed.toLocaleLowerCase();
    const search = normalizeAgentSearchText(trimmed);
    return options().filter((agent) =>
      [agent.name, agent.id].some(
        (value) =>
          value.toLocaleLowerCase().includes(rawSearch) ||
          normalizeAgentSearchText(value).includes(search),
      ),
    );
  });
  const blocked = () =>
    props.disabled ||
    props.writePending ||
    (props.selection.mode === "specific" && props.selection.ids.length === 0);
  return (
    <ModalDialog
      open
      label={t("configView.notifications.chooseAgents")}
      onOpenChange={(open) => {
        if (!open) {
          props.onClose();
        }
      }}
    >
      <form
        class="oc-dialog"
        onSubmit={(event) => {
          event.preventDefault();
          if (!blocked()) {
            props.onSave(props.selection);
          }
        }}
      >
        <DialogHeader
          title={t("configView.notifications.chooseAgents")}
          description={t(
            props.inherit
              ? "configView.notifications.installedApp"
              : "configView.notifications.accountDefaults",
          )}
          onClose={() => props.onClose()}
        />
        <div class="oc-dialog__body">
          <SettingsSelect
            aria-label={t("configView.notifications.agentScope")}
            disabled={props.disabled}
            value={props.selection.mode}
            options={[
              ...(props.inherit
                ? [{ value: "inherit", label: t("configView.notifications.inherit") }]
                : []),
              { value: "all", label: t("configView.notifications.allAgents") },
              { value: "specific", label: t("configView.notifications.specificAgents") },
            ]}
            onChange={(event) => {
              const mode = event.currentTarget.value;
              if (mode === "inherit" || mode === "all" || mode === "specific") {
                props.onDraft({ ...props.selection, mode });
              }
            }}
          />
          <Show when={props.selection.mode === "all"}>
            <p class="muted">{t("configView.notifications.allAgentsHint")}</p>
          </Show>
          <Show when={props.selection.mode === "inherit"}>
            <p class="muted">{t("configView.notifications.inheritAgentsHint")}</p>
          </Show>
          <Show when={props.selection.mode === "specific"}>
            <input
              class="settings-input"
              type="search"
              aria-label={t("configView.notifications.searchAgents")}
              placeholder={t("configView.notifications.searchAgents")}
              value={query()}
              onInput={(event) => setQuery(event.currentTarget.value)}
            />
            <div>
              <For each={rows()} keyed={(row) => row.id}>
                {(row) => (
                  <label class="settings-row notification-agents__option" data-settings-info>
                    <Checkbox
                      checked={selectedIds().has(row().id)}
                      disabled={
                        props.disabled ||
                        (props.selection.ids.length >= 128 && !selectedIds().has(row().id))
                      }
                      onChange={(event) =>
                        props.onDraft({
                          ...props.selection,
                          ids: event.currentTarget.checked
                            ? [...props.selection.ids, row().id]
                            : props.selection.ids.filter((id) => id !== row().id),
                        })
                      }
                    />
                    <span class="settings-row__title" title={row().name}>
                      {row().name}
                    </span>{" "}
                    <small
                      class="settings-row__desc"
                      dir={row().available ? "rtl" : undefined}
                      title={row().id}
                    >
                      <bdi>
                        {row().available
                          ? row().id
                          : t("configView.notifications.savedAgentUnavailable")}
                      </bdi>
                    </small>
                  </label>
                )}
              </For>
              <Show when={props.agentCatalog?.agentsLoading}>
                <p role="status">{t("common.loading")}</p>
              </Show>
              <Show
                when={
                  props.agentCatalog?.agentsError ||
                  (!props.agentCatalog?.agentsList?.agents && !props.agentCatalog?.agentsLoading)
                }
              >
                <p role="alert">
                  {t("configView.notifications.agentsLoadFailed")}{" "}
                  <button
                    type="button"
                    class="btn btn--sm"
                    disabled={props.agentCatalog?.agentsLoading}
                    onClick={() => props.onLoadAgents?.()}
                  >
                    {t("common.retry")}
                  </button>
                </p>
              </Show>
              <Show
                when={
                  props.agentCatalog?.agentsList?.agents &&
                  !props.agentCatalog.agentsLoading &&
                  !props.agentCatalog.agentsError &&
                  rows().length === 0
                }
              >
                <p role="status">
                  {t(
                    query().trim()
                      ? "configView.notifications.noMatchingAgents"
                      : "configView.notifications.noAgents",
                  )}
                </p>
              </Show>
            </div>
            <div class="muted" role="status">
              {props.selection.ids.length
                ? t("configView.notifications.agentsSelected", {
                    count: String(props.selection.ids.length),
                  })
                : t("configView.notifications.selectAgentRequired")}
            </div>
          </Show>
          <Show when={props.submission?.state === "pending"}>
            <p class="muted" role="status">
              {t("common.saving")}
            </p>
          </Show>
        </div>
        <openclaw-modal-actions class="oc-dialog__footer">
          <button class="btn" type="button" onClick={() => props.onClose()}>
            {t("common.cancel")}
          </button>
          <button class="btn primary" type="submit" disabled={blocked()}>
            {t("common.save")}
          </button>
        </openclaw-modal-actions>
      </form>
    </ModalDialog>
  );
}
