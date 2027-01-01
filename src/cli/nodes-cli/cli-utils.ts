import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { GatewayClientRequestError } from "../../../packages/gateway-client/src/request-error.js";
import { sanitizeTerminalText } from "../../../packages/terminal-core/src/safe-text.js";
import { isRich, theme } from "../../../packages/terminal-core/src/theme.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { defaultRuntime } from "../../runtime.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { runCommandWithRuntime } from "../cli-utils.js";
import type { NodesRpcOpts } from "./types.js";

export function getNodesTheme() {
  const rich = isRich();
  const color = (fn: (value: string) => string) => (value: string) => (rich ? fn(value) : value);
  return {
    rich,
    heading: color(theme.heading),
    ok: color(theme.success),
    warn: color(theme.warn),
    muted: color(theme.muted),
    error: color(theme.error),
  };
}

export function formatConnectionFlagReminder(opts: NodesRpcOpts): string | null {
  const flags = [
    normalizeOptionalString(opts.url) ? "--url" : null,
    normalizeOptionalString(opts.token) ? "--token" : null,
  ].filter((flag) => flag !== null);
  return flags.length > 0
    ? `Reuse the same connection option${flags.length === 1 ? "" : "s"} when rerunning: ${flags.join(", ")}.`
    : null;
}

export function runNodesCommand(label: string, action: () => Promise<void>) {
  return runCommandWithRuntime(defaultRuntime, action, (err) => {
    const message = formatErrorMessage(err);
    const { error, warn } = getNodesTheme();
    const details = err instanceof GatewayClientRequestError ? err.details : undefined;
    const dispatchedTimeout =
      isRecord(details) &&
      details.nodeCommandDispatched === true &&
      isRecord(details.nodeError) &&
      details.nodeError.code === "TIMEOUT";
    const diagnostic = dispatchedTimeout
      ? `nodes ${label}: ${message}. The device may still complete the command. Trying again could run it twice.`
      : `nodes ${label} failed: ${message}`;
    defaultRuntime.error(error(sanitizeTerminalText(diagnostic)));
    const normalized = normalizeLowercaseStringOrEmpty(message);
    if (
      normalized.includes("unauthorizedclient") ||
      normalized.includes("bridge client is not authorized") ||
      normalized.includes("unsigned bridge clients are not allowed")
    ) {
      defaultRuntime.error(
        warn(
          "peekaboo bridge rejected the client. " +
            "sign the peekaboo CLI (TeamID Y5PE65HELJ) or launch the host with " +
            "PEEKABOO_ALLOW_UNSIGNED_SOCKET_CLIENTS=1 for local dev.",
        ),
      );
    }
    defaultRuntime.exit(1);
  });
}

export function runNodesReadCommand(
  label: string,
  action: (signal?: AbortSignal) => Promise<void>,
) {
  const signal = getAsyncWorkSignal();
  return runNodesCommand(label, async () => {
    try {
      await action(signal);
    } catch (error) {
      if (!signal?.aborted) {
        throw error;
      }
    }
  });
}
