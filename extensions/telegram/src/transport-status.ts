import type { ChannelAccountSnapshot } from "openclaw/plugin-sdk/channel-contract";
import {
  channelReadyPatch,
  createTransportActivityStatusPatch,
} from "openclaw/plugin-sdk/gateway-runtime";

type TelegramStatusSink = (patch: Omit<ChannelAccountSnapshot, "accountId">) => void;

export function createTelegramStatusPublisher(
  mode: "polling" | "webhook",
  setStatus?: TelegramStatusSink,
) {
  const resetPoll = mode === "polling" ? { activeTransportRequest: undefined } : {};
  const disconnected = { mode, connected: false, ...resetPoll };
  let lastDisconnect: { at: number; error?: string } | undefined;
  const disconnectPatch = (error?: string) => {
    lastDisconnect = {
      ...lastDisconnect,
      at: lastDisconnect?.at ?? Date.now(),
      ...(error !== undefined ? { error } : {}),
    };
    return { ...disconnected, lastDisconnect };
  };
  return {
    noteStart() {
      lastDisconnect = undefined;
      setStatus?.({
        ...disconnected,
        lastConnectedAt: null,
        lastEventAt: null,
        lastTransportActivityAt: null,
      });
    },
    notePollRequest(activeTransportRequest: ChannelAccountSnapshot["activeTransportRequest"]) {
      if (mode === "polling") {
        setStatus?.({ activeTransportRequest });
      }
    },
    noteReady(at = Date.now()) {
      lastDisconnect = undefined;
      setStatus?.(
        channelReadyPatch({
          lastConnectedAt: at,
          ...resetPoll,
          lastEventAt: at,
          lastDisconnect: null,
          ...(mode === "polling" ? createTransportActivityStatusPatch(at) : {}),
          mode,
        }),
      );
    },
    noteActivity(at = Date.now()) {
      setStatus?.({ lastEventAt: at });
    },
    noteRecovery() {
      setStatus?.({ ...disconnectPatch(), lifecycle: "recovering" });
    },
    noteError(error: string, lifecycle?: "recovering" | "blocked") {
      setStatus?.({
        ...disconnectPatch(error),
        ...(lifecycle ? { lifecycle } : {}),
        ...(lifecycle === "blocked" ? { terminalDisconnect: true } : {}),
        lastError: error,
      });
    },
    noteStop() {
      setStatus?.({ ...disconnected });
    },
  };
}
