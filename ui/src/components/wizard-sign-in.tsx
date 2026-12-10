import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, Show } from "solid-js";
import type { WizardStep } from "../api/types.ts";
import { formatUiExternalText } from "../lib/format-error.ts";
import { t } from "../lib/reactive/i18n.ts";
import { ModelProviderIcon } from "../lib/reactive/provider-presentation.tsx";
import { createInterval, createTimeout } from "../lib/reactive/timers.ts";
import { handleCopyButton } from "./copy-button-state.ts";
import { resolveProviderIconName } from "./provider-icon-data.ts";
import { Icon } from "./solid/icon.tsx";
import { InlineAlert } from "./solid/inline-alert.tsx";
import "../styles/wizard-step-controls.css";
import { ProviderFallbackIcon } from "./solid/provider-icon.tsx";

/** After this long without a callback, the tab most likely opened in another browser or profile. */
const SIGN_IN_SLOW_MS = 45_000;
const EXPIRY_TICK_MS = 15_000;
const EXPIRY_VISIBLE_MINUTES = 5;

function CopyAction(props: { value: string; label: string; class: string; icon?: boolean }) {
  let label!: HTMLSpanElement;
  return (
    <button
      type="button"
      class={props.class}
      onClick={(event) => void handleCopyButton(event, props.value, props.label, { label })}
    >
      <Show when={props.icon}>
        <Icon name="copy" />
      </Show>
      <span ref={(element) => (label = element)} data-copy-label>
        {props.label}
      </span>
    </button>
  );
}

function ProviderBadge(props: {
  icon?: JSX.Element;
  brandId?: string;
  providerLabel?: string;
  waiting: boolean;
  compact?: boolean;
}) {
  const iconProvider = () =>
    props.brandId && resolveProviderIconName(props.brandId) ? props.brandId : undefined;
  return (
    <div
      class={[
        "wizard-sign-in__badge",
        {
          "wizard-sign-in__badge--waiting": props.waiting,
          "wizard-sign-in__badge--compact": props.compact,
        },
      ]}
    >
      <Show when={props.waiting}>
        <span class="wizard-sign-in__ring" aria-hidden="true" />
      </Show>
      {props.icon ?? (
        <Show
          when={iconProvider()}
          fallback={
            <ProviderFallbackIcon
              label={props.providerLabel || props.brandId || "?"}
              class="wizard-sign-in__icon"
            />
          }
        >
          {(provider) => <ModelProviderIcon provider={provider()} class="wizard-sign-in__icon" />}
        </Show>
      )}
    </div>
  );
}

/**
 * Browser sign-in that also accepts the address the browser lands on, which often cannot load
 * on this machine. The runner keeps polling, so a callback that arrives by itself still
 * finishes the step without the pasted address.
 */
export function PasteSignIn(props: {
  url: string;
  brandId?: string;
  providerLabel?: string;
  icon?: JSX.Element;
  titled: boolean;
}) {
  return (
    <div class="wizard-sign-in--paste stack">
      <div class="row">
        {/* The ring shows that a callback arriving by itself still finishes sign-in. */}
        <ProviderBadge
          icon={props.icon}
          brandId={props.brandId}
          providerLabel={props.providerLabel}
          waiting
          compact
        />
        <Show when={props.titled}>
          {/* Like other setup dialogs, the sign-in choice's own label names it. */}
          <h2 class="wizard-sign-in__title">
            {props.providerLabel || t("modelSetup.wizard.signInTitle")}
          </h2>
        </Show>
      </div>
      <div class="muted">{t("modelSetup.wizard.pasteDescription")}</div>
      <span class="sr-only" role="status" aria-live="polite">
        {props.providerLabel
          ? t("modelSetup.wizard.waitingForProvider", { provider: props.providerLabel })
          : t("modelSetup.wizard.waiting")}
      </span>
      <div class="row">
        <a
          class="btn btn--sm wizard-step__external-link"
          data-link-reader-external
          href={props.url}
          target="_blank"
          rel="noreferrer"
        >
          <Icon name="arrowUpRight" />
          {t("modelSetup.wizard.openSignInPage")}
        </a>
        <CopyAction
          value={props.url}
          label={t("modelSetup.wizard.copyLink")}
          class="btn btn--sm btn--ghost"
          icon
        />
      </div>
    </div>
  );
}

/**
 * The runner owns the provider tab. Keep its recovery controls in place while a known
 * browser sign-in waits for the URL; other wizard steps arrive with their instructions.
 */
export function ModelSetupSignIn(props: {
  step?: WizardStep;
  browserHandoff?: boolean;
  /** True when a browser callback or Gateway poll settles this step without another answer. */
  waiting: boolean;
  brandId?: string;
  providerLabel?: string;
  icon?: JSX.Element;
  onAutofocusRef?: (element: HTMLElement) => void;
}) {
  const preparing = () =>
    props.browserHandoff && !props.step?.externalUrl && !props.step?.deviceCode;
  const code = createMemo(() => props.step?.deviceCode);
  const provider = () => props.providerLabel || t("modelSetup.wizard.signInPage");
  const [slow, setSlow] = createSignal(false);
  createTimeout(
    () => setSlow(true),
    () => (preparing() ? undefined : SIGN_IN_SLOW_MS),
  );
  // Progress updates that repeat the same lifetime keep the original deadline.
  const expiresInMinutes = createMemo(() => props.step?.deviceCode?.expiresInMinutes);
  const expiresAt = createMemo(() => {
    const minutes = expiresInMinutes();
    return minutes === undefined ? undefined : Date.now() + minutes * 60_000;
  });
  const [now, setNow] = createSignal(Date.now());
  createInterval(
    () => setNow(Date.now()),
    () => (expiresAt() === undefined ? undefined : EXPIRY_TICK_MS),
  );
  const minutesLeft = () => {
    const deadline = expiresAt();
    return deadline === undefined ? undefined : Math.ceil((deadline - now()) / 60_000);
  };
  const expired = () => (minutesLeft() ?? 1) <= 0;
  // A browser refusal keeps this sign-in open; the Gateway reports why it has not finished.
  const refusal = () =>
    props.step?.reason && props.step.progressMessage
      ? formatUiExternalText(props.step.progressMessage)
      : undefined;
  const stillWaiting = () => props.waiting && slow() && !code() && !refusal();
  const lead = () => {
    // A step that waits for Continue carries the provider's own instructions.
    if (!props.waiting && props.step?.message) {
      return formatUiExternalText(props.step.message);
    }
    const current = code();
    if (current) {
      return props.step?.externalUrl
        ? t("modelSetup.wizard.deviceCodeOpened", { provider: provider() })
        : (current.message ?? t("modelSetup.wizard.deviceCodeEnter"));
    }
    if (props.browserHandoff) {
      return t("modelSetup.wizard.browserInstructions");
    }
    return t(
      props.waiting ? "modelSetup.wizard.browserOpened" : "modelSetup.wizard.browserOpenedContinue",
      { provider: provider() },
    );
  };
  const status = () =>
    preparing()
      ? t("modelSetup.wizard.starting")
      : props.waiting
        ? stillWaiting()
          ? t("modelSetup.wizard.stillWaiting")
          : (props.step?.progressMessage ??
            (props.providerLabel
              ? t("modelSetup.wizard.waitingForProvider", { provider: props.providerLabel })
              : t("modelSetup.wizard.waiting")))
        : "";
  return (
    <div class="wizard-sign-in">
      <ProviderBadge
        icon={props.icon}
        brandId={props.brandId}
        providerLabel={props.providerLabel}
        waiting={props.waiting && !expired()}
      />
      <h2 class="wizard-sign-in__title">
        {t(code() ? "modelSetup.wizard.deviceCodeTitle" : "modelSetup.wizard.signInTitle")}
      </h2>
      {/* The masked input already labels the code; it has Submit, not Continue. */}
      <Show when={props.step?.type !== "text" || !props.step.sensitive}>
        <p class="wizard-sign-in__lead">{lead()}</p>
      </Show>
      <span class="sr-only" role="status" aria-live="polite">
        {status()}
      </span>
      <Show when={stillWaiting()}>
        <InlineAlert tone="warning" class="wizard-sign-in__callout" role="none">
          {t("modelSetup.wizard.stillWaiting")}
        </InlineAlert>
      </Show>
      <Show when={!expired() && refusal()}>
        {(message) => (
          <InlineAlert tone="danger" class="wizard-sign-in__callout" role="alert">
            {message()}
          </InlineAlert>
        )}
      </Show>
      <Show when={expired()}>
        <InlineAlert tone="warning" class="wizard-sign-in__callout" role="alert">
          {t("modelSetup.wizard.deviceCodeExpired")}
        </InlineAlert>
      </Show>
      <Show when={!expired() && code()}>
        {(current) => (
          <div class="wizard-sign-in__code">
            <code class="wizard-step__sign-in-code">{current().code}</code>
            <CopyAction
              value={current().code}
              label={t("modelSetup.wizard.copyCode")}
              class="btn btn--sm"
            />
          </div>
        )}
      </Show>
      <Show when={!expired() && (preparing() || props.step?.externalUrl)}>
        <div class="wizard-sign-in__actions">
          <a
            ref={(element) => props.onAutofocusRef?.(element)}
            class={[
              "btn",
              "wizard-step__external-link",
              { primary: stillWaiting() || Boolean(refusal()) },
            ]}
            autofocus={!preparing()}
            aria-disabled={preparing() ? "true" : undefined}
            data-link-reader-external
            href={props.step?.externalUrl}
            target="_blank"
            rel="noreferrer"
          >
            {t(
              preparing()
                ? "modelSetup.wizard.openSignInPage"
                : stillWaiting()
                  ? "modelSetup.wizard.tryAgain"
                  : "modelSetup.wizard.reopenSignIn",
            )}
          </a>
          <Show when={!code()}>
            <p class="wizard-sign-in__fallback">
              {t("modelSetup.wizard.tabDidNotOpen")}{" "}
              <Show
                when={props.step?.externalUrl}
                fallback={
                  <button type="button" class="wizard-sign-in__link" disabled>
                    {t("modelSetup.wizard.copySignInLink")}
                  </button>
                }
              >
                {(url) => (
                  <CopyAction
                    value={url()}
                    label={t("modelSetup.wizard.copySignInLink")}
                    class="wizard-sign-in__link"
                  />
                )}
              </Show>
            </p>
          </Show>
        </div>
      </Show>
      <Show when={!expired() && (minutesLeft() ?? Infinity) <= EXPIRY_VISIBLE_MINUTES}>
        <p class="wizard-sign-in__note">
          {(minutesLeft() ?? 0) > 1
            ? t("modelSetup.wizard.expires", { count: String(minutesLeft()) })
            : t("modelSetup.wizard.expiresSoon")}
        </p>
      </Show>
      <Show when={code()}>
        <p class="wizard-sign-in__note">{t("modelSetup.wizard.deviceCodeWarning")}</p>
      </Show>
    </div>
  );
}
