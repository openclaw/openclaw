import {
  action,
  createMemo,
  createOptimistic,
  createSignal,
  createUniqueId,
  onCleanup,
  Show,
} from "solid-js";
import type { AgentsAvatarGenerateResult } from "../../../packages/gateway-protocol/src/index.js";
import { pathForRoute } from "../app-route-paths.ts";
import type { ApplicationContext } from "../app/context.ts";
import { LobsterSvg } from "../components/lobster-pet-artwork.tsx";
import { canonicalLobsterLook } from "../components/lobster-pet-identity.ts";
import { LOBSTER_PALETTE_WEIGHTS } from "../components/lobster-pet-palettes.ts";
import { Icon } from "../components/solid/icon.tsx";
import { AgentIdentityAvatar } from "../components/solid/identity-avatar.tsx";
import { registerAgentCreationEnglish } from "../i18n/locales/en-agent-creation.ts";
import { AgentCreationUncertainError } from "../lib/agents/creation-recovery.runtime.ts";
import type { AgentCreationIdentity } from "../lib/agents/creation-recovery.ts";
import { formatUiError } from "../lib/format-error.ts";
import { canCallGatewayMethod } from "../lib/gateway-methods.ts";
import { handleNavigationClick } from "../lib/navigation-click.ts";
import { t } from "../lib/reactive/i18n.ts";
import { showToast } from "../lib/toast.ts";
import { fileToAvatarDataUrl, type AvatarDataUrlResult } from "../pages/agents/avatar-image.ts";
import {
  AvatarPicker,
  requireAvatarImage,
  type AvatarPickerActions,
  type AvatarPickerFooterState,
  type GeneratedAvatar,
} from "../pages/agents/avatar-picker.tsx";
import { ModalDialog } from "./modal-dialog.tsx";
import "../styles/agent-create-dialog.css";
import { DialogHeader } from "./solid/dialog-header.tsx";
import { InlineAlert } from "./solid/inline-alert.tsx";

registerAgentCreationEnglish();

export function AgentCreateDialog(props: {
  context: ApplicationContext;
  onBrowseTemplates?: () => void;
  onCancel: () => void;
  onCreate: (identity: AgentCreationIdentity) => void | Promise<boolean>;
}) {
  const [creationError, setCreationError] = createSignal("");
  const [submitting, setSubmitting] = createSignal(false);
  const [name, setName] = createSignal("");
  const [avatar, setAvatar] = createSignal<string | null>(null);
  const [uploadBusy, setUploadBusy] = createOptimistic(false);
  let latestUpload: Promise<void> | undefined;
  const clearError = () => {
    latestUpload = undefined;
    setCreationError("");
  };
  const selectAvatar = (value: string | null) => {
    setAvatar(value);
    clearError();
  };
  const initialPickerFooter: AvatarPickerFooterState = {
    mode: "bot",
    canGenerate: false,
    generated: false,
    busy: false,
  };
  const [pickerActions, setPickerActions] = createSignal<AvatarPickerActions | null>(null);
  const pickerFooter = () => pickerActions()?.footerState() ?? initialPickerFooter;
  const pickerBusy = () => pickerFooter().busy;
  const draftAgentId = `bot-draft-${createUniqueId()}`;
  const dialogTitle = createMemo(() => t("agentChip.createDialogTitle"));
  const namePlaceholder = createMemo(() => t("agentChip.createDialogName"));
  const draftIdentity = createMemo(() => ({
    id: draftAgentId,
    name: name().trim() || dialogTitle(),
    avatar: avatar() ?? undefined,
  }));
  const mainAgentId = () => props.context.agents.state.agentsList?.defaultId;
  const needsGeneration = () => pickerFooter().mode === "generate" && !pickerFooter().generated;
  const primaryDisabled = createMemo(
    () =>
      submitting() ||
      pickerBusy() ||
      uploadBusy() ||
      (needsGeneration() ? !pickerFooter().canGenerate : !name().trim()),
  );

  async function generateAvatar(prompt: string): Promise<GeneratedAvatar> {
    const client = props.context.gateway.snapshot.client;
    const agentId = mainAgentId();
    if (
      !client ||
      !agentId ||
      !canCallGatewayMethod(
        props.context.gateway.snapshot,
        "agents.avatar.generate",
        "operator.admin",
      )
    ) {
      throw new Error(t("agents.identity.avatarPermission"));
    }
    return await client.request<AgentsAvatarGenerateResult>(
      "agents.avatar.generate",
      { agentId, prompt },
      { timeoutMs: 100_000 },
    );
  }

  const uploadAvatar = action(function* (
    file: File,
  ): Generator<Promise<AvatarDataUrlResult>, void, AvatarDataUrlResult> {
    setUploadBusy(true);
    const result = yield fileToAvatarDataUrl(file, props.context.config);
    setAvatar(requireAvatarImage(result));
  });

  let nameInput: HTMLInputElement | null = null;
  let notifyOnClose: (() => void) | undefined;
  onCleanup(() => {
    if (notifyOnClose) {
      queueMicrotask(notifyOnClose);
    }
  });
  function onError(error: unknown) {
    const message = formatUiError(error);
    const notify = () => showToast({ severity: "error", message, durationMs: 12_000 });
    if (!nameInput?.isConnected) {
      notify();
    } else if (error instanceof AgentCreationUncertainError) {
      notifyOnClose = notify;
      props.onCancel();
    } else {
      setCreationError(message);
    }
  }
  async function submit(form: HTMLFormElement) {
    if (primaryDisabled()) {
      return;
    }
    if (needsGeneration()) {
      void pickerActions()?.generate();
      return;
    }
    const submittedName = name().trim();
    clearError();
    setSubmitting(true);
    const preset = new FormData(form).get("accessPreset");
    try {
      const created = await props.onCreate({
        name: submittedName,
        avatar: avatar(),
        ...(preset === "inherit-main" || preset === "restricted" ? { accessPreset: preset } : {}),
      });
      if (created && preset === "inherit-main" && form.isConnected) {
        props.onCancel();
      }
    } catch (error) {
      onError(error);
    } finally {
      if (!notifyOnClose) {
        setSubmitting(false);
      }
    }
  }

  return (
    <ModalDialog
      class="agent-create-modal"
      label={dialogTitle()}
      initialFocus={() => nameInput}
      onModal-cancel={() => props.onCancel()}
    >
      <form
        class="oc-dialog agent-create-dialog"
        onSubmit={(event) => {
          event.preventDefault();
          void submit(event.currentTarget);
        }}
      >
        <DialogHeader
          title={dialogTitle()}
          actions={
            props.onBrowseTemplates && (
              <a
                class="oc-icon-button oc-icon-button--28 oc-dialog__icon-button agent-create-dialog__templates"
                href={pathForRoute("templates", props.context.basePath)}
                onClick={(event) => handleNavigationClick(event, () => props.onBrowseTemplates?.())}
              >
                <Icon name="blobster" />
                {t("agentChip.browseAgentTemplates")}
              </a>
            )
          }
          onClose={() => props.onCancel()}
        />
        <div class="oc-dialog__body agent-create-dialog__body">
          <div class="agent-create-dialog__preview">
            <Show
              when={avatar()}
              fallback={
                <div class="agent-create-dialog__ghost avatar-picker__ghost avatar-picker__sprite lobster-pet">
                  <LobsterSvg
                    look={canonicalLobsterLook(LOBSTER_PALETTE_WEIGHTS[0][0])}
                    standalone
                  />
                </div>
              }
            >
              <AgentIdentityAvatar agent={draftIdentity()} />
            </Show>
          </div>
          <label class="agent-create-dialog__name">
            <span class="sr-only">{t("agents.identity.name")}</span>
            <input
              ref={(element) => (nameInput = element)}
              name="name"
              type="text"
              autocomplete="off"
              maxlength="64"
              placeholder={namePlaceholder()}
              value={name()}
              onInput={(event) => setName(event.currentTarget.value)}
              autofocus
            />
          </label>
          <label class="field">
            <span>{t("agentChip.creationAccess")}</span>
            <select name="accessPreset">
              <option value="">{t("agentChip.creationAccessDefault")}</option>
              <option value="restricted">{t("agentChip.creationAccessRestricted")}</option>
              <option value="inherit-main">{t("agentChip.creationAccessMain")}</option>
            </select>
          </label>
          <Show when={!uploadBusy() && creationError()}>
            {(message) => (
              <InlineAlert tone="danger" role="alert">
                {message()}
              </InlineAlert>
            )}
          </Show>
          <AvatarPicker
            agentId={draftAgentId}
            avatar={avatar()}
            disabled={uploadBusy()}
            onSelect={selectAvatar}
            onUpload={(file) => {
              clearError();
              const result = (latestUpload = uploadAvatar(file));
              void result.catch((error) => {
                if (latestUpload === result) {
                  setCreationError(formatUiError(error));
                }
              });
            }}
            onGenerate={generateAvatar}
            footerGeneration
            onActionsReady={setPickerActions}
            onReset={() => selectAvatar(null)}
          />
        </div>
        <openclaw-modal-actions class="oc-dialog__footer agent-create-dialog__actions">
          <button
            type="button"
            class="btn"
            data-action={
              pickerFooter().mode === "generate" && pickerFooter().generated ? "reset" : "cancel"
            }
            onClick={() => {
              if (pickerFooter().mode === "generate" && pickerFooter().generated) {
                pickerActions()?.reset();
              } else {
                props.onCancel();
              }
            }}
          >
            {pickerFooter().mode === "generate" && pickerFooter().generated
              ? t("common.reset")
              : t("common.cancel")}
          </button>
          <button type="submit" class="btn primary" disabled={primaryDisabled()}>
            {needsGeneration()
              ? pickerBusy()
                ? t("agents.identity.avatarGenerating")
                : t("agents.identity.avatarGenerate")
              : pickerFooter().mode === "generate"
                ? t("common.save")
                : t("common.create")}
          </button>
        </openclaw-modal-actions>
      </form>
    </ModalDialog>
  );
}
