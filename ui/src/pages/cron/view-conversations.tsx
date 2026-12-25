import { createDeferred, createMemo, createSignal, isPending, Show } from "solid-js";
import { Picker } from "../../components/solid/select-picker.tsx";
import { SettingsToggleRow } from "../../components/solid/settings-ui.tsx";
import { createCronSessionTargetLabel } from "../../lib/cron/session-target-label.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { resolveSessionDisplayName } from "../../lib/session-display.ts";
import {
  SESSION_SEARCH_SCOPE,
  SESSIONS_PAGE_DEFAULT_LIMIT,
} from "../../lib/sessions/session-requests.ts";
import { hasExplicitFormDelivery } from "./delivery-conversations.ts";
import { CronSelect, FieldRow, errorIdForField, inputIdForField } from "./view-fields.tsx";
import type { CronPanelMode, CronProps } from "./view-types.ts";

export function ConversationFields(props: CronProps & { mode: CronPanelMode }) {
  const form = () => props.form;
  const standalone = () => props.mode === "create" && form().standalone === true;
  const canContinue = createMemo(() => !standalone() && form().payloadKind === "agentTurn");
  const needsOwnSession = () =>
    form().sessionTarget !== "isolated" || Boolean(form().sessionKey.trim());
  const canChooseReport = createMemo(
    () =>
      props.mode === "create" &&
      !standalone() &&
      props.canLinkReport &&
      form().sessionTarget !== "main" &&
      form().sessionTarget !== "current" &&
      (canContinue() || form().payloadLocked) &&
      (form().deliveryMode === "none" || form().deliveryMode === "announce") &&
      !hasExplicitFormDelivery(form()),
  );
  const sessions = createMemo(() => (props.connected ? props.sessions : undefined));
  const effectiveAgentId = createMemo(() => props.conversationAgentId);
  const [filter, setFilter] = createSignal<{ agentId: string | undefined; query: string }>();
  const search = () => (filter()?.agentId === effectiveAgentId() ? filter()?.query : undefined);
  const includeGlobal = createMemo(() => props.agentsList?.scope === "global");
  const directoryRead = createDeferred(
    () => {
      const roster = sessions();
      const agentId = effectiveAgentId();
      if (!roster || !agentId || (!canContinue() && !canChooseReport())) {
        return null;
      }
      return roster
        .list({
          ...SESSION_SEARCH_SCOPE,
          agentId,
          includeGlobal: includeGlobal(),
          includeDerivedTitles: true,
          rowMode: "compact",
          search: search()?.trim() ?? "",
          limit: SESSIONS_PAGE_DEFAULT_LIMIT,
        })
        .then(
          (result) => ({ result, failed: false }),
          () => ({ result: null, failed: true }),
        );
    },
    { loadingValue: null },
  );
  const directory = () => (isPending(directoryRead) ? null : directoryRead());
  const conversations = createMemo(() =>
    (directory()?.result?.sessions ?? []).map((row) => ({
      value: row.key,
      label: resolveSessionDisplayName(row.key, row),
    })),
  );
  const target = createMemo(() => form().sessionTarget);
  const executionKey = createMemo(() => (target().startsWith("session:") ? target().slice(8) : ""));
  const linkedKey = createMemo(() => form().sessionKey);
  const sessionTargetLabel = createCronSessionTargetLabel();
  const executionName = createMemo(() => {
    const selected = target();
    const label = sessionTargetLabel(selected);
    return label !== selected ? label : undefined;
  });
  const knownNames = createDeferred(
    () => {
      const roster = sessions();
      const rows = conversations();
      const keys = new Set(
        [executionName() ? "" : executionKey(), linkedKey()].filter(
          (key) => key && !rows.some((row) => row.value === key),
        ),
      );
      if (!roster || !keys.size) {
        return null;
      }
      const agentId = effectiveAgentId();
      return Promise.all(
        [...keys].map(async (key) => {
          const details = await roster
            .describe({ key, agentId, includeDerivedTitles: true })
            .catch(() => null);
          return [
            key,
            details?.session ? resolveSessionDisplayName(key, details.session) : key,
          ] as const;
        }),
      ).then((entries) => new Map(entries));
    },
    { lazy: true, loadingValue: null },
  );
  const choices = (selected: string, selectedName?: string) => {
    const rows = conversations();
    const options =
      selected && !rows.some((row) => row.value === selected)
        ? [
            {
              value: selected,
              label:
                selectedName ??
                (isPending(knownNames) ? selected : (knownNames()?.get(selected) ?? selected)),
            },
            ...rows,
          ]
        : rows;
    const byName = Map.groupBy(options, (row) => row.label);
    return options.map(({ value, label }) => ({
      value: `session:${value}`,
      label,
      description: byName.get(label)!.length > 1 ? value : undefined,
    }));
  };
  const executionOptions = createMemo(() => [
    ...(form().payloadKind === "command"
      ? []
      : [{ value: "main", label: t("cron.form.mainSession") }]),
    { value: "isolated", label: t("cron.form.isolatedSession") },
    ...(target() === "current" || (canContinue() && (props.mode === "create" || linkedKey()))
      ? [{ value: "current", label: t("cron.form.currentSession") }]
      : []),
    ...(canContinue() || target().startsWith("session:")
      ? choices(executionKey(), executionName())
      : []),
  ]);
  const choosesSource = () => props.mode === "create" && target() === "current";
  const chatControlId = () =>
    choosesSource() ? inputIdForField("recentChatSource") : "cron-report-to";
  const sourceError = () => (choosesSource() ? props.fieldErrors.recentChatSource : undefined);
  const chatFieldLabel = () =>
    t(choosesSource() ? "cron.form.recentChatSource" : "cron.form.reportTo");
  return (
    <>
      <input
        hidden={
          standalone() ||
          (!directory()?.result?.hasMore && !directory()?.failed && search() === undefined)
        }
        type="search"
        class="settings-input"
        aria-label={t("cron.form.searchConversations")}
        placeholder={t("cron.form.searchConversations")}
        value={search() ?? ""}
        onInput={(event) =>
          setFilter({ agentId: effectiveAgentId(), query: event.currentTarget.value })
        }
      />
      <Show when={directory()?.failed}>
        <span role="status">{t("cron.form.conversationSearchFailed")}</span>
      </Show>
      <CronSelect
        {...props}
        field="sessionTarget"
        disabled={standalone()}
        label={t("cron.form.runsIn")}
        help={form().payloadKind === "script" ? undefined : t("cron.form.sessionHelp")}
        quietHelp
        options={executionOptions()}
      />
      <Show
        when={
          props.mode === "create" &&
          form().payloadKind === "agentTurn" &&
          ["at", "every", "cron"].includes(form().scheduleKind)
        }
      >
        <SettingsToggleRow
          title={t("cron.form.standalone")}
          description={t(
            needsOwnSession() ? "cron.form.standaloneSession" : "cron.form.standaloneHelp",
          )}
          checked={standalone()}
          disabled={!standalone() && needsOwnSession()}
          onChange={(checked) => props.onFormChange({ standalone: checked })}
        />
      </Show>
      <Show
        when={
          choosesSource() ||
          (canChooseReport() && (conversations().length || linkedKey() || search()))
        }
      >
        <FieldRow
          label={chatFieldLabel()}
          controlId={chatControlId()}
          required={choosesSource()}
          error={sourceError()}
          errorId={errorIdForField("recentChatSource")}
          help={t(choosesSource() ? "cron.form.recentChatSourceHelp" : "cron.form.reportToHelp")}
          control={
            <Picker
              id={chatControlId()}
              invalid={Boolean(sourceError())}
              describedBy={sourceError() ? errorIdForField("recentChatSource") : undefined}
              label={chatFieldLabel()}
              value={
                !choosesSource() && form().deliveryMode === "none"
                  ? "none"
                  : `session:${linkedKey()}`
              }
              options={[
                ...(choosesSource()
                  ? linkedKey()
                    ? []
                    : [
                        {
                          value: "session:",
                          label: t("cron.form.chooseConversation"),
                          disabled: true,
                        },
                      ]
                  : [
                      { value: "none", label: t("cron.form.noneInternal") },
                      { value: "session:", label: t("cron.form.defaultDestination") },
                    ]),
                ...choices(form().sessionKey),
              ]}
              onChange={(value) =>
                props.onFormChange(
                  choosesSource()
                    ? { sessionKey: value.slice(8) }
                    : value === "none"
                      ? { deliveryMode: "none", sessionKey: "" }
                      : { deliveryMode: "announce", sessionKey: value.slice(8) },
                )
              }
            />
          }
        />
      </Show>
    </>
  );
}
