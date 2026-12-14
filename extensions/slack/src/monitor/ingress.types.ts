import type { ChannelIngressMonitorLifecycle } from "openclaw/plugin-sdk/channel-outbound";

export type SlackIngressTurnLifecycle = Omit<
  ChannelIngressMonitorLifecycle,
  "onAdoptionFinalizing" | "abortSignal"
> & {
  /** Durable ingress cancellation; without one the message owner keeps its own. */
  abortSignal?: AbortSignal;
  onSessionRouted?: (sessionKey: string, onWaiting?: () => void) => Promise<void>;
  onDebounceBuffered?: () => { laneKey: string; lifecycle: ChannelIngressMonitorLifecycle };
  /** The first row of a distinct flush must not overtake a failed predecessor. */
  debouncePredecessor?: Promise<boolean>;
  /** A logical duplicate awaits its existing owner before session routing. */
  onDispatchWaiting?: () => void;
};
