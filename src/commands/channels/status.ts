import { redactSensitiveUrlLikeString } from "@openclaw/net-policy/redact-sensitive-url";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { isGatewayProtocolResponseError } from "../../../packages/gateway-client/src/protocol-request.js";
import { DEFAULT_RESTART_HEALTH_TIMEOUT_MS } from "../../cli/daemon-cli/restart-health.constants.js";
import {
  formatCliFailureLines,
  isExpectedCliError,
  isGatewayCredentialsCliError,
} from "../../cli/failure-output.js";
import { prepareCliGatewayStateAccess } from "../../cli/gateway-rpc.runtime.js";
import { parseTimeoutMsWithFallback } from "../../cli/parse-timeout.js";
import { withProgress } from "../../cli/progress.js";
import { callGateway } from "../../gateway/call.js";
import { isGatewaySecretRefUnavailableError } from "../../gateway/credentials.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { defaultRuntime, type RuntimeEnv, writeRuntimeJson } from "../../runtime.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { withLiveStateReads } from "../../state/artifact-preserving-state-reads.js";
import { waitForGatewayDiagnostic } from "../gateway-diagnostic-readiness.js";
import { parseChannelSelector } from "./channel-selector.js";

export type ChannelsStatusOptions = {
  channel?: string;
  json?: boolean;
  probe?: boolean;
  timeout?: string;
};

export type MissingPluginStatusLine = {
  label: string;
  repairHint: string;
};

function redactGatewayUrlSecretsInText(text: string): string {
  return text.replace(/\b(?:wss?|https?):\/\/[^\s"'<>]+/gi, (rawUrl) => {
    return redactSensitiveUrlLikeString(rawUrl);
  });
}

export async function channelsStatusCommand(
  opts: ChannelsStatusOptions,
  runtime: RuntimeEnv = defaultRuntime,
) {
  const signal = getAsyncWorkSignal();
  signal?.throwIfAborted();
  parseChannelSelector(opts.channel);
  const args =
    normalizeOptionalLowercaseString(opts.channel) === "all"
      ? { ...opts, channel: undefined }
      : opts;
  const timeoutMs = parseTimeoutMsWithFallback(opts.timeout, DEFAULT_RESTART_HEALTH_TIMEOUT_MS, {
    invalidType: "error",
  });
  const statusLabel = opts.probe ? "Checking channel connections…" : "Checking channel status…";
  const shouldLogStatus = opts.json !== true && !process.stderr.isTTY;
  if (shouldLogStatus) {
    runtime.log(statusLabel);
  }
  try {
    const remainingMs = await waitForGatewayDiagnostic(
      { timeoutMs, json: opts.json, signal },
      runtime,
    );
    if (remainingMs === undefined) {
      return;
    }
    let receivedStatus: Record<string, unknown> | undefined;
    let missingHints: MissingPluginStatusLine[] = [];
    const payload = await withProgress(
      {
        label: statusLabel,
        indeterminate: true,
        enabled: opts.json !== true,
      },
      async () => {
        const params: { channel?: string; probe: boolean; timeoutMs: number } = {
          probe: Boolean(opts.probe),
          timeoutMs: remainingMs,
        };
        if (args.channel) {
          params.channel = args.channel;
        }
        return await callGateway({
          method: "channels.status",
          params,
          timeoutMs: remainingMs,
          signal,
          sharedStateMode: "read-only",
          beforeDeviceIdentityLoad: prepareCliGatewayStateAccess,
          onResponse:
            opts.json || args.channel
              ? undefined
              : async (request, connection, result) => {
                  if (!isRecord(result)) {
                    return;
                  }
                  receivedStatus = result;
                  missingHints = await racePromiseWithAbortSignal(async () => {
                    const { resolveGatewayMissingOfficialExternalPluginRepairHints } =
                      await import("./status.runtime.js");
                    connection.throwIfAborted();
                    return withLiveStateReads(() =>
                      resolveGatewayMissingOfficialExternalPluginRepairHints(
                        result,
                        request,
                        connection,
                      ),
                    );
                  }, connection).catch(() => []);
                },
        });
      },
    ).catch((error: unknown) => {
      if (receivedStatus) {
        return receivedStatus;
      }
      throw error;
    });
    signal?.throwIfAborted();
    if (opts.json) {
      writeRuntimeJson(runtime, payload);
      return;
    }
    const { formatGatewayChannelsStatusLines } = await import("./status.runtime.js");
    signal?.throwIfAborted();
    runtime.log(formatGatewayChannelsStatusLines(payload, missingHints).join("\n"));
  } catch (err) {
    signal?.throwIfAborted();
    if (isGatewayProtocolResponseError(err)) {
      throw err;
    }
    const safeError = redactGatewayUrlSecretsInText(formatErrorMessage(err));
    const expectedError = isExpectedCliError(err);
    const gatewayAuthUnavailable =
      isGatewayCredentialsCliError(err) || isGatewaySecretRefUnavailableError(err);
    const expectedErrorOutput = expectedError
      ? formatCliFailureLines({ title: "", error: err }).join("\n")
      : undefined;
    const { renderChannelsStatusFallback } = await import("./status.runtime.js");
    await withLiveStateReads(() =>
      renderChannelsStatusFallback({
        opts: args,
        runtime,
        safeError,
        gatewayAuthUnavailable,
        expectedErrorOutput,
        signal,
      }),
    );
  }
}
