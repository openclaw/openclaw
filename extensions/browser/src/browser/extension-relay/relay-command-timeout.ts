import { MAX_TIMER_TIMEOUT_MS } from "openclaw/plugin-sdk/number-runtime";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { BROWSER_ACTION_TRANSPORT_SLACK_MS, resolveActPhaseTimeoutMs } from "../act-policy.js";
import type { RelayCommandBody } from "./relay-protocol.js";

const EXTENSION_COMMAND_TIMEOUT_MS = 15_000;

export function resolveExtensionRelayCommandTimeoutMs(command: RelayCommandBody): number {
  return command.type === "cdp" &&
    (command.method === "Runtime.awaitPromise" ||
      ((command.method === "Runtime.evaluate" || command.method === "Runtime.callFunctionOn") &&
        asOptionalRecord(command.params)?.awaitPromise === true))
    ? resolveTimeoutMs(
        "plugin.browser.relay.awaited-command",
        Math.min(
          MAX_TIMER_TIMEOUT_MS,
          Math.max(
            resolveActPhaseTimeoutMs("wait", { timeoutMs: MAX_TIMER_TIMEOUT_MS }),
            resolveActPhaseTimeoutMs("evaluate", { timeoutMs: MAX_TIMER_TIMEOUT_MS }),
            resolveActPhaseTimeoutMs("scrollIntoView", { timeoutMs: MAX_TIMER_TIMEOUT_MS }),
          ) + resolveTimeoutMs("plugin.browser.transport-grace", BROWSER_ACTION_TRANSPORT_SLACK_MS),
        ),
      )
    : resolveTimeoutMs("plugin.browser.relay.command", EXTENSION_COMMAND_TIMEOUT_MS);
}
