import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import {
  buildNativeHookRelayCommandWithStateDatabase,
  resolveNativeHookRelayCommandTimeoutMs,
} from "./native-hook-relay-command.js";
import type {
  NativeHookRelayRegistrationHandle,
  RegisterNativeHookRelayParams,
} from "./native-hook-relay-contexts.js";
import {
  nativeHookRelayEventHasLocalWork,
  nativeHookRelayEventToolMatcher,
} from "./native-hook-relay-events.js";
import { NATIVE_HOOK_RELAY_EVENTS } from "./native-hook-relay-types.js";

export type NativeHookRelayCommandPlan = Pick<
  NativeHookRelayRegistrationHandle,
  "shouldRelayEvent" | "toolMatcherForEvent" | "commandForEvent"
>;

export function buildNativeHookRelayCommandPlan(
  params: Pick<
    RegisterNativeHookRelayParams,
    "provider" | "agentId" | "sessionKey" | "config" | "requirePreToolUse" | "command"
  > & {
    relayId: string;
    generation: string;
    executionAdmissionToolNames?: readonly string[];
    postToolUseToolNames?: readonly string[];
  },
): NativeHookRelayCommandPlan {
  const stateDbPath = resolveOpenClawStateSqlitePath();
  const policy = params;
  const facts = new Map(
    NATIVE_HOOK_RELAY_EVENTS.map((event) => [
      event,
      {
        enabled: nativeHookRelayEventHasLocalWork(policy, event),
        matcher: nativeHookRelayEventToolMatcher(policy, event)?.slice(),
      },
    ]),
  );
  return {
    shouldRelayEvent: (event) => facts.get(event)?.enabled === true,
    toolMatcherForEvent: (event) => facts.get(event)?.matcher?.slice(),
    commandForEvent: (event, options) =>
      buildNativeHookRelayCommandWithStateDatabase({
        provider: params.provider,
        relayId: params.relayId,
        generation: params.generation,
        stateDbPath,
        remoteCredentialPath: options?.remoteCredentialPath,
        event,
        registrationTimeoutMs:
          params.config?.timeouts?.["cli.native-hook-bridge-registration"] !== undefined
            ? resolveTimeoutMs("cli.native-hook-bridge-registration", 100, params.config)
            : undefined,
        nice: params.command?.nice,
        timeoutMs: resolveNativeHookRelayCommandTimeoutMs(
          params.command?.timeoutMs,
          options?.timeoutMs,
        ),
        executable: params.command?.executable,
        nodeExecutable: params.command?.nodeExecutable,
      }),
  };
}
