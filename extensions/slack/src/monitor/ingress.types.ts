import type { ChannelIngressMonitorLifecycle } from "openclaw/plugin-sdk/channel-outbound";

export type SlackIngressTurnLifecycle = Omit<
  ChannelIngressMonitorLifecycle,
  "onAdoptionFinalizing" | "abortSignal"
> & {
  /** Durable ingress cancellation; without one the message owner keeps its own. */
  abortSignal?: AbortSignal;
  onSessionRouted?: (sessionKey: string) => Promise<void>;
  /** A logical duplicate awaits its existing owner before session routing. */
  onDispatchWaiting?: () => void;
};
