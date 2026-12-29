import { ErrorCodes, isGatewayProtocolResponseError } from "@openclaw/gateway-client/browser";
import { addTimerTimeoutGraceMs } from "@openclaw/normalization-core/number-coercion";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { raceWithTimeout } from "@openclaw/retry";
import type { WizardStartResult } from "../../../../packages/gateway-protocol/src/index.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { WizardNextResult, WizardStep } from "../../api/types.ts";
import { formatUiError, formatUiExternalText } from "../../lib/format-error.ts";
import { isWizardNotFoundError } from "../../lib/gateway-errors.ts";
import { resolveUiTimeoutMs } from "../../lib/ui-timeouts.ts";

type WizardGatewayClient = Pick<GatewayBrowserClient, "request">;

async function requestWithTimeout<T>(
  client: WizardGatewayClient,
  method: string,
  params: unknown,
  onLateResult?: (result: unknown) => void,
): Promise<T> {
  let timedOut = false;
  const controller = new AbortController();
  const stepMs = resolveUiTimeoutMs("ui.channels.wizard-step", WIZARD_STEP_TIMEOUT_MS);
  const request = client
    .request<T>(method, params, {
      timeoutMs: onLateResult ? addTimerTimeoutGraceMs(stepMs) : null,
      signal: controller.signal,
      ...(onLateResult ? { retainSentResultOnAbort: true, onLateResponse: onLateResult } : {}),
      background: true,
    })
    .then((result) => {
      if (timedOut) {
        onLateResult?.(result);
      }
      return result;
    });
  return await raceWithTimeout(request, stepMs, () => {
    timedOut = true;
    controller.abort();
    throw new Error(`wizard request timed out: ${method}`);
  });
}

function cancelRunningWizardResult(client: WizardGatewayClient, payload: unknown): void {
  const result = asNullableRecord(payload);
  if (result?.done !== false || typeof result.sessionId !== "string" || !result.sessionId) {
    return;
  }
  void requestWithTimeout(client, "wizard.cancel", { sessionId: result.sessionId }).catch(() => {});
}

export type ChannelWizardState =
  | { phase: "idle" }
  | { phase: "starting"; channel: string | null }
  | {
      phase: "step";
      channel: string | null;
      step: WizardStep;
      busy: boolean;
      validationError: string | null;
    }
  | {
      phase: "done";
      channel: string | null;
      channels: readonly string[];
      accounts: ReadonlyArray<{ channel: string; accountId: string }>;
    }
  | { phase: "error"; channel: string | null; message: string };

const WIZARD_STEP_TIMEOUT_MS = 120_000;

export function createChannelWizard(
  getClient: () => WizardGatewayClient | null,
  onChange: () => void,
  isKnownChannel: (value: string) => boolean,
  sessionExpiredMessage: () => string,
) {
  let currentState: ChannelWizardState = { phase: "idle" };
  let wizardSessionId: string | null = null;
  let currentChannel: string | null = null;
  let currentGeneration = 0;
  let abortController: AbortController | null = null;
  let pendingCancellation: {
    client: WizardGatewayClient;
    completion: Promise<unknown>;
  } | null = null;

  async function advance(
    generation: number,
    response?: { stepId: string; value: unknown },
  ): Promise<void> {
    const client = getClient();
    const sessionId = wizardSessionId;
    if (!client || !sessionId || currentGeneration !== generation) {
      return;
    }
    const signal = abortController?.signal;
    if (!response && !signal) {
      return;
    }
    try {
      const params = {
        sessionId,
        ...(response ? { answer: response } : {}),
      };
      const result = response
        ? await requestWithTimeout<WizardNextResult>(client, "wizard.next", params)
        : await client.request<WizardNextResult>("wizard.next", params, {
            timeoutMs: null,
            ...(signal ? { signal } : {}),
          });
      if (currentGeneration !== generation) {
        return;
      }
      applyResult(result);
    } catch (err) {
      if (currentGeneration !== generation) {
        return;
      }
      if (isWizardNotFoundError(err)) {
        wizardSessionId = null;
        abortController?.abort();
        abortController = null;
        setState({
          phase: "error",
          channel: currentChannel,
          message: sessionExpiredMessage(),
        });
        return;
      }
      setState({ phase: "error", channel: currentChannel, message: formatUiError(err) });
    }
  }

  function applyResult(result: WizardNextResult): void {
    if (!result.done && result.step) {
      const gatewayOwned = result.step.executor === "gateway";
      setState({
        phase: "step",
        channel: currentChannel,
        step: result.step,
        busy: gatewayOwned,
        validationError: result.error ? formatUiExternalText(result.error) : null,
      });
      if (gatewayOwned) {
        void advance(currentGeneration);
      }
      return;
    }
    wizardSessionId = null;
    abortController = null;
    if (result.status === "done") {
      const channels = result.channels ?? [];
      setState({
        phase: "done",
        channel: currentChannel ?? channels[0] ?? null,
        channels,
        accounts: result.accounts ?? [],
      });
      return;
    }
    if (result.status === "cancelled") {
      currentChannel = null;
      setState({ phase: "idle" });
      return;
    }
    setState({
      phase: "error",
      channel: currentChannel,
      message: formatUiExternalText(result.error, "Wizard failed."),
    });
  }

  function setState(next: ChannelWizardState): void {
    currentState = next;
    onChange();
  }
  return {
    get state() {
      return currentState;
    },
    async start(channel: string | null): Promise<void> {
      const client = getClient();
      if (!client) {
        return;
      }
      const generation = ++currentGeneration;
      abortController?.abort();
      abortController = new AbortController();
      wizardSessionId = null;
      currentChannel = channel;
      setState({ phase: "starting", channel });
      try {
        const cancellation = pendingCancellation;
        if (cancellation?.client === client) {
          await cancellation.completion;
          if (currentGeneration !== generation) {
            return;
          }
        }
        const result = await requestWithTimeout<WizardStartResult>(
          client,
          "wizard.start",
          {
            flow: "channels",
            ...(channel ? { channel } : {}),
          },
          cancelRunningWizardResult.bind(null, client),
        );
        if (currentGeneration !== generation) {
          cancelRunningWizardResult(client, result);
          return;
        }
        wizardSessionId = result.sessionId ?? null;
        applyResult(result);
      } catch (err) {
        if (currentGeneration !== generation) {
          return;
        }
        if (
          isGatewayProtocolResponseError(err) &&
          err.gatewayCode === ErrorCodes.UNAVAILABLE &&
          err.retryable &&
          asNullableRecord(err.details)?.reason === "request-start-timeout"
        ) {
          currentChannel = null;
          abortController = null;
          setState({ phase: "idle" });
          throw err;
        }
        setState({ phase: "error", channel, message: formatUiError(err) });
      }
    },
    async answer(value: unknown): Promise<void> {
      const current = currentState;
      if (!getClient() || !wizardSessionId || current.phase !== "step" || current.busy) {
        return;
      }
      const generation = currentGeneration;
      if (current.step.type === "select" && typeof value === "string" && isKnownChannel(value)) {
        currentChannel ??= value;
      }
      setState({ ...current, busy: true, validationError: null });
      await advance(generation, { stepId: current.step.id, value });
    },
    async cancel(): Promise<void> {
      const client = getClient();
      const sessionId = wizardSessionId;
      currentGeneration += 1;
      wizardSessionId = null;
      abortController?.abort();
      abortController = null;
      currentChannel = null;
      setState({ phase: "idle" });
      if (client && sessionId) {
        const completion = Promise.resolve()
          .then(() => requestWithTimeout(client, "wizard.cancel", { sessionId, closeInput: true }))
          .catch(() => {});
        pendingCancellation = { client, completion };
        await completion;
        if (pendingCancellation?.completion === completion) {
          pendingCancellation = null;
        }
      }
    },
  };
}
