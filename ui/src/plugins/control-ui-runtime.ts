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
import { gatewayPresentationScope } from "../app/gateway-presentation-scope.ts";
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

export type PluginLanding = ReturnType<typeof import("./page-location.ts").pluginPageLocation> & {
  signal: AbortSignal;
};
type ReplacementSelection = { key: string; signal: AbortSignal };

export class ControlUiPluginRuntime implements ControlUiPluginCapability {
  private readonly inlineLabels = new Map<string, string>();
  private readonly owners = new Map<string, ControlUiPluginOwner>();
  private readonly preloads = new ControlUiPluginAssetPreloads();
  private readonly pluginDefaults = new Map<ControlUiSurface, ReplacementSelection>();
  private readonly choices = new Map<
    ControlUiSurface,
    | ReplacementSelection
    | { key: string; signal: null; pluginId: string; deliveryIdentity: string }
    | null
  >();
  private readonly listeners = new Set<() => void>();
  private publicationRevision = 0;
  private readonly loadingOwners = new Set<Omit<ControlUiPluginOwner, "host">>();
  private loadingCatalog: "pending" | Map<string, PluginControlUiModule> | null = null;
  private catalogStatus: "pending" | "complete" | "failed" = "pending";
  private readonly stops: ControlUiDisposer[] = [];
  private client: GatewayBrowserClient | null = null;
  private connectionId: string | null = null;
  private recoveryScope: string | undefined;
  private presentationKey: number | undefined;
  private refreshGeneration = 0;
  private disposed = false;
  private readonly settingsLifetimes = new Set<AbortController>();
  private firstConnection = true;
  private diagnostics: PluginControlUiDiagnostic[] = [];
  private grantTimer: ReturnType<typeof setInterval> | null = null;
  private ungranted: PluginControlUiModule[] = [];

  private pendingLanding?: PluginLanding;
  private landing?: { page: AbortSignal; failure: AbortController };
  private pendingBuiltIn?: { account: string; surfaces: ControlUiSurface[] };

  constructor(
    private readonly getContext: () => ApplicationContext,
    private offerLanding?: (page: PluginLanding) => Promise<void>,
  ) {}

  get errors(): readonly PluginControlUiDiagnostic[] {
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
    const { gateway } = this.getContext();
    const snapshot = gateway.snapshot;
    const presentationKey = gatewayPresentationScope(gateway).key;
    const samePerson = this.presentationKey === presentationKey;
    this.presentationKey = presentationKey;
    if (
      samePerson &&
      this.client &&
      this.client === snapshot.client &&
      (snapshot.phase === "connecting" || snapshot.phase === "reconnecting")
    ) {
      return;
    }
    const client = canCallGatewayMethod(snapshot, "plugins.controlUi.list", "operator.read")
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
      samePerson &&
      client &&
      this.client === client &&
      this.connectionId !== connectionId &&
      (!previousScope || !recoveryScope || previousScope === recoveryScope)
    ) {
      this.connectionId = connectionId;
      this.recoveryScope = recoveryScope ?? previousScope;
      this.reloadAfterReconnect(client);
      return;
    }
    this.recoveryScope = recoveryScope ?? (samePerson && client ? previousScope : undefined);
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
    for (const owner of this.loadingOwners) {
      this.disposeOwner(owner);
    }
    this.loadingOwners.clear();
    this.catalogStatus = "pending";
    this.loadingCatalog = "pending";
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
      this.inlineLabels.clear();
      for (const descriptor of catalog.inlineViews ?? []) {
        this.inlineLabels.set(
          descriptor.pluginId + "/" + descriptor.id + "@" + descriptor.version,
          descriptor.label,
        );
      }
      this.diagnostics = catalog.diagnostics;
      this.catalogStatus = "complete";
      const installed = new Map<string, PluginControlUiModule>();
      for (const descriptor of catalog.plugins) {
        const { pluginId } = descriptor;
        if (!installed.has(pluginId)) {
          installed.set(pluginId, descriptor);
        }
      }
      this.loadingCatalog = installed;
      for (const [id, owner] of this.owners) {
        const next = installed.get(id);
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
      },
      selections: new Map<ControlUiSurface, string | null>(),
      activation: {},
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
      const landing = complete.activation?.landing;
      delete complete.activation;
      const previous = this.owners.get(descriptor.pluginId);
      this.loadingOwners.delete(owner);
      this.owners.set(descriptor.pluginId, complete);
      if (previous) {
        for (const active of [this.pluginDefaults, this.choices]) {
          for (const [surface, selection] of active) {
            if (!selection?.signal || selection.signal.aborted) {
              continue;
            }
            const id = selection.key.slice(descriptor.pluginId.length + 1);
            if (selection.signal !== previous.contributions.replacements.get(id)?.signal) {
              continue;
            }
            const replacement = complete.contributions.replacements.get(id);
            if (
              previous.deliveryIdentity === complete.deliveryIdentity &&
              replacement?.value.surface === surface
            ) {
              active.set(surface, { key: selection.key, signal: replacement.signal });
            } else {
              active.delete(surface);
            }
          }
        }
      }
      for (const [surface, choice] of this.choices) {
        if (
          choice?.signal !== null ||
          choice.pluginId !== descriptor.pluginId ||
          choice.deliveryIdentity !== complete.deliveryIdentity
        ) {
          continue;
        }
        const id = choice.key.slice(descriptor.pluginId.length + 1);
        const replacement = complete.contributions.replacements.get(id);
        if (replacement?.value.surface === surface) {
          this.choices.set(surface, { key: choice.key, signal: replacement.signal });
        } else {
          this.choices.delete(surface);
        }
      }
      for (const [surface, selection] of selections) {
        if (selection === null) {
          this.clearPluginDefault(surface, complete.abort.signal);
        } else {
          this.pluginDefaults.set(surface, selection);
        }
      }
      for (const link of styles) {
        link.media = "all";
      }
      if (previous) {
        this.disposeOwner(previous);
      }
      this.publish();
      if (landing && current() && this.offerLanding && !landing.signal.aborted) {
        if (client.recoveryScopeReady) {
          this.publishLanding(landing);
        } else {
          this.pendingLanding ??= landing;
        }
      }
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
    const id = registrationId;
    if (!CONTRIBUTION_ID.test(value.id) || entries.has(id)) {
      throw new Error(`Invalid or duplicate plugin UI contribution: ${id}`);
    }
    const abort = new AbortController();
    const entry = { value, signal: AbortSignal.any([owner.abort.signal, abort.signal]) };
    entries.set(id, entry);
    const dispose = () => {
      if (!owner.disposers.delete(dispose)) {
        return;
      }
      entries.delete(id);
      if (this.landing?.page === entry.signal) {
        const next = this.owners.get(owner.descriptor.pluginId)?.contributions.pages.get(id);
        if (next) {
          this.landing.page = next.signal;
        } else {
          this.landing.failure.abort();
        }
      }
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

  private publishLanding(landing: PluginLanding): void {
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

  private clearPluginDefault(surface: ControlUiSurface, pluginSignal: AbortSignal): void {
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

  private clearSelections(signal: AbortSignal): void {
    for (const active of [this.pluginDefaults, this.choices]) {
      for (const [surface, selection] of active) {
        if (selection?.signal === signal) {
          active.delete(surface);
        }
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
      for (const [surface, choice] of this.choices) {
        if (!choice) {
          continue;
        }
        const view = this.selectedReplacement(surface);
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
