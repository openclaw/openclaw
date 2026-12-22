import { registerListener } from "../../../../src/shared/listeners.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import { t } from "../../i18n/index.ts";
import { registerNewSessionSetupEnglish } from "../../i18n/locales/en-new-session-setup.ts";
import type { DevicePairJoinSetup } from "../../lib/device-pair-setup.ts";
import { formatUiError } from "../../lib/format-error.ts";

registerNewSessionSetupEnglish();

export type ConnectMachineRequest = {
  completion: Promise<void>;
  retired: Promise<void>;
  isCurrent: () => boolean;
  reportError: (error: unknown) => void;
};

export class ConnectMachineSetupState {
  private openValue = false;
  private loadingValue = false;
  private errorValue: {
    kind: "unavailable" | "missing-link" | "request";
    message: string;
  } | null = null;
  private setupValue: DevicePairJoinSetup | null = null;
  private requestId = 0;
  private request: ConnectMachineRequest | null = null;
  private retireRequest: (() => void) | undefined;
  private readonly requestListeners = new Set<(request: ConnectMachineRequest) => void>();

  readonly subscribeRequests = (listener: (request: ConnectMachineRequest) => void) => {
    const stop = registerListener(this.requestListeners, listener);
    if (this.request) {
      listener(this.request);
    }
    return stop;
  };

  constructor(
    private readonly gateway: () => { client: GatewayBrowserClient | null; connected: boolean },
    private readonly changed: () => void,
  ) {}

  get open(): boolean {
    return this.openValue;
  }

  start(): void {
    this.openValue = true;
    this.errorValue = null;
    this.setupValue = null;
    this.changed();
    void this.refresh();
  }

  close(): void {
    this.retireRequest?.();
    this.retireRequest = undefined;
    this.request = null;
    this.requestId += 1;
    this.openValue = false;
    this.loadingValue = false;
    this.errorValue = null;
    this.setupValue = null;
  }

  view(enabled: boolean, onManageDevices: () => void) {
    const open = this.open && enabled;
    const gateway = open ? this.gateway() : null;
    return {
      open,
      gatewayConnected: Boolean(gateway?.connected && gateway.client),
      loading: this.loadingValue,
      error: this.errorValue,
      setup: this.setupValue,
      subscribeRequests: this.subscribeRequests,
      onClose: () => {
        this.close();
        this.changed();
      },
      onRefresh: () => void this.refresh(),
      onManageDevices,
    };
  }

  refresh(): Promise<void> {
    if (!this.openValue || this.loadingValue) {
      return Promise.resolve();
    }
    const { client, connected } = this.gateway();
    if (!connected || !client) {
      this.errorValue = {
        kind: "unavailable",
        message: t("newSession.connectMachineUnavailable"),
      };
      this.changed();
      return Promise.resolve();
    }
    const requestId = ++this.requestId;
    this.loadingValue = true;
    this.errorValue = null;
    const lifetime = Promise.withResolvers<void>();
    this.retireRequest = lifetime.resolve;
    const completion = this.load(requestId, client);
    const request: ConnectMachineRequest = {
      completion,
      retired: lifetime.promise,
      isCurrent: () => this.loadingValue && this.stillCurrent(requestId, client),
      reportError: (error) => {
        if (this.stillCurrent(requestId, client)) {
          this.errorValue = { kind: "request", message: formatUiError(error) };
          this.changed();
        }
      },
    };
    this.request = request;
    this.changed();
    for (const listener of this.requestListeners) {
      listener(request);
    }
    return completion;
  }

  private async load(requestId: number, client: GatewayBrowserClient): Promise<void> {
    try {
      const { requestDevicePairJoinSetup } = await retryControlUiImport(
        () => import("../../lib/device-pair-setup.ts"),
      );
      if (!this.stillCurrent(requestId, client)) {
        return;
      }
      const setup = await requestDevicePairJoinSetup(client);
      if (!this.stillCurrent(requestId, client)) {
        return;
      }
      if (!setup.joinUrl?.trim()) {
        this.setupValue = null;
        this.errorValue = {
          kind: "missing-link",
          message: t("newSession.connectMachineMissingUrl"),
        };
        return;
      }
      this.setupValue = setup;
    } catch (error) {
      if (this.stillCurrent(requestId, client)) {
        this.errorValue = { kind: "request", message: formatUiError(error) };
      }
    } finally {
      if (requestId === this.requestId) {
        this.request = null;
        this.loadingValue = false;
        this.changed();
      }
    }
  }

  private stillCurrent(requestId: number, client: GatewayBrowserClient): boolean {
    const gateway = this.gateway();
    return (
      requestId === this.requestId &&
      client === gateway.client &&
      gateway.connected &&
      this.openValue
    );
  }
}
