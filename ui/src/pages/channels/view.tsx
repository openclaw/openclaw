import type { JSX } from "@solidjs/web";
import { createMemo, Errored, For, Loading, Show } from "solid-js";
import type { ChannelsStatusSnapshot } from "../../api/types.ts";
import { ChannelIcon } from "../../components/solid/channel-icon.tsx";
import { IconButton } from "../../components/solid/icon-button.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import "../../components/openclaw-mascot.tsx";
import { LoadingState } from "../../components/solid/loading-state.tsx";
import {
  SettingsEmpty,
  SettingsPage,
  SettingsSection,
} from "../../components/solid/settings-ui.tsx";
import { WizardBusyButton, WizardStepControls } from "../../components/wizard-step-controls.tsx";
import { registerSettingsEnglish } from "../../i18n/locales/en-settings.ts";
import {
  channelSnapshotEntryIsActive,
  type ChannelRead,
  type ChannelsState,
} from "../../lib/channels/index.ts";
import { settingsDraftFor } from "../../lib/config/settings-drafts.ts";
import { formatUiError, formatUiExternalText } from "../../lib/format-error.ts";
import "../../components/modal-dialog.tsx";
import { focusProgrammatically } from "../../lib/programmatic-focus.ts";
import { elementRef } from "../../lib/reactive/element-ref.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { createPendingFocus } from "../../lib/reactive/pending-focus.ts";
import { channelDocsUrl } from "./hub-meta.ts";
import { ReefFriends } from "./reef-friends.tsx";
import { renderChannelDetail as ChannelDetail } from "./view.detail.tsx";
import { renderChannelPairingPrompt, renderChannelPairingQueue } from "./view.pairing.tsx";
import {
  ChannelHealthStatus,
  channelLastActivity,
  ChannelRefresh,
  resolveChannelHealth,
} from "./view.shared.tsx";
import type { ChannelsProps } from "./view.types.ts";
import { WhatsAppSetup } from "./whatsapp-setup.tsx";
import type { ChannelWizardState } from "./wizard-runner.ts";
registerEnglishCatalog(registerSettingsEnglish);

const DEFAULT_ACCOUNT_ID = "default";

const RECOMMENDED_CHANNEL_ORDER: string[] = [
  "whatsapp",
  "telegram",
  "discord",
  "googlechat",
  "slack",
  "signal",
  "imessage",
  "nostr",
];

function ChannelStatusNotices(props: { channels: ChannelsState; error: string | null }) {
  const showingStaleSnapshot = () =>
    Boolean(
      props.channels.channelsLoading &&
      props.channels.channelsSnapshot &&
      props.channels.channelsLastSuccess,
    );
  const partialWarnings = createMemo(
    () =>
      props.channels.channelsSnapshot?.warnings
        ?.filter((warning) => warning.trim())
        .slice(0, 3)
        .map((warning) => formatUiExternalText(warning))
        .join("; ") ?? "",
  );
  return (
    <>
      {showingStaleSnapshot() ? (
        <span class="settings-control__sr-label" role="status">
          {t("channels.refreshingStaleSnapshot")}
        </span>
      ) : undefined}
      {props.channels.channelsSnapshot?.partial ? (
        <InlineAlert tone="warning">
          {t("channels.hub.partialSnapshot")} {partialWarnings()}
        </InlineAlert>
      ) : undefined}
      {props.error ? (
        <InlineAlert tone="danger" role="alert">
          {props.error}
        </InlineAlert>
      ) : undefined}
    </>
  );
}

function ChannelStatusSettled(props: { channels: ChannelsState; receipt: ChannelRead }) {
  const ready = createMemo(async () => {
    const error = await props.receipt.completion;
    if (error !== null) {
      throw new Error(error);
    }
    return true;
  });
  return (
    <Show when={ready()}>
      <ChannelStatusNotices channels={props.channels} error={null} />
    </Show>
  );
}

function ChannelStatusFeedback(props: { channels: ChannelsState }) {
  const retained = () => (
    <ChannelStatusNotices channels={props.channels} error={props.channels.channelsError} />
  );
  return (
    <Show when={props.channels.channelsRead} keyed fallback={retained()}>
      {(receipt) => (
        <Errored
          fallback={(error) => (
            <ChannelStatusNotices channels={props.channels} error={formatUiError(error())} />
          )}
        >
          <Loading fallback={retained()}>
            <ChannelStatusSettled channels={props.channels} receipt={receipt} />
          </Loading>
        </Errored>
      )}
    </Show>
  );
}

export function ChannelsView(props: ChannelsProps) {
  const detailsButtons = new Map<string, HTMLButtonElement>();
  function detailRef(channelId: string) {
    return elementRef<HTMLButtonElement>((button) => {
      detailsButtons.set(channelId, button);
      return () => {
        if (detailsButtons.get(channelId) === button) {
          detailsButtons.delete(channelId);
        }
      };
    });
  }
  let detailOpener: HTMLButtonElement | undefined;
  function showDetail(channelId: string, button: HTMLButtonElement) {
    detailOpener = button;
    props.onShowDetail(channelId);
  }

  const snapshot = createMemo(() => props.channels.channelsSnapshot);
  const groups = createMemo(() => {
    const current = snapshot();
    return Object.groupBy(resolveChannelOrder(current), (key) =>
      channelSnapshotEntryIsActive(current, key) ? "connected" : "available",
    );
  });
  createPendingFocus(
    () => {
      groups();
      const button = document.activeElement;
      if (!(button instanceof HTMLButtonElement)) {
        return null;
      }
      const channelId = button.dataset.channelDetail;
      return channelId ? { button, channelId } : null;
    },
    {
      requested: (target) =>
        Boolean(
          target &&
          !target.button.isConnected &&
          target.button.ownerDocument.activeElement === target.button.ownerDocument.body,
        ),
      focus: (target) => {
        const replacement = target && detailsButtons.get(target.channelId);
        if (replacement) {
          focusProgrammatically(replacement, { preventScroll: true });
        }
      },
    },
  );

  return (
    <Show
      when={snapshot() || props.channels.channelsError || !props.channels.channelsLoading}
      fallback={<LoadingState route />}
    >
      <SettingsPage>
        <ChannelStatusFeedback channels={props.channels} />
        <Show
          when={
            props.canAdmin &&
            props.channels.connected &&
            props.channels.reefFriendsAvailable &&
            (Boolean(props.channels.reefReviews?.length) ||
              props.channels.pairingSnapshot?.accounts.some(
                (account) => account.channel === "reef",
              )) &&
            props.channels.client
          }
          keyed
        >
          {(client) => (
            <ReefFriends
              client={client}
              refreshed={props.channels.pairingLastSuccess}
              reviews={props.channels.reefReviews}
            />
          )}
        </Show>
        {props.wizardHost.blockedByDirtyConfig() &&
        !props.selectedChannel &&
        (props.config.configFormDirty || Object.keys(props.configEdits).length > 0) ? (
          <InlineAlert tone="warning">{t("channels.hub.saveBeforeSetup")}</InlineAlert>
        ) : undefined}
        <SettingsSection
          title={t("channels.hub.connectedTitle")}
          actions={
            <ChannelRefresh
              updatedAt={props.channels.channelsLastSuccess}
              busy={props.channels.channelsLoading}
              disabled={!props.channels.connected}
              onRefresh={() => props.onRefresh(true)}
            />
          }
        >
          {!groups().connected && snapshot() ? (
            <div class="channels-empty">
              {}
              <openclaw-mascot mood="sleepy" prop:size={80} />
              <SettingsEmpty message={t("channels.hub.noneConnected")} />
            </div>
          ) : (
            <For each={groups().connected}>
              {(key) => (
                <ConnectedRow
                  channelId={key}
                  props={props}
                  detailRef={detailRef}
                  onShowDetail={showDetail}
                />
              )}
            </For>
          )}
        </SettingsSection>
        <SettingsSection
          title={t("channels.hub.addTitle")}
          description={t("channels.hub.addSubtitle")}
        >
          {!props.canAdmin && props.channels.connected ? (
            <InlineAlert tone="info" role="note">
              {t("channels.hub.adminRequired")}
            </InlineAlert>
          ) : (
            <>
              <For each={groups().available}>
                {(key) => (
                  <AvailableRow
                    channelId={key}
                    props={props}
                    detailRef={detailRef}
                    onShowDetail={showDetail}
                  />
                )}
              </For>
              {renderBrowseAllRow(props)}
            </>
          )}
        </SettingsSection>
        {renderChannelPairingQueue(props)}
      </SettingsPage>
      <Show when={props.selectedChannel} keyed>
        {(channel) => {
          const opener = detailOpener?.dataset.channelDetail === channel ? detailOpener : undefined;
          detailOpener = undefined;
          const returnFocusTarget =
            opener && (() => (opener.isConnected ? opener : (detailsButtons.get(channel) ?? null)));
          return (
            <ChannelDetail
              channelId={channel}
              label={resolveChannelLabel(props, channel)}
              pluginIconUrl={props.presentation.pluginIconUrls[channel]}
              props={props}
              returnFocusTarget={returnFocusTarget}
              onClose={() => props.onCloseDetail()}
              onSetup={() => props.onStartSetup(channel)}
            />
          );
        }}
      </Show>
      {props.canAdmin ? <ChannelWizard {...props} /> : undefined}
      {renderChannelPairingPrompt(props)}
    </Show>
  );
}

export function resolveChannelOrder(snapshot: ChannelsStatusSnapshot | null): string[] {
  const statusOrder = snapshot?.channelMeta?.length
    ? snapshot.channelMeta.map((entry) => entry.id)
    : (snapshot?.channelOrder ?? []);
  return [...new Set([...statusOrder, ...RECOMMENDED_CHANNEL_ORDER])];
}

function resolveChannelPlugin(props: ChannelsProps, key: string) {
  return props.presentation.pluginCatalog?.plugins.find((plugin) => plugin.id === key);
}

export function resolveChannelLabel(props: ChannelsProps, key: string): string {
  const snapshot = props.channels.channelsSnapshot;
  const labels = snapshot?.channelLabels;
  return (
    resolveChannelPlugin(props, key)?.name ??
    snapshot?.channelMeta?.find((entry) => entry.id === key)?.label ??
    (labels && Object.hasOwn(labels, key) ? labels[key] : undefined) ??
    key
  );
}

function resolveChannelDetailLabel(props: ChannelsProps, key: string): string | null {
  const snapshot = props.channels.channelsSnapshot;
  const labels = snapshot?.channelDetailLabels;
  const detail =
    snapshot?.channelMeta?.find((entry) => entry.id === key)?.detailLabel ??
    (labels && Object.hasOwn(labels, key) ? labels[key] : null);
  return detail && detail !== resolveChannelLabel(props, key) ? detail : null;
}

type ChannelRowParams = {
  channelId: string;
  props: ChannelsProps;
  detailRef: (channelId: string) => (button: HTMLButtonElement) => void;
  onShowDetail: (channelId: string, button: HTMLButtonElement) => void;
};

function ConnectedRow(params: ChannelRowParams) {
  const label = createMemo(() => resolveChannelLabel(params.props, params.channelId));
  const statusIssue = createMemo(() =>
    params.props.channels.channelsSnapshot?.statusIssues?.find(
      (issue) => issue.channel === params.channelId,
    ),
  );
  const description = createMemo(() => {
    const issue = statusIssue() ? formatUiExternalText(statusIssue()?.message) : null;
    if (settingsDraftFor(params.props.configEdits, params.channelId)) {
      return issue
        ? t("channels.config.unsavedWithDetail", { detail: issue })
        : t("channels.config.unsaved");
    }
    return (
      issue ??
      channelLastActivity(params.channelId, params.props) ??
      resolveChannelDetailLabel(params.props, params.channelId) ??
      t("channels.hub.openDetails")
    );
  });
  return (
    <button
      type="button"
      class="settings-row settings-row--nav channels-item"
      id={`channelsPage.channel.${params.channelId}`}
      ref={[params.detailRef(params.channelId)]}
      data-channel-detail={params.channelId}
      onClick={(event) => params.onShowDetail(params.channelId, event.currentTarget)}
    >
      <ChannelIcon
        channelId={params.channelId}
        label={label()}
        variant="tile"
        pluginIconUrl={params.props.presentation.pluginIconUrls[params.channelId]}
      />
      <div class="settings-row__text">
        <span class="settings-row__title">{label()}</span>
        <span class="settings-row__desc">{description()}</span>
      </div>
      <div class="settings-row__control">
        <ChannelHealthStatus health={resolveChannelHealth(params.channelId, params.props)} />
        <span class="settings-row__chevron">
          <Icon name="chevronRight" />
        </span>
      </div>
    </button>
  );
}

function AvailableRow(params: ChannelRowParams) {
  const plugin = createMemo(() => resolveChannelPlugin(params.props, params.channelId));
  const label = createMemo(() => resolveChannelLabel(params.props, params.channelId));
  const description = createMemo(() =>
    settingsDraftFor(params.props.configEdits, params.channelId)
      ? t("channels.config.unsaved")
      : (plugin()?.description ?? resolveChannelDetailLabel(params.props, params.channelId)),
  );
  return (
    <div class="settings-row channels-item" id={`channelsPage.setup.${params.channelId}`}>
      <button
        type="button"
        class="channels-item__detail"
        ref={[params.detailRef(params.channelId)]}
        data-channel-detail={params.channelId}
        title={t("channels.hub.openDetails")}
        onClick={(event) => params.onShowDetail(params.channelId, event.currentTarget)}
      >
        <ChannelIcon
          channelId={params.channelId}
          label={label()}
          variant="tile"
          pluginIconUrl={params.props.presentation.pluginIconUrls[params.channelId]}
        />
        <span class="settings-row__text">
          <span class="settings-row__title">{label()}</span>
          <Show when={description()}>
            <span class="settings-row__desc">{description()}</span>
          </Show>
        </span>
      </button>
      <div class="settings-row__control">
        <button
          type="button"
          class="btn btn--sm"
          aria-label={t("channels.setup.dialogLabel", { channel: label() })}
          disabled={!params.props.channels.connected}
          onClick={() => params.props.onStartSetup(params.channelId)}
        >
          {t("channels.hub.setUp")}
        </button>
      </div>
    </div>
  );
}

function renderBrowseAllRow(props: ChannelsProps) {
  return (
    <button
      type="button"
      class="settings-row settings-row--nav channels-item"
      id="channelsPage.browseAll"
      disabled={!props.channels.connected}
      onClick={() => props.onStartSetup(null)}
    >
      <span
        class="channels-tile channels-tile--fallback"
        style={{ "--channels-art-a": "#64748b", "--channels-art-b": "#1e293b" }}
        aria-hidden="true"
      >
        <span>+</span>
      </span>
      <div class="settings-row__text">
        <span class="settings-row__title">{t("channels.hub.browseAllTitle")}</span>
      </div>
      <div class="settings-row__control">
        <span class="settings-row__chevron">
          <Icon name="chevronRight" />
        </span>
      </div>
    </button>
  );
}

function renderCloseButton(props: ChannelsProps, labelKey: string, primary = false) {
  return (
    <button type="button" class={["btn", { primary }]} onClick={() => props.wizardHost.close()}>
      {t(labelKey)}
    </button>
  );
}

function WizardStepBody(props: {
  wizard: Extract<ChannelWizardState, { phase: "step" }>;
  controls: ChannelsProps;
}) {
  const informational = () => ["note", "progress", "action"].includes(props.wizard.step.type);
  const message = () => props.wizard.step.message?.trim() ?? "";
  const gatewayOwned = () => props.wizard.step.executor === "gateway";
  const outputClass = () => [
    gatewayOwned() ? "channels-wizard__message" : "channels-wizard__output",
    !gatewayOwned() &&
      (message().includes("{") || message().includes("  ")) &&
      "channels-wizard__output--code",
  ];
  return (
    <Show
      when={informational()}
      fallback={
        <WizardStepControls
          step={props.wizard.step}
          value={
            props.wizard.step.type === "multiselect"
              ? props.controls.wizardHost.draft.multiselect
              : props.wizard.step.type === "text"
                ? props.controls.wizardHost.draft.textValue
                : props.wizard.step.initialValue
          }
          busy={props.controls.mutationBusy?.wizard || props.wizard.busy}
          inputId="channel-wizard-text-input"
          validationErrorId={
            props.wizard.validationError ? "channel-wizard-validation-error" : undefined
          }
          presentation="channels"
          channelSelect={props.wizard.channel === null}
          answerLabel={t("channels.setup.continue")}
          busyLabel={t("channels.setup.working")}
          sensitiveRevealed={props.controls.wizardHost.draft.secretVisible}
          onValueChange={
            props.wizard.step.type === "text"
              ? (value) =>
                  props.controls.wizardHost.setTextValue(typeof value === "string" ? value : "")
              : (value) => props.controls.wizardHost.toggleMultiselect(value)
          }
          onAnswer={(value) => props.controls.wizardHost.answer(value)}
          onToggleSensitiveVisibility={() => props.controls.wizardHost.toggleSecretVisibility()}
        />
      }
    >
      {props.wizard.step.title ? (
        <div class="channels-wizard__message">{props.wizard.step.title}</div>
      ) : undefined}
      {message() ? <div class={outputClass()}>{message()}</div> : undefined}
      <openclaw-modal-actions class="channels-wizard__footer">
        {gatewayOwned() ? renderCloseButton(props.controls, "common.cancel") : undefined}
        {gatewayOwned() || props.controls.mutationBusy?.wizard || props.wizard.busy ? (
          <WizardBusyButton
            statusLabel={(gatewayOwned() && message()) || t("channels.setup.working")}
          />
        ) : (
          <button
            type="button"
            class="btn primary"
            onClick={() => props.controls.wizardHost.answer(null)}
          >
            {t("channels.setup.continue")}
          </button>
        )}
      </openclaw-modal-actions>
    </Show>
  );
}

function renderDoneBody(channels: readonly string[], props: ChannelsProps) {
  if (channels.includes("whatsapp")) {
    return (
      <WhatsAppSetup
        controls={props}
        accountId={props.wizardHost.whatsappAccountId() ?? DEFAULT_ACCOUNT_ID}
      />
    );
  }
  const changed = channels.length > 0;
  return (
    <>
      <div class="channels-wizard__message" role="status">
        {t(changed ? "channels.setup.doneTitle" : "channels.setup.doneNoChangesTitle")}
      </div>
      <div class="channels-wizard__note">
        {t(changed ? "channels.setup.doneBody" : "channels.setup.doneNoChangesBody")}
      </div>
      <openclaw-modal-actions class="channels-wizard__footer">
        {renderCloseButton(props, changed ? "channels.setup.finish" : "common.close", true)}
      </openclaw-modal-actions>
    </>
  );
}

function ChannelWizard(props: ChannelsProps): JSX.Element {
  return (
    <Show when={props.wizardHost.state().phase !== "idle"}>
      <WizardDialog controls={props} />
    </Show>
  );
}

function WizardDialog(props: { controls: ChannelsProps }) {
  const wizard = () => props.controls.wizardHost.state();
  const channel = () => {
    const current = wizard();
    return current.phase === "idle" ? null : current.channel;
  };
  const label = createMemo(() => {
    const current = channel();
    return current
      ? resolveChannelLabel(props.controls, current)
      : t("channels.setup.genericTitle");
  });
  const step = () => {
    const current = wizard();
    return current.phase === "step" ? current : undefined;
  };
  const steps = createMemo(() => {
    const current = step();
    return current ? [current] : [];
  });
  const error = () => {
    const current = wizard();
    return current.phase === "error" ? current : undefined;
  };
  const done = () => {
    const current = wizard();
    return current.phase === "done" ? current : undefined;
  };
  return (
    <openclaw-modal-dialog
      label={t("channels.setup.dialogLabel", { channel: label() })}
      onModal-cancel={() => props.controls.wizardHost.close()}
    >
      <div class="oc-dialog channels-wizard">
        <div class="oc-dialog__header">
          <h2 class="oc-dialog__title">
            <Show when={channel()}>
              {(channelId) => (
                <ChannelIcon
                  channelId={channelId()}
                  label={label()}
                  variant="picker"
                  pluginIconUrl={props.controls.presentation.pluginIconUrls[channelId()]}
                />
              )}
            </Show>
            {t("channels.setup.title", { channel: label() })}
          </h2>
          <IconButton
            size={28}
            class="oc-dialog__close"
            icon="x"
            label={t("common.close")}
            tooltip={false}
            onClick={() => props.controls.wizardHost.close()}
          />
          <div class="oc-dialog__description">
            <p class="channels-wizard__subtitle">
              <span>{t("channels.setup.subtitle")}</span>{" "}
              {channel() ? (
                <a
                  class="channels-wizard__link"
                  href={channelDocsUrl(channel()!)}
                  target="_blank"
                  rel="noreferrer noopener"
                >
                  {t("channels.setup.viewDocs")}
                </a>
              ) : undefined}
            </p>
          </div>
        </div>
        <div class="oc-dialog__body channels-wizard__body">
          <Show when={step()?.step.externalUrl}>
            {(url) => (
              <div class="channels-wizard__links">
                <a
                  class="channels-wizard__link"
                  href={url()}
                  target="_blank"
                  rel="noreferrer noopener"
                >
                  {t("channels.setup.openLink")}
                </a>
              </div>
            )}
          </Show>
          <Show when={wizard().phase === "starting"}>
            <openclaw-modal-actions class="channels-wizard__footer">
              <WizardBusyButton statusLabel={t("channels.setup.starting")} />
            </openclaw-modal-actions>
          </Show>
          <Show when={error()}>
            {(failure) => (
              <InlineAlert tone="danger" class="channels-wizard__error" role="alert">
                {failure().message}
              </InlineAlert>
            )}
          </Show>
          <Show when={done()}>
            {(completed) => <>{renderDoneBody(completed().channels, props.controls)}</>}
          </Show>
          <For each={steps()} keyed={(current) => current.step.id}>
            {(current) => (
              <>
                {current().validationError ? (
                  <InlineAlert
                    tone="danger"
                    class="channels-wizard__error"
                    id="channel-wizard-validation-error"
                    role="alert"
                  >
                    {current().validationError}
                  </InlineAlert>
                ) : undefined}
                <WizardStepBody wizard={current()} controls={props.controls} />
              </>
            )}
          </For>
        </div>
      </div>
    </openclaw-modal-dialog>
  );
}
