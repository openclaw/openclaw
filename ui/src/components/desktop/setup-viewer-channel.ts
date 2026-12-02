import type { WizardPrivateSetupViewerParams } from "../../../../packages/gateway-protocol/src/schema/wizard.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { DesktopRfbChannel } from "./desktop-client.ts";

const VIEWER_RPC = "openclaw.setup.viewer";
const MAX_WAITING_INPUT_BYTES = 256 * 1024;

/** Only the wizard's already-authenticated transport carries these RFB bytes. */
export class SetupViewerChannel implements DesktopRfbChannel {
  readyState: number = WebSocket.CONNECTING;
  binaryType = "arraybuffer";
  protocol = "";
  onopen: DesktopRfbChannel["onopen"] = null;
  onmessage: DesktopRfbChannel["onmessage"] = null;
  onclose: DesktopRfbChannel["onclose"] = null;
  onerror: DesktopRfbChannel["onerror"] = null;
  private readonly lifetime = new AbortController();
  private output: Promise<void> = Promise.resolve();
  private waitingBytes = 0;

  constructor(
    private readonly client: GatewayBrowserClient,
    private readonly sessionId: string,
  ) {
    void this.receive().catch(() => this.finish(false));
  }

  private request(params: WizardPrivateSetupViewerParams) {
    return this.client.request<{ data?: string; closed?: true }>(VIEWER_RPC, params, {
      signal: this.lifetime.signal,
    });
  }

  private async receive() {
    await this.request({ sessionId: this.sessionId, operation: "open" });
    if (this.lifetime.signal.aborted) {
      return;
    }
    this.readyState = WebSocket.OPEN;
    this.onopen?.();
    while (!this.lifetime.signal.aborted) {
      const { data, closed } = await this.request({ sessionId: this.sessionId, operation: "read" });
      if (closed) {
        this.finish(true, false);
        return;
      }
      if (data && !this.lifetime.signal.aborted) {
        const bytes = Uint8Array.from(atob(data), (byte) => byte.charCodeAt(0));
        this.onmessage?.(new MessageEvent("message", { data: bytes.buffer }));
      }
    }
  }

  send(bytes: Uint8Array): void {
    if (this.readyState !== WebSocket.OPEN) {
      return;
    }
    const { byteLength } = bytes;
    if (this.waitingBytes + byteLength > MAX_WAITING_INPUT_BYTES) {
      this.finish(false);
      return;
    }
    // noVNC owns and reuses its send buffer. Capture the bytes synchronously.
    const data = btoa(String.fromCharCode(...bytes));
    this.waitingBytes += byteLength;
    this.output = this.output.then(async () => {
      try {
        if (!this.lifetime.signal.aborted) {
          const { closed } = await this.request({
            sessionId: this.sessionId,
            operation: "write",
            data,
          });
          if (closed) {
            this.finish(true, false);
          }
        }
      } catch {
        this.finish(false);
      } finally {
        this.waitingBytes -= byteLength;
      }
    });
  }

  close(): void {
    this.finish(true);
  }

  private finish(clean: boolean, notifyOwner = true): void {
    if (this.lifetime.signal.aborted) {
      return;
    }
    this.readyState = WebSocket.CLOSED;
    this.lifetime.abort();
    // Best effort: a closed physical Gateway connection also retires this lease.
    if (notifyOwner) {
      void this.client
        .request(VIEWER_RPC, { sessionId: this.sessionId, operation: "close" })
        .catch(() => {});
    }
    this.onclose?.(new CloseEvent("close", { wasClean: clean, code: clean ? 1000 : 1006 }));
  }
}
