import { createMemo, For, Show } from "solid-js";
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
import { reefDeclineApproval } from "../../lib/channels/index.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { formatChannelAge } from "./channel-time.ts";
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
  return Number.isFinite(time) ? formatChannelAge(time) : value;
}

function renderFilters(props: ChannelsProps) {
  const accounts = createMemo(() => props.channels.pairingSnapshot?.accounts ?? []);
  const channels = createMemo(() =>
    Array.from(
      new Map(accounts().map((account) => [account.channel, account.channelLabel])).entries(),
    ).toSorted((left, right) => left[1].localeCompare(right[1])),
  );
  const accountOptions = createMemo(() => {
    const channel = props.pairingChannelFilter;
    const choices = accounts().filter((account) => account.channel === channel);
    const byName = Map.groupBy(choices, accountName);
    return choices.map((account) => {
      const name = accountName(account);
      const value = account.accountId;
      const duplicate = name !== value && byName.get(name)!.length > 1;
      return { value, label: duplicate ? `${name} (${value})` : name };
    });
  });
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
            options: [{ value: "", label: t("channels.pairing.allAccounts") }, ...accountOptions()],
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
  const reef = () => request().channel === "reef";
  const decline = () => reefDeclineApproval(props.channels, request());
  const metadata = createMemo(() => (reef() ? [] : Object.entries(request().metadata ?? {})));
  return (
    <div
      class="settings-row settings-row--stacked channels-pairing-request"
      id={`channelsPage.pairingRequests.${request().requestId}`}
    >
      <div class="channels-pairing-request__main">
        <div class="settings-row__text">
          <span class="settings-row__title">
            {reef() ? `@${request().senderId}` : request().senderId}
          </span>
          <span class="settings-row__desc">
            {reef()
              ? request().channelLabel
              : `${request().senderLabel} · ${request().channelLabel} · ${accountName(request())} (${request().accountId})`}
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
                aria-label={
                  decline() && action === "dismiss"
                    ? t("channels.reef.declineTitle", { peer: request().senderId })
                    : t(`channels.pairing.${action}Aria`, {
                        sender: request().senderId,
                        channel: request().channelLabel,
                        account: accountName(request()),
                      })
                }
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
                    : decline() && action === "dismiss"
                      ? "channels.reef.decline"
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
    <div
      id="channels-pairing-requests"
      role="region"
      aria-label={t("channels.pairing.title")}
      tabindex="-1"
      ref={(element) => props.onPairingRoot(element)}
    >
      <SettingsSection
        title={t("channels.pairing.title")}
        description={t("channels.pairing.subtitle")}
        count={requests().length || undefined}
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
            <Show when={props.channels.pairingLoading && !snapshot()}>
              <SettingsLoadingSkeleton rows={2} />
            </Show>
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
            <Show when={requests().length > 0 && snapshot()}>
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

export function renderChannelPairingDetail(channelId: string, props: ChannelsProps) {
  const accounts = createMemo(() =>
    (props.channels.pairingSnapshot?.accounts ?? []).filter(
      (account) => account.channel === channelId,
    ),
  );
  const pendingByAccount = createMemo(() => {
    const counts = new Map<string, number>();
    for (const request of props.channels.pairingSnapshot?.requests ?? []) {
      if (request.channel === channelId) {
        counts.set(request.accountId, (counts.get(request.accountId) ?? 0) + 1);
      }
    }
    return counts;
  });
  return (
    <Show when={props.canManagePairing && accounts().length > 0}>
      <SettingsDisclosure
        info
        title={t("channels.pairing.detailTitle")}
        open={pendingByAccount().size > 0}
      >
        <p class="channels-pairing-help">{t("channels.pairing.detailSubtitle")}</p>
        <For each={accounts()} keyed={(account) => account.accountId}>
          {(account) => {
            const pending = createMemo(() => pendingByAccount().get(account().accountId) ?? 0);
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
  const reef = () =>
    request().channel === "reef" &&
    (approving() || reefDeclineApproval(params.props.channels, request()));
  const offerOptions = () => approving() && !reef();
  const dialogTitle = () =>
    reef()
      ? t(approving() ? "channels.reef.from" : "channels.reef.declineTitle", {
          peer: request().senderId,
        })
      : t(`channels.pairing.${params.prompt.kind}DialogTitle`);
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
            reef() ? (
              <Show when={approving() && request().metadata?.fingerprint}>
                {(value) => (
                  <p>
                    {t("channels.reef.compare")} <code>{value()}</code>
                  </p>
                )}
              </Show>
            ) : (
              <p>
                {request().senderId} · {request().channelLabel} · {accountName(request())} (
                {request().accountId})
              </p>
            )
          }
          closeDisabled={busy()}
          onClose={() => params.props.onPairingPromptCancel()}
        />
        <div class="oc-dialog__body">
          <InlineAlert tone={approving() ? "info" : "warning"} role="none">
            {reef()
              ? t(approving() ? "channels.reef.permission" : "channels.reef.declineDetail")
              : t(`channels.pairing.${params.prompt.kind}Explanation`)}
          </InlineAlert>
          {offerOptions() && request().notifySupported
            ? option("notify", t("channels.pairing.notifyRequester"))
            : undefined}
          {offerOptions() && ownerMissing() && params.props.canAdmin ? (
            <>
              {option("bootstrapCommandOwner", t("channels.pairing.makeCommandOwner"))}
              <div class="settings-row__desc">{t("channels.pairing.commandOwnerHelp")}</div>
            </>
          ) : undefined}
          {offerOptions() && params.props.canAdmin && params.props.pairingLinkTargets ? (
            <PairingLinkPicker
              prompt={params.prompt}
              targets={params.props.pairingLinkTargets}
              disabled={busy()}
              onChange={(linkProfileId) => params.props.onPairingPromptChange({ linkProfileId })}
            />
          ) : undefined}
          {offerOptions() && ownerMissing() && !params.props.canAdmin ? (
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
            disabled={!params.props.channels.connected || busy() || params.props.checkingPairing}
            onClick={() => params.props.onPairingPromptConfirm()}
          >
            {t(
              busy() || params.props.checkingPairing
                ? "common.loading"
                : reef() && !approving()
                  ? "channels.reef.decline"
                  : `channels.pairing.${params.prompt.kind}`,
            )}
          </button>
        </openclaw-modal-actions>
      </div>
    </openclaw-modal-dialog>
  );
}
