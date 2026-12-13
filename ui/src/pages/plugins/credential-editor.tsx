import {
  Errored,
  For,
  Loading,
  Show,
  action,
  affects,
  createEffect,
  createMemo,
  createOptimistic,
  createSignal,
  createStore,
  createUniqueId,
  isPending,
  latest,
  onSettled,
  refresh,
} from "solid-js";
import type {
  PluginCredentialDescriptor,
  PluginCredentialInspection,
  PluginsCredentialsInspectResult,
} from "../../../../packages/gateway-protocol/src/schema/plugin-credentials.ts";
import {
  isSecretRef,
  isValidSecretRef,
  type SecretRef,
} from "../../../../src/secrets/ref-contract.ts";
import type { ConfigNodeRenderParams } from "../../components/config-form.node.shared.ts";
import { DialogHeader } from "../../components/solid/dialog-header.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import "../../components/modal-dialog.tsx";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { registerPluginManagementEnglish } from "../../i18n/locales/en-plugin-management.ts";
import { REDACTED_SENTINEL } from "../../lib/config-form-utils.ts";
import type { ConfigFieldFailureReporter } from "../../lib/config/config-gateway-operations.ts";
import {
  currentConfigObject,
  type RuntimeConfigState,
} from "../../lib/config/config-state-model.ts";
import { formatUiError } from "../../lib/format-error.ts";
import type { GatewayConnectionScope } from "../../lib/gateway-connection-lifecycle.ts";
import type { GatewayPageBinding } from "../../lib/gateway-page-binding.ts";
import "./credential-editor.css";
import "./custom-elements.ts";
import {
  clearCompositionEnd,
  isComposingKeyboardEvent,
  recordCompositionEnd,
} from "../../lib/ime.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { showToast } from "../../lib/toast.ts";
import { CredentialProviderPicker } from "./credential-provider-picker.tsx";
import { credentialSources, resolveCredentialProviders } from "./credential-providers.ts";

registerPluginManagementEnglish();

export type PluginCredentialEditorContext = {
  pluginId: string;
  baseHash: string | null;
  gateway: Pick<GatewayPageBinding, "capture" | "isCurrent" | "epoch" | "connected" | "client">;
  canInspect: boolean;
  configState: Readonly<RuntimeConfigState>;
  getPresentationLifetime: () => Promise<void>;
  /** Adapter stages through field.onPatch and awaits that exact config-owner write. */
  onCommit: (
    path: Array<string | number>,
    value: unknown,
    reportFailure: ConfigFieldFailureReporter,
  ) => Promise<boolean>;
  onDiscard: (reportFailure: ConfigFieldFailureReporter) => Promise<boolean>;
};
type CredentialField = Pick<ConfigNodeRenderParams, "path" | "value" | "disabled"> & {
  descriptionId?: string;
};
class StaleCredentialReference extends Error {}

type CredentialOperation = {
  kind: "save" | "discard";
  current: () => boolean;
};
const dialogFailureCopy = {
  rejected: "pluginsPage.credentials.referenceSaveRejected",
  deferred: "pluginsPage.credentials.referenceSaveDeferred",
  recovery: "pluginsPage.credentials.referenceRecoveryBlocked",
  "discard-read-failed": "pluginsPage.credentials.referenceDiscardReadFailed",
} as const;

export type PluginCredentialEditorProps = {
  field: CredentialField;
  descriptor: PluginCredentialDescriptor;
  context: PluginCredentialEditorContext;
};

export function PluginCredentialEditor(props: PluginCredentialEditorProps) {
  const secretProviders = createMemo(() =>
    resolveCredentialProviders(currentConfigObject(props.context.configState)),
  );
  // Keep revealed values clearable; async computations retain completion, never the payload.
  const [inspection, setInspection] = createSignal<PluginCredentialInspection | null>(null);
  const [inspectionRequest, setInspectionRequest] = createSignal<{ promise: Promise<void> }>();
  const inspectionComplete = createMemo(
    () => inspectionRequest()?.promise.then(() => null) ?? null,
  );
  const inspectionPending = createMemo<boolean>(
    () =>
      inspectionRequest()?.promise.then(
        () => false,
        () => false,
      ) ?? false,
    { loadingValue: true },
  );
  const loading = () => isPending(inspectionPending) || latest(inspectionPending);
  const [revisionError, setRevisionError] = createSignal("");
  const [dialogOpen, setDialogOpen] = createSignal(false);
  const [dialogFailure, setDialogFailure] = createSignal<keyof typeof dialogFailureCopy>();
  const recoveryBlocked = () => props.context.configState.configRecoveryError !== null;
  const [reference, setReference] = createStore<SecretRef>({
    source: "env",
    provider: "default",
    id: "",
  });
  const [literal, setLiteral] = createSignal("");
  const [revealed, setRevealed] = createSignal(false);
  const [operation, setOperation] = createOptimistic<CredentialOperation | undefined>(undefined);
  const operationKind = () => {
    const value = operation();
    return value?.current() ? value.kind : undefined;
  };
  const saving = () => operationKind() === "save";
  const cancelling = () => operationKind() === "discard";
  let referenceSubmitted = false;
  let referenceTrigger: HTMLElement | null = null;
  let generation = 0;
  let connection: GatewayConnectionScope | null = null;
  let active = true;
  let pending: CredentialOperation | undefined;
  let literalInput: HTMLInputElement | undefined;
  let literalSubmittedWithEnter = false;
  let referenceSourceSelect: HTMLSelectElement | undefined;

  // Reinspect the Gateway credential when its field, revision, or connection changes.
  createEffect(
    () => {
      const { pluginId, baseHash, gateway, canInspect } = props.context;
      const field = JSON.stringify([pluginId, props.field.path]);
      return {
        field,
        gateway,
        client: gateway.client,
        epoch: gateway.epoch,
        baseHash,
        connected: gateway.connected,
        canInspect,
        identity: JSON.stringify([field, baseHash, gateway.epoch, canInspect]),
      };
    },
    (next, previous) => {
      if (
        next.identity === previous?.identity &&
        next.gateway === previous?.gateway &&
        next.client === previous?.client
      ) {
        return;
      }
      const sourceChanged =
        next.gateway !== previous?.gateway ||
        next.client !== previous?.client ||
        next.field !== previous?.field ||
        (next.connected && !next.canInspect);
      // Snapshot this revision's editing intent and error copy; neither retriggers inspection.
      const [wasOpen, wasSaving, staleMessage] = [
        dialogOpen(),
        pending?.kind === "save",
        t("pluginsPage.credentials.stale"),
      ] as const;
      setRevealed(false);
      // Other settings can advance the revision before this field's blur commit.
      // Only retiring the field's identity or access may discard its uncommitted key.
      if (sourceChanged) {
        literalSubmittedWithEnter = false;
        setLiteral("");
        setDialogOpen(false);
        referenceSubmitted = false;
        setReference(() => ({ source: "env", provider: "default", id: "" }));
      }
      if (sourceChanged || next.epoch !== previous?.epoch) {
        pending = undefined;
        setDialogFailure(undefined);
      }
      setInspectionRequest(undefined);
      setInspection((current) =>
        sourceChanged ? null : current?.kind === "literal" ? { kind: "literal" } : current,
      );
      generation++;
      if (wasOpen && !wasSaving && !sourceChanged && next.baseHash !== previous?.baseHash) {
        setInspection(null);
        setRevisionError(staleMessage);
        return;
      }
      void inspect();
    },
  );

  onSettled(() => () => {
    active = false;
    generation++;
    referenceSubmitted = false;
    referenceTrigger = null;
  });

  function inspect(reveal = false) {
    const { gateway, pluginId, baseHash, canInspect } = props.context;
    const capturedConnection = gateway.capture();
    const requestGeneration = ++generation;
    connection = capturedConnection;
    setRevisionError("");
    setInspectionRequest(undefined);
    if (!canInspect || !capturedConnection || !baseHash) {
      return Promise.resolve();
    }
    const completed = (async () => {
      try {
        const result = await capturedConnection.client.request<PluginsCredentialsInspectResult>(
          "plugins.credentials.inspect",
          { pluginId, path: props.field.path, baseHash, ...(reveal ? { reveal: true } : {}) },
        );
        if (requestGeneration !== generation || !gateway.isCurrent(capturedConnection)) {
          return;
        }
        if (result.baseHash !== props.context.baseHash) {
          throw new StaleCredentialReference(t("pluginsPage.credentials.stale"));
        }
        setInspection(
          result.credential.kind === "literal" && !reveal ? { kind: "literal" } : result.credential,
        );
        setRevealed(
          reveal && result.credential.kind === "literal" && result.credential.value !== undefined,
        );
      } catch (cause) {
        if (requestGeneration === generation && gateway.isCurrent(capturedConnection)) {
          throw cause;
        }
      }
    })();
    setInspectionRequest({ promise: completed });
    // The boundary presents admitted failures; callers only await inspection settlement.
    return completed.catch(() => undefined);
  }

  function toggleReveal() {
    if (revealed()) {
      setRevealed(false);
      if (inspection()?.kind === "literal") {
        setInspection({ kind: "literal" });
      }
    } else if (literal()) {
      setRevealed(true);
    } else {
      void inspect(true);
    }
  }

  function openReference(event: MouseEvent) {
    referenceTrigger = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
    referenceSubmitted = false;
    setDialogFailure(undefined);
    const value = inspection();
    const draft = recoveryBlocked() ? props.field.value : undefined;
    setReference(() =>
      isSecretRef(draft)
        ? { ...draft }
        : value?.kind === "reference"
          ? { ...value.ref }
          : { source: "env", provider: secretProviders().env.defaultAlias, id: "" },
    );
    setDialogOpen(true);
  }

  function enteredLiteral(input: HTMLInputElement) {
    // Native blur can precede Solid's signal commit. Revealing a stored key is not an edit.
    return literal() || input.value !== literalValue() ? input.value : "";
  }

  async function patch(value: string | SecretRef, trigger?: "enter") {
    if (
      props.field.disabled ||
      pending ||
      !props.context.canInspect ||
      !connection ||
      !props.context.gateway.isCurrent(connection)
    ) {
      return;
    }
    // An uncertain Enter save keeps the draft, but leaving the field is not a retry.
    literalSubmittedWithEnter ||= trigger === "enter";
    setInspectionRequest(undefined);
    return commitOrDiscardReference(value);
  }

  async function dismissReference() {
    if (pending) {
      return;
    }
    if (!referenceSubmitted || recoveryBlocked()) {
      // Recovery belongs to Settings. Closing exposes its recovery notice without discarding.
      referenceSubmitted = false;
      setDialogOpen(false);
      return;
    }
    return commitOrDiscardReference(undefined);
  }

  async function commitOrDiscardReference(value: string | SecretRef | undefined) {
    const gateway = props.context.gateway;
    const retired = props.context.getPresentationLifetime();
    const capturedConnection = connection;
    const owner = JSON.stringify([props.context.pluginId, props.field.path]);
    const current = () =>
      pending === admitted &&
      active &&
      props.context.getPresentationLifetime() === retired &&
      props.context.gateway === gateway &&
      capturedConnection !== null &&
      gateway.isCurrent(capturedConnection) &&
      JSON.stringify([props.context.pluginId, props.field.path]) === owner;
    const admitted: CredentialOperation = {
      kind: value === undefined ? "discard" : "save",
      current,
    };
    // Admission is synchronous; Solid publishes the pending presentation after this task.
    pending = admitted;
    setDialogFailure(undefined);
    if (value !== undefined) {
      referenceSubmitted ||= dialogOpen();
    }
    const reportFailure: ConfigFieldFailureReporter = (reason) => {
      if (!current()) {
        return false;
      }
      if (reason !== "unconfirmed") {
        if (!dialogOpen()) {
          return false;
        }
        setDialogFailure(reason);
        return true;
      }
      showToast({
        severity: "error",
        message: t(
          value === undefined
            ? "configView.discardUnconfirmed"
            : "pluginsPage.credentials.saveFailed",
        ),
      });
      return true;
    };
    // Start the authoritative write before holding the presentation transaction.
    const completed = (async () => {
      let acknowledged: boolean;
      try {
        acknowledged = await (value === undefined
          ? props.context.onDiscard(reportFailure)
          : props.context.onCommit(props.field.path, value, reportFailure));
      } catch {
        // Only the config owner knows if anything was sent. Never echo adapter errors.
        return;
      }
      if (!current() || !acknowledged) {
        return;
      }
      referenceSubmitted = false;
      setDialogOpen(false);
      if (value !== undefined) {
        literalSubmittedWithEnter = false;
        setLiteral("");
      }
      await inspect();
    })();
    // InspectionFeedback presents inspection errors, including a refresh after an acknowledged save.
    return Promise.resolve()
      .then(() => presentOperation(admitted, completed, retired))
      .catch(() => undefined);
  }

  const presentOperation = action(function* (
    admitted: CredentialOperation,
    completed: Promise<void>,
    retired: Promise<void>,
  ) {
    try {
      if (admitted.current()) {
        setOperation(admitted);
        affects(inspectionComplete);
      }
      yield Promise.race([completed, retired]);
      if (admitted.current()) {
        yield refresh(inspectionComplete);
      }
    } finally {
      if (pending === admitted) {
        pending = undefined;
      }
    }
  });

  const environment = () => {
    const credential = inspection();
    return credential?.kind === "environment" ? credential.envVar : null;
  };
  const blocked = () =>
    props.field.disabled ||
    recoveryBlocked() ||
    !props.context.gateway.connected ||
    !props.context.canInspect ||
    loading() ||
    saving() ||
    cancelling() ||
    !inspection();
  const InspectionFailure = (feedback: {
    kind: "stale" | "inspect";
    message: string;
    dialog?: boolean;
  }) => (
    <>
      {feedback.dialog ? (
        <InlineAlert
          tone="danger"
          role="alert"
          title={t(`pluginsPage.credentials.errors.${feedback.kind}.title`)}
        >
          {t(
            feedback.kind === "stale"
              ? "pluginsPage.credentials.stale"
              : "pluginsPage.credentials.errors.inspect.description",
          )}
        </InlineAlert>
      ) : (
        <div role="alert">
          {feedback.message}
          <button class="btn btn--sm" onClick={() => void inspect()}>
            {t("common.retry")}
          </button>
        </div>
      )}
    </>
  );
  const InspectionFeedback = (feedback: { dialog?: boolean }) => (
    <Show when={!saving() && !cancelling()}>
      <Show
        when={revisionError()}
        fallback={
          <Loading on={inspectionRequest()}>
            <Errored
              fallback={(cause) => (
                <InspectionFailure
                  kind={cause() instanceof StaleCredentialReference ? "stale" : "inspect"}
                  message={formatUiError(cause())}
                  dialog={feedback.dialog}
                />
              )}
            >
              {inspectionComplete()}
            </Errored>
          </Loading>
        }
      >
        {(message) => (
          <InspectionFailure kind="stale" message={message()} dialog={feedback.dialog} />
        )}
      </Show>
    </Show>
  );
  const configured = () =>
    props.field.value === REDACTED_SENTINEL || inspection()?.kind === "literal";
  const invalidStored = () => inspection()?.kind === "invalid";
  const invalidStoredId = createUniqueId();
  const fieldDescription = () =>
    invalidStored()
      ? [props.field.descriptionId, invalidStoredId].filter(Boolean).join(" ")
      : props.field.descriptionId;
  const isReference = () =>
    !invalidStored() && (inspection()?.kind === "reference" || isSecretRef(props.field.value));
  const disabled = () =>
    props.field.disabled ||
    saving() ||
    !props.context.canInspect ||
    !props.context.gateway.connected ||
    !props.context.baseHash;
  const referenceSource = () => {
    const credential = inspection();
    return credential?.kind === "reference"
      ? credential.ref.source
      : isSecretRef(props.field.value)
        ? props.field.value.source
        : "";
  };
  const referenceId = () => {
    const credential = inspection();
    return credential?.kind === "reference" ? credential.ref.id : undefined;
  };
  const literalValue = () => {
    const credential = inspection();
    return (
      literal() || (revealed() && credential?.kind === "literal" ? (credential.value ?? "") : "")
    );
  };
  const unresolved = () => {
    const credential = inspection();
    return credential?.kind === "reference" && credential.unresolved;
  };

  return (
    <openclaw-plugin-credential-editor>
      <div class="plugin-credential">
        {isReference() || environment() ? (
          <div class="plugin-credential__reference">
            <span>
              {environment()
                ? t("pluginsPage.credentials.environment", { name: environment()! })
                : t("pluginsPage.credentials.fromSource", { source: referenceSource() })}
            </span>
            {referenceId() !== undefined ? <code>{referenceId()}</code> : null}
            <button
              class="btn btn--sm"
              aria-label={`${t(environment() ? "pluginsPage.credentials.viewSource" : "pluginsPage.credentials.editReference")}: ${props.descriptor.label}`}
              aria-describedby={props.field.descriptionId}
              disabled={loading() || !inspection() || !props.context.canInspect}
              onClick={openReference}
            >
              {t(
                environment()
                  ? "pluginsPage.credentials.viewSource"
                  : "pluginsPage.credentials.editReference",
              )}
            </button>
          </div>
        ) : (
          <>
            <div
              class="plugin-credential__input settings-secret"
              onFocusOut={(event) => {
                clearCompositionEnd(event);
                if (
                  event.relatedTarget instanceof Element &&
                  event.relatedTarget.closest(".plugin-credential__input") === event.currentTarget
                ) {
                  return;
                }
                const value =
                  literalInput && !literalSubmittedWithEnter ? enteredLiteral(literalInput) : "";
                if (value) {
                  void patch(value);
                }
              }}
            >
              <input
                ref={(input) => (literalInput = input)}
                class="settings-input"
                aria-label={props.descriptor.label}
                aria-describedby={fieldDescription()}
                aria-invalid={invalidStored() ? "true" : undefined}
                autocomplete="off"
                spellcheck="false"
                type={revealed() ? "text" : "password"}
                value={literalValue()}
                placeholder={
                  configured()
                    ? t("pluginsPage.credentials.stored")
                    : (props.descriptor.placeholder ?? "")
                }
                disabled={disabled()}
                onInput={(event) => {
                  literalSubmittedWithEnter = false;
                  setLiteral(event.currentTarget.value);
                }}
                onCompositionEnd={recordCompositionEnd}
                onKeyUp={clearCompositionEnd}
                onKeyDown={(event) => {
                  if (isComposingKeyboardEvent(event)) {
                    return;
                  }
                  const value = enteredLiteral(event.currentTarget);
                  if (event.key === "Enter" && value) {
                    event.preventDefault();
                    void patch(value, "enter");
                  }
                }}
              />
              <button
                class="settings-secret__toggle"
                type="button"
                aria-label={`${t(revealed() ? "pluginsPage.credentials.hide" : "pluginsPage.credentials.reveal")}: ${props.descriptor.label}`}
                aria-pressed={revealed() ? "true" : "false"}
                disabled={
                  disabled() || loading() || (!literal() && inspection()?.kind !== "literal")
                }
                onClick={toggleReveal}
              >
                <Icon name={revealed() ? "eyeOff" : "eye"} />
              </button>
            </div>
            <div class="plugin-credential__links">
              {props.descriptor.signupUrl ? (
                <a href={props.descriptor.signupUrl} target="_blank" rel="noopener noreferrer">
                  {t("pluginsPage.credentials.signup")}
                  <Icon name="externalLink" />
                </a>
              ) : null}
              <button
                class="btn btn--ghost btn--sm"
                aria-label={`${t("pluginsPage.credentials.useReference")}: ${props.descriptor.label}`}
                aria-describedby={fieldDescription()}
                disabled={disabled() || loading() || !inspection() || !props.context.canInspect}
                onClick={openReference}
              >
                {t("pluginsPage.credentials.useReference")}
              </button>
            </div>
            {configured() ? <small>{t("pluginsPage.credentials.replace")}</small> : null}
          </>
        )}
        {loading() ? (
          <span role="status" class="muted">
            {t("common.loading")}
          </span>
        ) : null}
        {invalidStored() ? (
          <span id={invalidStoredId}>{t("pluginsPage.credentials.invalidStored")}</span>
        ) : null}
        {!dialogOpen() ? <InspectionFeedback /> : null}
        {dialogOpen() ? (
          <openclaw-modal-dialog
            prop:initialFocus={() =>
              referenceSourceSelect?.isConnected ? referenceSourceSelect : null
            }
            ref={(dialog) => dialog.setReturnFocusTarget(referenceTrigger)}
            label={`${t("pluginsPage.credentials.referenceTitle")}: ${props.descriptor.label}`}
            onModal-cancel={(event: Event) => {
              event.preventDefault();
              void dismissReference();
            }}
          >
            <section class="oc-dialog plugin-credential__dialog">
              <DialogHeader
                title={t("pluginsPage.credentials.referenceTitle")}
                description={
                  <p>
                    {environment()
                      ? t("pluginsPage.credentials.environmentHelp", { name: environment()! })
                      : t("pluginsPage.credentials.referenceHelp")}
                  </p>
                }
                closeDisabled={saving() || cancelling()}
                onClose={() => void dismissReference()}
              />
              <div class="oc-dialog__body">
                {environment() ? null : (
                  <>
                    <label>
                      {t("pluginsPage.credentials.source")}
                      <select
                        ref={(element) => {
                          referenceSourceSelect = element;
                        }}
                        autofocus
                        class="settings-input"
                        aria-label={t("pluginsPage.credentials.source")}
                        value={reference.source}
                        disabled={blocked()}
                        onChange={(event) => {
                          const source = credentialSources.find(
                            (entry) => entry === event.currentTarget.value,
                          );
                          if (source) {
                            setReference((draft) => {
                              draft.source = source;
                            });
                          }
                        }}
                      >
                        <For each={credentialSources}>
                          {(source) => (
                            <option value={source} selected={source === reference.source}>
                              {t(`pluginsPage.credentials.sources.${source}`)}
                            </option>
                          )}
                        </For>
                      </select>
                    </label>
                    <CredentialProviderPicker
                      source={reference.source}
                      value={reference.provider}
                      providers={secretProviders()}
                      disabled={blocked()}
                      onChange={(provider) =>
                        setReference((draft) => {
                          draft.provider = provider;
                        })
                      }
                    />
                    <label>
                      {t("pluginsPage.credentials.identifier")}
                      <input
                        class="settings-input"
                        aria-label={t("pluginsPage.credentials.identifier")}
                        value={reference.id}
                        disabled={blocked()}
                        onInput={(event) =>
                          setReference((draft) => {
                            draft.id = event.currentTarget.value;
                          })
                        }
                      />
                    </label>
                    <p class="muted">{t(`pluginsPage.credentials.help.${reference.source}`)}</p>
                    {unresolved() ? (
                      <InlineAlert tone="warning">
                        {t("pluginsPage.credentials.unresolved")}
                      </InlineAlert>
                    ) : null}
                  </>
                )}
                <Show
                  when={
                    !saving() && !cancelling() && (recoveryBlocked() ? "recovery" : dialogFailure())
                  }
                  fallback={<InspectionFeedback dialog />}
                  keyed
                >
                  {(failure) => (
                    <InlineAlert
                      tone={failure === "deferred" ? "warning" : "danger"}
                      role="alert"
                      title={t(`${dialogFailureCopy[failure]}.title`)}
                    >
                      {t(`${dialogFailureCopy[failure]}.description`)}
                    </InlineAlert>
                  )}
                </Show>
              </div>
              {environment() && (inspection() || loading()) ? null : (
                <openclaw-modal-actions class="oc-dialog__footer">
                  <button
                    class="btn"
                    disabled={saving() || cancelling()}
                    onClick={() => void dismissReference()}
                  >
                    {t(recoveryBlocked() ? "common.close" : "common.cancel")}
                  </button>
                  {!recoveryBlocked() && !inspection() && !loading() ? (
                    <button class="btn" onClick={() => void inspect()}>
                      {t("common.retry")}
                    </button>
                  ) : null}
                  {!environment() ? (
                    <button
                      class="btn primary"
                      disabled={blocked() || !isValidSecretRef(reference)}
                      onClick={() =>
                        void patch({
                          source: reference.source,
                          provider: reference.provider,
                          id: reference.id,
                        })
                      }
                    >
                      {saving() ? t("common.saving") : t("common.save")}
                    </button>
                  ) : null}
                </openclaw-modal-actions>
              )}
            </section>
          </openclaw-modal-dialog>
        ) : null}
      </div>
    </openclaw-plugin-credential-editor>
  );
}
