import { formatInternationalPhoneNumber } from "@openclaw/normalization-core/phone-presentation";
import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { createMemo, createSignal, For, Match, onSettled, Show, Switch } from "solid-js";
import type { ChannelsPairingRequest } from "../../api/types.ts";
import { Icon } from "../../components/solid/icon.tsx";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { ShimmerLight } from "../../components/solid/shimmer-light.tsx";
import { resolveChannelConfigValue, type ChannelCapability } from "../../lib/channels/index.ts";
import { resolveEditableSnapshotConfig } from "../../lib/config/config-state-model.ts";
import type { GatewayPageChange } from "../../lib/gateway-page-binding.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { useVisiblePoll } from "../../lib/reactive/visible-poll.ts";
import type { ChannelsProps } from "./view.types.ts";

export function createWhatsAppSetupActions(
  channels: ChannelCapability,
  getWizard: () => ChannelsProps["wizardHost"],
  showMutation: (pending: Promise<void>) => Promise<void>,
  syncDetails: () => void,
) {
  const present = (pending: Promise<void>) => {
    void showMutation(pending).then(() => onSettled(syncDetails));
    return pending;
  };
  const controls = {
    onWhatsAppStart: (force: boolean, accountId = getWizard().whatsappAccountId()) =>
      present(channels.startWhatsApp(force, accountId)),
    onWhatsAppWait: () => present(channels.waitWhatsApp(getWizard().whatsappAccountId())),
    onWhatsAppLogout: (accountId: string) => present(channels.logoutWhatsApp(accountId)),
  };
  return {
    controls,
    resume(change: GatewayPageChange, canAdmin: boolean) {
      if (change.initial || !change.becameConnected || change.identityChanged || !canAdmin) {
        return;
      }
      const wizard = getWizard();
      const accountId = wizard.whatsappAccountId();
      if (
        accountId &&
        wizard.state().phase === "done" &&
        channels.state.whatsappLoginConnected !== true
      ) {
        void controls.onWhatsAppStart(false, accountId);
      }
    },
  };
}

const FIRST_MESSAGE_POLL_MS = 2_000;

function formatPhone(value: unknown): string | null {
  return typeof value === "string" && value
    ? (formatInternationalPhoneNumber(value) ?? value)
    : null;
}

function whatsAppSetupChat(
  config: Record<string, unknown> | null,
  accountId: string,
): { agentId?: string } | null {
  const dmScope = asRecord(config?.session)?.dmScope;
  if ((dmScope !== undefined && dmScope !== "main") || config?.broadcast) {
    return null;
  }
  let agent: string | undefined;
  for (const entry of Array.isArray(config?.bindings) ? config.bindings : []) {
    const binding = asRecord(entry);
    const match = asRecord(binding?.match);
    if (
      match?.channel !== "whatsapp" ||
      (match.accountId !== "*" && (match.accountId ?? "default") !== accountId)
    ) {
      continue;
    }
    if (
      binding?.type === "acp" ||
      Object.keys(match).some((key) => key !== "channel" && key !== "accountId") ||
      typeof binding?.agentId !== "string" ||
      (agent && agent !== binding.agentId)
    ) {
      return null;
    }
    agent = binding.agentId;
  }
  return { agentId: agent };
}

export function WhatsAppSetup(props: { controls: ChannelsProps; accountId: string }) {
  return (
    <Show
      when={props.controls.channels.whatsappLoginConnected === true}
      fallback={<WhatsAppLink controls={props.controls} />}
    >
      <WhatsAppFirstMessage controls={props.controls} accountId={props.accountId} />
    </Show>
  );
}

function WhatsAppLink(props: { controls: ChannelsProps }) {
  const channels = () => props.controls.channels;
  const qr = () => channels().whatsappLoginQrDataUrl;
  const busy = () => props.controls.mutationBusy?.whatsapp || channels().whatsappBusy;
  const ended = () => !qr() && !busy() && Boolean(channels().whatsappLoginMessage);
  return (
    <>
      <div class="whatsapp-link">
        <div class="whatsapp-link__code">
          <Show
            when={qr()}
            fallback={
              <div class="whatsapp-link__placeholder" aria-hidden="true">
                <Show when={!ended()}>
                  <span class="spinner-art wizard-step__spinner" />
                </Show>
              </div>
            }
          >
            {(src) => <img src={src()} alt={t("channels.setup.whatsappQrAlt")} />}
          </Show>
        </div>
        <ol class="whatsapp-link__steps">
          <li>{t("channels.setup.whatsappStepOpen")}</li>
          <li>{t("channels.setup.whatsappStepLinkedDevices")}</li>
          <li>{t("channels.setup.whatsappStepScan")}</li>
        </ol>
      </div>
      <Switch>
        <Match when={ended()}>
          <div
            class="whatsapp-setup__status whatsapp-setup__status--ended"
            role={channels().whatsappLoginExpired ? "status" : "alert"}
          >
            <Show
              when={!channels().whatsappLoginExpired}
              fallback={<span>{t("channels.setup.whatsappCodeExpired")}</span>}
            >
              <span>{t("channels.setup.whatsappCodeEnded")}</span>
              <span class="whatsapp-setup__detail">{channels().whatsappLoginMessage}</span>
            </Show>
          </div>
        </Match>
        <Match when={qr()}>
          <WaitingStatus label={t("channels.setup.whatsappWaitingScan")}>
            {t("channels.setup.whatsappCodeRefreshes")}
          </WaitingStatus>
        </Match>
        <Match when={true}>
          <WaitingStatus label={t("channels.setup.whatsappPreparingCode")} />
        </Match>
      </Switch>
      <openclaw-modal-actions class="channels-wizard__footer">
        <button type="button" class="btn" onClick={() => props.controls.wizardHost.close()}>
          {t("common.cancel")}
        </button>
        <Show when={ended()}>
          <button
            type="button"
            class="btn primary"
            onClick={() => void props.controls.onWhatsAppStart(false)}
          >
            {t("channels.setup.whatsappNewCode")}
          </button>
        </Show>
      </openclaw-modal-actions>
    </>
  );
}

function WaitingStatus(props: { label: string; children?: string }) {
  return (
    <div class="whatsapp-setup__status" role="status" aria-live="polite">
      <span class="text-shimmer">
        {props.label}
        <ShimmerLight active text={props.label} />
      </span>
      <Show when={props.children}>
        <span class="whatsapp-setup__detail">{props.children}</span>
      </Show>
    </div>
  );
}

function WhatsAppFirstMessage(props: { controls: ChannelsProps; accountId: string }) {
  const snapshot = () => props.controls.channels.channelsSnapshot;
  const account = createMemo(() =>
    snapshot()?.channelAccounts.whatsapp?.find((row) => row.accountId === props.accountId),
  );
  const summary = createMemo(() =>
    props.accountId === (snapshot()?.channelDefaultAccountId.whatsapp ?? "default")
      ? asRecord(snapshot()?.channels.whatsapp)
      : undefined,
  );
  const phone = createMemo(() => formatPhone(asRecord(summary()?.self)?.e164));
  const config = createMemo(() =>
    resolveEditableSnapshotConfig(props.controls.config.configSnapshot),
  );
  const channel = createMemo(() => resolveChannelConfigValue(config(), "whatsapp"));
  const selectedConfig = createMemo(() =>
    asRecord(asRecord(channel()?.accounts)?.[props.accountId]),
  );
  const separate = createMemo(
    () => (selectedConfig()?.selfChatMode ?? channel()?.selfChatMode) === false,
  );
  const disabled = createMemo(
    () => (selectedConfig()?.dmPolicy ?? channel()?.dmPolicy) === "disabled",
  );
  const chat = createMemo(() => whatsAppSetupChat(config(), props.accountId));
  const received = createMemo(() => {
    if (disabled()) {
      return false;
    }
    const selected = account();
    const at = (selected ? asRecord(selected) : summary())?.lastDirectDispatchAt;
    const connectedAt = selected ? selected.lastConnectedAt : summary()?.lastConnectedAt;
    return typeof at === "number" && (typeof connectedAt !== "number" || at >= connectedAt);
  });
  const requests = createMemo(() =>
    separate()
      ? (props.controls.channels.pairingSnapshot?.requests ?? []).filter(
          (request) => request.channel === "whatsapp" && request.accountId === props.accountId,
        )
      : [],
  );
  const [allowed, setAllowed] = createSignal<string | null>(null);
  const [failure, setFailure] = createSignal<string | null>(null);
  async function allow(request: ChannelsPairingRequest) {
    setFailure(null);
    if (await props.controls.wizardHost.allowWhatsApp(request)) {
      setAllowed(formatPhone(request.senderId) ?? request.senderId);
    } else {
      setFailure(props.controls.channels.pairingError);
    }
  }
  return (
    <>
      <div class="whatsapp-setup__linked">
        <span class="whatsapp-setup__check" aria-hidden="true">
          <Icon name="check" />
        </span>
        <div class="whatsapp-setup__linked-text">
          <span class="channels-wizard__message">{t("channels.setup.whatsappConnected")}</span>
          <Show when={phone()}>
            <span class="whatsapp-setup__detail">{phone()}</span>
          </Show>
        </div>
      </div>
      <Show when={!disabled() && !received()}>
        <FirstMessagePoll controls={props.controls} pairing={separate()} />
        <p class="channels-wizard__note">
          {separate()
            ? t("channels.setup.whatsappSayHiSeparate", {
                phone: phone() ?? t("channels.setup.whatsappThisNumber"),
              })
            : t("channels.setup.whatsappSayHiPersonal")}
        </p>
        <For each={requests()} keyed={(request) => request.requestId}>
          {(request) => (
            <div class="whatsapp-setup__request">
              <span class="whatsapp-setup__request-text">
                {t("channels.setup.whatsappRequest", {
                  sender: formatPhone(request().senderId) ?? request().senderId,
                })}
              </span>
              <button
                type="button"
                class="btn btn--sm primary"
                disabled={
                  Boolean(props.controls.channels.pairingBusy) || !props.controls.canManagePairing
                }
                onClick={() => void allow(request())}
              >
                {t("channels.setup.whatsappAllow")}
              </button>
            </div>
          )}
        </For>
        <Show when={failure()}>
          {(message) => <InlineAlert tone="danger">{message()}</InlineAlert>}
        </Show>
        <Show when={allowed()}>
          {(sender) => (
            <p class="channels-wizard__note" role="status">
              {t("channels.setup.whatsappAllowed", { sender: sender() })}
            </p>
          )}
        </Show>
        <WaitingStatus label={t("channels.setup.whatsappWaitingMessage")} />
      </Show>
      <Show when={received()}>
        <div class="whatsapp-setup__status whatsapp-setup__status--done" role="status">
          <span>{t("channels.setup.whatsappReceived")}</span>
          <span class="whatsapp-setup__detail">
            {t(
              chat()
                ? "channels.setup.whatsappReceivedChat"
                : "channels.setup.whatsappReceivedWhatsApp",
            )}
          </span>
        </div>
      </Show>
      <openclaw-modal-actions class="channels-wizard__footer">
        <button
          type="button"
          class={["btn", { primary: disabled() || (received() && !chat()) }]}
          onClick={() => props.controls.wizardHost.close()}
        >
          {t("channels.setup.done")}
        </button>
        <Show when={received() && chat()}>
          {(target) => (
            <button
              type="button"
              class="btn primary"
              onClick={() => props.controls.wizardHost.openWhatsAppChat(target().agentId)}
            >
              {t("channels.setup.whatsappOpenChat")}
            </button>
          )}
        </Show>
      </openclaw-modal-actions>
    </>
  );
}

function FirstMessagePoll(props: { controls: ChannelsProps; pairing: boolean }) {
  useVisiblePoll(
    FIRST_MESSAGE_POLL_MS,
    () => {
      props.controls.onRefresh(false);
      if (props.pairing) {
        props.controls.onPairingRefresh();
      }
    },
    { enabled: () => true },
  );
  return null;
}
