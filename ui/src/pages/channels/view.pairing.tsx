import { createMemo, Errored, For, Loading, Show } from "solid-js";
// DM sender access request queue shared by the Channels hub and detail panels.
import type { ChannelsPairingAccount, ChannelsPairingRequest } from "../../api/types.ts";
import { Picker } from "../../components/select-picker.ts";
import "../../components/modal-dialog.tsx";
import { ChannelPicker } from "../../components/solid/channel-picker.tsx";
import { Checkbox } from "../../components/solid/checkbox.tsx";
import { DialogHeader } from "../../components/solid/dialog-header.tsx";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { SettingsDisclosure } from "../../components/solid/settings-disclosure.tsx";
import {
  SettingsEmpty,
  SettingsLoadingSkeleton,
  SettingsRow,
  SettingsSection,
  SettingsStatus,
} from "../../components/solid/settings-ui.tsx";
import type { ChannelRead, ChannelsState } from "../../lib/channels/index.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { formatRelativeTimestamp } from "../../lib/format.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { ChannelRefresh } from "./view.shared.tsx";
import type {
  ChannelPairingLinkTargets,
  ChannelPairingPrompt,
  ChannelsProps,
} from "./view.types.ts";

function accountName(account: Pick<ChannelsPairingAccount, "accountLabel" | "accountId">): string {
  return account.accountLabel || account.accountId;
}

function formatRequestTime(value: string): string {
  const time = Date.parse(value);
  return Number.isFinite(time) ? formatRelativeTimestamp(time) : value;
}

function renderFilters(props: ChannelsProps) {
  const accounts = createMemo(() => props.channels.pairingSnapshot?.accounts ?? []);
  const channels = createMemo(() =>
    Array.from(
      new Map(accounts().map((account) => [account.channel, account.channelLabel])).entries(),
    ).toSorted((left, right) => left[1].localeCompare(right[1])),
  );
  const accountsForChannel = createMemo(() =>
    props.pairingChannelFilter
      ? accounts().filter((account) => account.channel === props.pairingChannelFilter)
      : accounts(),
  );
  return (
    <div class="channels-pairing-filters">
      <label>
        <span>{t("channels.pairing.channelFilter")}</span>
        <ChannelPicker
          label={t("channels.pairing.channelFilter")}
          value={props.pairingChannelFilter ?? ""}
          options={[
            { value: "", label: t("channels.pairing.allChannels"), kind: "neutral" },
            ...channels().map(([value, label]) => ({ value, label })),
          ]}
          onChange={(value) => props.onPairingFilterChange(value || null, null)}
        />
      </label>
      <label>
        <span>{t("channels.pairing.accountFilter")}</span>
        <Picker
          params={{
            label: t("channels.pairing.accountFilter"),
            value: props.pairingAccountFilter ?? "",
            options: [
              { value: "", label: t("channels.pairing.allAccounts") },
              ...accountsForChannel().map((account) => ({
                value: account.accountId,
                label: accountName(account),
              })),
            ],
            disabled: !props.pairingChannelFilter,
            onChange: (value) =>
              props.onPairingFilterChange(props.pairingChannelFilter, value || null),
          }}
        />
      </label>
    </div>
  );
}

function PairingRequest(props: ChannelsProps & { request: ChannelsPairingRequest }) {
  const request = () => props.request;
  const metadata = createMemo(() => Object.entries(request().metadata ?? {}));
  return (
    <div
      class="settings-row settings-row--stacked channels-pairing-request"
      id={`channelsPage.pairingRequests.${request().requestId}`}
    >
      <div class="channels-pairing-request__main">
        <div class="settings-row__text">
          <span class="settings-row__title">{request().senderId}</span>
          <span class="settings-row__desc">
            {request().senderLabel} · {request().channelLabel} · {accountName(request())} (
            {request().accountId})
          </span>
          <span class="settings-row__desc">
            {t("channels.pairing.requested", { ago: formatRequestTime(request().createdAt) })} ·
            {t("channels.pairing.expires", { ago: formatRequestTime(request().expiresAt) })}
          </span>
        </div>
        <div class="settings-row__control channels-pairing-request__actions">
          <For each={["approve", "dismiss"] as const}>
            {(action) => (
              <button
                type="button"
                class={["btn btn--sm", { primary: action === "approve" }]}
                disabled={
                  !props.channels.connected ||
                  Boolean(props.channels.pairingBusy) ||
                  !props.canManagePairing
                }
                aria-label={t(`channels.pairing.${action}Aria`, {
                  sender: request().senderId,
                  channel: request().channelLabel,
                  account: accountName(request()),
                })}
                onClick={() =>
                  (action === "approve" ? props.onPairingApprove : props.onPairingDismiss)(
                    request(),
                  )
                }
              >
                {t(
                  props.channels.pairingBusy?.action === action &&
                    props.channels.pairingBusy.requestId === request().requestId
                    ? "common.loading"
                    : `channels.pairing.${action}`,
                )}
              </button>
            )}
          </For>
        </div>
      </div>
      {metadata().length > 0 ? (
        <details class="channels-pairing-request__details">
          <summary>{t("channels.pairing.senderDetails")}</summary>
          <dl class="settings-kv">
            <For each={metadata()}>
              {(entry) => (
                <>
                  <dt>{entry[0]}</dt>
                  <dd>{entry[1]}</dd>
                </>
              )}
            </For>
          </dl>
        </details>
      ) : undefined}
    </div>
  );
}

function PairingReadCompletion(props: { receipt: ChannelRead }) {
  const complete = createMemo(async () => {
    const error = await props.receipt.completion;
    if (error !== null) {
      throw new Error(error);
    }
    return null;
  });
  return <>{complete()}</>;
}

function PairingReadFeedback(props: { channels: ChannelsState; prompt?: boolean }) {
  return (
    // Only stateless feedback is replaced; filters, request rows and dialogs keep their owners.
    <Show when={props.channels.pairingRead} keyed>
      {(receipt) => (
        <Errored
          fallback={(error) =>
            props.prompt ? (
              <InlineAlert tone="danger" role="alert">
                {formatUiError(error())}
              </InlineAlert>
            ) : (
              <div class="settings-row channels-pairing-feedback" role="alert" data-settings-info>
                <SettingsStatus kind="danger" label={formatUiError(error())} />
              </div>
            )
          }
        >
          <Loading
            fallback={
              <Show when={!props.prompt && !props.channels.pairingSnapshot}>
                <SettingsLoadingSkeleton rows={2} />
              </Show>
            }
          >
            <PairingReadCompletion receipt={receipt} />
          </Loading>
        </Errored>
      )}
    </Show>
  );
}

export function renderChannelPairingQueue(props: ChannelsProps) {
  const snapshot = createMemo(() =>
    props.canManagePairing ? props.channels.pairingSnapshot : null,
  );
  const requests = createMemo(() =>
    (snapshot()?.requests ?? []).filter(
      (request) =>
        (!props.pairingChannelFilter || request.channel === props.pairingChannelFilter) &&
        (!props.pairingAccountFilter || request.accountId === props.pairingAccountFilter),
    ),
  );
  return (
    <div id="channels-pairing-requests" ref={(element) => props.onPairingRoot(element)}>
      <SettingsSection
        title={t("channels.pairing.title")}
        description={t("channels.pairing.subtitle")}
        count={snapshot()?.requests.length || undefined}
        actions={
          <ChannelRefresh
            updatedAt={props.canManagePairing ? props.channels.pairingLastSuccess : null}
            busy={props.channels.pairingLoading}
            disabled={!props.channels.connected || !props.canManagePairing}
            onRefresh={props.onPairingRefresh}
          />
        }
      >
        {!props.canManagePairing ? (
          <div class="settings-row channels-pairing-feedback" data-settings-info>
            <SettingsStatus kind={"warn"} label={t("channels.pairing.missingPermission")} />
          </div>
        ) : (
          <>
            <Show when={props.channels.pairingError}>
              {(label) => (
                <div class="settings-row channels-pairing-feedback" role="alert" data-settings-info>
                  <SettingsStatus kind="danger" label={label()} />
                </div>
              )}
            </Show>
            <PairingReadFeedback channels={props.channels} />
            <Show when={props.pairingNotice}>
              {(label) => (
                <div
                  class="settings-row channels-pairing-feedback"
                  role="status"
                  data-settings-info
                >
                  <SettingsStatus kind="ok" label={label()} />
                </div>
              )}
            </Show>
            {snapshot() ? renderFilters(props) : undefined}
            <Show when={snapshot()}>
              {(snapshot()?.accounts.length ?? 0) === 0 ? (
                <SettingsEmpty message={t("channels.pairing.noAccounts")} />
              ) : requests().length === 0 ? (
                <SettingsEmpty
                  message={
                    props.pairingChannelFilter || props.pairingAccountFilter
                      ? t("channels.pairing.noFilteredRequests")
                      : t("channels.pairing.noRequests")
                  }
                />
              ) : (
                <For each={requests()} keyed={(request) => request.requestId}>
                  {(request) => <PairingRequest {...props} request={request()} />}
                </For>
              )}
            </Show>
            <Show when={snapshot()}>
              {(current) => (
                <div class="channels-pairing-help">
                  {t("channels.pairing.limits", {
                    count: String(current().limits.pendingPerAccount),
                    minutes: String(Math.round(current().limits.ttlMs / 60_000)),
                  })}
                </div>
              )}
            </Show>
          </>
        )}
      </SettingsSection>
    </div>
  );
}

/** Lives with the other on-demand rows, and opens itself when a request is waiting. */
export function renderChannelPairingDetail(channelId: string, props: ChannelsProps) {
  const accounts = createMemo(() =>
    (props.channels.pairingSnapshot?.accounts ?? []).filter(
      (account) => account.channel === channelId,
    ),
  );
  const requests = createMemo(() => props.channels.pairingSnapshot?.requests ?? []);
  const waiting = createMemo(
    () => requests().filter((request) => request.channel === channelId).length,
  );
  return (
    <Show when={props.canManagePairing && accounts().length > 0}>
      <SettingsDisclosure info title={t("channels.pairing.detailTitle")} open={waiting() > 0}>
        <p class="channels-pairing-help">{t("channels.pairing.detailSubtitle")}</p>
        <For each={accounts()} keyed={(account) => account.accountId}>
          {(account) => {
            const pending = createMemo(
              () =>
                requests().filter(
                  (request) =>
                    request.channel === account().channel &&
                    request.accountId === account().accountId,
                ).length,
            );
            return (
              <SettingsRow
                info
                title={accountName(account())}
                description={
                  accountName(account()) === account().accountId ? undefined : account().accountId
                }
                control={
                  <>
                    <SettingsStatus
                      kind={pending() > 0 ? "warn" : "muted"}
                      label={
                        pending() > 0
                          ? t("channels.pairing.pendingCount", { count: String(pending()) })
                          : t("channels.pairing.noPending")
                      }
                    />
                    <button
                      type="button"
                      class="btn btn--sm"
                      onClick={() =>
                        props.onPairingReviewAccount(account().channel, account().accountId)
                      }
                    >
                      {t("channels.pairing.review")}
                    </button>
                  </>
                }
              />
            );
          }}
        </For>
      </SettingsDisclosure>
    </Show>
  );
}

function PairingLinkPicker(params: {
  prompt: ChannelPairingPrompt;
  targets: ChannelPairingLinkTargets;
  disabled: boolean;
  onChange: (profileId: string | null) => void;
}) {
  const options = createMemo(() => {
    const { selfProfileId, people } = params.targets;
    const self = people.find((person) => person.id === selfProfileId);
    return [
      { value: "", label: t("channels.pairing.linkNone") },
      ...(self
        ? [{ value: self.id, label: t("channels.pairing.linkSelf", { name: self.label }) }]
        : []),
      ...people
        .filter((person) => person.id !== self?.id)
        .map((person) => ({ value: person.id, label: person.label })),
    ];
  });
  return (
    <div class="channels-pairing-dialog__link">
      <label>
        <span>{t("channels.pairing.linkPerson")}</span>
        <Picker
          params={{
            label: t("channels.pairing.linkPerson"),
            value: params.prompt.linkProfileId ?? "",
            options: options(),
            disabled: params.disabled,
            searchable: true,
            onChange: (value) => params.onChange(value || null),
          }}
        />
      </label>
      <div class="settings-row__desc">{t("channels.pairing.linkHelp")}</div>
    </div>
  );
}

export function renderChannelPairingPrompt(props: ChannelsProps) {
  return (
    <Show when={props.canManagePairing && props.pairingPrompt}>
      {(prompt) => <PairingPromptContent prompt={prompt()} props={props} />}
    </Show>
  );
}

function PairingPromptContent(params: {
  prompt: NonNullable<ChannelsProps["pairingPrompt"]>;
  props: ChannelsProps;
}) {
  const request = () => params.prompt.request;
  const busy = () =>
    params.props.mutationBusy?.pairing ||
    params.props.channels.pairingBusy?.requestId === request().requestId;
  const approving = () => params.prompt.kind === "approve";
  const ownerMissing = () =>
    params.props.channels.pairingSnapshot?.commandOwnerConfigured === false;
  const dialogTitle = () => t(`channels.pairing.${params.prompt.kind}DialogTitle`);
  const option = (field: "notify" | "bootstrapCommandOwner", label: string) => (
    <label class="channels-pairing-dialog__option">
      <Checkbox
        checked={params.prompt[field]}
        onChange={(event) =>
          params.props.onPairingPromptChange({ [field]: event.currentTarget.checked })
        }
      />
      <span>{label}</span>
    </label>
  );
  return (
    <openclaw-modal-dialog
      label={dialogTitle()}
      onModal-cancel={() => params.props.onPairingPromptCancel()}
    >
      <div class="oc-dialog channels-pairing-dialog">
        <DialogHeader
          title={dialogTitle()}
          description={
            <p>
              {request().senderId} · {request().channelLabel} · {accountName(request())} (
              {request().accountId})
            </p>
          }
          closeDisabled={busy()}
          onClose={() => params.props.onPairingPromptCancel()}
        />
        <div class="oc-dialog__body">
          <InlineAlert tone={approving() ? "info" : "warning"} role="none">
            {t(`channels.pairing.${params.prompt.kind}Explanation`)}
          </InlineAlert>
          {params.props.channels.pairingError ? (
            <InlineAlert tone="danger" role="alert">
              {params.props.channels.pairingError}
            </InlineAlert>
          ) : undefined}
          <PairingReadFeedback channels={params.props.channels} prompt />
          {approving() && request().notifySupported
            ? option("notify", t("channels.pairing.notifyRequester"))
            : undefined}
          {approving() && ownerMissing() && params.props.canAdmin ? (
            <>
              {option("bootstrapCommandOwner", t("channels.pairing.makeCommandOwner"))}
              <div class="settings-row__desc">{t("channels.pairing.commandOwnerHelp")}</div>
            </>
          ) : undefined}
          {approving() && params.props.canAdmin && params.props.pairingLinkTargets ? (
            <PairingLinkPicker
              prompt={params.prompt}
              targets={params.props.pairingLinkTargets}
              disabled={busy()}
              onChange={(linkProfileId) => params.props.onPairingPromptChange({ linkProfileId })}
            />
          ) : undefined}
          {approving() && ownerMissing() && !params.props.canAdmin ? (
            <InlineAlert tone="warning">{t("channels.pairing.commandOwnerNeedsAdmin")}</InlineAlert>
          ) : undefined}
        </div>
        <openclaw-modal-actions class="oc-dialog__footer">
          <button
            type="button"
            class="btn"
            disabled={busy()}
            onClick={() => params.props.onPairingPromptCancel()}
          >
            {t("common.cancel")}
          </button>
          <button
            type="button"
            class={["btn", approving() ? "primary" : "danger"]}
            disabled={!params.props.channels.connected || busy()}
            onClick={() => params.props.onPairingPromptConfirm()}
          >
            {t(busy() ? "common.loading" : `channels.pairing.${params.prompt.kind}`)}
          </button>
        </openclaw-modal-actions>
      </div>
    </openclaw-modal-dialog>
  );
}
