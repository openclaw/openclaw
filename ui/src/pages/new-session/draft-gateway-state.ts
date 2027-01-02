import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { EnvironmentsAdoptSuggestedProfileResult } from "../../../../packages/gateway-protocol/src/schema/environments.ts";
import { readOfflineStorageScope } from "../../app/boot-record.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { hasOperatorWriteAccess } from "../../app/operator-access.ts";
import { t } from "../../i18n/index.ts";
import { registerNewSessionSetupEnglish } from "../../i18n/locales/en-new-session-setup.ts";
import { canCallGatewayMethod, isGatewayMethodAdvertised } from "../../lib/gateway-methods.ts";
import { canReadSystemInfo, readSystemInfo } from "../../lib/system-info.ts";
import * as catalog from "./catalog-target.ts";
import { CLOUD_PROFILE_RETRY_DELAYS_MS } from "./cloud-profile-discovery.ts";
import { type DraftSuggestedCloudProfiles, requestPlaceCatalog } from "./cloud-target.ts";
import type { DraftCloudProfile, DraftEnvironment } from "./discovery.ts";
import { DraftEnvironmentInventory } from "./draft-environment-inventory.ts";
import type { DraftGatewayCallbacks, DraftGatewaySnapshot } from "./draft-gateway-contract.ts";
import {
  DraftPreferenceState,
  type SubmittedWorktreePreference,
} from "./draft-preference-state.ts";
import type { NewSessionRouteData } from "./location.ts";
import type { ModelSelectionChange } from "./model-selection.ts";
import {
  acquirePaletteIdentityPreferences,
  type PaletteIdentityPreferences,
} from "./palette-identity-preferences.ts";
import {
  IDENTITY_KEY_PREFIX,
  PALETTE_PREFERENCE_KEY,
  type NewSessionPreference,
  type PaletteSessionPreference,
} from "./preferences.ts";
import {
  resolveSubmissionOutcomeReason,
  type SubmissionOutcomeReason,
} from "./session-placement-recovery-state.ts";

registerNewSessionSetupEnglish();

const CATALOG_RETRY_DELAYS_MS = [0, 1_000, 3_000] as const;
const SUGGESTION_CHECK_DELAY_MS = 2_000;
const SUGGESTION_CHECK_MAX_ATTEMPTS = 40;

export class DraftGatewayState {
  static requiredPlacement(gateway: DraftGatewayState, data: NewSessionRouteData | undefined) {
    return Boolean(gateway.requiredProfile) && !catalog.isTarget(data);
  }

  #cloudProfilesValue: DraftCloudProfile[] = [];
  #suggestedProfilesValue: DraftSuggestedCloudProfiles = [];
  #gatewayAuthorityValue = "";
  readonly inventory = new DraftEnvironmentInventory(
    () => {
      const [client, _epoch, canWrite, isAdmin, _scope, runtimeId, policy] =
        this.#cloudProfileInput();
      const snapshot = this.read().context?.gateway.snapshot;
      return {
        client: client && policy ? client : null,
        runtimeId,
        agentId: this.read().agentId,
        isAdmin,
        skip: Boolean(policy?.requiredProfile) || !canWrite,
        canVerifyPairedDevice: canCallGatewayMethod(snapshot, "node.list", "operator.read"),
      };
    },
    () => this.callbacks.changed(),
  );
  #cloudProfilesReadyValue = false;
  #catalogRetryingValue = false;
  #catalogRevalidation: Promise<void> | undefined;
  #catalogRevalidationPending = false;
  #gatewaySource: ApplicationContext["gateway"] | null = null;
  #gatewayClientValue: ApplicationContext["gateway"]["snapshot"]["client"] = null;
  #gatewayUrlValue = "";
  #gatewayBootIdValue = "";
  #gatewayRecoveryScopeValue = "";
  #gatewayRecoveryScopeReady = false;
  #gatewayConnectedValue = false;
  #gatewayConnectionEpochValue = 0;
  #catalogRetryScope = "";
  #catalogRetryAttempt = 0;
  #catalogRetryTimer: ReturnType<typeof globalThis.setTimeout> | undefined;
  #cloudProfileRetryAttempt = 0;
  #cloudProfileRefresh: Promise<void> | null = null;
  #cloudProfileRetryTimer: ReturnType<typeof globalThis.setTimeout> | undefined;
  #suggestionCheckTimer: ReturnType<typeof globalThis.setTimeout> | undefined;
  #suggestionCheckAttempt = 0;
  readonly #preferences: DraftPreferenceState;
  #identityPreferences: PaletteIdentityPreferences | undefined;
  #stopPreferences: (() => void) | undefined;

  #gatewayNameValue = "";
  #gatewayNameArgs: readonly unknown[] = [];
  #gatewayNameRequest: AbortController | undefined;
  #cloudProfileArgs: readonly unknown[] = [];
  #cloudProfileStatus: "initial" | "pending" | "complete" | "error" = "initial";
  #cloudProfileRequest: object | undefined;
  #cloudProfileComplete: Promise<void> = Promise.resolve();

  constructor(
    private readonly read: () => DraftGatewaySnapshot,
    private readonly callbacks: DraftGatewayCallbacks,
  ) {
    this.#preferences = new DraftPreferenceState(
      () => ({
        source: this.#gatewaySource,
        client: this.#gatewayClientValue,
        gatewayUrl: this.#gatewayUrlValue,
        recoveryScope: this.#gatewayRecoveryScopeValue,
        bootId: this.#gatewayBootIdValue,
        connected: this.#gatewayConnectedValue,
        connectionEpoch: this.#gatewayConnectionEpochValue,
        data: this.read().data,
        pendingPlacementSessionKey: this.read().pendingPlacement.sessionKey,
        agentsHydrated: this.read().agentsHydrated,
      }),
      callbacks,
    );
  }

  synchronizeMetadata() {
    this.#synchronizeGatewayName();
    this.#synchronizeCloudProfiles();
  }

  #synchronizeGatewayName() {
    const gateway =
      this.read().isConnected && this.#gatewayConnectedValue ? this.#gatewaySource : null;
    const allowed = canReadSystemInfo(this.read().context?.gateway.snapshot);
    const epoch = this.#gatewayConnectionEpochValue;
    const args = [gateway, epoch, allowed, document.visibilityState];
    if (args.every((arg, index) => Object.is(arg, this.#gatewayNameArgs[index]))) {
      return;
    }
    if (!allowed || gateway !== this.#gatewayNameArgs[0] || epoch !== this.#gatewayNameArgs[1]) {
      this.#gatewayNameValue = "";
    }
    this.#gatewayNameArgs = args;
    this.#gatewayNameRequest?.abort();
    this.#gatewayNameRequest = undefined;
    if (!gateway || !allowed || document.visibilityState === "hidden") {
      return;
    }
    const request = new AbortController();
    this.#gatewayNameRequest = request;
    void readSystemInfo(gateway, request.signal)
      .then(({ value: result }) => {
        if (!request.signal.aborted) {
          this.#gatewayNameValue =
            normalizeOptionalString(result.machineName) ??
            normalizeOptionalString(result.hostname)?.split(".", 1)[0] ??
            "";
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (this.#gatewayNameRequest === request) {
          this.#gatewayNameRequest = undefined;
          this.callbacks.changed();
        }
      });
  }

  #cloudProfileInput() {
    return [
      this.read().isConnected && this.#gatewayConnectedValue ? this.#gatewayClientValue : null,
      this.#gatewayConnectionEpochValue,
      hasOperatorWriteAccess(this.read().context?.gateway.snapshot.hello?.auth ?? null),
      this.read().isAdmin,
      this.#gatewayRecoveryScopeValue,
      this.read().runtimeId,
      this.#placementPolicy(),
    ] as const;
  }

  #inventoryAgentId?: string;
  #synchronizeCloudProfiles() {
    const args = this.#cloudProfileInput();
    const agentId = this.read().agentId;
    const agentChanged = agentId !== this.#inventoryAgentId;
    const changed = !args.every((arg, index) => Object.is(arg, this.#cloudProfileArgs[index]));
    if (agentChanged) {
      this.#inventoryAgentId = agentId;
      this.inventory.retire(true);
    }
    if (changed) {
      void this.#readCloudProfiles(args);
    }
    if ((changed || agentChanged) && agentId !== "") {
      void this.inventory.start();
    }
  }

  #readCloudProfiles(
    args = this.#cloudProfileInput(),
    options: { background?: boolean } = {},
  ): Promise<void> {
    this.#cloudProfileArgs = args;
    const [client, _connectionEpoch, canWrite, isAdmin, _recoveryScope, runtimeId, policy] = args;
    const request = {};
    this.#cloudProfileRequest = request;
    globalThis.clearTimeout(this.#suggestionCheckTimer);
    this.#suggestionCheckTimer = undefined;
    if (!options.background) {
      this.#suggestionCheckAttempt = 0;
      this.#cloudProfileStatus = client && policy ? "pending" : "initial";
    }
    if (!client || !policy) {
      this.callbacks.changed();
      return Promise.resolve();
    }
    const required = policy.requiredProfile;
    const result =
      required || !canWrite
        ? Promise.resolve({
            profiles: required?.providerId
              ? [{ ...required, providerId: required.providerId }]
              : [],
            suggestedProfiles: [],
            suggestedProfilesChecking: false,
          })
        : requestPlaceCatalog(client, runtimeId || undefined, { projection: "profiles" }).then(
            (placeCatalog) => ({
              ...placeCatalog,
              profiles: placeCatalog.profiles,
              suggestedProfiles: isAdmin ? placeCatalog.suggestedProfiles : [],
              suggestedProfilesChecking: isAdmin && placeCatalog.suggestedProfilesChecking,
            }),
          );
    this.#cloudProfileComplete = result
      .then((placeCatalog) => {
        if (this.#cloudProfileRequest !== request) {
          return;
        }
        this.#cloudProfileStatus = "complete";
        this.#resetCloudProfileRetry();
        this.#applyCloudProfiles(placeCatalog.profiles);
        if (!placeCatalog.suggestedProfilesChecking || !options.background) {
          this.#suggestedProfilesValue = placeCatalog.suggestedProfiles;
        }
        this.#cloudProfilesReadyValue = true;
        this.#suggestionCheckAttempt = 0;
        if (
          placeCatalog.suggestedProfilesChecking ||
          placeCatalog.suggestedProfiles.some((suggestion) => suggestion.checking)
        ) {
          this.#scheduleSuggestionCheck();
        }
      })
      .catch(() => {
        if (this.#cloudProfileRequest === request && options.background) {
          this.#scheduleSuggestionCheck();
        } else if (this.#cloudProfileRequest === request) {
          this.#cloudProfileStatus = "error";
          this.#scheduleCloudProfileRetry();
        }
      })
      .finally(() => {
        if (this.#cloudProfileRequest === request) {
          this.callbacks.changed();
        }
      });
    this.callbacks.changed();
    return this.#cloudProfileComplete;
  }

  #retireCloudProfiles() {
    globalThis.clearTimeout(this.#suggestionCheckTimer);
    this.#suggestionCheckTimer = undefined;
    this.#cloudProfileRequest = undefined;
    this.#cloudProfileArgs = [];
    this.#cloudProfileStatus = "initial";
  }

  get gatewayName(): string {
    return this.#gatewayNameValue;
  }

  get gatewayNamePending(): boolean {
    return !this.#gatewayNameValue && this.#gatewayNameRequest !== undefined;
  }

  get cloudProfiles(): readonly DraftCloudProfile[] {
    return this.#cloudProfilesValue;
  }

  get suggestedProfiles(): DraftSuggestedCloudProfiles {
    return this.#suggestedProfilesValue;
  }

  async adoptSuggestedProfile(
    id: string,
    selection: { os?: string; machine?: string } = {},
  ): Promise<string | undefined> {
    const client = this.#gatewayClientValue;
    const epoch = this.#gatewayConnectionEpochValue;
    const scope = this.sessionCreateScope;
    if (
      !client ||
      !this.#gatewayConnectedValue ||
      !this.read().isAdmin ||
      !this.#suggestedProfilesValue.some(
        (suggestion) => suggestion.id === id && !suggestion.unavailableReason,
      )
    ) {
      return undefined;
    }
    const { profile } = await client.request<EnvironmentsAdoptSuggestedProfileResult>(
      "environments.adoptSuggestedProfile",
      { id, ...selection },
    );
    if (
      client !== this.#gatewayClientValue ||
      epoch !== this.#gatewayConnectionEpochValue ||
      scope !== this.sessionCreateScope ||
      !this.#gatewayConnectedValue ||
      !this.read().isAdmin
    ) {
      return undefined;
    }
    this.#cloudProfileRequest = {};
    this.#cloudProfileStatus = "complete";
    this.#cloudProfileComplete = Promise.resolve();
    this.#cloudProfilesReadyValue = true;
    this.#applyCloudProfiles([
      ...this.#cloudProfilesValue.filter((existing) => existing.id !== profile.id),
      profile,
    ]);
    this.#suggestedProfilesValue = this.#suggestedProfilesValue.filter(
      (suggestion) => suggestion.id !== profile.id,
    );
    if (this.#suggestedProfilesValue.some((suggestion) => suggestion.checking)) {
      this.#scheduleSuggestionCheck();
    }
    this.callbacks.changed();
    return profile.id;
  }

  #placementPolicy() {
    return this.callbacks.readAgents()?.state.agentsList?.sessionPlacement;
  }

  get requiredProfile(): string | undefined {
    return this.#placementPolicy()?.requiredProfile?.id;
  }

  get placementPolicyReady(): boolean {
    const policy = this.#placementPolicy();
    return policy !== undefined && (!policy.requiredProfile || this.#cloudProfilesReadyValue);
  }

  get environments(): readonly DraftEnvironment[] | null {
    return this.inventory.environments;
  }

  get cloudProfilesReady(): boolean {
    return this.#cloudProfilesReadyValue;
  }

  get cloudProfilesRead(): Promise<void> | undefined {
    return this.#cloudProfileStatus === "initial" ? undefined : this.#cloudProfileComplete;
  }

  get cloudProfilesPending(): boolean {
    return this.#cloudProfileStatus === "pending";
  }

  get deviceCatalogDisabledReason(): string | undefined {
    return this.inventory.settled ? undefined : t("newSession.placementNotReady");
  }

  get catalogRetrying(): boolean {
    return this.#catalogRetryingValue;
  }

  get catalogRetryRead(): Promise<void> | undefined {
    return this.#catalogRevalidation;
  }

  get client(): ApplicationContext["gateway"]["snapshot"]["client"] {
    return this.#gatewayClientValue;
  }

  get gatewayUrl(): string {
    return this.#gatewayUrlValue;
  }

  get recoveryScope(): string {
    return this.#gatewayRecoveryScopeValue;
  }

  get sessionCreateScope(): string {
    const scope = [
      this.#gatewayUrlValue,
      this.#gatewayRecoveryScopeValue,
      this.#gatewayBootIdValue,
    ];
    return scope.every(Boolean) ? JSON.stringify(scope) : "";
  }

  get connected(): boolean {
    return this.#gatewayConnectedValue;
  }

  get connectionEpoch(): number {
    return this.#gatewayConnectionEpochValue;
  }

  get preferenceLoading(): boolean {
    return this.#preferences.loading || this.#identityPreferences?.mode === "loading";
  }

  refreshCloudProfiles(): Promise<void> {
    void this.inventory.refresh();
    return this.#refreshCloudProfiles();
  }

  handlePreferencesChanged(payload: unknown): void {
    const keys =
      isRecord(payload) && Array.isArray(payload.keys)
        ? payload.keys.filter((key): key is string => typeof key === "string")
        : null;
    const invalidated =
      !keys || keys.some((key) => key.startsWith(IDENTITY_KEY_PREFIX))
        ? this.#preferences.refreshRemote()
        : false;
    if (!keys || keys.includes(PALETTE_PREFERENCE_KEY)) {
      void this.#identityPreferences?.refresh({ invalidate: !invalidated });
    }
  }

  #refreshCloudProfiles(): Promise<void> {
    if (this.#cloudProfileStatus === "pending") {
      const queued =
        this.#cloudProfileRefresh ??
        this.#cloudProfileComplete
          .catch(() => undefined)
          .then(() => {
            if (this.#cloudProfileRefresh === queued) {
              this.#cloudProfileRefresh = null;
              return this.#refreshCloudProfiles();
            }
            return undefined;
          });
      this.#cloudProfileRefresh = queued;
      return queued;
    }
    globalThis.clearTimeout(this.#cloudProfileRetryTimer);
    this.#cloudProfileRetryTimer = undefined;
    return this.#readCloudProfiles();
  }

  async retryRequiredPlacement(): Promise<void> {
    await this.callbacks.readAgents()?.refreshList();
    await this.refreshCloudProfiles();
  }

  synchronize(gateway: ApplicationContext["gateway"]) {
    const snapshot = gateway.snapshot;
    const connected = snapshot.phase === "connected";
    const firstBind = this.#gatewaySource === null;
    const bootId = connected
      ? (snapshot.hello?.server?.bootId?.trim() ?? "")
      : this.#gatewayBootIdValue;
    const gatewayBootChanged =
      !firstBind &&
      connected &&
      Boolean(this.#gatewayBootIdValue) &&
      bootId !== this.#gatewayBootIdValue;
    const gatewayUrlChanged = !firstBind && this.#gatewayUrlValue !== gateway.connection.gatewayUrl;
    const gatewaySourceChanged = !firstBind && this.#gatewaySource !== gateway;
    const authority = connected
      ? JSON.stringify([
          snapshot.selfUser?.id,
          snapshot.hello?.auth?.role,
          snapshot.hello?.auth?.scopes?.toSorted(),
        ])
      : this.#gatewayAuthorityValue;
    const authorityChanged = !firstBind && this.#gatewayAuthorityValue !== authority;
    const identityChanged =
      !firstBind &&
      (gatewaySourceChanged || this.#gatewayClientValue !== snapshot.client || authorityChanged);
    const connectionChanged = !firstBind && this.#gatewayConnectedValue !== connected;
    const becameConnected = connected && (identityChanged || !this.#gatewayConnectedValue);
    const recoveryScopeBecameReady =
      connected && snapshot.client?.recoveryScopeReady === true && !this.#gatewayRecoveryScopeReady;
    const recoveryScope = connected
      ? (snapshot.hello?.auth?.recoveryScope ?? "")
      : (readOfflineStorageScope({ client: snapshot.client }) ?? "");
    const recoveryScopeChanged = !firstBind && this.#gatewayRecoveryScopeValue !== recoveryScope;
    this.#gatewayAuthorityValue = authority;
    this.#gatewaySource = gateway;
    this.#gatewayClientValue = snapshot.client;
    this.#gatewayUrlValue = gateway.connection.gatewayUrl;
    this.#gatewayBootIdValue = bootId;
    this.#gatewayRecoveryScopeValue = recoveryScope;
    this.#gatewayRecoveryScopeReady = snapshot.client?.recoveryScopeReady === true;
    this.#gatewayConnectedValue = connected;
    if (
      gatewayUrlChanged ||
      gatewayBootChanged ||
      identityChanged ||
      connectionChanged ||
      recoveryScopeChanged
    ) {
      const ownerChanged =
        gatewaySourceChanged || gatewayUrlChanged || recoveryScopeChanged || authorityChanged;
      const gatewayIdentityChanged = gatewayUrlChanged || recoveryScopeChanged;
      this.invalidateDiscovery(
        ownerChanged,
        resolveSubmissionOutcomeReason({
          gatewayIdentityChanged,
          placementDraftOwned: Boolean(this.read().pendingPlacement.sessionKey),
        }),
      );
    }
    if (
      firstBind ||
      gatewayUrlChanged ||
      recoveryScopeChanged ||
      recoveryScopeBecameReady ||
      becameConnected
    ) {
      const pending = this.read().pendingPlacement;
      if (
        pending.gatewayUrl &&
        (pending.gatewayUrl !== this.#gatewayUrlValue ||
          pending.recoveryScope !== this.#gatewayRecoveryScopeValue)
      ) {
        this.callbacks.onPendingPlacementReset();
      }
      if (recoveryScope && (!connected || snapshot.client?.recoveryScopeReady)) {
        this.callbacks.onRecoveryReady(this.#gatewayUrlValue, this.#gatewayRecoveryScopeValue);
      }
    }
    if (becameConnected) {
      this.#gatewayConnectionEpochValue += 1;
      if (!firstBind && this.read().data?.startTerminal) {
        this.handleCatalogRetry();
      } else {
        this.retryPendingCatalogTarget();
      }
    }
    this.#preferences.synchronize();
    this.#synchronizeIdentityPreferences(snapshot.selfUser?.id);
    this.callbacks.changed();
  }

  invalidateDiscovery(resetHostSelection: boolean, submissionOutcome: SubmissionOutcomeReason) {
    this.#cloudProfileRefresh = null;
    this.#retireCloudProfiles();
    this.#cloudProfilesValue = [];
    this.#suggestedProfilesValue = [];
    this.#cloudProfilesReadyValue = false;
    this.inventory.retire(resetHostSelection);
    this.#resetCloudProfileRetry();
    this.callbacks.onInvalidate(resetHostSelection, submissionOutcome);
    this.callbacks.changed();
  }

  retryPendingCatalogTarget() {
    const { context, data } = this.read();
    if (this.#catalogRetryingValue) {
      return;
    }
    if (data?.group && context?.sessions.groupsStatus() === "loading") {
      globalThis.clearTimeout(this.#catalogRetryTimer);
      this.#catalogRetryTimer = undefined;
      return;
    }
    if (!this.#gatewayConnectedValue || !catalog.isRoutePending(data, context?.sessions)) {
      globalThis.clearTimeout(this.#catalogRetryTimer);
      this.#catalogRetryTimer = undefined;
      this.#catalogRetryScope = "";
      this.#catalogRetryAttempt = 0;
      return;
    }
    const retryScope = `${this.#gatewayConnectionEpochValue}:${catalog.routeKey(data)}`;
    if (this.#catalogRetryScope !== retryScope) {
      globalThis.clearTimeout(this.#catalogRetryTimer);
      this.#catalogRetryTimer = undefined;
      this.#catalogRetryScope = retryScope;
      this.#catalogRetryAttempt = 0;
    }
    if (this.#catalogRetryTimer || this.#catalogRetryAttempt >= CATALOG_RETRY_DELAYS_MS.length) {
      return;
    }
    const delayMs = CATALOG_RETRY_DELAYS_MS[this.#catalogRetryAttempt];
    this.#catalogRetryAttempt += 1;
    this.#catalogRetryTimer = globalThis.setTimeout(() => {
      this.#catalogRetryTimer = undefined;
      const current = this.read();
      if (
        this.#catalogRetryScope !== retryScope ||
        !this.#gatewayConnectedValue ||
        (current.data?.group && current.context?.sessions.groupsStatus() === "loading") ||
        !catalog.isRoutePending(current.data, current.context?.sessions)
      ) {
        return;
      }
      if (current.data?.group) {
        current.context?.sessions.groupsInvalidate();
      }
      const revalidation = current.context?.revalidate("new-session");
      if (!revalidation) {
        return;
      }
      void revalidation
        .catch(() => undefined)
        .then(() => this.callbacks.updateComplete())
        .then(() => this.retryPendingCatalogTarget());
    }, delayMs);
  }

  readonly handleCatalogRetry = () => {
    const { context, data } = this.read();
    if (
      !this.#gatewayConnectedValue ||
      (data?.group && context?.sessions.groupsStatus() === "loading") ||
      (!data?.startTerminal && !catalog.isRoutePending(data, context?.sessions))
    ) {
      return;
    }
    if (this.#catalogRetryingValue) {
      this.#catalogRevalidationPending = true;
      return;
    }
    if (data?.group) {
      context?.sessions.groupsInvalidate();
    }
    const revalidation = context?.revalidate("new-session");
    if (!revalidation) {
      return;
    }
    globalThis.clearTimeout(this.#catalogRetryTimer);
    this.#catalogRetryTimer = undefined;
    this.#catalogRetryingValue = true;
    this.#catalogRevalidation = revalidation;
    this.callbacks.changed();
    void revalidation
      .catch(() => undefined)
      .then(() => this.callbacks.updateComplete())
      .finally(() => {
        this.#catalogRetryingValue = false;
        if (this.#catalogRevalidationPending) {
          this.#catalogRevalidationPending = false;
          this.handleCatalogRetry();
        } else {
          this.retryPendingCatalogTarget();
        }
        this.callbacks.changed();
      });
  };

  get preferenceState(): PaletteIdentityPreferences | undefined {
    return this.#identityPreferences;
  }

  savePalettePreference(preference: PaletteSessionPreference | null): Promise<boolean> {
    const state = this.#identityPreferences;
    const snapshot = this.read().context?.gateway.snapshot;
    const client = snapshot?.client;
    const hello = snapshot?.hello;
    const profileId = snapshot?.selfUser?.id;
    const gatewayUrl = this.#gatewayUrlValue;
    return (
      state?.setPalettePreference(
        preference,
        () =>
          this.#identityPreferences === state &&
          this.#gatewayConnectedValue &&
          this.read().context?.gateway.snapshot.client === client &&
          this.read().context?.gateway.snapshot.hello === hello &&
          this.read().context?.gateway.snapshot.selfUser?.id === profileId &&
          this.read().context?.gateway.connection.gatewayUrl === gatewayUrl,
      ) ?? Promise.resolve(false)
    );
  }

  readPreference(agentId: string): NewSessionPreference | null {
    return this.#preferences.readPreference(agentId);
  }

  capturePreferenceConsumption(
    agentId: string,
    workspace: string,
    expected: SubmittedWorktreePreference,
  ) {
    if (this.callbacks.preferenceScope === "palette") {
      return undefined;
    }
    return this.#preferences.capturePreferenceConsumption(agentId, workspace, expected);
  }

  persistModelPreference(agentId: string, ...change: Parameters<ModelSelectionChange>) {
    return this.#preferences.persistPreference(agentId, undefined, ...change);
  }

  persistPreference(agentId: string, workspace: string, patch: NewSessionPreference) {
    if (this.callbacks.preferenceScope === "palette") {
      return;
    }
    return this.#preferences.persistPreference(agentId, workspace, patch);
  }

  disconnect() {
    this.#preferences.disconnect();
    this.#stopPreferences?.();
    this.#stopPreferences = undefined;
    this.#identityPreferences = undefined;
    this.#cloudProfilesValue = [];
    this.#suggestedProfilesValue = [];
    this.#cloudProfilesReadyValue = false;
    this.inventory.retire(true);
    this.#cloudProfileRefresh = null;
    this.#gatewaySource = null;
    this.#gatewayAuthorityValue = "";
    this.#gatewayClientValue = null;
    this.#gatewayConnectedValue = false;
    this.#gatewayConnectionEpochValue = 0;
    this.#catalogRetryScope = "";
    this.#catalogRetryAttempt = 0;
    globalThis.clearTimeout(this.#catalogRetryTimer);
    this.#catalogRetryTimer = undefined;
    this.#gatewayNameRequest?.abort();
    this.#gatewayNameRequest = undefined;
    this.#gatewayNameArgs = [];
    this.#gatewayNameValue = "";
    this.#retireCloudProfiles();
    this.#resetCloudProfileRetry();
  }

  #applyCloudProfiles(profiles: DraftCloudProfile[]) {
    const recoveryUnsupported = profiles.length > 0 && !this.#gatewayRecoveryScopeValue;
    this.#cloudProfilesValue = recoveryUnsupported ? [] : profiles;
    const snapshot = this.read();
    const pendingPlacement = Boolean(snapshot.pendingPlacement.sessionKey);
    const canWrite = hasOperatorWriteAccess(snapshot.context?.gateway.snapshot.hello?.auth ?? null);
    if ((!this.#gatewayConnectedValue || !canWrite) && !pendingPlacement) {
      this.callbacks.onCloudProfileCleared();
    }
    const selectionUnavailable =
      !pendingPlacement &&
      Boolean(snapshot.cloudProfileId) &&
      !profiles.some((profile) => profile.id === snapshot.cloudProfileId);
    if (selectionUnavailable) {
      this.callbacks.onCloudState(t("newSession.catalogUnavailable"));
    } else if (recoveryUnsupported) {
      this.callbacks.onCloudState(t("newSession.cloudRecoveryUnavailable"));
    } else {
      this.callbacks.onCloudState(null);
    }
  }

  #scheduleSuggestionCheck() {
    if (
      this.#suggestionCheckTimer ||
      this.#suggestionCheckAttempt >= SUGGESTION_CHECK_MAX_ATTEMPTS ||
      !this.#gatewayConnectedValue
    ) {
      return;
    }
    this.#suggestionCheckAttempt += 1;
    this.#suggestionCheckTimer = globalThis.setTimeout(() => {
      this.#suggestionCheckTimer = undefined;
      if (this.#gatewayConnectedValue && this.#cloudProfileStatus === "complete") {
        void this.#readCloudProfiles(this.#cloudProfileInput(), { background: true });
      }
    }, SUGGESTION_CHECK_DELAY_MS);
  }

  #resetCloudProfileRetry() {
    globalThis.clearTimeout(this.#cloudProfileRetryTimer);
    this.#cloudProfileRetryTimer = undefined;
    this.#cloudProfileRetryAttempt = 0;
  }

  #scheduleCloudProfileRetry() {
    if (this.#cloudProfileRetryTimer || !this.#gatewayConnectedValue || !this.#gatewayClientValue) {
      return;
    }
    if (this.#cloudProfileRetryAttempt >= CLOUD_PROFILE_RETRY_DELAYS_MS.length) {
      return;
    }
    const delayMs = CLOUD_PROFILE_RETRY_DELAYS_MS[this.#cloudProfileRetryAttempt];
    this.#cloudProfileRetryAttempt += 1;
    this.#cloudProfileRetryTimer = globalThis.setTimeout(() => {
      this.#cloudProfileRetryTimer = undefined;
      if (this.#gatewayConnectedValue) {
        void this.#readCloudProfiles();
      }
    }, delayMs);
  }

  #synchronizeIdentityPreferences(profileId: string | undefined) {
    const client = this.#gatewayConnectedValue ? this.#gatewayClientValue : null;
    const context = this.read().context;
    const hello = context?.gateway.snapshot.hello;
    const advertised =
      context &&
      isGatewayMethodAdvertised(context.gateway.snapshot, "users.prefs.get") === true &&
      isGatewayMethodAdvertised(context.gateway.snapshot, "users.prefs.set") === true;
    const preferences =
      this.callbacks.preferenceScope === "palette" && client && hello && profileId && advertised
        ? acquirePaletteIdentityPreferences({
            client,
            hello,
            profileId,
            gatewayUrl: this.#gatewayUrlValue,
          })
        : undefined;
    if (preferences === this.#identityPreferences) {
      return;
    }
    this.#stopPreferences?.();
    this.#stopPreferences = undefined;
    this.#identityPreferences = preferences;
    if (!preferences) {
      return;
    }
    const notify = () => {
      if (this.#identityPreferences !== preferences) {
        return;
      }
      this.callbacks.changed();
    };
    this.#stopPreferences = preferences.subscribe(
      notify,
      () =>
        this.#identityPreferences === preferences &&
        this.#gatewayConnectedValue &&
        this.read().context?.gateway.snapshot.client === client &&
        this.read().context?.gateway.snapshot.hello === hello &&
        this.read().context?.gateway.connection.gatewayUrl === this.#gatewayUrlValue,
    );
    if (preferences.mode !== "loading") {
      notify();
    }
  }
}
