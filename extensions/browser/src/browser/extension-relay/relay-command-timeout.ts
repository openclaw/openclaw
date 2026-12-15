import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { BROWSER_ACTION_TRANSPORT_SLACK_MS, resolveActWaitTimeoutMs } from "../act-policy.js";
import type { RelayCommandBody } from "./relay-protocol.js";

const EXTENSION_COMMAND_TIMEOUT_MS = 15_000;
const EXTENSION_AWAITED_RUNTIME_TIMEOUT_MS =
  resolveActWaitTimeoutMs(Number.MAX_SAFE_INTEGER) + BROWSER_ACTION_TRANSPORT_SLACK_MS;

export function resolveExtensionRelayCommandTimeoutMs(command: RelayCommandBody): number {
  return command.type === "cdp" &&
    (command.method === "Runtime.awaitPromise" ||
      ((command.method === "Runtime.evaluate" || command.method === "Runtime.callFunctionOn") &&
        asOptionalRecord(command.params)?.awaitPromise === true))
    ? EXTENSION_AWAITED_RUNTIME_TIMEOUT_MS
    : EXTENSION_COMMAND_TIMEOUT_MS;
}
