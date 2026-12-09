import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { racePromiseWithAbortSignal, raceWithTimeout } from "@openclaw/retry";
import type {
  PluginControlUiActivation,
  PluginControlUiDiagnostic,
  PluginControlUiModule,
  PluginsControlUiCatalog,
} from "../../../packages/gateway-protocol/src/schema/plugins.js";
import { CONTROL_UI_PLUGIN_AUTH_GRANT_TTL_MS } from "../../../src/gateway/control-ui-plugin-frame-contract.js";
import type {
  ControlUiSettingsPlacement,
  ControlUiChannelSettingsView,
  ControlUiSettingsView,
} from "../../../src/plugin-sdk/control-ui-settings.js";
import type {
  ControlUiDisposer,
  ControlUiHost,
  ControlUiReplacement,
  ControlUiSurface,
} from "../../../src/plugin-sdk/control-ui.js";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import { readOfflineStorageScope } from "../app/boot-record.ts";
import type { ApplicationContext } from "../app/context.ts";
import { hasSameOriginGatewayTransport } from "../dev-gateway.ts";
import { i18n } from "../i18n/lib/translate.ts";
import { formatUiError } from "../lib/format-error.ts";
import { canCallGatewayMethod } from "../lib/gateway-methods.ts";
import {
  controlUiPluginAssetGrantError,
  controlUiPluginDeliveryIdentity,
  controlUiPluginDistribution,
  ControlUiPluginAssetPreloads,
} from "./control-ui-assets.ts";
import type {
  ControlUiContributions,
  ControlUiPluginCapability,
  ControlUiRegistration,
  LoadedSettingsView,
} from "./control-ui-capability.ts";

export type ControlUiPluginOwner = {
  descriptor: PluginControlUiModule;
  deliveryIdentity?: string;
  client: GatewayBrowserClient;
  abort: AbortController;
  disposers: Set<ControlUiDisposer>;
  contributions: {
    [K in keyof ControlUiContributions]: Map<
      string,
      { value: ControlUiContributions[K]; signal: AbortSignal }
    >;
  };
  selections: Map<ControlUiSurface, string | null>;
  host: ControlUiHost;
};

const UI_CAPABILITY_BY_CONTRIBUTION = {
  pages: "page",
  navigation: "navigation",
  panels: "panel",
  actions: "action",
  accessories: "accessory",
  widgets: "widget",
  inlineViews: "inline",
  noticeViews: "inline",
  replacements: "replacement",
} as const satisfies Record<
  keyof ControlUiContributions,
  import("../../../packages/gateway-protocol/src/plugin-ui-capabilities.ts").PluginUiCapability
>;

const CONTRIBUTION_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const ACTIVATION_TIMEOUT_MS = 15_000;
const MAX_GRANT_RECOVERY_ATTEMPTS = 3;

type PendingGrantRecovery = {
  descriptor: PluginControlUiModule;
  client: GatewayBrowserClient;
  generation: number;
  diagnosticMessage: string;
  replacedDiagnostics: readonly PluginControlUiDiagnostic[];
  attempts: number;
  retrying: boolean;
};

export class ControlUiPluginRuntime implements ControlUiPluginCapability {
  private readonly inlineLabels = new Map<string, string>();
  private readonly owners = new Map<string, ControlUiPluginOwner>();
  private readonly preloads = new ControlUiPluginAssetPreloads();
  private readonly selected = new Map<ControlUiSurface, { key: string; signal: AbortSignal }>();
  private readonly listeners = new Set<() => void>();
  private publicationRevision = 0;
  private readonly loadingOwners = new Set<Omit<ControlUiPluginOwner, "host">>();
  private loadingCatalog: "pending" | Set<string> | null = null;
  private catalogStatus: "pending" | "complete" | "failed" = "pending";
  private readonly stops: ControlUiDisposer[] = [];
  private client: GatewayBrowserClient | null = null;
  private connectionId: string | null = null;
  private recoveryScope: string | undefined;
  private refreshGeneration = 0;
  private disposed = false;
  private readonly settingsLifetimes = new Set<AbortController>();
  private firstConnection = true;
  private diagnostics: PluginControlUiDiagnostic[] = [];
  private readonly pendingGrantRecoveries = new Map<string, PendingGrantRecovery>();
  private grantTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly getContext: () => ApplicationContext) {}

  get errors(): readonly PluginControlUiDiagnostic[] {
    // Warnings belong to live registrations, so ordinary catalog refreshes retain
    // them and retiring a contribution removes them without hiding activation errors.
    const warnings = [...this.owners.values(), ...this.loadingOwners].flatMap((owner) =>
      // SAFETY: the canonical mapping satisfies exactly the contribution registry keys.
      (Object.keys(UI_CAPABILITY_BY_CONTRIBUTION) as (keyof ControlUiContributions)[])
        .filter(
          (kind) =>
            owner.contributions[kind].size > 0 &&
            owner.descriptor.uiCapabilities &&
            !owner.descriptor.uiCapabilities.includes(UI_CAPABILITY_BY_CONTRIBUTION[kind]),
        )
        .map((kind) => ({
          pluginId: owner.descriptor.pluginId,
          message: `Registered UI capability "${UI_CAPABILITY_BY_CONTRIBUTION[kind]}" is missing from uiCapabilities in openclaw.plugin.json.`,
        })),
    );
    return [...this.diagnostics, ...warnings];
  }

  loadSettingsView(
    placement: ControlUiSettingsView["placement"],
    signal: AbortSignal,
  ): Promise<LoadedSettingsView<ControlUiSettingsView>>;
  loadSettingsView(
    placement: ControlUiChannelSettingsView["placement"],
    signal: AbortSignal,
  ): Promise<LoadedSettingsView<ControlUiChannelSettingsView>>;
  async loadSettingsView(placement: ControlUiSettingsPlacement, signal: AbortSignal) {
    const { loadPackagedSettingsView } = await import("./control-ui-settings-view.ts");
    if (this.disposed) {
      throw new Error("The plugin UI runtime has ended.");
    }
    return loadPackagedSettingsView(placement, signal, this.settingsLifetimes);
  }

  get hasPlugins(): boolean {
    return this.owners.size > 0 || this.loadingOwners.size > 0;
  }

  get revision(): number {
    return this.publicationRevision;
  }

  get registryStatus(): "pending" | "complete" | "failed" {
    if (this.catalogStatus === "failed") {
      return "failed";
    }
    return this.catalogStatus === "complete" &&
      this.loadingCatalog === null &&
      this.loadingOwners.size === 0
      ? "complete"
      : "pending";
  }

  inlineViewLabel(key: string): string | undefined {
    return this.inlineLabels.get(key);
  }

  isLoading(pluginId: string): boolean {
    return (
      this.loadingCatalog === "pending" ||
      this.loadingCatalog?.has(pluginId) === true ||
      [...this.loadingOwners].some((owner) => owner.descriptor.pluginId === pluginId)
    );
  }

  get canReload(): boolean {
    const snapshot = this.getContext().gateway.snapshot;
    return (
      !this.disposed && canCallGatewayMethod(snapshot, "plugins.controlUi.reload", "operator.admin")
    );
  }

  async reload(): Promise<void> {
    if (!this.canReload || !this.client) {
      throw new Error("Reloading plugin UI requires a connected operator with admin access.");
    }
    const client = this.client;
    const connectionId = this.connectionId;
    await client.request("plugins.controlUi.reload", {});
    if (this.disposed || this.client !== client || this.connectionId !== connectionId) {
      throw new Error("The connection changed while reloading plugin UI. Reconnect and retry.");
    }
    await this.refresh();
  }

  subscribe(listener: () => void): ControlUiDisposer {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  invalidate(owner: Omit<ControlUiPluginOwner, "host">): void {
    if (!this.isCurrent(owner)) {
      throw new Error("This plugin UI activation has ended.");
    }
    this.publish();
  }

  start(): void {
    const context = this.getContext();
    const syncConfig = () => {
      this.preloads.sync(context.config.current, context.resourceBasePath, (id, error) =>
        this.reportError(id, error),
      );
      this.recoverPendingGrantActivations();
    };
    // Owner publications drive asset preloads and revoke obsolete plugin activations synchronously.
    this.stops.push(
      context.config.subscribe(syncConfig),
      context.gateway.subscribe(() => this.syncConnection()),
      context.gateway.subscribeEvents((event) => {
        if (event.event === "plugins.controlUi.changed" || event.event === "plugins.changed") {
          void this.refresh();
        }
      }),
    );
    syncConfig();
    this.syncConnection();
  }

  private syncConnection(): void {
    const snapshot = this.getContext().gateway.snapshot;
    const client = canCallGatewayMethod(snapshot, "plugins.controlUi.list", "operator.read")
      ? snapshot.client
      : null;
    // Plugin generations can change while the server connection and UI owners survive.
    const connectionId =
      snapshot.phase === "connected" ? (snapshot.hello?.server?.connId ?? "") : null;
    const recoveryScope = readOfflineStorageScope({
      client,
      connected: snapshot.phase === "connected",
    });
    const recoveryChanged = this.recoveryScope !== recoveryScope;
    this.recoveryScope = recoveryScope;
    if (this.client === client && this.connectionId === connectionId && !recoveryChanged) {
      return;
    }
    this.retireOwners();
    this.inlineLabels.clear();
    this.client = client;
    this.connectionId = connectionId;
    this.diagnostics = [];
    this.catalogStatus = snapshot.phase === "connected" && !client ? "complete" : "pending";
    this.publish();
    if (client) {
      const reuseBootstrap = this.firstConnection;
      this.firstConnection = false;
      void this.refresh(reuseBootstrap);
    }
  }

  async refresh(reuseBootstrap = false): Promise<void> {
    const client = this.client;
    if (!client || this.disposed) {
      return;
    }
    const context = this.getContext();
    const generation = ++this.refreshGeneration;
    // Explicit reload supersedes pending activation even when a plugin's async
    // initializer never settles; retained host closures are revoked immediately.
    for (const owner of this.loadingOwners) {
      this.disposeOwner(owner);
    }
    this.loadingOwners.clear();
    this.pendingGrantRecoveries.clear();
    this.catalogStatus = "pending";
    this.loadingCatalog = "pending";
    this.inlineLabels.clear();
    this.publish();
    const current = () =>
      !this.disposed && this.client === client && this.refreshGeneration === generation;
    try {
      const sameOrigin = hasSameOriginGatewayTransport(client.gatewayUrl);
      const [catalog, bootstrap] = await Promise.all([
        client.request<PluginsControlUiCatalog>("plugins.controlUi.list", {}),
        sameOrigin
          ? context.config.refresh({
              ifNeeded: reuseBootstrap,
              signal: context.lifecycleAbortSignal,
            })
          : null,
      ]);
      if (!current()) {
        return;
      }
      for (const descriptor of catalog.inlineViews ?? []) {
        this.inlineLabels.set(
          descriptor.pluginId + "/" + descriptor.id + "@" + descriptor.version,
          descriptor.label,
        );
      }
      this.diagnostics = catalog.diagnostics;
      this.catalogStatus = "complete";
      const installed = new Set(catalog.plugins.map((plugin) => plugin.pluginId));
      this.loadingCatalog = installed;
      for (const [id, owner] of this.owners) {
        const next = catalog.plugins.find((descriptor) => descriptor.pluginId === id);
        if (
          !next ||
          (owner.deliveryIdentity ?? "gateway") !== controlUiPluginDeliveryIdentity(next)
        ) {
          this.owners.delete(id);
          this.disposeOwner(owner);
        }
      }
      this.publish();
      const reports: PluginControlUiActivation[] = [];
      const missingGrantRecoveries: PendingGrantRecovery[] = [];
      if (catalog.plugins.length) {
        const gatewayUrl = new URL(client.gatewayUrl, window.location.href);
        gatewayUrl.protocol = gatewayUrl.protocol.replace(/^ws/u, "http");
        const liveConfig = context.config.current;
        for (const descriptor of catalog.plugins) {
          if (controlUiPluginDistribution(descriptor)) {
            continue;
          }
          let grantError = !sameOrigin
            ? `Native plugin UI requires the web app served by the connected Gateway. Open ${gatewayUrl.origin} and reconnect there.`
            : !bootstrap
              ? "Couldn’t authenticate native plugin assets. Reconnect and try again."
              : controlUiPluginAssetGrantError(descriptor, bootstrap, context.resourceBasePath);
          if (
            grantError &&
            sameOrigin &&
            bootstrap &&
            liveConfig.pluginFrameGrants.length > 0 &&
            !controlUiPluginAssetGrantError(descriptor, liveConfig, context.resourceBasePath)
          ) {
            grantError = null;
          }
          if (grantError) {
            const isRecoverableGrantMiss =
              sameOrigin &&
              window.isSecureContext &&
              (!bootstrap || bootstrap.pluginAssetsRequireAuth);
            if (
              isRecoverableGrantMiss &&
              this.owners.get(descriptor.pluginId)?.descriptor.revision === descriptor.revision
            ) {
              continue;
            }
            const replacedDiagnostics = isRecoverableGrantMiss
              ? this.diagnostics.filter(
                  (entry) => entry.pluginId === descriptor.pluginId && entry.message !== grantError,
                )
              : [];
            installed.delete(descriptor.pluginId);
            const error = new Error(grantError);
            this.reportError(descriptor.pluginId, error);
            reports.push({
              pluginId: descriptor.pluginId,
              revision: descriptor.revision,
              status: "failed",
              error: truncateUtf16Safe(grantError, 512),
            });
            if (isRecoverableGrantMiss) {
              missingGrantRecoveries.push({
                descriptor,
                client,
                generation,
                diagnosticMessage: grantError,
                replacedDiagnostics,
                attempts: 0,
                retrying: false,
              });
            }
          }
        }
        if (sameOrigin && (bootstrap?.pluginAssetsRequireAuth ?? window.isSecureContext)) {
          this.startGrantRenewal();
        }
      }
      // Each plugin owns its deadline. A slow initializer must not prevent
      // unrelated plugins from becoming available or keep Reload pending.
      const activations = catalog.plugins
        .filter((descriptor) => installed.has(descriptor.pluginId))
        .map((descriptor) =>
          // A superseding refresh retains published owners whose receipt has not been sent yet.
          this.owners.get(descriptor.pluginId)?.descriptor.revision === descriptor.revision
            ? Promise.resolve({
                pluginId: descriptor.pluginId,
                revision: descriptor.revision,
                status: "activated" as const,
              })
            : this.activate(descriptor, client, current),
        );
      // Loading becomes activation-owned before awaiting peers, so a ready or
      // failed page never waits for another plugin's initializer.
      this.loadingCatalog = null;
      this.publish();
      for (const report of await Promise.all(activations)) {
        if (report) {
          reports.push(report);
        }
      }
      this.publish();
      await this.reportActivations(client, reports, current);
      if (current() && missingGrantRecoveries.length) {
        for (const pending of missingGrantRecoveries) {
          this.pendingGrantRecoveries.set(pending.descriptor.pluginId, pending);
        }
        this.recoverPendingGrantActivations();
      }
    } catch (error) {
      if (current()) {
        if (this.loadingCatalog === "pending") {
          this.catalogStatus = "failed";
        }
        this.loadingCatalog = null;
        this.reportError("host", error);
        this.publish();
      }
    }
  }

  private async reportActivations(
    client: GatewayBrowserClient,
    reports: PluginControlUiActivation[],
    current: () => boolean,
  ): Promise<void> {
    if (!current() || !reports.length) {
      return;
    }
    try {
      await client.request("plugins.controlUi.report", { reports });
    } catch (failure) {
      if (current()) {
        const rejected = asNullableRecord(asNullableRecord(failure)?.details)?.rejectedPluginIds;
        for (const report of reports) {
          if (!Array.isArray(rejected) || rejected.includes(report.pluginId)) {
            this.reportError(report.pluginId, failure);
          }
        }
      }
    }
  }

  private recoverPendingGrantActivations(): void {
    if (this.disposed || !this.client || this.pendingGrantRecoveries.size === 0) {
      return;
    }
    const context = this.getContext();
    const config = context.config.current;
    let startedAny = false;
    for (const [pluginId, pending] of this.pendingGrantRecoveries) {
      if (pending.retrying) {
        continue;
      }
      const current = () =>
        !this.disposed &&
        this.client === pending.client &&
        this.refreshGeneration === pending.generation;
      if (!current()) {
        if (this.pendingGrantRecoveries.get(pluginId) === pending) {
          this.pendingGrantRecoveries.delete(pluginId);
        }
        continue;
      }
      if (this.owners.get(pluginId)?.descriptor.revision === pending.descriptor.revision) {
        this.pendingGrantRecoveries.delete(pluginId);
        continue;
      }
      if (!hasSameOriginGatewayTransport(pending.client.gatewayUrl)) {
        this.pendingGrantRecoveries.delete(pluginId);
        continue;
      }
      if (controlUiPluginAssetGrantError(pending.descriptor, config, context.resourceBasePath)) {
        continue;
      }
      if (pending.attempts >= MAX_GRANT_RECOVERY_ATTEMPTS) {
        this.pendingGrantRecoveries.delete(pluginId);
        continue;
      }
      pending.retrying = true;
      pending.attempts += 1;
      startedAny = true;
      void this.activate(pending.descriptor, pending.client, current)
        .then(async (report) => {
          pending.retrying = false;
          if (!current()) {
            if (this.pendingGrantRecoveries.get(pluginId) === pending) {
              this.pendingGrantRecoveries.delete(pluginId);
            }
            return;
          }
          if (report?.status === "activated") {
            if (this.pendingGrantRecoveries.get(pluginId) === pending) {
              this.pendingGrantRecoveries.delete(pluginId);
            }
            if (
              this.clearRecoveredGrantDiagnostic(
                pluginId,
                pending.diagnosticMessage,
                pending.replacedDiagnostics,
              )
            ) {
              this.publish();
            }
            await this.reportActivations(pending.client, [report], current);
            return;
          }
          if (report?.status === "failed") {
            if (this.pendingGrantRecoveries.get(pluginId) === pending) {
              this.pendingGrantRecoveries.delete(pluginId);
            }
            await this.reportActivations(pending.client, [report], current);
            return;
          }
          if (
            pending.attempts >= MAX_GRANT_RECOVERY_ATTEMPTS &&
            this.pendingGrantRecoveries.get(pluginId) === pending
          ) {
            this.pendingGrantRecoveries.delete(pluginId);
          }
          this.publish();
        })
        .catch((error: unknown) => {
          pending.retrying = false;
          if (current()) {
            this.reportError(pluginId, error);
          }
        });
    }
    if (startedAny) {
      this.publish();
    }
  }

  private startGrantRenewal(): void {
    if (this.grantTimer !== null) {
      return;
    }
    this.grantTimer = setInterval(() => {
      if (this.client && (this.owners.size > 0 || this.pendingGrantRecoveries.size > 0)) {
        const context = this.getContext();
        void context.config
          .refresh({ signal: context.lifecycleAbortSignal })
          .catch((error: unknown) => this.reportError("host", error));
      }
    }, CONTROL_UI_PLUGIN_AUTH_GRANT_TTL_MS / 2);
  }

  private async activate(
    descriptor: PluginControlUiModule,
    client: GatewayBrowserClient,
    current: () => boolean,
  ): Promise<PluginControlUiActivation | undefined> {
    const abort = new AbortController();
    const owner: Omit<ControlUiPluginOwner, "host"> = {
      descriptor,
      deliveryIdentity: controlUiPluginDeliveryIdentity(descriptor),
      client,
      abort,
      disposers: new Set<ControlUiDisposer>(),
      contributions: {
        pages: new Map(),
        navigation: new Map(),
        panels: new Map(),
        actions: new Map(),
        replacements: new Map(),
        accessories: new Map(),
        widgets: new Map(),
        inlineViews: new Map(),
        noticeViews: new Map(),
      },
      selections: new Map<ControlUiSurface, string | null>(),
    };
    this.loadingOwners.add(owner);
    try {
      const styles: HTMLLinkElement[] = [];
      const initialize = async (): Promise<ControlUiPluginOwner | undefined> => {
        const { initializeControlUiPlugin } = await import("./control-ui-loader.ts");
        return initializeControlUiPlugin(this.getContext, this, owner, styles, () =>
          this.disposeOwner(owner),
        );
      };
      const complete = await raceWithTimeout(
        racePromiseWithAbortSignal(initialize(), abort.signal),
        ACTIVATION_TIMEOUT_MS,
        () => {
          const message = i18n.t("pluginUi.activationTimedOut");
          // A stalled loader has not registered its lazy copy; keep the deadline synchronous.
          throw new Error(
            message === "pluginUi.activationTimedOut"
              ? i18n.t("pluginUi.inlineUnavailable")
              : message,
          );
        },
      );
      if (!complete || !current() || abort.signal.aborted) {
        this.disposeOwner(owner);
        return undefined;
      }
      // Validate the whole staged selection before retiring a working activation.
      // A rejected revision must leave both its predecessor and the current choices intact.
      const selections = [...complete.selections].map(([surface, id]) => {
        if (id === null) {
          return [surface, null] as const;
        }
        const replacement = complete.contributions.replacements.get(id);
        if (replacement?.value.surface !== surface) {
          throw new Error("The selected UI replacement is unavailable.");
        }
        return [
          surface,
          { key: `${descriptor.pluginId}/${id}`, signal: replacement.signal },
        ] as const;
      });
      const previous = this.owners.get(descriptor.pluginId);
      // Publication completes activation before the catalog's receipts are sent.
      // A concurrent catalog refresh may revoke only owners still initializing.
      this.loadingOwners.delete(owner);
      this.owners.set(descriptor.pluginId, complete);
      // A successful revision can inherit a live choice. Retirement or reuse of
      // the same contribution ID alone must never resurrect a previous choice.
      if (previous) {
        for (const [surface, selection] of this.selected) {
          const id = selection.key.slice(descriptor.pluginId.length + 1);
          if (
            selection.signal.aborted ||
            selection.signal !== previous.contributions.replacements.get(id)?.signal
          ) {
            continue;
          }
          const replacement = complete.contributions.replacements.get(id);
          if (replacement?.value.surface === surface) {
            this.selected.set(surface, { key: selection.key, signal: replacement.signal });
          } else {
            this.selected.delete(surface);
          }
        }
      }
      for (const [surface, selection] of selections) {
        if (selection === null) {
          this.selected.delete(surface);
        } else {
          this.selected.set(surface, selection);
        }
      }
      for (const link of styles) {
        link.media = "all";
      }
      if (previous) {
        this.disposeOwner(previous);
      }
      this.publish();
      return { pluginId: descriptor.pluginId, revision: descriptor.revision, status: "activated" };
    } catch (error) {
      this.loadingOwners.delete(owner);
      this.disposeOwner(owner);
      if (current()) {
        this.reportError(descriptor.pluginId, error);
        this.publish();
        return {
          pluginId: descriptor.pluginId,
          revision: descriptor.revision,
          status: "failed",
          error: truncateUtf16Safe(formatUiError(error, "Plugin UI activation failed."), 512),
        };
      }
    } finally {
      this.loadingOwners.delete(owner);
    }
    return undefined;
  }

  isCurrent(owner: Omit<ControlUiPluginOwner, "host">): boolean {
    return !this.disposed && !owner.abort.signal.aborted && this.client === owner.client;
  }

  register<K extends keyof ControlUiContributions>(
    owner: Omit<ControlUiPluginOwner, "host">,
    kind: K,
    value: ControlUiContributions[K],
    registrationId = value.id,
  ): ControlUiDisposer {
    if (!this.isCurrent(owner)) {
      throw new Error("This plugin UI activation has ended.");
    }
    const entries = owner.contributions[kind];
    // A disposer owns the registered ID even if the plugin later mutates its definition.
    const id = registrationId;
    if (!CONTRIBUTION_ID.test(value.id) || entries.has(id)) {
      throw new Error(`Invalid or duplicate plugin UI contribution: ${id}`);
    }
    const abort = new AbortController();
    const entry = { value, signal: AbortSignal.any([owner.abort.signal, abort.signal]) };
    entries.set(id, entry);
    const dispose = () => {
      // Reusing the same definition must not revive an earlier disposer.
      if (!owner.disposers.delete(dispose)) {
        return;
      }
      entries.delete(id);
      if (kind === "replacements") {
        for (const [surface, selectedId] of owner.selections) {
          if (selectedId === id) {
            owner.selections.delete(surface);
          }
        }
        this.clearSelections(entry.signal);
      }
      abort.abort();
      this.publish();
    };
    owner.disposers.add(dispose);
    // Listeners may retire or replace the activation during this publication.
    // Its registration and cleanup must already have the same owner.
    this.publish();
    return dispose;
  }

  registrations<K extends keyof ControlUiContributions>(
    kind: K,
  ): ControlUiRegistration<ControlUiContributions[K]>[] {
    const values: ControlUiRegistration<ControlUiContributions[K]>[] = [];
    for (const owner of this.owners.values()) {
      for (const [id, entry] of owner.contributions[kind]) {
        if (
          (kind === "inlineViews" || kind === "noticeViews") &&
          !this.inlineLabels.has(owner.descriptor.pluginId + "/" + id)
        ) {
          continue;
        }
        values.push({
          key: `${owner.descriptor.pluginId}/${id}`,
          pluginId: owner.descriptor.pluginId,
          pluginName: owner.descriptor.name,
          value: entry.value,
          ...(kind === "panels" && owner.descriptor.panelIcon
            ? { panelIcon: owner.descriptor.panelIcon }
            : {}),
          ...(kind === "navigation" && owner.descriptor.navigationIcon
            ? { navigationIcon: owner.descriptor.navigationIcon }
            : {}),
          host: owner.host,
          signal: entry.signal,
        });
      }
    }
    return values.toSorted((a, b) => a.key.localeCompare(b.key));
  }

  selectedReplacement(
    surface: ControlUiSurface,
  ): ControlUiRegistration<ControlUiReplacement> | undefined {
    const selected = this.selected.get(surface);
    return this.registrations("replacements").find(
      (entry) =>
        entry.key === selected?.key &&
        entry.signal === selected.signal &&
        entry.value.surface === surface,
    );
  }

  selectReplacement(surface: ControlUiSurface, key: string | null): void {
    if (key === null) {
      this.selected.delete(surface);
    } else {
      const replacement = this.registrations("replacements").find(
        (entry) => entry.key === key && entry.value.surface === surface,
      );
      if (!replacement) {
        throw new Error("The selected UI replacement is unavailable.");
      }
      this.selected.set(surface, { key, signal: replacement.signal });
    }
    this.publish();
  }

  reportError(pluginId: string, error: unknown): void {
    const message = formatUiError(error, "Plugin UI failed.");
    if (
      this.diagnostics.some((entry) => entry.pluginId === pluginId && entry.message === message)
    ) {
      return;
    }
    this.diagnostics = [
      ...this.diagnostics.filter((entry) => entry.pluginId !== pluginId),
      {
        pluginId,
        message,
      },
    ].slice(-20);
    this.publish();
  }

  private clearRecoveredGrantDiagnostic(
    pluginId: string,
    message: string,
    replacedDiagnostics: readonly PluginControlUiDiagnostic[],
  ): boolean {
    const index = this.diagnostics.findIndex(
      (entry) => entry.pluginId === pluginId && entry.message === message,
    );
    if (index === -1) {
      return false;
    }
    const next = this.diagnostics.filter((_, entryIndex) => entryIndex !== index);
    for (const restored of replacedDiagnostics) {
      if (
        !next.some(
          (entry) => entry.pluginId === restored.pluginId && entry.message === restored.message,
        )
      ) {
        next.push(restored);
      }
    }
    this.diagnostics = next.slice(-20);
    return true;
  }

  private publish(): void {
    this.publicationRevision += 1;
    for (const listener of this.listeners) {
      listener();
    }
  }

  private disposeOwner(owner: Omit<ControlUiPluginOwner, "host">): void {
    for (const { signal } of owner.contributions.replacements.values()) {
      this.clearSelections(signal);
    }
    owner.abort.abort();
    for (const dispose of [...owner.disposers].toReversed()) {
      try {
        dispose();
      } catch (error) {
        this.reportError(owner.descriptor.pluginId, error);
      }
    }
    owner.disposers.clear();
  }

  private clearSelections(signal: AbortSignal): void {
    for (const [surface, selection] of this.selected) {
      if (selection.signal === signal) {
        this.selected.delete(surface);
      }
    }
  }

  private retireOwners(): void {
    this.refreshGeneration += 1;
    this.catalogStatus = "pending";
    this.loadingCatalog = null;
    if (this.grantTimer !== null) {
      clearInterval(this.grantTimer);
      this.grantTimer = null;
    }
    const owners = [...this.owners.values(), ...this.loadingOwners];
    this.owners.clear();
    this.loadingOwners.clear();
    this.pendingGrantRecoveries.clear();
    for (const owner of owners) {
      this.disposeOwner(owner);
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const owner of this.settingsLifetimes) {
      owner.abort();
    }
    this.preloads.dispose();
    this.retireOwners();
    for (const stop of this.stops) {
      stop();
    }
    this.stops.length = 0;
    this.listeners.clear();
  }
}
