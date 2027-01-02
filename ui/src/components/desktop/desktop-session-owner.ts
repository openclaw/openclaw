import type {
  DesktopAvailability,
  DesktopSource,
  EnvironmentSummary,
} from "@openclaw/gateway-protocol";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { t } from "../../i18n/index.ts";
import { readSessionChangedEvent } from "../../lib/sessions/reconcile.ts";
import type { SessionCapability } from "../../lib/sessions/session-capability.ts";
import { areUiSessionKeysEquivalent } from "../../lib/sessions/session-key.ts";
import {
  loadDesktopEnvironments,
  requestDesktopEnvironments,
  sandboxDesktopSource,
  type DesktopTargetResolution,
} from "./desktop-inventory.ts";
import {
  resolveChatPaneDesktopTarget,
  sameDesktopTarget,
  type DesktopTarget,
} from "./desktop-source.ts";

type DesktopSessionContext = {
  isConnected: boolean;
  client: GatewayBrowserClient | null;
  sessions: Pick<SessionCapability, "describe"> | undefined;
  available: boolean;
  documentMode: boolean;
  embedded: boolean;
  requestedSource: DesktopTarget;
  sessionKey: string | null;
  sessionAgentId?: string;
  suppliedEnvironments: readonly EnvironmentSummary[] | null;
};

type NodeAvailability = {
  client: GatewayBrowserClient;
  nodeId: string;
  availability: DesktopAvailability | undefined;
};

type DesktopInventory = Awaited<ReturnType<typeof loadDesktopEnvironments>>;
type DesktopStartup = {
  load: () => Promise<DesktopInventory>;
  isCurrent: () => boolean;
  resolve: (inventory: DesktopInventory) => void;
  reject: (error: unknown) => void;
  busy: boolean;
};

type SessionStatus = {
  sandboxBrowser?: {
    sessionId: string;
    environment: EnvironmentSummary;
    unavailableReason?: string;
  };
} & (
  | { attachment: null }
  | { attachment: { sessionId: string }; closed: boolean; environment: EnvironmentSummary }
);

function readSessionStatus(
  client: GatewayBrowserClient,
  { sessionKey, agentId }: { sessionKey: string; agentId?: string },
  options: { includeSandboxBrowser?: true } = {},
) {
  return client.request<SessionStatus>("environments.session.status", {
    sessionKey,
    agentId,
    ...options,
  });
}

function attachedEnvironment(status: SessionStatus): EnvironmentSummary | undefined {
  return status.attachment !== null && !status.closed ? status.environment : undefined;
}

function sandboxEnvironment(
  { sandboxBrowser }: SessionStatus,
  sessionId: string,
): EnvironmentSummary | undefined {
  return sandboxBrowser?.sessionId === sessionId ? sandboxBrowser.environment : undefined;
}

async function findSandboxBrowser(
  client: GatewayBrowserClient,
  session: Extract<DesktopTarget, object>,
): Promise<EnvironmentSummary | undefined> {
  const status = await readSessionStatus(client, session, { includeSandboxBrowser: true });
  return sandboxEnvironment(status, session.sessionId);
}

export class DesktopSessionOwner {
  private refreshId = 0;
  private desktopSource: NodeAvailability | null = null;
  private availabilitySnapshot: NodeAvailability | null = null;
  private startup: DesktopStartup | undefined;
  startupEnvironment: EnvironmentSummary | undefined;
  private startupTimer: ReturnType<typeof globalThis.setInterval> | undefined;

  constructor(
    private readonly context: DesktopSessionContext,
    private readonly notify: () => void,
    private readonly currentTarget: () => string | null,
    private readonly onTargetChange: (target: string | null | undefined) => void,
    private readonly onInventoryChange: () => void,
    private readonly requestedAvailabilityTarget: () => string | null,
    private readonly onTargetError: (error: unknown) => void,
  ) {}

  subscribe(client: GatewayBrowserClient): () => void {
    return client.addEventListener((event) => {
      if (!this.context.isConnected || !this.context.available || client !== this.context.client) {
        return;
      }
      if (event.event === "node.runnerInventory.changed") {
        const payload = event.payload;
        if (isRecord(payload) && typeof payload.nodeId === "string" && payload.nodeId.length > 0) {
          if (this.availabilityTarget === `node:${payload.nodeId}`) {
            void this.refreshDesktopAvailability(payload.nodeId);
          } else {
            this.onInventoryChange();
          }
        }
        return;
      }
      if (
        event.event === "presence" ||
        event.event === "node.pair.resolved" ||
        event.event === "config.changed"
      ) {
        this.onInventoryChange();
        return;
      }
      const changed =
        this.context.documentMode &&
        this.context.sessionKey !== null &&
        this.context.requestedSource === null &&
        event.event === "sessions.changed" &&
        !(isRecord(event.payload) && event.payload.phase === "message")
          ? readSessionChangedEvent(event.payload)
          : null;
      if (changed && areUiSessionKeysEquivalent(changed.key, this.context.sessionKey)) {
        const resolution = this.resolveTarget();
        if (resolution) {
          void resolution
            .read()
            .then(({ target: source, findOtherSource, notice }) => {
              const target = source && typeof source === "object" ? source.id : source;
              const current = this.currentTarget();
              if (
                resolution.isCurrent() &&
                target !== undefined &&
                (target === null || target !== current) &&
                !(target === "gateway" && current && sandboxDesktopSource(current))
              ) {
                this.onTargetChange(findOtherSource || notice ? undefined : target);
              }
            })
            .catch((error: unknown) => {
              if (resolution.isCurrent()) {
                this.onTargetError(error);
              }
            });
        }
      }
    });
  }

  invalidate(): void {
    this.refreshId += 1;
    this.stopStartup()?.resolve(undefined);
  }

  private stopStartup(): DesktopStartup | undefined {
    globalThis.clearInterval(this.startupTimer);
    this.startupTimer = undefined;
    const startup = this.startup;
    this.startup = undefined;
    if (this.startupEnvironment) {
      this.startupEnvironment = undefined;
      this.notify();
    }
    return startup;
  }

  private async refreshStartup(): Promise<void> {
    const startup = this.startup;
    if (!startup || startup.busy) {
      return;
    }
    if (!startup.isCurrent()) {
      this.stopStartup()?.resolve(undefined);
      return;
    }
    startup.busy = true;
    try {
      const inventory = await startup.load();
      if (this.startup !== startup) {
        return;
      }
      if (!startup.isCurrent() || !inventory?.pendingSource) {
        this.stopStartup()?.resolve(startup.isCurrent() ? inventory : undefined);
      } else {
        this.startupEnvironment = inventory.environments.find(
          (environment) => environment.id === inventory.pendingSource,
        );
        this.notify();
      }
    } catch (error) {
      if (this.startup === startup) {
        this.stopStartup()?.reject(error);
      }
    } finally {
      startup.busy = false;
    }
  }

  private async waitForStartup(
    load: DesktopStartup["load"],
    isCurrent: () => boolean,
  ): Promise<DesktopInventory> {
    const inventory = await load();
    if (!isCurrent()) {
      return undefined;
    }
    if (!inventory?.pendingSource) {
      return inventory;
    }
    return await new Promise<DesktopInventory>((resolve, reject) => {
      this.startupEnvironment = inventory.environments.find(
        (environment) => environment.id === inventory.pendingSource,
      );
      this.notify();
      this.startup = { load, isCurrent, resolve, reject, busy: false };
      this.startupTimer = globalThis.setInterval(() => void this.refreshStartup(), 2_000);
    });
  }

  loadInventory(options: {
    automatic: boolean;
    target: string | null | undefined;
    refresh?: boolean;
    isCurrent: () => boolean;
  }) {
    this.invalidate();
    const client = this.context.client;
    const resolution = options.automatic
      ? this.resolveTarget(options.target, options.refresh)
      : { read: async () => this.describeSource(client, options.target), isCurrent: () => true };
    const isCurrent = () =>
      this.context.isConnected &&
      this.context.available &&
      client === this.context.client &&
      options.isCurrent() &&
      resolution?.isCurrent() === true;
    return {
      isCurrent,
      result:
        client && resolution
          ? this.waitForStartup(
              () =>
                loadDesktopEnvironments(client, {
                  resolution: resolution.read(),
                  isCurrent,
                  recoverToPicker: this.context.documentMode && !this.context.embedded,
                }),
              isCurrent,
            )
          : Promise.resolve(undefined),
    };
  }

  setDesktopSource(source: DesktopSource, availability: DesktopAvailability | undefined): void {
    const client = this.context.client;
    const previous = this.desktopSource;
    if (
      previous &&
      (previous.client !== client || source.kind !== "node" || previous.nodeId !== source.nodeId)
    ) {
      this.clearDesktopSource();
    }
    this.desktopSource =
      client && source.kind === "node" ? { client, nodeId: source.nodeId, availability } : null;
  }

  clearDesktopSource(): void {
    this.desktopSource = null;
    this.availabilitySnapshot = null;
  }

  get desktopAvailability(): DesktopAvailability | undefined {
    const source = this.desktopSource;
    if (!source || source.client !== this.context.client) {
      return undefined;
    }
    const snapshot = this.availabilitySnapshot;
    return snapshot?.client === source.client && snapshot.nodeId === source.nodeId
      ? snapshot.availability
      : source.availability;
  }

  private get availabilityTarget(): string | null {
    if (this.desktopSource && this.desktopSource.client !== this.context.client) {
      return null;
    }
    return this.requestedAvailabilityTarget();
  }

  private async refreshDesktopAvailability(nodeId: string): Promise<void> {
    const { client } = this.context;
    if (!client) {
      return;
    }
    const environmentId = `node:${nodeId}`;
    const isCurrent = () =>
      this.context.isConnected &&
      this.context.available &&
      client === this.context.client &&
      environmentId === this.availabilityTarget;
    try {
      const environment = await client.request<EnvironmentSummary>("environments.status", {
        environmentId,
      });
      if (!isCurrent()) {
        return;
      }
      if (environment.id !== environmentId) {
        throw new Error("Desktop status returned a different environment");
      }
      this.availabilitySnapshot = { client, nodeId, availability: environment.desktopAvailability };
      this.notify();
    } catch {
      if (isCurrent() && this.desktopAvailability) {
        this.availabilitySnapshot = { client, nodeId, availability: { state: "unknown" } };
        this.notify();
      }
    }
  }

  private describeSource(
    client: GatewayBrowserClient | null,
    target: string | null | undefined,
  ): DesktopTargetResolution {
    const { requestedSource } = this.context;
    const sandbox = target ? sandboxDesktopSource(target) : undefined;
    if (client && sandbox) {
      const findOtherSource = async () => {
        const attached = attachedEnvironment(await readSessionStatus(client, sandbox));
        const primary = attached ?? (await requestDesktopEnvironments(client, "gateway"))[0];
        return primary?.desktop && primary.status === "available" ? primary : undefined;
      };
      return { target, findOtherSource };
    }
    if (client && target === "gateway" && requestedSource && typeof requestedSource === "object") {
      return { target, findOtherSource: () => findSandboxBrowser(client, requestedSource) };
    }
    return { target };
  }

  resolveTarget(resolvedSessionTarget?: string | null, refresh = false) {
    const { client, sessions, sessionKey, sessionAgentId, requestedSource, documentMode } =
      this.context;
    if (!client) {
      return undefined;
    }
    const refreshId = ++this.refreshId;
    const isCurrent = () =>
      refreshId === this.refreshId &&
      this.context.isConnected &&
      client === this.context.client &&
      sessions === this.context.sessions &&
      sessionKey === this.context.sessionKey &&
      sessionAgentId === this.context.sessionAgentId &&
      documentMode === this.context.documentMode &&
      this.context.available &&
      sameDesktopTarget(requestedSource, this.context.requestedSource);
    const target = requestedSource ?? resolvedSessionTarget;
    if (target === undefined && documentMode && sessionKey !== null && !sessions) {
      throw new Error(t("desktop.sourceUnavailable"));
    }
    const selection =
      target === undefined && documentMode && sessionKey !== null && sessions
        ? sessions
            .describe({ key: sessionKey, agentId: sessionAgentId }, { client, refresh })
            .then(({ session }) =>
              resolveChatPaneDesktopTarget(session ?? undefined, sessionAgentId),
            )
        : (target ?? (sessionKey !== null ? null : undefined));
    return {
      read: async (): Promise<DesktopTargetResolution> => {
        const selected = await selection;
        if (!selected || typeof selected === "string") {
          return this.describeSource(client, selected);
        }
        if (!isCurrent()) {
          return { target: null };
        }
        const status = await readSessionStatus(client, selected);
        if (status.attachment !== null && status.attachment.sessionId !== selected.sessionId) {
          return { target: null };
        }
        const attached = attachedEnvironment(status);
        if (attached) {
          return { target: attached };
        }
        const [primary] = await requestDesktopEnvironments(client, "gateway");
        if (primary?.desktop) {
          return { target: primary, findOtherSource: () => findSandboxBrowser(client, selected) };
        }
        const latest = await readSessionStatus(client, selected, { includeSandboxBrowser: true });
        if (latest.attachment !== null && latest.attachment.sessionId !== selected.sessionId) {
          return { target: null };
        }
        const lateAttached = attachedEnvironment(latest);
        if (lateAttached) {
          return { target: lateAttached };
        }
        const sandbox = sandboxEnvironment(latest, selected.sessionId);
        const notice = sandbox && latest.sandboxBrowser?.unavailableReason;
        return { target: (notice ? undefined : sandbox) ?? primary ?? "gateway", notice };
      },
      isCurrent,
    };
  }
}
