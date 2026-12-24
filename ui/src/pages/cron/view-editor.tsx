import { createMemo, createSignal, For, Show } from "solid-js";
import type { CronJob } from "../../api/types.ts";
import type { AgentSelectOption } from "../../components/agent-select-types.ts";
import "../../components/agent-select-registration.ts";
import { highlightCodeHtml } from "../../components/markdown-code-blocks.ts";
import { MarkdownHtml } from "../../components/solid/markdown-html.tsx";
import { SanitizedHtml } from "../../components/solid/sanitized-html.tsx";
import { SettingsDisclosure } from "../../components/solid/settings-disclosure.tsx";
import { listSelectableAgents, normalizeAgentLabel } from "../../lib/agents/display.ts";
import { profileDirectory } from "../../lib/profile-directory.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { normalizeAgentId } from "../../lib/sessions/session-key.ts";
import { CronScratchEditor } from "./scratch-editor.tsx";
import { EnabledSwitch } from "./view-controls.tsx";
import { ConversationFields } from "./view-conversations.tsx";
import { Advanced } from "./view-delivery.tsx";
import {
  collectBlockingFields,
  focusFormField,
  errorIdForField,
  inputIdForField,
  CronInput,
  CronSelect,
  FieldRow,
} from "./view-fields.tsx";
import { describeScriptCopy } from "./view-job-status.tsx";
import { CronModelControls } from "./view-model-controls.tsx";
import {
  ScheduleControls,
  ScheduleDetails,
  ScheduleTimeZone,
  TRAY_SCHEDULE_FIELDS,
  TrayErrors,
} from "./view-schedule.tsx";
import type { CronProps, CronPanelMode } from "./view-types.ts";

type EditorProps = CronProps & {
  mode: CronPanelMode;
};

function payloadFacts(props: CronProps) {
  const payloadLocked = () => props.form.payloadLocked;
  const isAgentTurn = () => !payloadLocked() && props.form.payloadKind === "agentTurn";
  const supportsAnnounce = () =>
    props.form.payloadKind === "agentTurn" ||
    (props.form.sessionTarget !== "main" && payloadLocked());
  const selectedDeliveryMode = () =>
    props.form.deliveryMode === "announce" && !supportsAnnounce()
      ? "none"
      : props.form.deliveryMode;
  return { payloadLocked, isAgentTurn, supportsAnnounce, selectedDeliveryMode };
}

function createSubmitState(props: CronProps) {
  const { selectedDeliveryMode } = payloadFacts(props);
  const blockingFields = createMemo(() =>
    collectBlockingFields(props.fieldErrors, props.form, selectedDeliveryMode()),
  );
  const blockedByValidation = () => props.canManage && !props.busy && blockingFields().length > 0;
  const submitDisabledReason = () =>
    blockedByValidation() && !props.canSubmit
      ? blockingFields().length === 1
        ? t("cron.form.fixFields", { count: String(blockingFields().length) })
        : t("cron.form.fixFieldsPlural", { count: String(blockingFields().length) })
      : "";
  return { blockingFields, blockedByValidation, submitDisabledReason };
}

export function EditorActions(props: EditorProps & { onCancel: () => void }) {
  const { submitDisabledReason } = createSubmitState(props);
  const keepSaveFocus = () => props.mode === "job" && props.busy;
  return (
    <div class={["cron-editor-actions", `cron-editor-actions--${props.mode}`]}>
      {submitDisabledReason() ? (
        <div class="cron-submit-reason" aria-live="polite">
          {submitDisabledReason()}
        </div>
      ) : undefined}
      <button
        type="button"
        class="btn btn--ghost"
        data-test-id="cron-cancel"
        disabled={props.busy}
        onClick={() => props.onCancel()}
      >
        {t("cron.form.cancel")}
      </button>
      {props.canManage ? (
        <>
          <button
            type="button"
            class="btn primary"
            data-test-id="cron-submit"
            disabled={!props.canSubmit || (props.busy && !keepSaveFocus())}
            aria-disabled={keepSaveFocus() ? "true" : undefined}
            onClick={() => {
              if (!props.busy && props.canSubmit) {
                props.onSubmit();
              }
            }}
          >
            {props.busy
              ? t("cron.form.saving")
              : props.mode === "job"
                ? t("cron.form.saveChanges")
                : t("cron.form.createTask")}
          </button>
        </>
      ) : undefined}
    </div>
  );
}

export function Editor(props: EditorProps & { phoneLayout: boolean; selectedJob?: CronJob }) {
  const { payloadLocked, isAgentTurn, supportsAnnounce, selectedDeliveryMode } =
    payloadFacts(props);
  const alreadyOwnsJob = () => {
    const owner = props.selectedJob?.ownerProfileId;
    const gateway = props.gateway;
    return (
      props.canCreate === false ||
      Boolean(
        owner &&
        gateway &&
        gateway.snapshot.selfUser?.identity?.id ===
          (profileDirectory(gateway).get(owner)?.id ?? owner),
      )
    );
  };
  const { blockingFields, blockedByValidation } = createSubmitState(props);
  const formDisabled = () => props.busy || !props.canManage;
  const editableJob = () => (props.phoneLayout && props.canManage ? props.selectedJob : undefined);
  return (
    <>
      <div class="cron-editor-layout">
        <fieldset
          class="cron-editor"
          disabled={formDisabled()}
          aria-busy={props.busy ? "true" : "false"}
        >
          <PromptBlock
            {...props}
            payloadLocked={payloadLocked()}
            isAgentTurn={isAgentTurn()}
            phoneLayout={props.phoneLayout}
          />
          <ScheduleDetails {...props} />
        </fieldset>
        <div class="settings-group cron-editor-card cron-editor-placement">
          <Show when={editableJob()} keyed>
            {(job) => (
              <div class="settings-row cron-editor-active">
                <span class="settings-row__title">{t("cron.detail.active")}</span>
                <EnabledSwitch {...props} job={job} />
              </div>
            )}
          </Show>
          <fieldset class="cron-editor-section" disabled={formDisabled()}>
            <AgentRow {...props} disabled={formDisabled()} />
            <CronSelect
              {...props}
              field="deliveryMode"
              label={t("cron.form.deliveryModeLabel")}
              value={selectedDeliveryMode()}
              errorKey="deliveryMode"
              options={[
                ...(selectedDeliveryMode() === ""
                  ? [{ value: "", label: t("cron.form.selectDeliveryMode"), disabled: true }]
                  : []),
                ...(supportsAnnounce()
                  ? [
                      {
                        value: "announce",
                        label:
                          props.form.deliveryTarget === "owner"
                            ? t("cron.form.ownerTarget")
                            : t("cron.form.announceDefault"),
                      },
                    ]
                  : []),
                { value: "webhook", label: t("cron.form.webhookPost") },
                { value: "none", label: t("cron.form.noneInternal") },
              ]}
            />
            {selectedDeliveryMode() === "announce" && props.form.deliveryTarget !== "owner" ? (
              <CronInput
                {...props}
                field="deliveryTo"
                label={t("cron.form.to")}
                help={t("cron.form.toHelp")}
                list="cron-delivery-to-suggestions"
                placeholder={t("cron.form.toPlaceholder")}
              />
            ) : undefined}
            {selectedDeliveryMode() === "webhook" ? (
              <CronInput
                {...props}
                field="deliveryTo"
                label={t("cron.form.webhookUrl")}
                required
                help={t("cron.form.webhookHelp")}
                errorKey="deliveryTo"
                list="cron-delivery-to-suggestions"
                placeholder={t("cron.form.webhookPlaceholder")}
              />
            ) : undefined}
            <ConversationFields {...props} />
          </fieldset>
        </div>
        {props.mode === "job" && props.canManage && props.onSaveUsingOwnAccount ? (
          <div class="settings-group cron-editor-card">
            <div class="settings-row settings-row--stacked-on-narrow cron-account-save">
              <div class="settings-row__text">
                <span class="settings-row__desc">
                  {t(
                    alreadyOwnsJob()
                      ? "cron.form.saveUsingCurrentOwnerAccountHelp"
                      : "cron.form.saveUsingOwnAccountHelp",
                  )}
                </span>
              </div>
              <div class="settings-row__control">
                <button
                  type="button"
                  class="btn"
                  data-test-id="cron-save-own-account"
                  disabled={!props.canSubmit || props.busy}
                  onClick={() => {
                    if (!props.busy && props.canSubmit) {
                      props.onSaveUsingOwnAccount?.();
                    }
                  }}
                >
                  {t("cron.form.saveUsingOwnAccount")}
                </button>
              </div>
            </div>
          </div>
        ) : undefined}
        <fieldset class="cron-editor-section cron-editor-extra" disabled={formDisabled()}>
          <Advanced
            {...props}
            mode={props.mode}
            isAgentTurn={isAgentTurn()}
            selectedDeliveryMode={selectedDeliveryMode()}
          />
          {blockedByValidation() ? (
            <div class="cron-form-status" role="status" aria-live="polite">
              <div class="cron-form-status__title">{t("cron.form.cantAddYet")}</div>
              <div class="cron-help">{t("cron.form.fillRequired")}</div>
              <ul class="cron-form-status__list">
                <For each={blockingFields()} keyed={(field) => field.inputId}>
                  {(field) => (
                    <li>
                      <button
                        type="button"
                        class="cron-form-status__link"
                        onClick={() => focusFormField(field().inputId)}
                      >
                        {field().label}: {t(field().message)}
                      </button>
                    </li>
                  )}
                </For>
              </ul>
            </div>
          ) : undefined}
        </fieldset>
        {props.editingJob && props.canManage ? (
          <CronScratchEditor
            jobId={props.editingJob.id}
            gateway={props.gateway}
            getRetired={props.getActionRetired}
          />
        ) : undefined}
      </div>
      {props.mode === "create" && props.canManage ? (
        <EditorActions {...props} onCancel={() => props.onClosePanel()} />
      ) : props.mode === "job" && props.phoneLayout && props.editingJob ? (
        <EditorActions {...props} onCancel={() => props.onCancelEdit()} />
      ) : undefined}
    </>
  );
}

function AgentRow(props: CronProps & { disabled: boolean }) {
  const stored = createMemo(() => (props.form.clearAgent ? "" : props.form.agentId.trim()));
  const choice = createMemo(() => {
    const list = props.agentsList;
    const agents = listSelectableAgents(list?.agents ?? []);
    const byId = new Map(agents.map((agent) => [normalizeAgentId(agent.id), agent]));
    const value = stored() ? normalizeAgentId(stored()) : "";
    const unlisted = Boolean(list && value && !byId.has(value));
    const system = list?.agents.find((agent) => normalizeAgentId(agent.id) === value);
    const options: AgentSelectOption[] = [
      { value: "", label: t("cron.form.defaultAgent") },
      ...[...byId].map(([id, agent]) => ({ value: id, label: normalizeAgentLabel(agent), agent })),
      ...(unlisted
        ? [
            system
              ? { value, label: normalizeAgentLabel(system), agent: system }
              : {
                  value,
                  label: stored(),
                  agent: { id: value },
                  badge: t("cron.form.agentNotFound"),
                },
          ]
        : []),
    ];
    const hasOverride = Boolean(props.editingJob?.agentId?.trim());
    return {
      options,
      value,
      visible: Boolean(list) && (agents.length !== 1 || unlisted || hasOverride),
    };
  });
  return (
    <Show when={choice().visible}>
      <FieldRow
        label={t("cron.form.agentId")}
        controlId=""
        control={
          <openclaw-agent-select
            prop:options={choice().options}
            prop:value={choice().value}
            prop:accessibleLabel={t("cron.form.agentId")}
            prop:disabled={props.disabled}
            prop:onSelect={(agentId: string) =>
              props.onFormChange({ agentId, clearAgent: agentId === "" })
            }
          />
        }
      />
    </Show>
  );
}

function PromptBlock(
  props: CronProps & {
    mode: CronPanelMode;
    payloadLocked: boolean;
    isAgentTurn: boolean;
    phoneLayout: boolean;
  },
) {
  const [previewOpen, setPreviewOpen] = createSignal(false);
  const lockedPayloadLabel = () =>
    props.form.payloadKind === "script" ? t("cron.form.script") : t("cron.form.command");
  const promptLabel = () =>
    props.payloadLocked
      ? lockedPayloadLabel()
      : props.form.payloadKind === "systemEvent"
        ? t("cron.form.mainTimelineMessage")
        : t("cron.form.assistantTaskPrompt");
  const promptHelp = () =>
    props.payloadLocked
      ? props.cloning
        ? t("cron.form.scriptCopyHelp")
        : (describeScriptCopy(props.editingJob, props.ownerOptions) ??
          t("cron.form.readOnlyPayloadHelp"))
      : props.form.payloadKind === "systemEvent"
        ? t("cron.form.systemEventHelp")
        : t("cron.form.agentTurnHelp");
  const payloadError = () => props.fieldErrors.payloadText;
  return (
    <div class="cron-prompt cron-prompt--editing">
      <div class="cron-prompt__sheet">
        <Show when={(props.mode === "job" && props.canManage) || props.cloning}>
          <textarea
            id={inputIdForField("name")}
            class="cron-prompt__name"
            rows="1"
            value={props.form.name}
            aria-label={t("cron.form.fieldName")}
            placeholder={props.editingJob?.name ?? t("cron.form.namePlaceholder")}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.isComposing) {
                event.preventDefault();
              }
            }}
            onInput={(event) =>
              props.onFormChange({ name: event.currentTarget.value.replace(/[\r\n]+/g, "") })
            }
          />
        </Show>
        {props.payloadLocked ? (
          <>
            <pre
              id="cron-payload-text"
              class="code-block cron-payload-code"
              data-test-id="cron-payload-code"
              tabindex="0"
              role="region"
              aria-label={promptLabel()}
            >
              <SanitizedHtml
                tag="code"
                class="hljs"
                html={highlightCodeHtml(
                  props.form.payloadText,
                  props.form.payloadKind === "script" ? "javascript" : "bash",
                )}
              />
            </pre>
            <div class="cron-help cron-prompt__note">{promptHelp()}</div>
          </>
        ) : (
          <>
            <textarea
              id="cron-payload-text"
              class="cron-prompt__text"
              rows="3"
              value={props.form.payloadText}
              aria-label={promptLabel()}
              aria-required="true"
              placeholder={t("cron.form.promptPlaceholder")}
              aria-invalid={payloadError() ? "true" : "false"}
              aria-describedby={[
                "cron-payload-text-help",
                payloadError() ? errorIdForField("payloadText") : "",
              ]
                .filter(Boolean)
                .join(" ")}
              onInput={(e) =>
                props.onFormChange({
                  payloadText: e.currentTarget.value,
                })
              }
            />
            <span id="cron-payload-text-help" class="sr-only">
              {promptHelp()}
            </span>
          </>
        )}
        {props.isAgentTurn && props.form.payloadText.trim() ? (
          <SettingsDisclosure
            class="cron-prompt__preview"
            quiet
            title={t("cron.form.promptPreview")}
            open={previewOpen()}
            onToggle={(event) => setPreviewOpen(event.currentTarget.open)}
          >
            {previewOpen() ? (
              <div
                class="cron-prompt-preview"
                role="region"
                aria-label={t("cron.form.promptPreview")}
                tabindex="0"
              >
                <MarkdownHtml class="chat-text" markdown={props.form.payloadText} />
              </div>
            ) : undefined}
          </SettingsDisclosure>
        ) : undefined}
        {payloadError() ? (
          <div id={errorIdForField("payloadText")} class="cron-help cron-error" role="alert">
            {t(payloadError() ?? "")}
          </div>
        ) : undefined}
      </div>
      <div class="cron-prompt__tray">
        <div class="cron-prompt__controls">
          <div class="cron-editor-schedule">
            <ScheduleControls {...props} phoneLayout={props.phoneLayout} />
            <ScheduleTimeZone {...props} />
          </div>
          {props.isAgentTurn ? (
            <span class="cron-prompt__run-controls" data-picker-below>
              <CronModelControls {...props} />
            </span>
          ) : undefined}
        </div>
      </div>
      <div class="cron-editor-tray-errors">
        <TrayErrors
          fieldErrors={props.fieldErrors}
          fields={[...TRAY_SCHEDULE_FIELDS, "payloadModel", "payloadThinking"]}
        />
      </div>
    </div>
  );
}
