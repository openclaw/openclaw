import type { JSX } from "@solidjs/web";
import { Show, createMemo } from "solid-js";
import type { SystemAgentSetupDetectResult } from "../../api/types.ts";
import { Icon } from "../../components/solid/icon.tsx";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { SettingsSectionHeader } from "../../components/solid/settings-ui.tsx";
import { registerModelSetupEnglish } from "../../i18n/locales/en-model-setup.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { manualProviderName, ManualProviderPicker } from "./provider-picker.tsx";
import { activationTargetId, type ModelSetupActivationState } from "./state.ts";
import type { ModelSetupViewProps } from "./view-types.ts";

registerModelSetupEnglish();

export function ManualModelProvider(
  props: ModelSetupViewProps & {
    detected: SystemAgentSetupDetectResult;
    inputRef?: (element: HTMLInputElement) => void;
  },
) {
  let input: HTMLInputElement | undefined;
  const manualProviders = createMemo(() =>
    props.detected.manualProviders.filter(
      (provider) => !props.credentialChoices?.includes(provider.id),
    ),
  );
  const provider = createMemo(() =>
    manualProviders().find((entry) => entry.id === props.manualProviderId),
  );
  const targetId = () => `manual:${props.manualProviderId}`;
  const testing = () =>
    props.activation.phase === "testing" && props.activation.targetId === targetId();
  return (
    <Show when={manualProviders().length > 0}>
      <section class="settings-section">
        <SettingsSectionHeader title={t("modelSetup.manual.title")} />
        <div class="model-setup__manual">
          <div class="field">
            <span>{t("modelSetup.manual.provider")}</span>
            <ManualProviderPicker
              {...props}
              result={{ manualProviders: manualProviders() }}
              provider={provider()}
              nextTabTarget={() => input}
            />
          </div>
          <label class="field">
            <span>
              {provider()
                ? t("modelSetup.manual.accessValueFor", {
                    provider: manualProviderName(provider()!),
                  })
                : t("modelSetup.manual.accessValue")}
            </span>
            <input
              class="input"
              ref={(element) => {
                input = element;
                props.inputRef?.(element);
              }}
              type="password"
              autocomplete="off"
              required
              aria-invalid={props.manualError ? "true" : undefined}
              aria-describedby={`model-discovery-manual-help${props.manualError ? " model-discovery-manual-error" : ""}`}
              value={props.manualApiKey}
              disabled={props.actionsDisabled}
              placeholder={t("modelSetup.manual.accessValuePlaceholder")}
              onInput={(event) => props.onManualApiKeyChange(event.currentTarget.value)}
            />
          </label>
          <div id="model-discovery-manual-help" class="model-setup__manual-help">
            <Icon name="shieldCheck" />
            <span>{t("modelSetup.manual.verifyHint")}</span>
          </div>
          {props.manualError ? (
            <InlineAlert tone="danger" id="model-discovery-manual-error" role="alert">
              {props.manualError}
            </InlineAlert>
          ) : undefined}
          <button
            type="button"
            class="btn primary"
            disabled={props.actionsDisabled || !props.manualProviderId}
            onClick={() => props.onManualConnect()}
          >
            {t(
              testing()
                ? "modelSetup.candidates.testingButton"
                : provider()?.modelTarget === "utility"
                  ? props.detected.configuredModel
                    ? "modelSetup.utility.useUtility"
                    : "modelSetup.utility.useSetup"
                  : props.embedded
                    ? "modelSetup.discovery.useForAgent"
                    : "modelSetup.manual.connectAndVerify",
            )}
          </button>
        </div>
      </section>
    </Show>
  );
}

export function ActivationNotices(props: ModelSetupViewProps) {
  return (
    <>
      {props.canAdmin && !props.gatewayTooOld
        ? renderActivationFeedback(props.activation, props.onFeedback)
        : undefined}
      {props.verify.phase === "checking" ? (
        <div class="model-setup__testing" role="status">
          {t("modelSetup.testing")}
        </div>
      ) : props.verify.phase === "failed" ? (
        renderModelSetupFailure(props.verify.status, props.verify.error)
      ) : undefined}
      {props.refreshWarning ? (
        <InlineAlert tone="warning" role="alert">
          {props.refreshWarning}
        </InlineAlert>
      ) : undefined}
      <Show
        when={Boolean(
          props.activationUnresolved &&
          !props.actionsDisabled &&
          props.activation.phase !== "success",
        )}
      >
        <div class="model-setup__recovery">
          <p>{t("modelSetup.recovery.unknown")}</p>
          <Show
            when={
              props.page.phase === "ready" &&
              Boolean(props.page.result.configuredModel || props.page.result.setupModel) &&
              props.canVerify &&
              props.onUseCurrentModel !== undefined
            }
          >
            <button type="button" class="btn primary" onClick={() => props.onUseCurrentModel?.()}>
              {t("modelSetup.recovery.useCurrent")}
            </button>
          </Show>
          <button type="button" class="btn" onClick={() => props.onDetect()}>
            {t("modelSetup.checkAgain")}
          </button>
        </div>
      </Show>
    </>
  );
}

export function ConfiguredUtilityModel(
  props: ModelSetupViewProps & { result: SystemAgentSetupDetectResult },
) {
  const modelRef = createMemo(() => props.result.utilityModel ?? props.result.setupModel);
  const repairCandidate = createMemo(() =>
    props.canAdmin && !props.gatewayTooOld
      ? props.result.candidates.find(
          (candidate) =>
            candidate.modelTarget === "utility" &&
            candidate.modelRef === modelRef() &&
            candidate.kind.startsWith("provider-auto:"),
        )
      : undefined,
  );
  const repairing = () => {
    const candidate = repairCandidate();
    return (
      candidate &&
      props.activation.phase === "testing" &&
      props.activation.targetId === activationTargetId(candidate.kind, candidate.modelRef)
    );
  };
  return (
    <Show when={modelRef()}>
      <section class="settings-section model-setup__utility">
        <SettingsSectionHeader title={t("modelSetup.utility.configured")} />
        <div class="model-setup__row">
          <div class="model-setup__row-main">
            <strong>{modelRef()}</strong>
            <div class="muted">
              {t(
                props.result.configuredModel
                  ? "modelSetup.utility.primaryReady"
                  : "modelSetup.utility.choosePrimary",
              )}
            </div>
          </div>
          <div class="model-setup__row-actions">
            <Show when={repairCandidate()}>
              {(candidate) => (
                <button
                  type="button"
                  class="btn"
                  disabled={props.actionsDisabled || props.detecting === true}
                  onClick={() => props.onActivateCandidate(candidate())}
                >
                  {t(
                    repairing()
                      ? "modelSetup.candidates.testingButton"
                      : "modelSetup.utility.repair",
                  )}
                </button>
              )}
            </Show>
            <button
              type="button"
              class="btn primary"
              disabled={props.actionsDisabled || props.detecting === true}
              onClick={() => (props.onOpenSetupAssistant ?? props.onOpenChat)()}
            >
              {t("modelSetup.utility.openAssistant")}
            </button>
          </div>
        </div>
      </section>
    </Show>
  );
}

const FAILURE_KEYS: Record<string, string> = {
  auth: "auth",
  rate_limit: "rateLimit",
  billing: "billing",
  timeout: "timeout",
  format: "format",
  unavailable: "unavailable",
  unknown: "unknown",
};

function renderModelSetupFailure(
  status: string,
  error: string,
  ref?: (element: HTMLDivElement) => void,
): JSX.Element {
  const key = FAILURE_KEYS[status] ?? "unknown";
  return (
    <div ref={ref} class="model-setup__failure" role="alert">
      <span class="model-setup__failure-icon" aria-hidden="true">
        <Icon name="alertTriangle" />
      </span>
      <span>
        <strong>{t(`modelSetup.failure.${key}`)}.</strong> {error}{" "}
        {key === "unavailable" ? undefined : t(`modelSetup.failureGuidance.${key}`)}
      </span>
    </div>
  );
}

function renderActivationFeedback(
  activation: ModelSetupActivationState,
  ref?: (element: HTMLDivElement) => void,
) {
  if (activation.phase === "testing") {
    return (
      <div ref={ref} class="model-setup__testing" role="status">
        {t("modelSetup.testing")}
      </div>
    );
  }
  return activation.phase === "failure"
    ? renderModelSetupFailure(activation.status, activation.error, ref)
    : undefined;
}
