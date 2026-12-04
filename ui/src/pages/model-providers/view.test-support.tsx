import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { createSignal } from "solid-js";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import type { ModelProviderCard } from "./data.ts";
import type { ModelProvidersViewProps } from "./view-types.ts";
import { ModelProviders } from "./view.tsx";

const mountedViews = new WeakMap<HTMLElement, (props: ModelProvidersViewProps) => void>();

export function usageScope(read: (profileId: string) => unknown) {
  return {
    client: createTestGatewayClient((_method, params) =>
      read(String(asOptionalRecord(params)?.profileId)),
    ),
    agentId: "main",
    revision: 0,
    generation: 0,
    cacheAvailable: false,
    canConsume: () => false,
  };
}

export function card(overrides: Partial<ModelProviderCard> = {}): ModelProviderCard {
  return {
    id: "openai",
    displayName: "OpenAI",
    profiles: [],
    profileProviderIds: {},
    profileOrders: {},
    profileOrderStoredProviders: [],
    profileOrderExplicitProviders: [],
    profileOrderLocks: {},
    credentialProviderIds: ["openai"],
    logoutTargets: [],
    configKeys: [],
    configApiKeys: [],
    modelCount: 1,
    availableModelCount: 1,
    apiKey: { source: "env", envVar: "OPENAI_API_KEY" },
    ...overrides,
  };
}

export function props(overrides: Partial<ModelProvidersViewProps> = {}): ModelProvidersViewProps {
  return {
    connected: true,
    loading: false,
    refreshing: false,
    error: null,
    providerUsageFailed: false,
    codexUsageMissing: false,
    updatedAt: 1,
    onOpenAgent: () => undefined,
    basePath: "",
    credentialAgentLabel: "Writer",
    cards: [card()],
    configuredModels: [{ id: "openai/gpt-5", provider: "openai", name: "GPT-5", available: true }],
    decisionModels: [],
    defaultModels: { primary: "openai/gpt-5", fallbacks: [], utilityModel: null },
    modelRequired: false,
    thinkingLevel: "off",
    thinkingOverridden: true,
    fastMode: false,
    fastModeOverridden: true,
    catalogDiscovering: false,
    catalogDiscoveryError: null,
    configBusy: false,
    unconfiguredProviders: [{ id: "anthropic", displayName: "Anthropic" }],
    canViewProfiles: true,
    canMutate: true,
    mutationBlockedReason: null,
    defaultsMutationBlockedReason: null,
    providerUsageStalled: false,
    probeAvailable: true,
    busy: {},
    messages: {},
    probeResults: {},
    keyEditorProvider: null,
    keyDraft: "",
    profileOrders: {},
    addProviderOpen: false,
    addProviderId: "",
    addProviderKey: "",
    addStartChat: null,
    onAddStartChat: () => undefined,
    installedAgents: undefined,
    onRefresh: () => undefined,
    onOpenKeyEditor: () => undefined,
    onCloseKeyEditor: () => undefined,
    onKeyDraftChange: () => undefined,
    onSaveKey: () => undefined,
    onProbe: () => undefined,
    onRequestLogout: () => undefined,
    onProfileOrderChange: () => undefined,
    onClearConfigOrder: () => undefined,
    onRenameProfile: async () => true,
    onAddProviderToggle: () => undefined,
    onAddProviderKeyChange: () => undefined,
    onAddProvider: () => undefined,
    onPrimaryChange: () => undefined,
    onFallbackChange: () => undefined,
    onUtilityChange: () => undefined,
    onUtilityFallbackChange: () => undefined,
    onDecisionChange: () => undefined,
    onSubagentChange: () => undefined,
    onThinkingChange: () => undefined,
    onThinkingReset: () => undefined,
    onFastModeChange: () => undefined,
    onFastModeReset: () => undefined,
    onCatalogRetry: () => undefined,
    catalogProviders: [],
    agentModelRef: null,
    onCatalogConnect: () => undefined,
    onDiscover: () => undefined,
    discoverDisabled: false,
    catalogSearchRef: () => undefined,
    onConnect: () => undefined,
    canConnect: () => false,
    loginBusy: false,
    ...overrides,
  };
}

export function mount(viewProps: ModelProvidersViewProps, container?: HTMLElement): HTMLElement {
  const update = container && mountedViews.get(container);
  if (container && update) {
    update({ ...viewProps });
    flush();
    return container;
  }
  const [current, setCurrent] = createSignal(viewProps);
  const view = mountSolid(() => <ModelProviders {...current()} />, { container });
  mountedViews.set(view.container, (next) => setCurrent(next));
  flush();
  return view.container;
}

export function text(element: Element | null): string {
  return element?.textContent?.replace(/\s+/gu, " ").trim() ?? "";
}

/** Opens the folded defaults (fallback, utility and decision models). */
export function openMoreSettings(container: Element): void {
  container
    .querySelector<HTMLButtonElement>('[data-models-more-settings][aria-expanded="false"]')
    ?.click();
  flush();
}

export function settingsRow(container: Element, label: string): HTMLElement {
  const match = [...container.querySelectorAll<HTMLElement>(".settings-row")].find(
    (candidate) =>
      text(
        candidate.querySelector(".model-providers__label-with-help > span:first-child") ??
          candidate.querySelector(".settings-row__title"),
      ) === label,
  );
  if (!match) {
    throw new Error(`Missing settings row: ${label}`);
  }
  return match;
}
