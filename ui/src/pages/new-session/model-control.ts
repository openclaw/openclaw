import { DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS } from "@openclaw/gateway-client/browser";
import type { UserModelAccount } from "@openclaw/gateway-protocol";
import { parseModelCatalogRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import type {
  CyberAccessProgram,
  GatewayAgentRow,
  ModelCatalogEntry,
  ModelCatalogResult,
} from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { hasOperatorWriteAccess } from "../../app/operator-access.ts";
import { t } from "../../i18n/index.ts";
import { findSelectableAgent } from "../../lib/agents/display.ts";
import type { DurableDraftModelSelection } from "../../lib/chat/composer-draft-store.runtime.ts";
import { buildQualifiedChatModelValue } from "../../lib/chat/model-ref.ts";
import {
  hasUnrestrictedModelCatalogSnapshot,
  invalidateModelCatalogCache,
  type ModelCatalogReadScope,
} from "../../lib/model-catalog-cache.ts";
import { ModelCatalogReader } from "../../lib/model-catalog-reader.ts";
import { peekModelCatalog, resolveModelCatalogState } from "../../lib/model-catalog-store.ts";
import { normalizeAgentId } from "../../lib/sessions/session-key.ts";
import { requiresChatModelSetup } from "../chat/chat-model-setup.ts";
import {
  prefetchChatModelAccounts,
  renderChatModelAccountControl,
} from "../chat/components/chat-model-account-control.ts";
import type { ChatModelControlsProps } from "../chat/components/chat-model-controls.types.ts";
import { navigateToModelProvider } from "../model-providers/navigation.ts";
import { CatalogTargetDiscovery } from "./catalog-target.ts";
import { resolveHostedEnvironments, resolveHostEnvironmentChoice } from "./hosted-environments.ts";
import {
  NewSessionModelSelection,
  reconcilePreference,
  type ModelSelectionChange,
  type NewSessionModelLoadOptions,
  type SavedModelPatch,
} from "./model-selection.ts";
import {
  reconcileDraftModelSelection,
  createEmptyDraftModelMetadata,
  isDraftAccountModelAvailable,
  resolveDraftModelControls,
  resolveListedDraftModel,
  resolveDraftAccessProgram,
  resolveDraftModelSelectionBlockedReason,
  type NewSessionModelMetadata,
} from "./model-target.ts";
import { hasNewSessionModelPreference, type NewSessionPreference } from "./preferences.ts";
import { createDraftAgentRuntimeResolver } from "./runtime-resolution.ts";

type NewSessionMetadataClient = NonNullable<ApplicationContext["gateway"]["snapshot"]["client"]>;

export type NewSessionModelRenderOptions = {
  agent?: GatewayAgentRow;
  agentId: string;
  context: ApplicationContext | undefined;
  sending: boolean;
};

export class NewSessionModelControl extends NewSessionModelSelection {
  private initialModel: string | undefined;
  private initialModelPending = false;
  private agentId = "";
  private metadataState = createEmptyDraftModelMetadata();
  private readonly metadataReader: ModelCatalogReader;
  private readonly recordingReader = new ModelCatalogReader(this.notify, {
    timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS,
  });
  metadataRead: Promise<ModelCatalogResult | undefined> | undefined;
  private metadataClient: NewSessionMetadataClient | undefined;
  private metadataScope: ModelCatalogReadScope | undefined;
  private metadataIdentityId: string | undefined;
  private metadataGateway: ApplicationContext["gateway"] | undefined;
  private metadataHello: ApplicationContext["gateway"]["snapshot"]["hello"] | undefined;
  private draftAccount:
    | (Pick<UserModelAccount, "authProfileId" | "provider"> & { model: string })
    | undefined;
  private pendingPreference: NewSessionPreference | null | undefined;
  private pendingAgent: GatewayAgentRow | undefined;
  private pendingContext: ApplicationContext | undefined;
  private pendingSelectionGeneration = 0;
  private readonly catalogTargets: CatalogTargetDiscovery;
  private resolveRuntime = createDraftAgentRuntimeResolver();

  constructor(
    changed: () => void,
    onSelectionChange: ModelSelectionChange = () => undefined,
    private readonly onCatalogTargetSelect: (catalogId: string) => void = () => undefined,
  ) {
    super(onSelectionChange, changed);
    this.catalogTargets = new CatalogTargetDiscovery(this.notify);
    this.metadataReader = new ModelCatalogReader(
      () => {
        if (
          this.metadataClient &&
          this.metadataScope &&
          !this.ownsMetadata(this.metadataClient, this.metadataScope)
        ) {
          this.restoringPreference = false;
          this.draftAccount = undefined;
          this.clearMetadataSubscription();
          this.updateMetadataState({ catalog: [], hasSnapshot: false, status: "offline" });
          return;
        }
        if (this.metadataReader.pending) {
          const retained = this.metadataReader.snapshot;
          if (retained.retired) {
            this.metadataState = {
              catalog: [],
              hasSnapshot: false,
              retired: true,
              status: "loading",
            };
          } else if (retained.hasSnapshot && !this.metadataState.hasSnapshot) {
            this.assignMetadataCatalog(retained, true);
          }
          this.updateMetadataState({
            ...this.metadataState,
            status:
              this.metadataState.hasSnapshot && this.metadataState.status === "ready"
                ? "ready"
                : "loading",
          });
        } else {
          this.notify();
        }
      },
      {
        timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS,
        onRead: (read) => {
          this.metadataRead = read;
        },
        onResult: (result) => {
          if (this.ownsMetadata()) {
            this.assignMetadataCatalog(result);
            this.metadataState.accountSelection = result.accountSelection;
            if (
              !this.draftAccount &&
              this.pendingSelectionGeneration === this.selectionGeneration
            ) {
              this.restorePreference();
            }
            this.initialModelPending = false;
            if (!this.draftAccount && result.modelSelectionPolicy?.restricted && this.selected) {
              const selection = reconcileDraftModelSelection({
                model: this.selected,
                agentRuntime: this.agentRuntime,
                thinkingLevel: this.thinkingLevel,
                fastMode: this.fastMode,
                modelSelectionPolicy: result.modelSelectionPolicy,
                catalog: result.models,
              });
              this.applyModelSelection(selection);
            }
            this.restoringPreference = false;
            this.notify();
          }
        },
        onError: () => {
          if (this.ownsMetadata()) {
            if (
              !this.metadataState.retired &&
              !this.metadataState.modelSelectionPolicy?.restricted &&
              !this.draftAccount &&
              this.pendingSelectionGeneration === this.selectionGeneration
            ) {
              if (this.initialModelPending) {
                this.resetSelection(this.initialModel);
                this.initialModelPending = false;
              } else if (this.pendingPreference) {
                this.selected = this.pendingPreference.model ?? "";
                this.agentRuntime = this.pendingPreference.agentRuntime;
                this.thinkingLevel = this.pendingPreference.thinkingLevel ?? "";
                this.fastMode = this.pendingPreference.fastMode;
                this.cyberAccessProgram = this.pendingPreference.cyberAccessProgram;
              }
            }
            this.restoringPreference = false;
            this.updateMetadataState({ ...this.metadataState, status: "error" });
          }
        },
      },
    );
  }

  private configuredDefaults = false;

  private get catalog(): ModelCatalogEntry[] {
    return this.metadataState.catalog;
  }

  private get effectiveModel(): string {
    return this.draftAccount?.model ?? this.selected;
  }

  private clearMetadataSubscription() {
    this.recordingReader.clear();
    this.metadataReader.clear();
    this.metadataRead = undefined;
    this.metadataScope = undefined;
    this.metadataGateway = undefined;
  }

  private ownsMetadata(client = this.metadataClient, scope = this.metadataScope): boolean {
    const snapshot = this.pendingContext?.gateway.snapshot;
    return Boolean(
      client &&
      scope &&
      this.metadataClient === client &&
      this.metadataGateway === this.pendingContext?.gateway &&
      this.metadataScope === scope &&
      snapshot?.phase === "connected" &&
      snapshot.client === client &&
      snapshot.hello === this.metadataHello &&
      snapshot.selfUser?.id === this.metadataIdentityId,
    );
  }

  private bindMetadataSubscription(client: NewSessionMetadataClient, scope: ModelCatalogReadScope) {
    if (
      this.metadataScope &&
      this.metadataClient === client &&
      this.metadataGateway === this.pendingContext?.gateway &&
      this.metadataScope.agentId === scope.agentId &&
      this.metadataScope.authProfileId === scope.authProfileId
    ) {
      return this.metadataScope;
    }
    this.clearMetadataSubscription();
    this.metadataClient = client;
    this.metadataScope = scope;
    const gateway = this.pendingContext?.gateway;
    this.metadataGateway = gateway;
    if (gateway) {
      this.metadataReader.bind(gateway, scope);
    }
    return scope;
  }

  loadCatalogTargets(context: ApplicationContext | undefined, agentId: string, enabled: boolean) {
    this.catalogTargets.load(context, agentId, enabled);
  }

  private updateMetadataState(next: NewSessionModelMetadata) {
    this.metadataState = {
      ...next,
      initialized:
        !next.retired &&
        next.status !== "offline" &&
        (next.hasSnapshot || hasUnrestrictedModelCatalogSnapshot(this.metadataClient)),
    };
    this.notify();
  }

  private assignMetadataCatalog(result: ModelCatalogResult, displayOnly = false) {
    this.metadataState = {
      ...this.metadataState,
      catalog: result.models,
      displayOnly,
      ...resolveModelCatalogState(result),
    };
  }

  private selectDraftAccount(account: UserModelAccount, model: string): Promise<boolean> {
    const client = this.metadataClient;
    if (!client || !model) {
      return Promise.resolve(false);
    }
    this.selectionGeneration += 1;
    this.restoringPreference = false;
    this.draftAccount = { authProfileId: account.authProfileId, provider: account.provider, model };
    const requestedScope = { agentId: this.agentId, authProfileId: account.authProfileId };
    this.metadataState = {
      catalog: [],
      accountSelection: this.metadataState.accountSelection,
      hasSnapshot: false,
      status: "loading",
    };
    const scope = this.bindMetadataSubscription(client, requestedScope);
    return this.metadataReader
      .read()
      .then((result) => Boolean(result) && this.ownsMetadata(client, scope));
  }

  private clearDraftAccount() {
    if (!this.draftAccount) {
      return false;
    }
    this.draftAccount = undefined;
    this.clearMetadataSubscription();
    this.metadataState = createEmptyDraftModelMetadata();
    return true;
  }

  invalidate(resetSelection = false) {
    if (
      !resetSelection &&
      this.metadataClient &&
      (this.metadataState.refreshFailed || this.metadataState.pendingProviders?.length)
    ) {
      invalidateModelCatalogCache(this.metadataClient, this.metadataScope);
    }
    this.clearDraftAccount();
    this.clearMetadataSubscription();
    this.catalogTargets.clear();
    this.restoringPreference = false;
    if (resetSelection) {
      this.pendingDraftSelection = undefined;
      this.agentId = "";
      this.metadataClient = undefined;
      this.resetSelection();
      this.initialModel = undefined;
      this.initialModelPending = false;
      this.updateMetadataState(createEmptyDraftModelMetadata());
      return;
    }
    this.updateMetadataState({
      ...this.metadataState,
      status: this.metadataState.hasSnapshot ? this.metadataState.status : "idle",
    });
  }

  reset() {
    this.resolveRuntime = createDraftAgentRuntimeResolver();
    this.invalidate(true);
  }

  load(
    context: ApplicationContext | undefined,
    agentId: string,
    enabled: boolean,
    options: NewSessionModelLoadOptions = {},
  ) {
    const snapshot = context?.gateway.snapshot;
    const client = snapshot?.client;
    const normalizedAgentId = agentId.trim() ? normalizeAgentId(agentId) : "";
    this.pendingContext = context;
    if (
      this.agentId !== normalizedAgentId ||
      (this.metadataClient && this.metadataClient !== client) ||
      (this.metadataGateway && this.metadataGateway !== context?.gateway) ||
      this.metadataIdentityId !== snapshot?.selfUser?.id ||
      (this.metadataHello && this.metadataHello !== snapshot?.hello)
    ) {
      this.draftAccount = undefined;
      this.clearMetadataSubscription();
      if (this.agentId !== normalizedAgentId) {
        this.resetSelection();
        this.initialModel = undefined;
        this.initialModelPending = false;
      }
      this.agentId = normalizedAgentId;
      this.metadataClient = undefined;
      this.metadataState = createEmptyDraftModelMetadata();
    }
    this.metadataIdentityId = snapshot?.selfUser?.id;
    this.metadataHello = snapshot?.hello;
    if (!context || snapshot?.phase !== "connected" || !client || !normalizedAgentId || !enabled) {
      this.clearDraftAccount();
      this.clearMetadataSubscription();
      this.metadataClient = undefined;
      this.restoringPreference = false;
      if (context && snapshot?.phase !== "connected") {
        this.metadataState = {
          catalog: [],
          hasSnapshot: false,
          status: "offline",
        };
      }
      this.notify();
      return;
    }
    this.configuredDefaults = options.configuredDefaults === true;
    const initialModel = options.initialModel;
    if (initialModel && initialModel !== this.initialModel) {
      this.resetSelection();
      this.selectionGeneration += 1;
      this.initialModel = initialModel;
      this.initialModelPending = true;
    }
    const selectionGeneration = this.selectionGeneration;
    const scope = {
      agentId: normalizedAgentId,
      ...(this.draftAccount ? { authProfileId: this.draftAccount.authProfileId } : {}),
    };
    const previousScope = this.metadataScope;
    const boundScope = this.bindMetadataSubscription(client, scope);
    const rebound = boundScope !== previousScope;
    this.pendingPreference = this.preferenceForDraft(options.preference, {
      policy: this.modelDefaultsPolicy,
      initialModel: this.initialModel,
      initialModelPending: this.initialModelPending,
    });
    this.pendingAgent = options.agent;
    this.pendingSelectionGeneration = selectionGeneration;
    this.applyPendingDraftSelection();
    this.restoringPreference =
      !this.draftAccount && hasNewSessionModelPreference(this.pendingPreference);
    if (this.metadataReader.pending) {
      this.notify();
      return;
    }
    if (!rebound && this.metadataState.status !== "idle") {
      if (
        this.metadataState.status === "ready" &&
        this.metadataState.hasSnapshot &&
        !this.draftAccount &&
        this.pendingSelectionGeneration === this.selectionGeneration
      ) {
        this.restorePreference();
      }
      this.restoringPreference = false;
      return;
    }
    void this.metadataReader.read();
  }

  isRestoringPreference(): boolean {
    return this.restoringPreference;
  }

  requiresModelSetup(
    state: Omit<Parameters<typeof requiresChatModelSetup>[0], "modelCatalogState">,
  ): boolean {
    return requiresChatModelSetup({
      ...state,
      modelCatalogState: {
        ...this.metadataState,
        initialized: this.metadataState.hasSnapshot && !this.metadataState.retired,
      },
    });
  }

  modelSelectionBlockedReason(agent: GatewayAgentRow | undefined): string | undefined {
    return resolveDraftModelSelectionBlockedReason({
      model: this.effectiveModel,
      agentRuntime: this.agentRuntime,
      metadata: this.metadataState,
      agent,
      initialModelPending: this.initialModelPending,
      accountSelected: Boolean(this.draftAccount),
      accountReady: this.accountSelectionReady(),
      metadataPending: this.metadataReader.pending,
    });
  }

  loadRecordingTarget() {
    const config = this.pendingContext?.config?.current;
    const target =
      config?.audioRecordingsEnabled &&
      config.uploadsEnabled &&
      this.metadataState.recording &&
      this.effectiveModel
        ? parseModelCatalogRef(this.effectiveModel)
        : undefined;
    if (!target || !this.metadataGateway || !this.ownsMetadata()) {
      this.recordingReader.clear();
      return;
    }
    if (
      this.recordingReader.bind(this.metadataGateway, {
        ...this.metadataScope,
        recordingTarget: {
          provider: target.provider,
          model: target.modelId,
          ...(this.agentRuntime ? { agentRuntime: this.agentRuntime } : {}),
        },
      })
    ) {
      void this.recordingReader.read();
    }
  }

  recording() {
    const state = this.metadataState;
    if (
      !this.ownsMetadata() ||
      !this.pendingAgent ||
      this.initialModelPending ||
      this.restoringPreference ||
      state.status !== "ready" ||
      state.retired ||
      state.displayOnly
    ) {
      return undefined;
    }
    if (!this.effectiveModel) {
      return state.recording;
    }
    return !state.recording || this.recordingReader.pending || this.recordingReader.failed
      ? undefined
      : this.recordingReader.snapshot.recording;
  }

  accessProgramForSubmission(): CyberAccessProgram | undefined {
    if (!this.ownsMetadata() || this.metadataState.status !== "ready") {
      return this.cyberAccessProgram;
    }
    return resolveDraftAccessProgram({
      model: this.effectiveModel,
      agentRuntime: this.agentRuntime,
      agent: this.pendingAgent,
      defaults: this.pendingContext?.sessions.state.result?.defaults,
      requested: this.cyberAccessProgram,
      ...this.metadataState,
    });
  }

  modelForSubmission(): string {
    return this.draftAccount
      ? `${this.draftAccount.model}@${this.draftAccount.authProfileId}`
      : this.selected;
  }

  accountSelectionReady(): boolean {
    if (!this.draftAccount) {
      return true;
    }
    const selection = this.metadataState.accountSelection;
    if (
      !this.ownsMetadata() ||
      this.metadataReader.pending ||
      this.metadataState.status !== "ready" ||
      selection?.kind !== "personal" ||
      selection.authProfileId !== this.draftAccount.authProfileId
    ) {
      return false;
    }
    return isDraftAccountModelAvailable(this.draftAccount, this.catalog, this.agentRuntime);
  }

  private restorePreference() {
    const policy = this.metadataState.modelSelectionPolicy;
    const linkedModel =
      !policy?.restricted && this.initialModel === this.pendingPreference?.model
        ? this.initialModel
        : undefined;
    const changed = this.restoreModelPreference(
      this.pendingPreference,
      {
        agent: this.pendingAgent,
        defaults: this.pendingContext?.sessions.state.result?.defaults,
        modelSelectionPolicy: policy,
        catalog: this.catalog,
        linkedModel,
      },
      !linkedModel && this.modelDefaultsPolicy !== "configured" && this.modelDefaultsPolicy !== null
        ? this.sharedCatalog()
        : undefined,
    );
    if (changed) {
      this.notify();
    }
  }

  private sharedCatalog() {
    const { agentId, metadataClient, metadataScope } = this;
    return () => {
      if (!metadataClient || !metadataScope) {
        return undefined;
      }
      const fresh = peekModelCatalog(metadataClient, metadataScope);
      const result = fresh ?? peekModelCatalog(metadataClient, metadataScope, { allowStale: true });
      return (
        result && {
          options: {
            agent:
              this.agentId === agentId
                ? this.pendingAgent
                : findSelectableAgent(
                    this.pendingContext?.agents.state.agentsList?.agents ?? [],
                    agentId,
                  ),
            defaults: this.pendingContext?.sessions.state.result?.defaults,
            modelSelectionPolicy: result.modelSelectionPolicy,
            catalog: result.models,
          },
          confirmed:
            fresh !== undefined &&
            !fresh.pendingProviders?.length &&
            !fresh.modelSelectionPolicy?.restricted,
        }
      );
    };
  }

  protected patchSavedEffort(thinkingLevel: string): SavedModelPatch {
    const { selected: model, agentRuntime } = this;
    const readCatalog = this.sharedCatalog();
    const shown = resolveListedDraftModel(model, this.catalog, agentRuntime);
    if (model && !shown) {
      return () => undefined;
    }
    return (saved) => {
      const shared = readCatalog();
      if (shared) {
        const { options, confirmed } = shared;
        const edited = reconcilePreference({ model, agentRuntime, thinkingLevel }, options);
        const listed = resolveListedDraftModel(model, options.catalog, agentRuntime);
        const otherRuntime = listed
          ? listed.agentRuntime?.id !== shown?.agentRuntime?.id
          : resolveListedDraftModel(model, options.catalog) !== undefined;
        if (
          otherRuntime ||
          (edited.repaired && edited.model === model) ||
          (confirmed && (edited.repaired || (model !== "" && !listed)))
        ) {
          return undefined;
        }
      }
      if (!saved?.model || !model) {
        return (saved?.model ?? "") === model ? { thinkingLevel } : undefined;
      }
      const savedModel =
        shared?.confirmed && saved.model !== model
          ? reconcilePreference({ model: saved.model, agentRuntime }, shared.options).model
          : saved.model;
      return savedModel === model && (saved.agentRuntime ?? "") === (agentRuntime ?? "")
        ? { thinkingLevel }
        : undefined;
    };
  }

  restoreDraftSelection(selection: DurableDraftModelSelection | undefined) {
    this.pendingDraftSelection = selection;
    if (!selection) {
      this.retireDraftSelection(true);
    }
    this.applyPendingDraftSelection();
  }

  retireDraftSelection(restoredOnly = false) {
    if (!this.retireModelSelection(restoredOnly)) {
      return;
    }
    this.pendingSelectionGeneration = ++this.selectionGeneration;
    this.pendingPreference = { fastMode: this.fastMode };
    if (!restoredOnly && this.clearDraftAccount()) {
      this.load(this.pendingContext, this.agentId, true, { agent: this.pendingAgent });
    }
    this.notify();
  }

  get modelDefaultsPolicy() {
    return this.configuredDefaults
      ? "configured"
      : this.pendingContext?.config?.current.newSessionModelDefaults;
  }

  private applyPendingDraftSelection() {
    const selection = this.takeDraftSelection(
      this.agentId,
      this.modelDefaultsPolicy === "configured",
      this.pendingPreference?.fastMode,
    );
    if (!selection) {
      return;
    }
    this.selectionGeneration += 1;
    this.initialModelPending = false;
    this.pendingPreference = selection;
    this.pendingSelectionGeneration = this.selectionGeneration;
    if (this.metadataState.status === "ready") {
      this.restorePreference();
    }
    this.notify();
  }

  resolveAgentRuntime(
    options: {
      agent?: GatewayAgentRow;
      context: ApplicationContext | undefined;
    } = { agent: this.pendingAgent, context: this.pendingContext },
  ) {
    return this.resolveRuntime({
      model: this.effectiveModel,
      agentRuntime: this.agentRuntime,
      agent: options.agent,
      defaults: options.context?.sessions.state.result?.defaults,
      catalog: this.metadataState.displayOnly ? [] : this.catalog,
      modelSelectionPolicy: this.metadataState.modelSelectionPolicy,
      retired: this.metadataState.retired,
    });
  }

  selectModel(value: string, agentRuntime?: string) {
    this.selectionGeneration += 1;
    this.initialModelPending = false;
    this.restoringPreference = false;
    const change = this.selectModelIntent(
      value,
      agentRuntime,
      {
        agent: this.pendingAgent,
        defaults: this.pendingContext?.sessions.state.result?.defaults,
        catalog: this.catalog,
        modelSelectionPolicy: this.metadataState.modelSelectionPolicy,
      },
      this.effectiveModel,
      this.ownsMetadata() && this.metadataState.status === "ready",
    );
    if (change === false) {
      return;
    }
    const { target, runtimeChanged } = change;
    this.metadataState.displayOnly = false;
    if (this.draftAccount && this.draftAccount.provider !== target?.provider) {
      this.clearDraftAccount();
      this.load(this.pendingContext, this.agentId, true, { agent: this.pendingAgent });
    } else if (this.draftAccount && target) {
      this.draftAccount = {
        ...this.draftAccount,
        model: buildQualifiedChatModelValue(target.model, target.provider),
      };
    }
    this.persistSelection(runtimeChanged ? (this.agentRuntime ?? "") : undefined);
    this.onDraftSelectionChange?.();
    this.notify();
  }

  hostedEnvironmentsLoading(): boolean {
    return !this.metadataState.hasSnapshot && this.metadataState.status !== "error";
  }

  hostedEnvironments() {
    return resolveHostedEnvironments(
      this.catalog,
      this.effectiveModel || this.pendingAgent?.model?.primary || "",
      this.metadataState.status === "ready" &&
        !this.metadataState.retired &&
        !this.metadataState.displayOnly,
    );
  }

  hostEnvironmentDisabledReason(): string | undefined {
    return this.resolveAgentRuntime()?.workspaceEnvironment && !this.hostEnvironmentRuntime()
      ? t("newSession.hostModelRequired")
      : undefined;
  }

  hostEnvironmentRuntime() {
    return this.metadataState.retired ||
      this.metadataState.displayOnly ||
      !this.resolveAgentRuntime()?.workspaceEnvironment
      ? undefined
      : resolveHostEnvironmentChoice(
          this.catalog,
          this.effectiveModel || this.pendingAgent?.model?.primary,
        );
  }

  get metadataReadScope() {
    return this.metadataScope;
  }

  renderProps(options: NewSessionModelRenderOptions): ChatModelControlsProps {
    const snapshot = options.context?.gateway.snapshot;
    const sessionKey = `new-session:${normalizeAgentId(options.agentId)}`;
    const sourceResult = options.context?.sessions.state.result ?? null;
    const agentDefaultsAvailable = options.agent !== undefined;
    const { defaultTarget: _defaultTarget, ...modelControls } = resolveDraftModelControls({
      model: this.effectiveModel,
      selection: this,
      metadata: this.metadataState,
      agent: options.agent,
      defaults: sourceResult?.defaults,
    });
    const client = snapshot?.client;
    const scope = this.metadataScope;
    const accountSelection = this.metadataState.accountSelection;
    const ownsAccountScope = () => Boolean(client && scope && this.ownsMetadata(client, scope));
    const ownsSelection = () =>
      ownsAccountScope() && this.metadataState.accountSelection === accountSelection;
    return {
      ...modelControls,
      renderAccountSection: (model) =>
        renderChatModelAccountControl({
          owner: this,
          client,
          ownsScope: ownsAccountScope,
          selection: ownsSelection() && snapshot?.selfUser ? accountSelection : undefined,
          model,
          disabled:
            options.sending || !model || !hasOperatorWriteAccess(snapshot?.hello?.auth ?? null),
          ownsSelection,
          onSelect: (account) =>
            ownsSelection() ? this.selectDraftAccount(account, model) : Promise.resolve(false),
          onAutomatic: this.draftAccount
            ? () => {
                if (ownsSelection()) {
                  this.selectionGeneration += 1;
                  this.clearDraftAccount();
                  this.load(options.context, options.agentId, true, { agent: options.agent });
                }
              }
            : undefined,
          navigate: options.context?.navigate,
        }),
      activeRunId: null,
      connected: snapshot?.phase === "connected",
      gatewayAvailable: Boolean(snapshot?.client),
      loading: false,
      modelCatalog: this.catalog,
      modelOverrides: { [sessionKey]: this.effectiveModel || null },
      modelPickerTargetGroups: this.catalogTargets.groups(),
      modelSwitching: false,
      sending: options.sending,
      sessionKey,
      selectedSession: undefined,
      requestedAccessProgram: this.accessProgramForSubmission(),
      selectedAgentRuntime: this.agentRuntime,
      sessionsResult: agentDefaultsAvailable ? sourceResult : null,
      stream: null,
      onModelSelect: (value, _sessionKey, agentRuntime) => {
        this.selectModel(value, agentRuntime ?? undefined);
      },
      onModelPickerTargetSelect: (groupId, catalogId) => {
        if (groupId === "cliAgents") {
          this.onCatalogTargetSelect(catalogId);
        }
      },
      onModelPickerTargetRetry: (groupId) => {
        if (groupId === "cliAgents") {
          this.catalogTargets.retry(options.context?.gateway.snapshot, this.agentId);
        }
      },
      onThinkingSelect: this.selectThinkingLevel,
      onAccessProgramSelect: this.selectAccessProgram,
      onFastModeSelect: this.selectFastMode,
      onContextWindowSelect: (value) => {
        this.selectionGeneration += 1;
        this.restoringPreference = false;
        this.contextWindow = value;
        this.notify();
      },
      onModelSetup: (provider) =>
        navigateToModelProvider(options.context, options.agentId, provider, { connect: true }),
      onProviderSettings: (provider) =>
        navigateToModelProvider(options.context, options.agentId, provider),
      onModelPickerOpen: () => {
        if (snapshot?.selfUser && hasOperatorWriteAccess(snapshot.hello?.auth ?? null)) {
          prefetchChatModelAccounts({ owner: this, client, ownsScope: ownsAccountScope });
        }
        if (!this.metadataReader.pending && this.ownsMetadata()) {
          void this.metadataReader.read();
        }
        this.catalogTargets.retry(options.context?.gateway.snapshot, this.agentId);
      },
    };
  }
}
