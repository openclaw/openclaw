import type { registerOwnedNativeHookRelay } from "../agents/harness/native-hook-relay.js";

export {
  buildNativeHookRelayCommandPlan,
  type NativeHookRelayCommandPlan,
} from "../agents/harness/native-hook-relay-plan.js";

export type OwnedNativeHookRelayParams = Parameters<typeof registerOwnedNativeHookRelay>[0];

export { registerOwnedNativeHookRelay as registerNativeHookRelayForBundledRuntime } from "../agents/harness/native-hook-relay.js";
