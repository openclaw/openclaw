import type { WASocket } from "baileys";
import { registerChannelRuntimeContext } from "openclaw/plugin-sdk/channel-runtime-context";
import { racePromiseWithAbortSignal } from "openclaw/plugin-sdk/time-runtime";
import {
  WHATSAPP_CONNECTION_CONTROLLER_CAPABILITY,
  WHATSAPP_CONNECTION_OWNER_PENDING_CAPABILITY,
  type WhatsAppConnectionControllerHandle,
} from "./connection-controller-runtime-context.js";
import {
  attachTransportActivityListener,
  closeConnectionListener,
  createLiveConnection,
  finishSocketCleanup,
  startConnectionTimers,
  type WhatsAppConnectionOptions,
  type WhatsAppLiveConnection,
  type WhatsAppLiveController,
  type WhatsAppOpenConnectionParams,
  type WhatsAppSocketCleanup,
} from "./connection-live.js";
import {
  acquireWhatsAppGatewayConnectionOwner,
  type WhatsAppConnectionOwnerLease,
} from "./connection-owner.js";
import { getWhatsAppChannelRuntime } from "./runtime.js";
import { createWaSocket, waitForWaConnection } from "./session.js";
import {
  DEFAULT_WHATSAPP_SOCKET_TIMING,
  type WhatsAppSocketTimingOptions,
} from "./socket-timing.js";

function stoppedControllerError(): Error {
  return new Error("WhatsApp connection controller is shutting down");
}

export class WhatsAppConnectionLifecycle {
  readonly socketRef: { current: WASocket | null } = { current: null };
  private readonly socketTiming: Required<WhatsAppSocketTimingOptions>;
  current: WhatsAppLiveConnection | null = null;
  private runtimeContextLease: { dispose: () => void } | null = null;
  private pendingOwnerContextLease: { dispose: () => void } | null = null;
  private connectionOwnerLease: WhatsAppConnectionOwnerLease | null = null;
  private retainedOwnerReleaseLease: WhatsAppConnectionOwnerLease | null = null;
  private connectionOwnerLeasePromise: Promise<void> | null = null;
  private connectionSetupPromise: Promise<WhatsAppLiveConnection> | null = null;
  private pendingSocketCleanup: WhatsAppSocketCleanup | null = null;
  private shuttingDown = false;
  private readonly ownerAcquireAbortController = new AbortController();
  private readonly setupAbortController = new AbortController();
  private readonly disconnectRetryController = new AbortController();

  constructor(
    private readonly params: WhatsAppConnectionOptions,
    private readonly controller: WhatsAppConnectionControllerHandle & WhatsAppLiveController,
    private readonly openedAfterRecentInbound: () => boolean,
  ) {
    this.socketTiming = {
      ...DEFAULT_WHATSAPP_SOCKET_TIMING,
      ...params.socketTiming,
    };
  }

  get retrySignal() {
    return this.disconnectRetryController.signal;
  }

  abort(reason: unknown) {
    this.disconnectRetryController.abort();
    this.abortSetup(reason);
  }

  private abortSetup(reason: unknown) {
    this.ownerAcquireAbortController.abort(reason);
    this.setupAbortController.abort(reason);
  }

  async openConnection(params: WhatsAppOpenConnectionParams): Promise<WhatsAppLiveConnection> {
    if (this.shuttingDown) {
      throw stoppedControllerError();
    }
    if (this.connectionSetupPromise) {
      throw new Error("WhatsApp connection setup is already in progress");
    }
    const setupPromise = this.openConnectionOwned(params);
    this.connectionSetupPromise = setupPromise;
    try {
      return await setupPromise;
    } finally {
      this.connectionSetupPromise = null;
    }
  }

  private async openConnectionOwned(
    params: WhatsAppOpenConnectionParams,
  ): Promise<WhatsAppLiveConnection> {
    await this.ensureConnectionOwnership();
    this.throwIfSetupStopped();
    await this.finishPendingSocketCleanup();
    this.throwIfSetupStopped();
    if (this.current) {
      await this.closeCurrentConnection();
    }
    this.throwIfSetupStopped();

    let sock: WASocket | null = null;
    let connection: WhatsAppLiveConnection | null = null;
    try {
      sock = await createWaSocket(false, this.params.verbose, {
        authDir: this.params.authDir,
        ...this.socketTiming,
        ...(params.getMessage ? { getMessage: params.getMessage } : {}),
        ...(params.cachedGroupMetadata ? { cachedGroupMetadata: params.cachedGroupMetadata } : {}),
      });
      this.throwIfSetupStopped();
      await this.waitForSetupStep(
        waitForWaConnection(sock, { timeoutMs: this.socketTiming.connectTimeoutMs }),
      );
      this.throwIfSetupStopped();
      this.socketRef.current = sock;
      connection = createLiveConnection(params.connectionId, sock, this.openedAfterRecentInbound());
      const listenerTask = params.createListener({ sock, connection });
      try {
        connection.listener = await this.waitForSetupStep(listenerTask);
      } catch (error) {
        if (this.setupAbortController.signal.aborted) {
          void listenerTask.then((lateListener) => lateListener.close?.()).catch(() => {});
        }
        throw error;
      }
      this.throwIfSetupStopped();
      this.current = connection;
      connection.unregisterTransportActivity = attachTransportActivityListener(sock, () =>
        this.controller.noteTransportActivity(),
      );
      const previousRuntimeContextLease = this.runtimeContextLease;
      this.runtimeContextLease = registerChannelRuntimeContext({
        channelRuntime: getWhatsAppChannelRuntime(),
        channelId: "whatsapp",
        accountId: this.params.accountId,
        capability: WHATSAPP_CONNECTION_CONTROLLER_CAPABILITY,
        context: this.controller,
        abortSignal: this.params.abortSignal,
      });
      previousRuntimeContextLease?.dispose();
      this.pendingOwnerContextLease?.dispose();
      this.pendingOwnerContextLease = null;
      startConnectionTimers(connection, this.params, params, this.controller);
      return connection;
    } catch (err) {
      try {
        if (connection && this.current === connection) {
          await this.closeCurrentConnection();
        } else {
          try {
            await connection?.listener.close?.();
          } catch {}
          if (this.socketRef.current === sock) {
            this.socketRef.current = null;
          }
          if (sock) {
            const cleanup = connection ?? { sock, socketClosed: false };
            await finishSocketCleanup(this.params.authDir, cleanup);
          }
          connection?.unregisterUnhandled?.();
          connection?.unregisterTransportActivity?.();
        }
      } catch (closeError) {
        if (sock && (!connection || this.current !== connection)) {
          this.pendingSocketCleanup = connection ?? { sock, socketClosed: false };
        }
        const aggregateError = new AggregateError(
          [err, closeError],
          "WhatsApp connection setup and close failed",
          { cause: err },
        );
        throw aggregateError;
      }
      throw err;
    }
  }

  async closeCurrentConnection(): Promise<void> {
    const connection = this.current;
    if (!connection) {
      return;
    }
    this.current = null;
    this.pendingSocketCleanup = connection;
    if (this.socketRef.current === connection.sock) {
      this.socketRef.current = null;
    }
    await closeConnectionListener(connection);
    await finishSocketCleanup(this.params.authDir, connection);
    if (this.pendingSocketCleanup === connection) {
      this.pendingSocketCleanup = null;
    }
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.abortSetup(stoppedControllerError());
    this.disconnectRetryController.abort();
    await this.connectionSetupPromise?.catch(() => {});
    await this.connectionOwnerLeasePromise?.catch(() => {});
    await this.closeCurrentConnection();
    await this.finishPendingSocketCleanup();
    try {
      this.runtimeContextLease?.dispose();
    } finally {
      this.runtimeContextLease = null;
      try {
        this.pendingOwnerContextLease?.dispose();
      } finally {
        this.pendingOwnerContextLease = null;
        if (this.connectionOwnerLease) {
          await this.connectionOwnerLease.release();
          this.connectionOwnerLease = null;
        }
        if (this.retainedOwnerReleaseLease) {
          await this.retainedOwnerReleaseLease.release();
          this.retainedOwnerReleaseLease = null;
        }
      }
    }
  }

  private async finishPendingSocketCleanup(): Promise<void> {
    const cleanup = this.pendingSocketCleanup;
    if (!cleanup) {
      return;
    }
    await finishSocketCleanup(this.params.authDir, cleanup);
    if (this.pendingSocketCleanup === cleanup) {
      this.pendingSocketCleanup = null;
    }
  }

  private throwIfSetupStopped(): void {
    if (this.shuttingDown || this.setupAbortController.signal.aborted) {
      throw stoppedControllerError();
    }
  }

  private async waitForSetupStep<T>(task: Promise<T>): Promise<T> {
    this.throwIfSetupStopped();
    return await racePromiseWithAbortSignal(
      task,
      this.setupAbortController.signal,
      stoppedControllerError,
    );
  }

  private async ensureConnectionOwnership(): Promise<void> {
    if (this.retainedOwnerReleaseLease) {
      await this.retainedOwnerReleaseLease.release();
      this.retainedOwnerReleaseLease = null;
    }
    if (this.connectionOwnerLease) {
      return;
    }
    if (!this.connectionOwnerLeasePromise) {
      this.connectionOwnerLeasePromise = (async () => {
        const ownerLease = await acquireWhatsAppGatewayConnectionOwner(
          this.params.authDir,
          this.ownerAcquireAbortController.signal,
        );
        try {
          if (this.shuttingDown) {
            throw stoppedControllerError();
          }
          this.pendingOwnerContextLease = registerChannelRuntimeContext({
            channelRuntime: getWhatsAppChannelRuntime(),
            channelId: "whatsapp",
            accountId: this.params.accountId,
            capability: WHATSAPP_CONNECTION_OWNER_PENDING_CAPABILITY,
            context: true,
            abortSignal: this.params.abortSignal,
          });
          this.connectionOwnerLease = ownerLease;
        } catch (error) {
          try {
            await ownerLease.release();
          } catch (releaseError) {
            this.retainedOwnerReleaseLease = ownerLease;
            const aggregateError = new AggregateError(
              [error, releaseError],
              "WhatsApp connection ownership setup and release failed",
              { cause: error },
            );
            throw aggregateError;
          }
          throw error;
        }
      })().finally(() => {
        this.connectionOwnerLeasePromise = null;
      });
    }
    await this.connectionOwnerLeasePromise;
  }
}
