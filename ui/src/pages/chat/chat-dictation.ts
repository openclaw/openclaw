import {
  GatewayPayloadLimitError,
  createSessionProjection,
  reduceSessionProjectionRunEvent,
} from "@openclaw/gateway-client/browser";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { dictationAudioConsent } from "../../app/settings.ts";
import { showConfirmDialog } from "../../components/confirm-dialog.ts";
import { t } from "../../i18n/index.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { generateUUID } from "../../lib/uuid.ts";

export function dictationSizeGuidance(kind: unknown) {
  return kind === "dictation_context_too_large"
    ? t("chat.sendErrors.dictationContextRejected")
    : kind === "dictation_too_large"
      ? t("chat.sendErrors.dictationSizeRejected")
      : undefined;
}

export function recoveredDictationDelivery(sendError = t("chat.sendErrors.dictationResend")) {
  return {
    sendRunId: generateUUID(),
    sendAttempts: 0,
    sendRequestStartedAtMs: undefined,
    sendState: "failed" as const,
    sendError,
  };
}

export type DictationAudio = {
  readonly consent: AbortSignal;
  readonly available: boolean;
  readonly wavBase64Length: number;
  discard(): void;
  take(): { wavBase64: string } | undefined;
};

export class DictationSubmission {
  private phase: "pending" | "interrupted" | "audio" | "text" | "kept" = "pending";
  private resume?: () => void;
  private readonly stop: () => void;

  constructor(
    private readonly clip: DictationAudio,
    private readonly ownsDraft: () => boolean,
    private readonly recover: () => void,
    private readonly editing: () => boolean,
  ) {
    this.stop = listen(clip.consent, "abort", this.discard, { once: true });
  }

  get interrupted() {
    return this.keptDraft || this.phase === "interrupted" || (this.pending && !this.ownsDraft());
  }
  get keptDraft() {
    return this.phase === "kept";
  }
  get sentAudio() {
    return this.phase === "audio";
  }
  get pending() {
    return this.phase === "pending";
  }
  private get eligible() {
    return (
      this.clip.wavBase64Length > 0 &&
      !this.clip.consent.aborted &&
      this.clip.consent === dictationAudioConsent()
    );
  }

  readonly cancelEdit = () => {
    if (this.interrupted) {
      this.recover();
    }
    this.resumeEdit();
  };
  private resumeEdit() {
    this.resume?.();
    this.resume = undefined;
  }
  readonly discard = () => {
    this.clip.discard();
    this.resumeEdit();
  };
  readonly interrupt = () => {
    if (this.pending) {
      this.phase = "interrupted";
    }
    this.discard();
  };
  dispose() {
    this.stop();
    this.discard();
  }

  async prepare(
    host: { client?: Pick<GatewayBrowserClient, "request" | "hello"> | null },
    sessionKey: string,
    agentId: string | undefined,
    message: string,
    signal: AbortSignal,
  ) {
    if (!this.eligible || !host.client || this.interrupted) {
      return false;
    }
    let maxBytes = host.client.hello?.policy?.maxPayload ?? Infinity;
    try {
      const result = await host.client.request<{ supported: unknown; maxRequestBytes?: unknown }>(
        "chat.dictationSupport",
        {
          sessionKey,
          ...(agentId ? { agentId } : {}),
        },
      );
      if (result?.supported !== true) {
        this.discard();
        return false;
      }
      const limit = result.maxRequestBytes;
      if (typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0) {
        maxBytes = Math.min(maxBytes, limit);
      }
    } catch {
      this.discard();
      return false;
    }
    if (!this.eligible || this.interrupted) {
      return false;
    }
    if (
      !this.clip.available ||
      this.clip.wavBase64Length + new TextEncoder().encode(JSON.stringify(message)).byteLength >
        maxBytes
    ) {
      await this.confirmTextOnly(signal);
      return false;
    }
    return true;
  }

  async awaitHandoff() {
    while (this.eligible && !this.interrupted && this.editing()) {
      await new Promise<void>((resolve) => {
        this.resume = resolve;
      });
    }
    return !this.interrupted && !this.editing();
  }

  async send(
    signal: AbortSignal,
    request: (audio?: { wavBase64: string }) => Promise<unknown>,
    track: () => (() => void) | undefined,
  ) {
    if (!this.pending || this.interrupted) {
      this.interrupt();
      throw new Error(t("chat.sendErrors.dictationResend"));
    }
    if (!this.eligible) {
      this.phase = "text";
      this.discard();
      return request();
    }
    const audio = this.clip.take();
    this.discard();
    if (audio) {
      this.phase = "audio";
      const stopTrackingDelivery = track();
      try {
        return await request(audio);
      } catch (error) {
        if (!(error instanceof GatewayPayloadLimitError)) {
          throw error;
        }
        stopTrackingDelivery?.();
      }
    }
    if (!(await this.confirmTextOnly(signal))) {
      throw new Error(t("chat.sendErrors.dictationTooLarge"));
    }
    return request();
  }

  private async confirmTextOnly(signal: AbortSignal) {
    this.discard();
    this.phase = "kept";
    const canConfirm = () => !signal.aborted && this.ownsDraft() && !this.editing();
    if (!canConfirm()) {
      return false;
    }
    const confirmed = await showConfirmDialog({
      title: t("chat.sendErrors.dictationTooLarge"),
      message: t("chat.sendErrors.dictationTooLargeChoice"),
      confirmLabel: t("chat.sendErrors.sendTextOnly"),
      cancelLabel: t("chat.sendErrors.keepDraft"),
      signal,
      canConfirm,
    }).catch(() => false);
    if (!confirmed || !canConfirm()) {
      return false;
    }
    this.phase = "text";
    return true;
  }
}

type PendingDictation = {
  text: string;
  matches: (key: string, agent?: string) => boolean;
  recover: (
    runId: string,
    text: string,
    guidance: string,
  ) => ((guidance: string) => void) | undefined;
};
const pending = new WeakMap<object, Map<string, PendingDictation>>();
const warning = new WeakMap<
  object,
  {
    runId: string;
    matches: PendingDictation["matches"];
    replace: (guidance: string) => void;
  }
>();

export function hasDictationWarning(host: object, runId: string) {
  return warning.get(host)?.runId === runId;
}

export function hasPendingDictationTurn(host: object, runId?: string): boolean {
  const turns = pending.get(host);
  return Boolean(runId ? turns?.has(runId) : turns?.size);
}

export function registerDictationTurn(host: object, runId: string, turn: PendingDictation) {
  const turns = pending.get(host) ?? new Map<string, PendingDictation>();
  pending.set(host, turns);
  turns.set(runId, turn);
  return (acceptedRunId?: string) => {
    if (turns.get(runId) !== turn) {
      return;
    }
    turns.delete(runId);
    if (acceptedRunId) {
      turns.set(acceptedRunId, turn);
    }
  };
}

export function settleDictationTurn(
  owner: object,
  event:
    | (Parameters<typeof reduceSessionProjectionRunEvent>[1] & {
        sessionKey: string;
        agentId?: string;
        runId?: string;
      })
    | { runId: string; sessionKey: string; agentId?: string; outcome: "done" | "interrupted" },
  guidance?: string,
) {
  const { runId } = event;
  const turns = pending.get(owner);
  const turn = runId && turns?.get(runId);
  if (!turn) {
    const previous = guidance && warning.get(owner);
    if (previous && previous.runId === runId && previous.matches(event.sessionKey, event.agentId)) {
      warning.delete(owner);
      previous.replace(guidance);
    }
    return;
  }
  if (!turn.matches(event.sessionKey, event.agentId)) {
    return;
  }
  const status =
    "outcome" in event
      ? event.outcome
      : reduceSessionProjectionRunEvent(createSessionProjection(), event)?.currentRun?.status;
  if (!status || status === "streaming" || status === "yielded") {
    return;
  }
  turns?.delete(runId);
  if (status === "done" || status === "completed") {
    return;
  }
  const replace = turn.recover(runId, turn.text, guidance ?? t("chat.sendErrors.dictationResend"));
  if (!guidance && replace) {
    warning.set(owner, { runId, matches: turn.matches, replace });
  }
}
