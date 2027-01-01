import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, Show } from "solid-js";
import type { WorkerMachineOption } from "../../../../packages/gateway-protocol/src/schema/environments.ts";
import type { NodeUpdateStatus } from "../../../../packages/gateway-protocol/src/schema/nodes.ts";
import {
  compareCloudProfiles,
  resolveCloudProfileIconData,
} from "../../components/cloud-profile-icon-data.ts";
import { CloudProfileIcon } from "../../components/solid/cloud-profile-icon.tsx";
import { Icon, type IconName } from "../../components/solid/icon.tsx";
import "../../components/tooltip.ts";
import { MenuHeading } from "../../components/solid/menu-heading.tsx";
import { buildExternalLinkRel, EXTERNAL_LINK_TARGET } from "../../lib/external-link.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { elementRef } from "../../lib/reactive/element-ref.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { nativeListener } from "../../lib/solid-native-listener.ts";
import { machineShapeText, type CloudChoiceMenuItemsOptions } from "./cloud-target.ts";
import {
  cloudMachinesForOs,
  defaultCloudMachine,
  defaultCloudOs,
  type DraftCloudProfile,
} from "./discovery.ts";
import { createHostedReasonScroll, pickerOptionRef } from "./picker-navigation.ts";

type NativeSessionMenuItem = {
  value: string;
  label: string;
  accessibleProvider?: string;
  description?: string;
  icon?: JSX.Element;
  sub?: string;
  checked: boolean;
  disabled?: boolean;
  title?: string;
  keepOpen?: boolean;
  compact?: boolean;
  capacityLabel?: string;
  platform?: string;
  summary?: string;
  selectedSummary?: string;
  hasSubmenu?: boolean;
  suggested?: boolean;
  capabilityLabels?: readonly string[];
  hardware?: string;
  hideDetails?: boolean;
  remediation?: "enable-session-hosting" | "update-device";
  updateStatus?: NodeUpdateStatus;
  /** Absent when the Gateway does not offer an update for this device. */
  onUpdate?: () => Promise<void>;
  /** Opens a new chat about a failed update. Absent when this person cannot start one. */
  onInvestigateUpdate?: (reason: string) => Promise<void>;
  provider?: string;
  trust?: DraftCloudProfile["trust"];
  onSelect: () => void;
};

type CloudProfileMenuItemsOptions = {
  profiles: readonly DraftCloudProfile[];
  selectedId: string;
  selectedOs?: string;
  selectedMachine?: string;
  onSelectOs?: (osId: string, profileId: string) => void;
  onSelectMachine?: (machineId: string, profileId: string) => void;
  profileLabel?: (profile: DraftCloudProfile) => string;
  selectOnChoice?: boolean;
  valuePrefix?: string;
  submitting: boolean;
  disabled?: boolean;
  disabledReason?: string;
  profileDisabledReason?: (profile: DraftCloudProfile) => string | undefined;
  onSelect: (profileId: string, useDefaults?: boolean) => void;
};

const UPDATE_CARD_CLOSE_DELAY = 100;

function DeviceUpdateAction(props: {
  item: Pick<
    NativeSessionMenuItem,
    "remediation" | "updateStatus" | "onUpdate" | "onInvestigateUpdate"
  >;
}) {
  const status = () => props.item.updateStatus;
  const [sending, setSending] = createSignal(false);
  const [requestError, setRequestError] = createSignal<{ text: string; after?: string }>();
  const [chatError, setChatError] = createSignal<string>();
  const progress = () => {
    switch (status()?.phase) {
      case "preparing":
        return t("newSession.updatePreparing");
      case "waiting":
        return status()?.reason ?? t("newSession.updateWaiting");
      case "restarting":
        return t("newSession.updateRestarting", { version: status()?.targetVersion ?? "" });
      default:
        return sending() ? t("newSession.updatePreparing") : undefined;
    }
  };
  const refusal = () => {
    const refused = requestError();
    return refused?.after === status()?.requestId ? refused?.text : undefined;
  };
  const needsCommands = () =>
    props.item.remediation === "update-device" && !progress() && Boolean(refusal() || status());
  const needsGuide = () =>
    !needsCommands() && !progress() && Boolean(refusal() || status()?.phase === "failed");
  const failure = () => refusal() ?? (status()?.phase === "failed" ? status()?.reason : undefined);
  const result = () => {
    const reason = failure();
    if (reason) {
      return t("newSession.updateFailed", { reason });
    }
    if (status()?.phase === "done") {
      return (
        status()?.reason ?? t("newSession.updateDone", { version: status()?.targetVersion ?? "" })
      );
    }
    return props.item.onUpdate
      ? t(
          props.item.remediation === "update-device"
            ? "newSession.updateNeeded"
            : "newSession.updateOlder",
        )
      : undefined;
  };
  let statusElement!: HTMLDivElement;
  const update = nativeListener("click", () => {
    const after = status()?.requestId;
    holdCardSize(statusElement);
    statusElement.focus({ preventScroll: true });
    setSending(true);
    setRequestError(undefined);
    setChatError(undefined);
    void props.item
      .onUpdate?.()
      .catch((error: unknown) => setRequestError({ text: formatUiError(error), after }))
      .finally(() => setSending(false));
  });
  const investigate = nativeListener("click", () => {
    setChatError(undefined);
    void props.item
      .onInvestigateUpdate?.(failure() ?? "")
      .catch((error: unknown) => setChatError(formatUiError(error)));
  });
  return (
    <>
      <div
        role="status"
        class="new-session-page__update-status"
        tabindex="-1"
        ref={(element) => (statusElement = element)}
      >
        {progress() ?? result()}
      </div>
      <Show when={props.item.onUpdate && !progress()}>
        <button type="button" class="btn btn--sm" ref={update}>
          {t("newSession.updateDevice")}
        </button>
      </Show>
      <Show when={props.item.onInvestigateUpdate && !progress() && failure()}>
        <button type="button" class="btn btn--sm" ref={investigate}>
          {t("newSession.updateInvestigate")}
        </button>
        <Show when={chatError()}>
          <div role="alert">{chatError()}</div>
        </Show>
      </Show>
      <Show when={needsCommands()}>
        <UpdateCommands />
      </Show>
      <Show when={needsGuide()}>
        <UpdateGuideLink />
      </Show>
    </>
  );
}

function UpdateCommands() {
  return (
    <>
      <div>{t("newSession.updateAction")}</div>
      <code class="new-session-page__command">openclaw node stop</code>
      <code class="new-session-page__command">openclaw update</code>
      <code class="new-session-page__command">openclaw node start</code>
      <UpdateGuideLink />
    </>
  );
}

function UpdateGuideLink() {
  return (
    <div>
      {t("newSession.reconnectAction")}{" "}
      <a
        class="learn-more-link"
        href="https://docs.openclaw.ai/install/updating/automatic-updates#update-a-node-by-hand"
        target={EXTERNAL_LINK_TARGET}
        rel={buildExternalLinkRel()}
      >
        {t("common.learnMore")}
      </a>
    </div>
  );
}

/** Keeps an open card from shrinking out from under the pointer. Its next opening resets the size. */
function holdCardSize(content: HTMLElement) {
  const card = content.closest<HTMLElement>(".new-session-page__environment-card");
  if (!card) {
    return;
  }
  const { width, height } = card.getBoundingClientRect();
  card.style.minWidth = `${width}px`;
  card.style.minHeight = `${height}px`;
}

function UnavailableReason(props: {
  reason: string;
  item: Pick<NativeSessionMenuItem, "remediation" | "updateStatus" | "onUpdate">;
}) {
  return (
    <>
      {props.item.remediation === "enable-session-hosting" ? (
        <>
          <div>{t("newSession.sessionHostingAction")}</div>
          <code class="new-session-page__command">
            openclaw config set nodeHost.workerRuns.enabled true
          </code>
          <code class="new-session-page__command">openclaw node install --force</code>
        </>
      ) : props.item.remediation === "update-device" ? (
        <Show when={!props.item.updateStatus && !props.item.onUpdate}>
          <UpdateCommands />
        </Show>
      ) : (
        props.reason
      )}
    </>
  );
}

function DetailRow(props: { icon: IconName; text: string | undefined; capacity?: boolean }) {
  return (
    <>
      {props.text ? (
        <div class="new-session-page__card-row">
          <span class="new-session-page__card-icon" aria-hidden="true">
            <Icon name={props.icon} />
          </span>
          <span class={props.capacity ? "new-session-page__capacity-caption" : undefined}>
            {props.text}
          </span>
        </div>
      ) : undefined}
    </>
  );
}

export function SessionMenuItem(props: {
  item: NativeSessionMenuItem;
  submitting: boolean;
  hosted?: boolean;
}) {
  const optionRef = pickerOptionRef();
  const guidance = createHostedReasonScroll();
  let cardElement: HTMLDivElement | undefined;
  const cardSizeRef = elementRef((tooltip: HTMLElement) =>
    listen(tooltip, "overlay-show", () => {
      cardElement?.style.removeProperty("min-width");
      cardElement?.style.removeProperty("min-height");
    }),
  );
  let rowElement: HTMLButtonElement | undefined;
  const unavailableReason = () =>
    props.item.disabled ? props.item.title || props.item.description : undefined;
  const description = () => (props.item.compact ? undefined : props.item.description);
  const accessibleBlocker = () => props.item.compact && props.item.disabled;
  const touchDetails = () => props.item.compact && !props.item.disabled && !props.item.hideDetails;
  const accessibilityHints = () =>
    [
      props.item.suggested ? t("newSession.machineDefault") : undefined,
      props.item.accessibleProvider
        ? t("newSession.cloudWorkerProvider", { provider: props.item.accessibleProvider })
        : undefined,
    ]
      .filter(Boolean)
      .join(", ");
  const accessibleDescription = () =>
    [accessibilityHints(), unavailableReason()].filter(Boolean).join(", ");
  const select = nativeListener("click", (event) => {
    if (props.item.disabled) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    props.item.onSelect();
  });
  const row = () => (
    <button
      type="button"
      class={[
        "session-menu__item",
        {
          "session-menu__item--described": Boolean(description()),
          "new-session-page__environment-option": props.item.compact,
        },
      ]}
      data-suggested={props.item.suggested ? "true" : undefined}
      aria-description={accessibleDescription() || undefined}
      data-value={props.item.value}
      data-popover={props.item.keepOpen || accessibleBlocker() ? undefined : "close"}
      aria-pressed={props.item.checked ? "true" : "false"}
      title={props.item.compact ? undefined : props.item.title}
      disabled={props.submitting || (Boolean(props.item.disabled) && !accessibleBlocker())}
      aria-disabled={accessibleBlocker() ? "true" : undefined}
      ref={[select, optionRef, (element) => (rowElement = element)]}
    >
      {props.item.icon ? (
        <span class="session-menu__icon" aria-hidden="true">
          {props.item.icon}
        </span>
      ) : undefined}
      <span class="session-menu__text">
        {props.item.label}{" "}
        {props.item.selectedSummary ? (
          <span class="new-session-page__selected-summary">{props.item.selectedSummary}</span>
        ) : undefined}
        {description() ? <span class="session-menu__description">{description()}</span> : undefined}
      </span>{" "}
      {!props.item.compact && props.item.sub ? (
        <span class="session-menu__sub">{props.item.sub}</span>
      ) : undefined}
      <span class="session-menu__check" aria-hidden="true">
        {props.item.checked ? <Icon name="check" /> : undefined}
      </span>
      {props.item.hasSubmenu ? (
        <span class="new-session-page__submenu-chevron" aria-hidden="true">
          <Icon name="chevronRight" />
        </span>
      ) : undefined}
    </button>
  );
  return (
    <>
      {props.item.compact && (!props.item.hideDetails || accessibleBlocker()) ? (
        <openclaw-tooltip
          class="new-session-page__environment-details"
          ref={[props.hosted ? guidance.keydown : undefined, cardSizeRef]}
          placement="right-start"
          prop:openOnClick={Boolean(accessibleBlocker() || touchDetails())}
          prop:hoverDismissDelay={
            props.item.onUpdate || props.item.updateStatus ? UPDATE_CARD_CLOSE_DELAY : undefined
          }
          prop:descriptionTarget={() => rowElement ?? null}
        >
          <div class="new-session-page__environment-detail-trigger">
            {row()}
            {touchDetails() ? (
              <button
                type="button"
                class="new-session-page__touch-details"
                aria-label={t("newSession.environmentDetails", { name: props.item.label })}
                disabled={props.submitting}
              >
                <Icon name="info" />
              </button>
            ) : undefined}
          </div>
          <div
            slot="content"
            class="new-session-page__environment-card"
            ref={(element) => (cardElement = element)}
          >
            {accessibilityHints() ? <span hidden>{accessibilityHints()}, </span> : undefined}
            {unavailableReason() ? (
              <span
                class={props.hosted ? "new-session-page__hosted-reason" : undefined}
                ref={props.hosted ? guidance.content : undefined}
              >
                <UnavailableReason reason={unavailableReason()!} item={props.item} />
              </span>
            ) : (
              <>
                <strong>{props.item.label}</strong>{" "}
                <DetailRow icon="info" text={props.item.summary} />
                <DetailRow icon="layers" text={props.item.platform} />
                <DetailRow icon="info" text={props.item.sub} />
                <DetailRow icon="info" text={props.item.capabilityLabels?.join(", ")} />
                <DetailRow
                  icon={props.item.trust === "persistent" ? "repeat" : "clock"}
                  text={
                    props.item.trust
                      ? t(
                          props.item.trust === "persistent"
                            ? "newSession.persistentEnvironmentHint"
                            : "newSession.disposableEnvironmentHint",
                        )
                      : undefined
                  }
                />
                <DetailRow icon="server" text={props.item.provider} />
                <DetailRow icon="info" text={props.item.hardware} />
                <For
                  each={[
                    ...new Set(
                      [
                        props.item.description,
                        props.item.provider && !props.item.disabled ? undefined : props.item.title,
                      ].filter(Boolean),
                    ),
                  ]}
                >
                  {(detail) => <DetailRow icon="info" text={detail} />}
                </For>
                <DetailRow icon="activity" text={props.item.capacityLabel} capacity />
              </>
            )}
            <Show when={props.item.onUpdate || props.item.updateStatus}>
              <DeviceUpdateAction item={props.item} />
            </Show>
          </div>
        </openclaw-tooltip>
      ) : (
        row()
      )}
    </>
  );
}

export function CloudProfileMenuItems(props: { params: CloudProfileMenuItemsOptions }) {
  return (
    <For
      each={props.params.profiles.toSorted(compareCloudProfiles)}
      keyed={(profile) => profile.id}
    >
      {(profile) => <CloudProfileMenuItem profile={profile()} params={props.params} />}
    </For>
  );
}

function CloudProfileMenuItem(props: {
  profile: DraftCloudProfile;
  params: CloudProfileMenuItemsOptions;
}) {
  const selected = () => props.params.selectedId === props.profile.id;
  const osId = createMemo(
    () => (selected() ? props.params.selectedOs : undefined) || defaultCloudOs(props.profile),
  );
  const os = createMemo(() =>
    props.profile.operatingSystems?.find((option) => option.id === osId()),
  );
  const machines = createMemo(() => cloudMachinesForOs(props.profile, osId()));
  const machine = createMemo(
    () =>
      (selected() && props.params.selectedMachine
        ? machines().find((option) => option.id === props.params.selectedMachine)
        : undefined) ?? defaultCloudMachine(props.profile, osId()),
  );
  const disabledReason = () => props.params.profileDisabledReason?.(props.profile);
  const presentation = createMemo(() => resolveCloudProfileIconData(props.profile));
  const hasSubmenu = () =>
    !props.params.disabled &&
    !disabledReason() &&
    ((props.profile.operatingSystems?.some((option) => !option.disabledReason) ?? false) ||
      machines().length > 0);
  const item = () => (
    <SessionMenuItem
      submitting={props.params.submitting}
      item={{
        value: `${props.params.valuePrefix ?? "cloud"}:${props.profile.id}`,
        label: props.params.profileLabel?.(props.profile) ?? props.profile.id,
        hasSubmenu: hasSubmenu(),
        selectedSummary: selected()
          ? [
              os()?.label,
              machine()?.label,
              props.profile.inference === "worker" ? t("sessionsView.inferenceWorker") : undefined,
            ]
              .filter(Boolean)
              .join(" · ")
          : undefined,
        description:
          props.profile.inference === "worker" ? t("sessionsView.inferenceWorker") : undefined,
        icon: <CloudProfileIcon profile={props.profile} />,
        accessibleProvider: presentation().label,
        compact: true,
        trust: props.profile.trust,
        provider: presentation().label,
        platform: os()?.label,
        hardware: machine() ? machineShapeText(machine()!) : undefined,
        hideDetails: !props.params.disabled && !disabledReason(),
        keepOpen: true,
        checked: selected(),
        disabled: props.params.disabled || Boolean(disabledReason()),
        title:
          (props.params.disabled ? props.params.disabledReason : disabledReason()) ??
          t("newSession.cloudWorkerProvider", { provider: presentation().label }),
        onSelect: () =>
          !selected()
            ? props.params.onSelect(props.profile.id, true)
            : props.params.onSelect(props.profile.id),
      }}
    />
  );
  return (
    <>
      {hasSubmenu() ? (
        <openclaw-tooltip
          class="new-session-page__environment-details new-session-page__cloud-config-card"
          placement="right"
          prop:openOnClick={true}
        >
          {item()}
          <div slot="content">
            <span hidden>
              {t("newSession.cloudWorkerProvider", { provider: presentation().label })}
            </span>
            <CloudConfiguration
              profile={props.profile}
              machines={machines()}
              suggested={!selected()}
              selectedOs={selected() ? osId() : ""}
              selectedMachine={selected() ? (machine()?.id ?? "") : ""}
              submitting={props.params.submitting}
              onSelectOs={(id) => {
                if (!selected() && props.params.selectOnChoice !== false) {
                  props.params.onSelect(props.profile.id, true);
                }
                props.params.onSelectOs?.(id, props.profile.id);
              }}
              onSelectMachine={(id) => {
                if (!selected() && props.params.selectOnChoice !== false) {
                  props.params.onSelect(props.profile.id, true);
                }
                props.params.onSelectMachine?.(id, props.profile.id);
              }}
            />
          </div>
        </openclaw-tooltip>
      ) : (
        item()
      )}
    </>
  );
}

function CloudConfiguration(props: {
  profile: DraftCloudProfile;
  suggested: boolean;
  machines: readonly WorkerMachineOption[];
  selectedOs: string;
  selectedMachine: string;
  submitting: boolean;
  onSelectOs: (id: string) => void;
  onSelectMachine: (id: string) => void;
}) {
  const groups = createMemo(
    () =>
      [
        {
          kind: "os",
          label: t("newSession.operatingSystem"),
          choices: props.profile.operatingSystems?.filter((os) => !os.disabledReason) ?? [],
          selectedId: props.selectedOs,
          suggestedId: props.suggested ? defaultCloudOs(props.profile) : undefined,
          onSelect: props.onSelectOs,
        },
        {
          kind: "machine",
          label: t("newSession.machine"),
          choices: props.machines,
          selectedId: props.selectedMachine,
          suggestedId: props.suggested
            ? defaultCloudMachine(props.profile, props.selectedOs)?.id
            : undefined,
          onSelect: props.onSelectMachine,
        },
      ] as const,
  );
  return (
    <section class="new-session-page__cloud-configuration" aria-label={props.profile.id}>
      <For each={groups()} keyed={(group) => group.kind}>
        {(group) => (
          <>
            {group().choices.length ? (
              <>
                <MenuHeading class="new-session-page__environment-heading" label={group().label} />
                <div
                  class="new-session-page__cloud-choice-list"
                  role="group"
                  aria-label={group().label}
                >
                  {group().choices.length === 1 ? (
                    group().kind === "machine" ? (
                      <span
                        class="new-session-page__fixed-machine"
                        data-value={`machine:${group().choices[0]!.id}`}
                      >
                        <span>{group().choices[0]!.label}</span>
                        {machineShapeText(group().choices[0]!) ? (
                          <span>{machineShapeText(group().choices[0]!)}</span>
                        ) : undefined}
                      </span>
                    ) : (
                      <span
                        class="new-session-page__fixed-os"
                        data-value={`os:${group().choices[0]!.id}`}
                      >
                        {group().choices[0]!.label}
                      </span>
                    )
                  ) : (
                    <CloudChoiceMenuItems params={{ ...group(), submitting: props.submitting }} />
                  )}
                </div>
              </>
            ) : undefined}
          </>
        )}
      </For>
    </section>
  );
}

function CloudChoiceMenuItems(props: { params: CloudChoiceMenuItemsOptions }) {
  return (
    <For each={props.params.choices} keyed={(choice) => choice.id}>
      {(choice) => (
        <SessionMenuItem
          submitting={props.params.submitting}
          item={{
            suggested: props.params.suggestedId === choice().id,
            value: `${props.params.kind}:${choice().id}`,
            label: choice().label,
            ...(props.params.kind === "machine"
              ? { sub: machineShapeText(choice()) }
              : {
                  description: choice().disabledReason,
                  disabled: Boolean(choice().disabledReason),
                  title: choice().disabledReason,
                }),
            checked:
              props.params.selectedId === choice().id ||
              (!props.params.selectedId && props.params.suggestedId === choice().id),
            keepOpen: true,
            onSelect: () => props.params.onSelect(choice().id),
          }}
        />
      )}
    </For>
  );
}
