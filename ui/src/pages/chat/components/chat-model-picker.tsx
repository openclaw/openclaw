import {
  createMemo,
  createSignal,
  Errored,
  lazy,
  Loading,
  onSettled,
  Show,
  type Element as SolidElement,
} from "solid-js";
import type { ModelAuthStatusResult } from "../../../api/types.ts";
import {
  hasProviderBrandIcon,
  providerDisplayLabel,
} from "../../../components/provider-icon-data.ts";
import { Icon } from "../../../components/solid/icon.tsx";
import { ProviderBrandIcon } from "../../../components/solid/provider-icon.tsx";
import { registerModelControlsEnglish } from "../../../i18n/locales/en-model-controls.ts";
import type { ChatModelCatalogState as ModelCatalogState } from "../../../lib/model-catalog-store.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import type { ChatContextWindowControlParams } from "./chat-context-window-control.tsx";
import type { ChatModelAccountSection } from "./chat-model-account-control.ts";
import { isModelCatalogLoading } from "./chat-model-catalog-presentation.ts";
import {
  compactModelOptionName,
  hasModelPickerOptions,
  isModelPickerOptionSelected,
  type ChatModelPickerOption as ModelPickerOption,
  type ChatModelPickerTargetGroup,
} from "./chat-model-picker-options.ts";
import { createChatModelSearch } from "./chat-model-picker-search.ts";
import { createChatPickerOverlay } from "./chat-picker-overlay.ts";

registerEnglishCatalog(registerModelControlsEnglish);

export const ChatModelPickerPanel = lazy(() => import("./chat-model-picker-panel.tsx"), {
  export: "ChatModelPickerPanel",
});

export type ChatModelPickerParams = {
  modelAuthStatusResult?: ModelAuthStatusResult | null;
  authProfileId?: string;
  accountSection?: ChatModelAccountSection;
  contextWindow?: ChatContextWindowControlParams;
  disabled: boolean;
  disabledReason?: string;
  modelCatalogState?: ModelCatalogState;
  renderModelCatalogStatus?: (render: () => SolidElement) => SolidElement;
  modelSelectionLocked: boolean;
  selectionScopeDescription?: string;
  modelOptions: ModelPickerOption[];
  open?: boolean;
  targetGroups?: readonly ChatModelPickerTargetGroup[];
  selectedModelValue: string;
  selectedAgentRuntime?: string;
  sessionModelPinned: boolean;
  sessionKey: string;
  triggerModelLabel: string;
  triggerBrandedLabel?: string;
  triggerModelValue?: string;
  triggerStatusLabel?: string;
  onModelSetup?: (provider?: string) => void;
  onProviderSettings?: (provider: string) => void;
  onOpen?: () => unknown;
  onOpenChange?: (open: boolean) => void;
  onModelSelect: (
    value: string,
    sessionKey: string,
    agentRuntime?: string | null,
  ) => Promise<unknown>;
  onTargetRetry?: (groupId: string) => unknown;
  onTargetSelect?: (groupId: string, value: string) => unknown;
};

export function ChatModelPicker(params: ChatModelPickerParams) {
  return (
    <Show
      when={Boolean(
        params.modelCatalogState?.status === "ready" &&
        params.modelCatalogState.hasSnapshot &&
        !params.modelCatalogState.pendingProviders?.length &&
        !hasModelPickerOptions(params) &&
        (!params.accountSection ||
          params.accountSection.viewProps(0).selectionKind === "automatic") &&
        !params.modelSelectionLocked &&
        params.onModelSetup,
      )}
      fallback={<ModelPickerPopover {...params} />}
    >
      <button
        class="chat-controls__inline-select-trigger chat-controls__model-trigger"
        type="button"
        data-chat-model-setup="true"
        disabled={params.disabled}
        aria-description={params.disabledReason}
        onClick={() => params.onModelSetup?.()}
      >
        <span class="chat-controls__inline-select-label">{t("modelSetup.required.action")}</span>
      </button>
    </Show>
  );
}

function ModelPickerPopover(params: ChatModelPickerParams) {
  const search = createChatModelSearch();
  const [mounted, mount] = createSignal<"search" | "panel">();
  let pointerActivation = false;
  let pendingMouseRelease = false;
  let frame = 0;
  const cancelPanelMount = () => cancelAnimationFrame(frame);
  onSettled(() => cancelPanelMount);
  const showsSearchInput = () =>
    !params.modelSelectionLocked &&
    (hasModelPickerOptions(params) ||
      Boolean(params.accountSection) ||
      isModelCatalogLoading(params.modelCatalogState));
  const pickerOverlay = createChatPickerOverlay(
    (target, trigger) => {
      if (target.open && mounted() !== "panel") {
        if (
          pointerActivation &&
          showsSearchInput() &&
          !globalThis.matchMedia?.("(640px < width <= 932px) and (max-height: 500px)").matches
        ) {
          void ChatModelPickerPanel.preload();
          mount("search");
          frame = requestAnimationFrame(() => mount("panel"));
        } else {
          mount("panel");
        }
      }
      params.onOpenChange?.(target.open);
      if (target.open) {
        void params.onOpen?.();
      } else {
        cancelPanelMount();
        params.accountSection?.onClose();
      }
      search.setOpen(target, trigger);
    },
    "top",
    search.onEscape,
  );
  const controls = createMemo(() => (search.open() && search.inputView()?.controls()) || undefined);
  const triggerModel = createMemo(() => {
    const triggerModelValue = params.triggerModelValue;
    return triggerModelValue === ""
      ? undefined
      : params.modelOptions.find((option) =>
          isModelPickerOptionSelected(
            option,
            triggerModelValue ?? params.selectedModelValue,
            params.selectedAgentRuntime,
          ),
        );
  });
  const contextWindowBadge = createMemo(() => {
    const contextWindow = params.contextWindow;
    return contextWindow?.selected === contextWindow?.defaultId
      ? undefined
      : contextWindow?.options.find((option) => option.id === contextWindow.selected);
  });
  const triggerLabel = () => params.triggerStatusLabel ?? params.triggerModelLabel;
  const triggerAriaLabel = () => {
    const model = triggerModel();
    const name = brandedLabel();
    const label =
      name && model
        ? `${name} · ${providerDisplayLabel(model.provider, model.presentation)}`
        : triggerLabel();
    const detail =
      label && model?.supportsTools === false
        ? `${label} · ${t("chat.modelControls.chatOnly")}`
        : label;
    return `${t("chat.selectors.model")}${detail ? `: ${detail}` : ""}${params.selectionScopeDescription ? `. ${params.selectionScopeDescription}` : ""}`;
  };
  const showProviderIcon = () => {
    const model = triggerModel();
    return Boolean(
      !params.triggerStatusLabel &&
      model &&
      (model.presentation ||
        hasProviderBrandIcon(model.provider) ||
        (model.family !== undefined && hasProviderBrandIcon(model.family))),
    );
  };
  const brandedLabel = () => {
    const model = triggerModel();
    return !params.triggerStatusLabel &&
      model &&
      (hasProviderBrandIcon(model.provider) || model.presentation?.providerIcon)
      ? params.triggerBrandedLabel
      : undefined;
  };
  const visibleTriggerLabel = () => {
    const label = brandedLabel() ?? triggerLabel();
    const model = triggerModel();
    return label && model && showProviderIcon() ? compactModelOptionName(model, label) : label;
  };
  return (
    <details
      ref={pickerOverlay.details}
      onClick={(event) => {
        pointerActivation = event.detail > 0;
        pickerOverlay.onClick(event);
        pointerActivation = false;
      }}
      onToggle={pickerOverlay.onToggle}
      class="chat-controls__inline-select chat-controls__model-picker"
      data-chat-autotype-shortcuts
      prop:open={params.open === true}
      onKeyDown={(event) => search.inputView()?.onPickerKeydown(event)}
    >
      <summary
        ref={pickerOverlay.trigger}
        onPointerDown={({ button, currentTarget, pointerId, pointerType }) => {
          pendingMouseRelease = button === 0 && pointerType === "mouse" && !params.disabled;
          if (pendingMouseRelease) {
            currentTarget.setPointerCapture(pointerId);
          }
        }}
        onPointerMove={({ currentTarget, pointerId, pointerType }) => {
          if (pointerType === "mouse" && currentTarget.hasPointerCapture(pointerId)) {
            currentTarget.releasePointerCapture(pointerId);
          }
        }}
        onPointerUp={() => {
          pendingMouseRelease = false;
        }}
        onClick={(event) => {
          if (event.detail > 0 && pendingMouseRelease) {
            event.preventDefault();
          }
        }}
        class="chat-controls__inline-select-trigger chat-controls__model-trigger"
        data-chat-model-select="true"
        data-chat-model-locked={params.modelSelectionLocked ? "true" : "false"}
        data-chat-select-value={params.selectedModelValue}
        data-chat-model-empty={
          params.modelCatalogState?.hasSnapshot && params.modelOptions.length === 0
            ? "true"
            : "false"
        }
        aria-label={triggerAriaLabel()}
        aria-busy="false"
        aria-disabled={params.disabled ? "true" : "false"}
        aria-description={params.disabledReason}
      >
        <Show when={showProviderIcon()}>
          <ProviderBrandIcon
            provider={triggerModel()!.provider}
            presentation={triggerModel()!.presentation}
            family={triggerModel()!.family}
            class={[
              "chat-controls__trigger-provider-icon",
              { "chat-controls__trigger-provider-icon--disambiguates": Boolean(brandedLabel()) },
            ]}
          />
        </Show>
        <span class="chat-controls__inline-select-label">{visibleTriggerLabel()}</span>
        {contextWindowBadge() ? (
          <span
            class="chat-controls__locked-model-badge chat-controls__model-context-badge"
            data-chat-model-context-badge
          >
            {contextWindowBadge()?.label}
          </span>
        ) : undefined}
        <span class="chat-controls__inline-select-chevron" aria-hidden="true">
          <Icon name="chevronUp" />
        </span>
      </summary>
      <div
        ref={pickerOverlay.surface}
        class="oc-overlay chat-picker-overlay"
        data-anchored-overlay
        popover="manual"
      >
        <Show when={Boolean(mounted())}>
          <div
            class="chat-controls__inline-select-menu chat-controls__model-menu"
            aria-label={search.inputView() ? t("chat.selectors.model") : undefined}
            data-chat-model-filtering={search.query().trim() ? "" : undefined}
            data-chat-model-compact={
              params.modelSelectionLocked ||
              (!hasModelPickerOptions(params) &&
                params.modelCatalogState?.status === "ready" &&
                !isModelCatalogLoading(params.modelCatalogState) &&
                params.modelCatalogState.modelSelectionPolicy?.restricted)
                ? ""
                : undefined
            }
          >
            <Show when={showsSearchInput()}>
              <div class="chat-controls__model-search-wrap">
                <Icon name="search" />
                <input
                  ref={search.inputRef()}
                  class="chat-controls__model-search"
                  data-chat-model-search="true"
                  type="search"
                  role="combobox"
                  aria-autocomplete="list"
                  aria-controls={controls()}
                  aria-expanded={controls() ? "true" : "false"}
                  aria-activedescendant={search.inputView()?.activeDescendant()}
                  value={search.query()}
                  autocomplete="off"
                  spellcheck="false"
                  placeholder={t("chat.modelControls.searchModels")}
                  aria-label={t("chat.modelControls.searchModels")}
                  disabled={params.disabled}
                  onInput={(event) => search.updateQuery(event.currentTarget.value)}
                  onKeyDown={search.onSearchKeydown}
                />
                {search.inputView()?.status?.()}
              </div>
            </Show>
            <Errored
              fallback={(_error, reset) => (
                <div
                  class="chat-controls__model-catalog-state chat-controls__model-catalog-state--empty"
                  role="alert"
                >
                  {t("chat.modelControls.modelsUnavailable")}
                  <button class="chat-controls__model-catalog-action" type="button" onClick={reset}>
                    {t("common.retry")}
                  </button>
                </div>
              )}
            >
              <Show when={mounted() === "panel"}>
                <Loading>
                  <ChatModelPickerPanel params={params} search={search} />
                </Loading>
              </Show>
            </Errored>
          </div>
        </Show>
      </div>
    </details>
  );
}
