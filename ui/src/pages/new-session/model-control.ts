import { DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS } from "@openclaw/gateway-client/browser";
import type { UserModelAccount } from "@openclaw/gateway-protocol";
import type {
  CyberAccessProgram,
  GatewayAgentRow,
  ModelCatalogEntry,
  ModelCatalogResult,
} from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { hasOperatorWriteAccess } from "../../app/operator-access.ts";
import type { DurableDraftModelSelection } from "../../lib/chat/composer-draft-store.runtime.ts";
import { buildQualifiedChatModelValue } from "../../lib/chat/model-ref.ts";
import {
  hasUnrestrictedModelCatalogSnapshot,
  invalidateModelCatalogCache,
  type ModelCatalogReadScope,
} from "../../lib/model-catalog-cache.ts";
import { ModelCatalogReader } from "../../lib/model-catalog-reader.ts";
import { resolveModelCatalogState } from "../../lib/model-catalog-store.ts";
import { normalizeAgentId } from "../../lib/sessions/session-key.ts";
import { requiresChatModelSetup } from "../chat/chat-model-setup.ts";
import { prefetchChatModelAccounts } from "../chat/components/chat-model-account-control.ts";
import type { ChatModelControlsProps } from "../chat/components/chat-model-controls.types.ts";
import { navigateToModelProvider } from "../model-providers/navigation.ts";
import { CatalogTargetDiscovery } from "./catalog-target.ts";
import {
  DraftPersonalAccount,
  DraftSharedProfileOwner,
  renderDraftAccountSection,
} from "./draft-account-menu.ts";
import {
  NewSessionModelSelection,
  type ModelSelectionChange,
  type NewSessionModelLoadOptions,
} from "./model-selection.ts";
import {
  reconcileDraftModelSelection,
  createEmptyDraftModelMetadata,
  resolveDraftModelControls,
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
  metadataRead: Promise<ModelCatalogResult | undefined> | undefined;
  private metadataClient: NewSessionMetadataClient | undefined;
  private metadataScope: ModelCatalogReadScope | undefined;
  private metadataIdentityId: string | undefined;
  private metadataGateway: ApplicationContext["gateway"] | undefined;
  private metadataHello: ApplicationContext["gateway"]["snapshot"]["hello"] | undefined;
  private readonly accounts = new DraftPersonalAccount();
  /** The draft's shared-profile facts; a shared pin needs no personal preview scope. */
  private readonly sharedProfiles: DraftSharedProfileOwner;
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
    this.sharedProfiles = new DraftSharedProfileOwner({
      notify: this.notify,
      onChoose: () => {
        this.selectionGeneration += 1;
        this.restoringPreference = false;
        if (this.accounts.hasPin()) {
          this.clearDraftAccount();
          this.load(this.pendingContext, this.agentId, true, { agent: this.pendingAgent });
        }
      },
    });
    this.metadataReader = new ModelCatalogReader(
      () => {
        if (
          this.metadataClient &&
          this.metadataScope &&
          !this.ownsMetadata(this.metadataClient, this.metadataScope)
        ) {
          this.restoringPreference = false;
          this.clearDraftAccount();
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
              !this.accounts.hasPin() &&
              this.pendingSelectionGeneration === this.selectionGeneration
            ) {
              if (this.initialModelPending && !result.modelSelectionPolicy?.restricted) {
                this.resetSelection(this.initialModel);
              } else {
                this.restorePreference();
              }
            }
            this.initialModelPending = false;
            if (
              !this.accounts.hasPin() &&
              result.modelSelectionPolicy?.restricted &&
              this.selected
            ) {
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
              !this.accounts.hasPin() &&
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
    return this.accounts.model() ?? this.sharedProfiles.pinModel() ?? this.selected;
  }

  private clearMetadataSubscription() {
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

  private clearDraftAccount(): boolean {
    if (!this.accounts.clear()) {
      return false;
    }
    this.clearMetadataSubscription();
    this.metadataState = createEmptyDraftModelMetadata();
    return true;
  }

  private selectDraftAccount(account: UserModelAccount, model: string): Promise<boolean> {
    const client = this.metadataClient;
    if (!client || !model) {
      return Promise.resolve(false);
    }
    this.selectionGeneration += 1;
    this.restoringPreference = false;
    this.sharedProfiles.clearPin();
    this.accounts.begin(account, model);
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

  invalidate(resetSelection = false) {
    if (!resetSelection && this.metadataClient) {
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
      this.sharedProfiles.reset();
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
      // Model preferences belong to the agent; an explicit account belongs to this connection.
      // Neither its availability nor an in-flight preview can cross an identity change.
      this.clearDraftAccount();
      this.sharedProfiles.clearAuth();
      this.sharedProfiles.clearPin();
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
      this.sharedProfiles.clearAuth();
      this.sharedProfiles.clearPin();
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
    const scopeAuthProfileId = this.accounts.authProfileId();
    const scope = {
      agentId: normalizedAgentId,
      ...(scopeAuthProfileId ? { authProfileId: scopeAuthProfileId } : {}),
    };
    const previousScope = this.metadataScope;
    const boundScope = this.bindMetadataSubscription(client, scope);
    const rebound = boundScope !== previousScope;
    this.sharedProfiles.syncScope(client, normalizedAgentId, context.gateway.subscribeEvents);
    this.pendingPreference = this.preferenceForDraft(options.preference, {
      policy: this.modelDefaultsPolicy,
      initialModel: this.initialModel,
      initialModelPending: this.initialModelPending,
    });
    this.pendingAgent = options.agent;
    this.pendingSelectionGeneration = selectionGeneration;
    this.applyPendingDraftSelection();
    this.restoringPreference =
      !this.accounts.hasPin() && hasNewSessionModelPreference(this.pendingPreference);
    if (this.metadataReader.pending) {
      this.notify();
      return;
    }
    // Render passes do not retry a failed read; publication events and picker opens do.
    if (!rebound && this.metadataState.status !== "idle") {
      if (
        this.metadataState.status === "ready" &&
        this.metadataState.hasSnapshot &&
        !this.accounts.hasPin() &&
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

  modelSelectionBlockedReason(
    agent: GatewayAgentRow | undefined,
    inference?: "worker",
  ): string | undefined {
    const runtime = this.resolveAgentRuntime({ agent, context: this.pendingContext });
    return resolveDraftModelSelectionBlockedReason({
      model: this.effectiveModel,
      agentRuntime: this.agentRuntime,
      metadata: this.metadataState,
      agent,
      initialModelPending: this.initialModelPending,
      accountSelected: this.accounts.hasPin() || this.sharedProfiles.hasPin(),
      accountReady: this.accountSelectionReady(),
      accountCoversAuth: this.sharedProfiles.hasPin(),
      accountFactsUnknown: this.sharedProfiles.pinFactsUnknown(),
      metadataPending: this.metadataReader.pending,
      inference:
        runtime?.id === "openclaw" && runtime.cloudPlacementExecutionMode === "worker-turn"
          ? inference
          : undefined,
    });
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
    // Scope inspection also reads this intent while the submit gate waits for its preview.
    // The account suffix never enters the plain model preferences.
    return this.accounts.submission() ?? this.sharedProfiles.pinSubmission() ?? this.selected;
  }

  accountSelectionReady(): boolean {
    return this.accounts.ready({
      metadata: this.metadataState,
      catalog: this.catalog,
      agentRuntime: this.agentRuntime,
      ownsMetadata: this.ownsMetadata(),
      metadataPending: this.metadataReader.pending,
    });
  }

  private restorePreference() {
    const policy = this.metadataState.modelSelectionPolicy;
    const changed = this.restoreModelPreference(
      this.pendingPreference,
      {
        agent: this.pendingAgent,
        defaults: this.pendingContext?.sessions.state.result?.defaults,
        modelSelectionPolicy: policy,
        catalog: this.catalog,
      },
      !this.initialModelPending &&
        !policy?.restricted &&
        this.modelDefaultsPolicy !== "configured" &&
        this.modelDefaultsPolicy !== null,
    );
    if (changed) {
      this.notify();
    }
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
    // Account previews are draft-local, not the user’s persistent account preference.
    if (!restoredOnly) {
      const clearedAccount = this.clearDraftAccount();
      const clearedShared = this.sharedProfiles.clearPin();
      if (clearedAccount || clearedShared) {
        this.load(this.pendingContext, this.agentId, true, { agent: this.pendingAgent });
      }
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
    // The durable scope includes URL intent. A later choice in that same draft wins on reload.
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
    if (this.accounts.hasPin() && this.accounts.provider() !== target?.provider) {
      this.clearDraftAccount();
      this.load(this.pendingContext, this.agentId, true, { agent: this.pendingAgent });
    } else if (this.accounts.hasPin() && target) {
      this.accounts.setModel(buildQualifiedChatModelValue(target.model, target.provider));
    }
    // Any explicit model change replaces the pinned account, like an existing chat's switch.
    if (this.sharedProfiles.hasPin()) {
      this.sharedProfiles.clearPin();
    }
    this.persistSelection(runtimeChanged ? (this.agentRuntime ?? "") : undefined);
    this.onDraftSelectionChange?.();
    this.notify();
  }

  hostEnvironmentSource() {
    return {
      metadata: this.metadataState,
      catalog: this.catalog,
      currentModel: this.effectiveModel || this.pendingAgent?.model?.primary || "",
      runtime: this.resolveAgentRuntime(),
    };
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
    // The picker prefetch loads personal accounts without holding up the model list.
    const ownsAccountScope = () => Boolean(client && scope && this.ownsMetadata(client, scope));
    return {
      ...modelControls,
      renderAccountSection: renderDraftAccountSection({
        owner: this,
        client,
        shared: this.sharedProfiles,
        auth: snapshot?.hello?.auth ?? null,
        sending: options.sending,
        selfUser: Boolean(snapshot?.selfUser),
        liveSelection: () => this.metadataState.accountSelection,
        ownsMetadata: () => this.ownsMetadata(client ?? undefined, this.metadataScope),
        chooseAutomatic: this.accounts.hasPin() || this.sharedProfiles.hasPin(),
        onSelectAccount: (account, model) => this.selectDraftAccount(account, model),
        onChooseAutomatic: () => {
          this.selectionGeneration += 1;
          this.clearDraftAccount();
          this.sharedProfiles.clearPin();
          this.load(options.context, options.agentId, true, { agent: options.agent });
        },
        onLoadAuth: () => this.sharedProfiles.load(this.metadataClient, this.agentId),
        onManage: () => options.context?.navigate("profile"),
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
      // Drafts display the normalized program they will submit; there is no saved row to repair.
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
