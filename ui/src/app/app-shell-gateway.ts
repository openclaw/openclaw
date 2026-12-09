import type { UiCommandParams } from "@openclaw/gateway-protocol";
import { isConversationConfigChange } from "../../../src/config/read-dependencies.js";
import type { GatewayBrowserClient, GatewayEventFrame, GatewayHelloOk } from "../api/gateway.ts";
import { isSettingsTakeover } from "../app-navigation.ts";
import { isSessionRouteId } from "../app-route-paths.ts";
import {
  BROWSER_PANEL_TOGGLE_EVENT,
  DESKTOP_PANEL_TOGGLE_EVENT,
  PORTAL_PANEL_TOGGLE_EVENT,
  PLUGIN_PANEL_TOGGLE_EVENT,
  TERMINAL_PANEL_TOGGLE_EVENT,
  UI_COMMAND_EVENT,
} from "../components/panel-toggle-contract.ts";
import { rememberSessionPanelToggle } from "../components/session-panel-toggle-buffer.ts";
import { i18n, isSupportedLocale, t } from "../i18n/index.ts";
import { scheduleChatOptionalRead } from "../lib/chat/chat-read-scheduling.ts";
import { storedChatOutboxScopeKey } from "../lib/chat/outbox-store-scope.ts";
import { currentDisplayConfig } from "../lib/config/config-state-model.ts";
import { areUiSessionKeysEquivalent } from "../lib/sessions/session-key.ts";
import { showToast } from "../lib/toast.ts";
import { retireSessionPaneHandoffs } from "../pages/chat/chat-pane-handoff-lifecycle.ts";
import type { ShellRouteState } from "./app-host-route-state.ts";
import { handleShellMetadataEvent } from "./app-shell-metadata.ts";
import type { ShellNavigationCapability } from "./app-shell-navigation.ts";
import type { ApplicationContext } from "./context.ts";
import { isNativeMobileHost } from "./native-web-chrome.ts";
import { hasOperatorWriteAccess } from "./operator-access.ts";
import {
  profilePreferencesState,
  resolveProfileAppearanceProfileId,
} from "./server-prefs-profile.ts";
import { flushServerUiPrefs, resetServerUiPrefsSync } from "./server-prefs.ts";
import { capturePlacementStartupConnection } from "./session-placement-startup.ts";
import { invalidateUserPreferences } from "./user-prefs-cache.ts";

const AGENT_ROSTER_REFRESH_DEBOUNCE_MS = 100;
const PROFILE_APPEARANCE_RETRY_DELAYS_MS = [1_000, 2_000, 4_000] as const;

// The authenticated document named this viewer's profile, and users.self has not
// confirmed it yet. Adopting a profileless scope now would repaint the operator
// appearance until the profile arrives. A failed identity read reports lastError
// without retrying, so the wait ends there and preferences reconcile without it.
function awaitsDocumentProfile(
  snapshot: ApplicationContext["gateway"]["snapshot"],
  scope: string,
): boolean {
  return (
    snapshot.selfUser === undefined &&
    !snapshot.lastError &&
    resolveProfileAppearanceProfileId(scope) !== null
  );
}

export type StoredOutboxScopeHost = {
  client: GatewayBrowserClient | null;
  connected: boolean;
  settings: { gatewayUrl?: string | null };
  assistantAgentId?: string | null;
  agentsList?: { defaultId?: string | null; mainKey?: string | null } | null;
  hello?: Pick<GatewayHelloOk, "snapshot"> | null;
};

export type OutboxStoreRuntime = ReturnType<
  (typeof import("../lib/chat/outbox-store-projection.ts"))["createStoredChatOutboxReader"]
>;

export interface ShellGatewayHost {
  readonly context: ApplicationContext | undefined;
  routeState: ShellRouteState;
  activeSessionKey: string;
  desktopNavigationExpanded: boolean;
  lastLocalePrefSignature: string | null;
  readonly outboxStoreImport: { load: () => Promise<unknown> };
  readonly shellNavigation: Pick<
    ShellNavigationCapability,
    "recoverDeletedActiveSession" | "selectChatSession" | "synchronizeSessionUrl"
  >;
  invalidate(): void;
}

export class ShellGatewayOwner {
  private lastDeletedSessions: ApplicationContext["sessions"]["state"]["deletedSessions"] | null =
    null;
  private agentsListAttempt: {
    client: GatewayBrowserClient;
    source: ApplicationContext["agents"];
  } | null = null;
  private sessionKeyClient: GatewayBrowserClient | null = null;
  private runtimeConfigClient: GatewayBrowserClient | null = null;
  private runtimeConfigSource: ApplicationContext["runtimeConfig"] | null = null;
  private previousGatewayPhase: ApplicationContext["gateway"]["snapshot"]["phase"] | null = null;
  private agentRosterRefreshTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  private runtimeConfigProfileId: string | null = null;
  private runtimeConfigReady: Promise<void> | null = null;
  private preferenceGeneration = 0;
  private profileAppearanceSource: {
    client: GatewayBrowserClient;
    profileId: string;
    runtimeConfig: ApplicationContext["runtimeConfig"];
    invalidationId: number;
    generation: number;
    failed: boolean;
    retryAttempt: number;
    retryTimer?: ReturnType<typeof globalThis.setTimeout>;
    promise: Promise<void>;
  } | null = null;

  constructor(private readonly host: ShellGatewayHost) {}

  observeSessions(
    sessions: ApplicationContext["sessions"],
    synchronizeTitle: () => void,
  ): () => void {
    let active = true;
    const synchronize = () => {
      if (!active || this.host.context?.sessions !== sessions) {
        return;
      }
      this.observeDeletedSessions(sessions.state);
      this.host.shellNavigation.recoverDeletedActiveSession();
      this.host.shellNavigation.synchronizeSessionUrl();
      synchronizeTitle();
    };
    synchronize();
    // Deletion receipts retire handoffs and reconcile selection before the next render.
    const unsubscribe = sessions.subscribe(synchronize);
    return () => {
      active = false;
      unsubscribe();
    };
  }

  private observeDeletedSessions(sessionState: ApplicationContext["sessions"]["state"]): void {
    const context = this.host.context;
    const deletedSessions = sessionState.deletedSessions;
    if (!context || Object.is(deletedSessions, this.lastDeletedSessions)) {
      return;
    }
    this.lastDeletedSessions = deletedSessions;
    if (deletedSessions.length === 0) {
      return;
    }
    const { client, assistantAgentId, hello } = context.gateway.snapshot;
    // Handoffs belong to this synchronous deletion observation, not the later storage import.
    retireSessionPaneHandoffs(context, deletedSessions);
    for (const { key, agentId, retireBeforeRevision } of deletedSessions) {
      context.chatAttachmentHandoff.retireScope(
        storedChatOutboxScopeKey({ sessionKey: key, agentId }),
        retireBeforeRevision,
      );
    }
    const gatewayUrl = context.gateway.connection.gatewayUrl;
    const sameConnection = capturePlacementStartupConnection(context.gateway, {
      gatewayUrl,
      recoveryScope: client?.recoveryScope || undefined,
    });
    const scope = {
      client,
      gatewayUrl,
      isCurrent: () => context.gateway.snapshot.client === client && sameConnection(),
      assistantAgentId,
      hello,
      agentsList: context.agents.state.agentsList,
    };
    void (async () => {
      let retireDrafts: typeof import("../lib/chat/composer-draft-retirement.runtime.ts").retireDeletedComposerDrafts;
      try {
        const { retireDeletedComposerDrafts } =
          await import("../lib/chat/composer-draft-retirement.runtime.ts");
        retireDrafts = retireDeletedComposerDrafts;
      } catch {
        showToast({
          placement: "top-right",
          severity: "warning",
          message: t("sessionsView.draftCleanupFailed"),
        });
        return;
      }
      return retireDrafts(context, scope, deletedSessions);
    })();
  }

  async reconcileServerUiPrefs(runtimeConfig: ApplicationContext["runtimeConfig"]): Promise<void> {
    const configObject = currentDisplayConfig(runtimeConfig.state);
    const context = this.host.context;
    if (
      !configObject ||
      !context ||
      context.runtimeConfig !== runtimeConfig ||
      context.gateway.snapshot.phase !== "connected"
    ) {
      return;
    }
    const { client, hello } = context.gateway.snapshot;
    const profileId = context.gateway.snapshot.selfUser?.id;
    if (!client) {
      return;
    }
    const scope = context.gateway.connection.gatewayUrl;
    if (awaitsDocumentProfile(context.gateway.snapshot, scope)) {
      return;
    }
    const sourceClient = runtimeConfig.state.client;
    const generation = this.preferenceGeneration;
    const remainsCurrent = () =>
      this.host.context === context &&
      context.runtimeConfig === runtimeConfig &&
      currentDisplayConfig(runtimeConfig.state) === configObject &&
      runtimeConfig.state.client === sourceClient &&
      context.gateway.snapshot.client === client &&
      context.gateway.snapshot.hello === hello &&
      context.gateway.snapshot.selfUser?.id === profileId &&
      context.gateway.snapshot.phase === "connected" &&
      context.gateway.connection.gatewayUrl === scope &&
      this.preferenceGeneration === generation;
    try {
      const runtime = await import("./server-prefs-reconcile.ts");
      if (!remainsCurrent()) {
        return;
      }
      runtime.applyServerUiPrefs(configObject, {
        scope,
        profileId,
        onThemeChanged: (theme) => {
          if (remainsCurrent()) {
            context.theme.recordServerSelection(theme, scope);
          }
        },
        onApplied: () => {
          if (remainsCurrent()) {
            context.theme.refresh();
          }
        },
      });
      if (!remainsCurrent()) {
        return;
      }
      const localePref = runtime.resolveServerUiPrefState(configObject, "locale", scope);
      const signature = JSON.stringify([scope, localePref.overridden, localePref.value]);
      if (signature !== this.host.lastLocalePrefSignature) {
        this.host.lastLocalePrefSignature = signature;
        if (localePref.overridden && isSupportedLocale(localePref.value)) {
          void i18n.setLocale(localePref.value);
        } else {
          void i18n.useSystemLocale();
        }
      }
      await this.refreshProfileAppearancePrefs(context);
    } catch (error) {
      if (remainsCurrent()) {
        console.error("[gateway] profile preference refresh failed:", error);
      }
    }
  }

  async reconcileCommittedServerUiPrefs(
    runtimeConfig: ApplicationContext["runtimeConfig"],
    needsRefresh: boolean,
    retainedLocal = false,
  ): Promise<void> {
    const context = this.host.context;
    if (context?.runtimeConfig !== runtimeConfig) {
      return;
    }
    if (needsRefresh) {
      await runtimeConfig.refreshDisplay();
      return;
    }
    if (retainedLocal) {
      context.theme.refresh();
    }
    await this.reconcileServerUiPrefs(runtimeConfig);
  }

  handleGatewayEvent(event: GatewayEventFrame): void {
    handleShellMetadataEvent(this.host.context, event);
    if (event.event === "sessions.changed") {
      this.host.shellNavigation.recoverDeletedActiveSession();
      return;
    }
    if (event.event === "agent.identity.changed") {
      this.scheduleAgentRosterRefresh();
      return;
    }
    if (event.event === "config.changed") {
      // Bootstrap owns upload policy independently of an open configuration editor.
      void this.host.context?.config.refresh();
      // A local settings draft owns config conflicts; external snapshots must not overwrite it.
      const runtimeConfig = this.host.context?.runtimeConfig;
      if (
        runtimeConfig &&
        this.isSettingsViewOpen() &&
        !runtimeConfig.state.configFormDirty &&
        (runtimeConfig.state.configSnapshot || !runtimeConfig.state.bootstrapConfig)
      ) {
        // Save notifications reconcile in place so active editors keep focus and stay interactive.
        void runtimeConfig.refreshDisplay({ background: true });
      }
      if (isConversationConfigChange(event)) {
        this.scheduleAgentRosterRefresh();
      }
      return;
    }
    if (event.event === "users.prefs.changed") {
      const context = this.host.context;
      const profileId = context?.gateway.snapshot.selfUser?.id;
      // The server routes this invalidation to the current profile and its aliases;
      // the payload can name the canonical profile while this connection holds an alias.
      if (context && profileId) {
        if (context.gateway.snapshot.client) {
          invalidateUserPreferences(context.gateway.snapshot.client);
        }
        void this.refreshProfileAppearancePrefs(context, true).catch(() => undefined);
      }
      return;
    }
    if (event.event !== "ui.command" || !event.payload || isNativeMobileHost()) {
      return;
    }
    const context = this.host.context;
    if (!context) {
      return;
    }
    const commandParams = event.payload as UiCommandParams;
    const { command } = commandParams;
    if (!command) {
      return;
    }
    if (command.kind === "template-review") {
      const agentId = commandParams.agentId?.trim();
      const sessionKey = commandParams.sessionKey?.trim();
      if (agentId && sessionKey) {
        const reviewClient = context.gateway.snapshot.client;
        const revision = context.gateway.connectionRevision;
        const isCurrent = () =>
          this.host.context === context &&
          context.gateway.snapshot.client === reviewClient &&
          context.gateway.connectionRevision === revision;
        void (async () => {
          try {
            const { openTemplateCreator } = await import("../pages/templates/creator-owner.ts");
            if (isCurrent()) {
              openTemplateCreator(context, { agentId, sessionKey, draftId: command.draftId });
            }
          } catch (error) {
            if (isCurrent()) {
              showToast({ severity: "error", message: String(error) });
            }
          }
        })();
      }
      return;
    }
    if (command.kind === "agent-github-settings") {
      // Every agent's GitHub account, and the shared agent account, are changed in Profile.
      context.navigate("profile", { hash: "#settings-profile-github-connections" });
      return;
    }
    if (command.kind === "sidebar") {
      this.host.desktopNavigationExpanded = false;
      context.navigation.update({ navCollapsed: !command.visible });
      return;
    }
    if (command.kind === "panel") {
      const sessionKey =
        commandParams.sessionKey ??
        (command.panel === "portal" || command.panel === "plugin"
          ? this.host.activeSessionKey
          : undefined);
      if (
        sessionKey &&
        (!areUiSessionKeysEquivalent(sessionKey, this.host.activeSessionKey) ||
          !isSessionRouteId(this.host.routeState.routeId) ||
          (command.panel === "plugin" &&
            commandParams.agentId !== undefined &&
            commandParams.agentId !== context.agentSelection.state.selectedId))
      ) {
        return; // Background panel requests must not steal navigation or replay on return.
      }
      const panelEvent = new CustomEvent(
        {
          terminal: TERMINAL_PANEL_TOGGLE_EVENT,
          browser: BROWSER_PANEL_TOGGLE_EVENT,
          desktop: DESKTOP_PANEL_TOGGLE_EVENT,
          portal: PORTAL_PANEL_TOGGLE_EVENT,
          plugin: PLUGIN_PANEL_TOGGLE_EVENT,
        }[command.panel],
        {
          detail: {
            open: command.open,
            ...(command.panel === "portal" && commandParams.requestId
              ? { requestId: commandParams.requestId }
              : {}),
            ...(command.panel === "plugin"
              ? {
                  pluginId: command.pluginId,
                  panelId: command.panelId,
                  agentId: commandParams.agentId,
                }
              : {}),
            ...(sessionKey ? { sessionKey } : {}),
            ...(command.dock ? { dock: command.dock } : {}),
            ...(command.expanded !== undefined ? { expanded: command.expanded } : {}),
            ...(command.panel === "terminal" && command.terminalSessionId
              ? { terminalSessionId: command.terminalSessionId }
              : {}),
            ...("environmentId" in command && command.environmentId
              ? { environmentId: command.environmentId }
              : {}),
            ...("portalId" in command && command.portalId ? { portalId: command.portalId } : {}),
          },
        },
      );
      if (sessionKey) {
        rememberSessionPanelToggle(
          command.panel === "plugin"
            ? `plugin:${command.pluginId}/${command.panelId}`
            : command.panel,
          panelEvent,
        );
      }
      window.dispatchEvent(panelEvent);
      return;
    }

    const handled = !window.dispatchEvent(
      new CustomEvent(UI_COMMAND_EVENT, { detail: commandParams, cancelable: true }),
    );
    if (!handled && (command.kind === "navigate" || command.kind === "split")) {
      this.host.shellNavigation.selectChatSession(command.sessionKey, commandParams.agentId);
    }
  }

  scheduleAgentRosterRefresh(): void {
    // Config writes arrive in bursts; only the final authoritative roster snapshot matters.
    if (this.agentRosterRefreshTimer !== null) {
      globalThis.clearTimeout(this.agentRosterRefreshTimer);
    }
    this.agentRosterRefreshTimer = globalThis.setTimeout(() => {
      this.agentRosterRefreshTimer = null;
      void this.refreshAgentRoster();
    }, AGENT_ROSTER_REFRESH_DEBOUNCE_MS);
  }

  async refreshAgentRoster(): Promise<void> {
    const context = this.host.context;
    if (!context) {
      return;
    }
    const previous = context.agents.state.agentsList;
    const activeAgentId = context.agentSelection.state.selectedId;
    const next = await context.agents.refreshList();
    if (!next || this.host.context !== context) {
      return;
    }
    const previousAgents = previous?.agents ?? [];
    const nextById = new Map(next.agents.map((agent) => [agent.id, agent]));
    const invalidatedIds: string[] = [];
    const changedIds: string[] = [];
    for (const agent of previousAgents) {
      const replacement = nextById.get(agent.id);
      if (!replacement) {
        invalidatedIds.push(agent.id);
      } else if (JSON.stringify(replacement) !== JSON.stringify(agent)) {
        invalidatedIds.push(agent.id);
        changedIds.push(agent.id);
      }
    }
    if (invalidatedIds.length > 0) {
      context.agents.invalidateFiles(invalidatedIds);
      context.agentIdentity.invalidate(invalidatedIds);
    }
    if (changedIds.length > 0) {
      void context.agentIdentity.ensure(changedIds);
    }
    const nextIds = new Set(next.agents.map((agent) => agent.id));
    if (
      activeAgentId &&
      context.agentSelection.state.selectedId === activeAgentId &&
      next.agents.length > 0 &&
      !nextIds.has(activeAgentId)
    ) {
      context.agentSelection.set(next.defaultId, { background: true });
    }
  }

  synchronizeGateway(snapshot: ApplicationContext["gateway"]["snapshot"]): void {
    const previousPhase = this.previousGatewayPhase;
    this.previousGatewayPhase = snapshot.phase;
    this.updateGatewaySessionKey(snapshot);
    const context = this.host.context;
    this.host.shellNavigation.recoverDeletedActiveSession();
    if (snapshot.phase === "connected" && context) {
      const connectionBootstrap = context.connectionBootstrap;
      void this.ensureRuntimeConfig(snapshot, context.runtimeConfig, true);
      if (context.agents && !context.agents.state.agentsList) {
        void connectionBootstrap.run("agents", () =>
          this.ensureAgentsList(snapshot, context.agents),
        );
      }
      void connectionBootstrap.run("outbox", () => this.host.outboxStoreImport.load());
    } else {
      // A reconnect can retain the client; retire its completed preference read now.
      void this.ensureRuntimeConfig(snapshot, context?.runtimeConfig);
    }
    if (previousPhase !== "connected" && snapshot.phase === "connected") {
      i18n.retryPendingLocale();
    }
  }

  private isSettingsViewOpen(): boolean {
    const { context, routeState } = this.host;
    return Boolean(
      context &&
      (routeState.routeId === "settings" ||
        isSettingsTakeover(
          routeState.routeId,
          context.gateway.snapshot.hello?.controlUiTabs,
          routeState.location,
          context.basePath,
        )),
    );
  }

  ensureRuntimeConfig(
    snapshot: ApplicationContext["gateway"]["snapshot"],
    runtimeConfig = this.host.context?.runtimeConfig,
    background = false,
  ): Promise<void> {
    if (snapshot.phase !== "connected" || !snapshot.client || !runtimeConfig?.state.connected) {
      this.runtimeConfigClient = null;
      this.runtimeConfigProfileId = null;
      this.runtimeConfigReady = null;
      this.preferenceGeneration += 1;
      globalThis.clearTimeout(this.profileAppearanceSource?.retryTimer);
      this.profileAppearanceSource = null;
      return Promise.resolve();
    }
    if (awaitsDocumentProfile(snapshot, runtimeConfig.state.client?.gatewayUrl ?? "")) {
      // The authenticated document seed stays fenced until the profile is confirmed.
      // Do not race confirmation with a full config read; a failed identity read
      // exits this gate and still permits the unseeded connection fallback.
      return Promise.resolve();
    }
    const profileId = snapshot.selfUser?.id ?? null;
    if (
      this.runtimeConfigClient === snapshot.client &&
      this.runtimeConfigSource === runtimeConfig &&
      this.runtimeConfigProfileId === profileId
    ) {
      // Config readiness must not turn an unsuccessful profile read into a cache hit.
      if (this.host.context && this.profileAppearanceSource?.failed) {
        this.runtimeConfigReady = Promise.all([
          this.runtimeConfigReady,
          this.refreshProfileAppearancePrefs(this.host.context),
        ]).then(() => undefined);
      }
      return this.runtimeConfigReady ?? Promise.resolve();
    }
    this.runtimeConfigClient = snapshot.client;
    this.runtimeConfigSource = runtimeConfig;
    this.runtimeConfigProfileId = profileId;
    flushServerUiPrefs(runtimeConfig, {
      profileId,
      canWrite: hasOperatorWriteAccess(snapshot.hello?.auth ?? null),
      afterCommit: ({ needsRefresh, retainedLocal }) => {
        void this.reconcileCommittedServerUiPrefs(runtimeConfig, needsRefresh, retainedLocal);
      },
    });
    const context = this.host.context;
    const generation = ++this.preferenceGeneration;
    // Profile overrides and navigation do not depend on the operator config read.
    const profileReady = context ? this.refreshProfileAppearancePrefs(context) : Promise.resolve();
    const isCurrent = () =>
      this.host.context === context &&
      this.runtimeConfigClient === snapshot.client &&
      this.runtimeConfigSource === runtimeConfig &&
      this.runtimeConfigProfileId === profileId &&
      this.preferenceGeneration === generation;
    const client = snapshot.client;
    const ensureDisplay = () =>
      isCurrent() && (!background || this.isSettingsViewOpen())
        ? runtimeConfig.ensureDisplayLoaded()
        : Promise.resolve();
    const displayReady =
      runtimeConfig.state.bootstrapConfig || (background && !this.isSettingsViewOpen())
        ? Promise.resolve()
        : background && context
          ? context.connectionBootstrap.run(
              {},
              () => scheduleChatOptionalRead(client, ensureDisplay),
              { background: true },
            )
          : ensureDisplay();
    this.runtimeConfigReady = displayReady.then(async () => {
      if (!isCurrent()) {
        return;
      }
      await this.reconcileServerUiPrefs(runtimeConfig);
      await profileReady;
    });
    return this.runtimeConfigReady;
  }

  async ensureAgentsList(
    snapshot: ApplicationContext["gateway"]["snapshot"],
    agents = this.host.context?.agents,
  ): Promise<void> {
    if (snapshot.phase !== "connected" || !snapshot.client) {
      this.agentsListAttempt = null;
      return;
    }
    if (!agents || agents.state.agentsList) {
      return;
    }
    if (
      this.agentsListAttempt?.client === snapshot.client &&
      this.agentsListAttempt.source === agents
    ) {
      return;
    }
    const attempt = { client: snapshot.client, source: agents };
    this.agentsListAttempt = attempt;
    try {
      // Keep the guard through synchronous agent notifications. The capability
      // owns the result cache; a later navigation can try again after failure.
      await agents.ensureList();
    } finally {
      if (this.agentsListAttempt === attempt) {
        this.agentsListAttempt = null;
      }
    }
  }

  updateGatewaySessionKey(snapshot: {
    client: GatewayBrowserClient | null;
    sessionKey: string;
  }): void {
    const sessionKey = snapshot.sessionKey.trim();
    if (snapshot.client === this.sessionKeyClient && sessionKey === this.host.activeSessionKey) {
      return;
    }
    this.sessionKeyClient = snapshot.client;
    if (sessionKey) {
      this.host.activeSessionKey = sessionKey;
    }
  }

  private refreshProfileAppearancePrefs(
    context: ApplicationContext,
    force = false,
    retryAttempt = 0,
  ): Promise<void> {
    const { client, selfUser, phase, hello } = context.gateway.snapshot;
    const profileId = selfUser?.id;
    if (!profileId || phase !== "connected" || !client) {
      return Promise.resolve();
    }
    const runtimeConfig = context.runtimeConfig;
    const previous = this.profileAppearanceSource;
    const sameSource =
      previous?.client === client &&
      previous.profileId === profileId &&
      previous.runtimeConfig === runtimeConfig &&
      previous.generation === this.preferenceGeneration &&
      previous.invalidationId === profilePreferencesState.invalidationId;
    if (!force && sameSource && (!previous.failed || previous.retryTimer !== undefined)) {
      return previous.promise;
    }
    // Exhaustion stops automatic retries, not a later genuine synchronization.
    globalThis.clearTimeout(previous?.retryTimer);
    // Writes retire profile reads independently of the config snapshot's identity.
    const source: NonNullable<typeof this.profileAppearanceSource> = {
      client,
      profileId,
      runtimeConfig,
      invalidationId: profilePreferencesState.invalidationId,
      generation: this.preferenceGeneration,
      failed: false,
      retryAttempt: !force && sameSource ? previous.retryAttempt : retryAttempt,
      promise: Promise.resolve(),
    };
    this.profileAppearanceSource = source;
    const scope = context.gateway.connection.gatewayUrl;
    const sourceClient = runtimeConfig.state.client;
    const generation = this.preferenceGeneration;
    const remainsCurrent = () =>
      this.host.context === context &&
      context.runtimeConfig === runtimeConfig &&
      runtimeConfig.state.client === sourceClient &&
      context.gateway.snapshot.client === client &&
      context.gateway.snapshot.phase === "connected" &&
      context.gateway.snapshot.hello === hello &&
      context.gateway.snapshot.selfUser?.id === profileId &&
      context.gateway.connection.gatewayUrl === scope &&
      this.profileAppearanceSource === source &&
      this.preferenceGeneration === generation;
    const retry = () => {
      source.failed = true;
      const delay = PROFILE_APPEARANCE_RETRY_DELAYS_MS[source.retryAttempt];
      if (delay === undefined || source.invalidationId !== profilePreferencesState.invalidationId) {
        return;
      }
      source.retryTimer = globalThis.setTimeout(() => {
        source.retryTimer = undefined;
        if (remainsCurrent()) {
          void this.refreshProfileAppearancePrefs(context, true, source.retryAttempt + 1);
        }
      }, delay);
    };
    source.promise = import("./server-prefs-reconcile.ts")
      .then(async (runtime) => {
        if (!remainsCurrent()) {
          return;
        }
        const pending = runtime.loadProfileAppearancePrefs(client, profileId, scope, {
          isCurrent: remainsCurrent,
        });
        // Read admission may adopt the profile identity before its first await.
        source.invalidationId = profilePreferencesState.invalidationId;
        const loaded = await pending;
        if (!remainsCurrent()) {
          return;
        }
        if (!loaded) {
          return retry();
        }
        const applied = runtime.applyServerUiPrefs(currentDisplayConfig(runtimeConfig.state), {
          profileId,
          scope,
          navigationConfirmed: true,
          onApplied: () => {
            if (remainsCurrent()) {
              context.theme.refresh({ notify: true });
            }
          },
          onThemeChanged: (theme) => {
            if (remainsCurrent()) {
              context.theme.recordServerSelection(theme, scope);
            }
          },
        });
        if (remainsCurrent()) {
          if (!applied) {
            context.theme.refresh({ notify: true });
          }
          // Readiness releases the shell and private-background descendants even
          // when the profile snapshot matches the browser mirror.
          this.host.invalidate();
        }
      })
      .catch((error: unknown) => {
        if (remainsCurrent()) {
          console.error("[gateway] profile preference refresh failed:", error);
          retry();
        }
      });
    return source.promise;
  }

  reset(): void {
    this.lastDeletedSessions = null;
    this.preferenceGeneration += 1;
    this.runtimeConfigReady = null;
    this.agentsListAttempt = null;
    this.sessionKeyClient = null;
    this.runtimeConfigClient = null;
    this.runtimeConfigSource = null;
    this.runtimeConfigProfileId = null;
    globalThis.clearTimeout(this.profileAppearanceSource?.retryTimer);
    this.profileAppearanceSource = null;
    this.previousGatewayPhase = null;
    if (this.agentRosterRefreshTimer !== null) {
      globalThis.clearTimeout(this.agentRosterRefreshTimer);
      this.agentRosterRefreshTimer = null;
    }
    resetServerUiPrefsSync();
  }

  dispose(): void {
    this.host.lastLocalePrefSignature = null;
    this.reset();
  }
}
