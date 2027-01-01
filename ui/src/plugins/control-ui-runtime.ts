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
import { pendingReconnectReply } from "../app/connection-bootstrap.ts";
import type { ApplicationContext } from "../app/context.ts";
import { pluginRecoveryAccountPrefix } from "../app/plugin-recovery-storage.ts";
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
import { publishNativePluginPages } from "./native-plugin-pages.ts";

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
  activation?: { landing?: PluginLanding };
  subscribers?: number;
  host: ControlUiHost;
};

const ACTIVATION_TIMEOUT_MS = 15_000;

export type PluginLanding = ReturnType<typeof import("./page-location.ts").pluginPageLocation> & {
  signal: AbortSignal;
};
type ReplacementSelection = { key: string; signal: AbortSignal };

export class ControlUiPluginRuntime implements ControlUiPluginCapability {
  private readonly inlineLabels = new Map<string, string>();
  readonly owners = new Map<string, ControlUiPluginOwner>();
  private readonly preloads = new ControlUiPluginAssetPreloads();
  readonly pluginDefaults = new Map<ControlUiSurface, ReplacementSelection>();
  readonly choices = new Map<
    ControlUiSurface,
    | ReplacementSelection
    | { key: string; signal: null; pluginId: string; deliveryIdentity: string }
    | null
  >();
  private readonly listeners = new Set<() => void>();
  private publicationRevision = 0;
  readonly loadingOwners = new Set<Omit<ControlUiPluginOwner, "host">>();
  private loadingCatalog: "pending" | Map<string, PluginControlUiModule> | null = null;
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
  private grantTimer: ReturnType<typeof setInterval> | null = null;
  private ungranted: PluginControlUiModule[] = [];

  pendingLanding?: PluginLanding;
  declare openPanelReference?: ControlUiPluginCapability["openPanelReference"];
  capabilityWarnings?: (owner: Omit<ControlUiPluginOwner, "host">) => PluginControlUiDiagnostic[];
  landing?: { page: AbortSignal; failure: AbortController };
  private pendingBuiltIn?: { account: string; surfaces: ControlUiSurface[] };

  constructor(
    private readonly getContext: () => ApplicationContext,
    public offerLanding?: (page: PluginLanding) => Promise<void>,
  ) {}

  get errors(): readonly PluginControlUiDiagnostic[] {
    const warnings = this.capabilityWarnings;
    return warnings
      ? [...this.diagnostics, ...[...this.owners.values(), ...this.loadingOwners].flatMap(warnings)]
      : [...this.diagnostics];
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

  start(): void {
    const context = this.getContext();
    const preload = () => {
      this.preloads.sync(context.config.current, context.resourceBasePath, (id, error) =>
        this.reportError(id, error),
      );
      if (
        this.ungranted.some(
          (descriptor) =>
            !controlUiPluginAssetGrantError(
              descriptor,
              context.config.current,
              context.resourceBasePath,
            ),
        )
      ) {
        void this.refresh(true);
      }
    };
    this.stops.push(
      this.subscribe(() => publishNativePluginPages(this)),
      context.config.subscribe(preload),
      context.gateway.subscribe(() => this.syncConnection()),
      context.gateway.subscribeEvents((event) => {
        if (event.event === "plugins.controlUi.changed" || event.event === "plugins.changed") {
          void this.refresh();
        }
      }),
    );
    preload();
    this.syncConnection();
  }

  private syncConnection(): void {
    const snapshot = this.getContext().gateway.snapshot;
    if (
      this.client &&
      this.client === snapshot.client &&
      snapshot.phase === "reconnecting" &&
      snapshot.hello &&
      !snapshot.accessLost
    ) {
      if (this.connectionId !== null) {
        this.connectionId = null;
        this.refreshGeneration += 1;
        this.cancelLoadingOwners();
      }
      return;
    }
    const client =
      !snapshot.accessLost &&
      canCallGatewayMethod(snapshot, "plugins.controlUi.list", "operator.read")
        ? snapshot.client
        : null;
    const connectionId =
      snapshot.phase === "connected" ? (snapshot.hello?.server?.connId ?? "") : null;
    const recoveryScope = readOfflineStorageScope({
      client,
      connected: snapshot.phase === "connected",
    });
    const previousScope = this.recoveryScope;
    if (
      client &&
      this.client === client &&
      this.connectionId !== connectionId &&
      (!previousScope || !recoveryScope || previousScope === recoveryScope)
    ) {
      this.connectionId = connectionId;
      this.recoveryScope = recoveryScope ?? previousScope;
      this.retireUnsubscribedOwners();
      this.reloadAfterReconnect(client);
      return;
    }
    this.recoveryScope =
      recoveryScope ?? (client && this.client === client ? previousScope : undefined);
    const sameConnection = this.client === client && this.connectionId === connectionId;
    const firstScopeDuringLoad =
      previousScope === undefined && this.loadingCatalog === "pending" && !this.hasPlugins;
    const retire =
      !sameConnection || (previousScope !== this.recoveryScope && !firstScopeDuringLoad);
    if (retire) {
      this.pendingLanding = undefined;
      if (this.client && (!sameConnection || previousScope)) {
        this.offerLanding = undefined;
      }
      if (this.client && previousScope) {
        this.pendingBuiltIn = {
          account: pluginRecoveryAccountPrefix(this.client.gatewayUrl, previousScope),
          surfaces: [...this.choices].flatMap(([surface, choice]) =>
            choice === null ? [surface] : [],
          ),
        };
      }
      this.retireOwners(sameConnection && previousScope === undefined);
    }
    if (this.pendingBuiltIn && client?.recoveryScopeReady) {
      if (
        recoveryScope &&
        this.pendingBuiltIn.account ===
          pluginRecoveryAccountPrefix(client.gatewayUrl, recoveryScope)
      ) {
        for (const surface of this.pendingBuiltIn.surfaces) {
          if (!this.choices.has(surface)) {
            this.choices.set(surface, null);
          }
        }
      }
      this.pendingBuiltIn = undefined;
    }
    if (!retire) {
      if (this.pendingLanding && client?.recoveryScopeReady) {
        this.publishLanding(this.pendingLanding);
      }
      return;
    }
    this.inlineLabels.clear();
    this.client = client;
    this.connectionId = connectionId;
    this.diagnostics = [];
    this.catalogStatus = snapshot.phase === "connected" && !client ? "complete" : "pending";
    this.publish();
    if (client) {
      const reuseBootstrap = this.firstConnection;
      this.firstConnection = false;
      if (reuseBootstrap) {
        void this.loadCatalog(true);
      } else {
        this.reloadAfterReconnect(client);
      }
    }
  }

  private reloadAfterReconnect(client: GatewayBrowserClient): void {
    const reply = pendingReconnectReply(client);
    if (!reply) {
      void this.loadCatalog(false);
      return;
    }
    const generation = this.refreshGeneration;
    void reply.then((resume) => {
      if (resume && this.refreshGeneration === generation && !this.disposed) {
        void this.refresh();
      }
    });
  }

  private retireUnsubscribedOwners(): void {
    let retired = false;
    for (const [id, owner] of this.owners) {
      if (!owner.subscribers) {
        this.holdChoices(id);
        this.owners.delete(id);
        this.disposeOwner(owner);
        retired = true;
      }
    }
    if (retired) {
      this.publish();
    }
  }

  refresh(reuseBootstrap = false): Promise<void> {
    this.pendingLanding = undefined;
    this.offerLanding = undefined;
    return this.loadCatalog(reuseBootstrap);
  }

  private async loadCatalog(reuseBootstrap: boolean): Promise<void> {
    const client = this.client;
    if (!client || this.disposed) {
      return;
    }
    const context = this.getContext();
    const generation = ++this.refreshGeneration;
    this.cancelLoadingOwners();
    this.catalogStatus = "pending";
    this.loadingCatalog = "pending";
    this.publish();
    const current = () =>
      !this.disposed && this.client === client && this.refreshGeneration === generation;
    try {
      const sameOrigin = hasSameOriginGatewayTransport(client.gatewayUrl);
      const [{ catalog, installed }, bootstrap] = await Promise.all([
        client.request<PluginsControlUiCatalog>("plugins.controlUi.list", {}).then((listed) => {
          const modules = new Map<string, PluginControlUiModule>();
          for (const descriptor of listed.plugins) {
            if (!modules.has(descriptor.pluginId)) {
              modules.set(descriptor.pluginId, descriptor);
            }
          }
          if (current()) {
            this.inlineLabels.clear();
            for (const view of listed.inlineViews ?? []) {
              this.inlineLabels.set(view.pluginId + "/" + view.id + "@" + view.version, view.label);
            }
            for (const [id, owner] of this.owners) {
              const next = modules.get(id);
              if (
                !next ||
                (owner.deliveryIdentity ?? "gateway") !== controlUiPluginDeliveryIdentity(next)
              ) {
                this.owners.delete(id);
                this.disposeOwner(owner);
              }
            }
            this.publish();
          }
          return { catalog: listed, installed: modules };
        }),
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
      this.diagnostics = catalog.diagnostics;
      this.catalogStatus = "complete";
      this.loadingCatalog = installed;
      this.publish();
      const reports: PluginControlUiActivation[] = [];
      this.ungranted = [];
      if (catalog.plugins.length) {
        const gatewayUrl = new URL(client.gatewayUrl, window.location.href);
        gatewayUrl.protocol = gatewayUrl.protocol.replace(/^ws/u, "http");
        for (const descriptor of catalog.plugins) {
          if (controlUiPluginDistribution(descriptor)) {
            continue;
          }
          const grantError = !sameOrigin
            ? `Native plugin UI requires the web app served by the connected Gateway. Open ${gatewayUrl.origin} and reconnect there.`
            : !bootstrap
              ? "Couldn’t authenticate native plugin assets. Reconnect and try again."
              : controlUiPluginAssetGrantError(descriptor, bootstrap, context.resourceBasePath);
          if (grantError) {
            installed.delete(descriptor.pluginId);
            if (sameOrigin) {
              this.ungranted.push(descriptor);
            }
            const error = new Error(grantError);
            this.reportError(descriptor.pluginId, error);
            reports.push({
              pluginId: descriptor.pluginId,
              revision: descriptor.revision,
              status: "failed",
              error: truncateUtf16Safe(grantError, 512),
            });
          }
        }
        if (bootstrap?.pluginAssetsRequireAuth) {
          this.startGrantRenewal();
        }
      }
      const activations = catalog.plugins
        .filter((descriptor) => installed.has(descriptor.pluginId))
        .map((descriptor) =>
          this.owners.get(descriptor.pluginId)?.descriptor.revision === descriptor.revision
            ? Promise.resolve({
                pluginId: descriptor.pluginId,
                revision: descriptor.revision,
                status: "activated" as const,
              })
            : this.activate(descriptor, client, current),
        );
      this.loadingCatalog = null;
      this.releaseUnavailableChoices();
      this.publish();
      for (const report of await Promise.all(activations)) {
        if (report) {
          reports.push(report);
        }
      }
      if (current()) {
        if (client.recoveryScopeReady) {
          this.offerLanding = undefined;
        }
        this.releaseUnavailableChoices();
      }
      this.publish();
      if (current() && reports.length) {
        try {
          await client.request("plugins.controlUi.report", { reports });
        } catch (failure) {
          if (current()) {
            const rejected = asNullableRecord(
              asNullableRecord(failure)?.details,
            )?.rejectedPluginIds;
            for (const report of reports) {
              if (!Array.isArray(rejected) || rejected.includes(report.pluginId)) {
                this.reportError(report.pluginId, failure);
              }
            }
          }
        }
      }
    } catch (error) {
      if (current()) {
        this.offerLanding = undefined;
        this.pendingLanding = undefined;
        if (this.loadingCatalog === "pending") {
          this.catalogStatus = "failed";
        }
        this.loadingCatalog = null;
        this.reportError("host", error);
        this.publish();
      }
    }
  }

  private cancelLoadingOwners(): void {
    for (const owner of this.loadingOwners) {
      this.disposeOwner(owner);
    }
    this.loadingOwners.clear();
  }

  private startGrantRenewal(): void {
    if (this.grantTimer !== null) {
      return;
    }
    this.grantTimer = setInterval(() => {
      if (this.client && (this.owners.size || this.ungranted.length)) {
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
        filePreviewRenderers: new Map(),
      },
      selections: new Map<ControlUiSurface, string | null>(),
      activation: {},
    };
    this.loadingOwners.add(owner);
    try {
      const styles: HTMLLinkElement[] = [];
      let install: (typeof import("./control-ui-loader.ts"))["installControlUiPlugin"] | undefined;
      const initialize = async (): Promise<ControlUiPluginOwner | undefined> => {
        const { initializeControlUiPlugin, installControlUiPlugin } =
          await import("./control-ui-loader.ts");
        install = installControlUiPlugin;
        return initializeControlUiPlugin(this.getContext, this, owner, styles, () =>
          this.disposeOwner(owner),
        );
      };
      const complete = await raceWithTimeout(
        racePromiseWithAbortSignal(initialize(), abort.signal),
        ACTIVATION_TIMEOUT_MS,
        () => {
          const message = i18n.t("pluginUi.activationTimedOut");
          throw new Error(
            message === "pluginUi.activationTimedOut"
              ? i18n.t("pluginUi.inlineUnavailable")
              : message,
          );
        },
      );
      if (!complete || !install || !current() || abort.signal.aborted) {
        this.disposeOwner(owner);
        return undefined;
      }
      install(this, complete, styles, client, current);
      return { pluginId: descriptor.pluginId, revision: descriptor.revision, status: "activated" };
    } catch (error) {
      this.loadingOwners.delete(owner);
      this.disposeOwner(owner);
      if (current()) {
        this.releaseUnavailableChoices();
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
    const selected = this.choices.has(surface)
      ? this.choices.get(surface)
      : this.pluginDefaults.get(surface);
    return this.registrations("replacements").find(
      (entry) =>
        entry.key === selected?.key &&
        entry.signal === selected.signal &&
        entry.value.surface === surface,
    );
  }

  selectReplacement(
    surface: ControlUiSurface,
    key: string | null,
    pluginSignal?: AbortSignal,
  ): void {
    if (key === null) {
      if (pluginSignal) {
        this.clearPluginDefault(surface, pluginSignal);
      }
      if (
        !pluginSignal ||
        (this.choices.has(surface) &&
          this.selectedReplacement(surface)?.host.signal === pluginSignal)
      ) {
        this.choices.set(surface, null);
      }
    } else {
      const replacement = this.registrations("replacements").find(
        (entry) => entry.key === key && entry.value.surface === surface,
      );
      if (!replacement) {
        throw new Error("The selected UI replacement is unavailable.");
      }
      const target = pluginSignal ? this.pluginDefaults : this.choices;
      target.set(surface, { key, signal: replacement.signal });
    }
    this.publish();
  }

  publishLanding(landing: PluginLanding): void {
    this.pendingLanding = undefined;
    const offer = this.offerLanding;
    this.offerLanding = undefined;
    if (offer && !landing.signal.aborted) {
      const failure = new AbortController();
      this.landing = { page: landing.signal, failure };
      void offer({
        ...landing,
        signal: failure.signal,
      }).catch((error: unknown) => this.reportError("host", error));
    }
  }

  reportError(pluginId: string, error: unknown, page?: AbortSignal): void {
    if (page && this.landing?.page === page) {
      this.landing.failure.abort();
    }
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

  publish(): void {
    this.publicationRevision += 1;
    for (const listener of this.listeners) {
      listener();
    }
  }

  disposeOwner(owner: Omit<ControlUiPluginOwner, "host">): void {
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

  private releaseUnavailableChoices(): void {
    for (const [surface, choice] of this.choices) {
      if (choice?.signal !== null) {
        continue;
      }
      const loading = [...this.loadingOwners].some(
        (owner) =>
          owner.descriptor.pluginId === choice.pluginId &&
          owner.deliveryIdentity === choice.deliveryIdentity,
      );
      if (!loading) {
        this.choices.delete(surface);
      }
    }
  }

  clearPluginDefault(surface: ControlUiSurface, pluginSignal: AbortSignal): void {
    const fallback = this.pluginDefaults.get(surface);
    if (
      fallback &&
      (!this.choices.has(surface) ||
        this.registrations("replacements").some(
          (entry) => entry.signal === fallback.signal && entry.host.signal === pluginSignal,
        ))
    ) {
      this.pluginDefaults.delete(surface);
    }
  }

  clearSelections(signal: AbortSignal): void {
    for (const active of [this.pluginDefaults, this.choices]) {
      for (const [surface, selection] of active) {
        if (selection?.signal === signal) {
          active.delete(surface);
        }
      }
    }
  }

  private holdChoices(pluginId?: string): void {
    for (const [surface, choice] of this.choices) {
      if (!choice) {
        continue;
      }
      const view = this.selectedReplacement(surface);
      if (pluginId !== undefined && view?.pluginId !== pluginId) {
        continue;
      }
      if (view) {
        this.choices.set(surface, {
          key: choice.key,
          signal: null,
          pluginId: view.pluginId,
          deliveryIdentity: this.owners.get(view.pluginId)?.deliveryIdentity ?? "gateway",
        });
      } else {
        this.choices.delete(surface);
      }
    }
  }

  private retireOwners(keepChoices = false): void {
    this.refreshGeneration += 1;
    this.catalogStatus = "pending";
    this.loadingCatalog = null;
    if (this.grantTimer !== null) {
      clearInterval(this.grantTimer);
      this.grantTimer = null;
    }
    const owners = [...this.owners.values(), ...this.loadingOwners];
    this.pluginDefaults.clear();
    if (keepChoices) {
      this.holdChoices();
    } else {
      this.choices.clear();
    }
    this.owners.clear();
    this.loadingOwners.clear();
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
