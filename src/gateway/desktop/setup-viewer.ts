import { randomUUID } from "node:crypto";
import type { Duplex } from "node:stream";
import type { WizardPrivateSetupViewerParams } from "../../../packages/gateway-protocol/src/schema/wizard.js";
import type { WizardSession } from "../../wizard/session.js";
import type { GatewayClient } from "../server-methods/client-types.js";
import { bindWizardLoginOwner, canAccessWizardSession } from "../server-wizard-sessions.js";

const MAX_READ_BYTES = 48 * 1024;
const READ_TIMEOUT_MS = 4_000;
const VIEWER_CLOSED = "The private setup viewer closed.";

type SetupViewerSource = {
  openStream: (signal: AbortSignal) => Promise<Duplex>;
  confirm?: { message: string; label: string };
};
const viewers = new WeakMap<WizardSession, SetupViewer>();
const viewersByHandle = new Map<string, SetupViewer>();

type SetupViewerClient = GatewayClient & { connectionSignal: AbortSignal };

export function isSetupViewerClient(client: GatewayClient | null): client is SetupViewerClient {
  return (
    client?.internal?.controlUiAdmin === true &&
    !client.internal.syntheticClient &&
    client.connect.scopes?.includes("operator.admin") === true &&
    !client.invalidated &&
    client.connectionSignal !== undefined &&
    !client.connectionSignal.aborted
  );
}

export function openNativeSetupViewer(params: {
  session: WizardSession;
  owner: SetupViewerClient;
  source: SetupViewerSource;
}): { signal: AbortSignal; close: () => void; confirmed?: Promise<boolean> } {
  const { session, owner, source } = params;
  if (
    !isSetupViewerClient(owner) ||
    !canAccessWizardSession(session, owner) ||
    session.signal.aborted ||
    session.isSettled() ||
    viewers.has(session)
  ) {
    throw new Error("Private sign-in is unavailable on this setup connection.");
  }
  // A native sign-in cannot be resumed, polled, answered, or canceled from a
  // replacement browser, even if it authenticates as exactly the same operator.
  bindWizardLoginOwner(session, owner);
  const handle = randomUUID();
  const viewer = new SetupViewer(owner, session.signal, source, () => {
    viewersByHandle.delete(handle);
    viewers.delete(session);
  });
  viewers.set(session, viewer);
  viewersByHandle.set(handle, viewer);
  void session.whenSettled().then(viewer.close);
  const lifetime = { signal: viewer.signal, close: viewer.close };
  if (source.confirm) {
    const confirmed = session
      .awaitAnswer(
        {
          id: randomUUID(),
          type: "select",
          executor: "client",
          message: source.confirm.message,
          options: [{ value: true, label: source.confirm.label }],
          privateSetupViewer: handle,
        },
        undefined,
        viewer.signal,
      )
      .then((value) => value === true);
    return { ...lifetime, confirmed };
  }
  session.pushProgress("Complete sign-in in the private setup viewer.", {
    privateSetupViewer: handle,
  });
  return lifetime;
}

export function resolveSetupViewer(handle: string, client: GatewayClient | null) {
  const viewer = viewersByHandle.get(handle);
  return viewer && viewer.owner === client && isSetupViewerClient(client) && !viewer.signal.aborted
    ? viewer
    : undefined;
}

class SetupViewer {
  private readonly lifetime = new AbortController();
  private readonly upstream: AbortSignal;
  private stream?: Duplex;
  private endpoint: "unopened" | "opening" | "open" | "ended" = "unopened";
  private reading = false;
  private writing = false;

  constructor(
    readonly owner: SetupViewerClient,
    setupSignal: AbortSignal,
    private readonly source: SetupViewerSource,
    private readonly onClose: () => void,
  ) {
    this.upstream = AbortSignal.any([owner.connectionSignal, setupSignal]);
    this.upstream.addEventListener("abort", this.close, { once: true });
  }

  get signal() {
    return this.lifetime.signal;
  }

  readonly close = () => {
    if (this.signal.aborted) {
      return;
    }
    this.onClose();
    this.upstream.removeEventListener("abort", this.close);
    this.lifetime.abort(new Error(VIEWER_CLOSED));
    this.stream?.destroy();
  };

  private readonly endStream = () => {
    // The service may retire its display immediately after authenticating.
    // The provider's separate completion channel decides the sign-in result.
    this.endpoint = "ended";
    this.stream?.destroy();
    this.stream = undefined;
  };

  async perform(
    request: WizardPrivateSetupViewerParams,
  ): Promise<{ data?: string; closed?: true }> {
    this.signal.throwIfAborted();
    if (request.operation === "close") {
      this.close();
      return {};
    }
    if (request.operation === "open") {
      if (this.endpoint !== "unopened") {
        throw new Error("Private setup viewer already opened.");
      }
      this.endpoint = "opening";
      try {
        const stream = await this.source.openStream(this.signal);
        stream.on("error", this.endStream);
        if (this.signal.aborted || stream.destroyed) {
          stream.destroy();
          throw new Error(VIEWER_CLOSED);
        }
        stream.once("end", this.endStream);
        stream.once("close", this.endStream);
        this.stream = stream;
        this.endpoint = "open";
      } catch {
        this.close();
        throw new Error(VIEWER_CLOSED);
      }
      return {};
    }
    if (this.endpoint === "ended") {
      return { closed: true };
    }
    const stream = this.stream;
    if (!stream) {
      throw new Error("Private setup viewer is not open.");
    }
    if (request.operation === "write") {
      if (this.writing) {
        throw new Error("Private setup viewer input is busy.");
      }
      this.writing = true;
      try {
        const error = await new Promise<Error | null | undefined>((resolve) => {
          stream.write(Buffer.from(request.data, "base64"), resolve);
        });
        this.signal.throwIfAborted();
        if (error) {
          this.endStream();
          return { closed: true };
        }
        return {};
      } finally {
        this.writing = false;
      }
    }
    if (this.reading) {
      throw new Error("Private setup viewer read is busy.");
    }
    this.reading = true;
    try {
      // One outstanding read keeps bytes on the admitted socket, without sending
      // them through Gateway broadcasts, replay, event logs, or unbounded queues.
      if (!stream.readableLength) {
        await new Promise<void>((resolve) => {
          const ready = () => {
            clearTimeout(timeout);
            this.signal.removeEventListener("abort", ready);
            stream.removeListener("readable", ready);
            stream.removeListener("close", ready);
            resolve();
          };
          const timeout = setTimeout(ready, READ_TIMEOUT_MS);
          this.signal.addEventListener("abort", ready, { once: true });
          stream.once("readable", ready);
          stream.once("close", ready);
          stream.read(0);
        });
      }
      this.signal.throwIfAborted();
      if (stream.destroyed || stream.readableEnded) {
        return { closed: true };
      }
      const chunk: unknown = stream.read(Math.min(stream.readableLength, MAX_READ_BYTES));
      return Buffer.isBuffer(chunk) ? { data: chunk.toString("base64") } : {};
    } finally {
      this.reading = false;
    }
  }
}
