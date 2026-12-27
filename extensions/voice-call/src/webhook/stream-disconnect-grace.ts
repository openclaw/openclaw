import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";

type StreamState = {
  streamId: string;
  disconnectTimer?: ReturnType<typeof setTimeout>;
};

export class StreamDisconnectGrace {
  private readonly streams = new Map<string, StreamState>();

  constructor(
    private readonly onGraceExpired: (stream: { providerCallId: string; streamId: string }) => void,
    private readonly cfg?: OpenClawConfig,
  ) {}

  connect(providerCallId: string, streamId: string): void {
    const current = this.streams.get(providerCallId);
    if (current?.disconnectTimer) {
      clearTimeout(current.disconnectTimer);
    }
    this.streams.set(providerCallId, { streamId });
  }

  disconnect(providerCallId: string, streamId: string): void {
    const current = this.streams.get(providerCallId);
    if (!current || current.streamId !== streamId || current.disconnectTimer) {
      return;
    }

    current.disconnectTimer = setTimeout(
      () => {
        this.streams.delete(providerCallId);
        this.onGraceExpired({ providerCallId, streamId });
      },
      resolveTimeoutMs("plugin.voice-call.stream-disconnect-grace", 2_000, this.cfg),
    ).unref();
  }

  retire(providerCallId: string, streamId: string): void {
    const current = this.streams.get(providerCallId);
    if (!current || current.streamId !== streamId) {
      return;
    }
    if (current.disconnectTimer) {
      clearTimeout(current.disconnectTimer);
    }
    this.streams.delete(providerCallId);
  }

  close(): void {
    for (const state of this.streams.values()) {
      if (state.disconnectTimer) {
        clearTimeout(state.disconnectTimer);
      }
    }
    this.streams.clear();
  }
}
