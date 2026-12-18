import {
  GatewayPayloadLimitError,
  createSessionProjection,
  reduceSessionProjectionRunEvent,
  type SessionProjectionEvent,
  type SessionProjectionState,
} from "@openclaw/gateway-client/browser";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { readRunFailureNotice } from "../../../../src/shared/run-failure-notice.js";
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
  releaseSamples(): void;
  discard(): void;
  take(): { wavBase64: string } | undefined;
};

export class DictationSubmission {
  private phase: "pending" | "interrupted" | "audio" | "text" | "kept" | "rejected" = "pending";
  private resume?: () => void;
  private readonly stop: () => void;

  constructor(
    private readonly clip: DictationAudio,
    private readonly ownsDraft: () => boolean,
    private readonly recover: (rejection?: string) => void,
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
  reject(message: string) {
    this.phase = "rejected";
    this.recover(message);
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
    if (
      this.clip.available &&
      this.clip.wavBase64Length + new TextEncoder().encode(JSON.stringify(message)).byteLength >
        maxBytes
    ) {
      this.clip.releaseSamples();
    }
    if (!(await this.awaitHandoff()) || !this.eligible) {
      return false;
    }
    if (!this.clip.available) {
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

type DictationWarning = {
  queueId?: string;
  current: () => boolean;
  replace: (guidance: string) => void;
};

type PendingDictation = {
  text: string;
  matches: (key: string, agent?: string, sessionId?: string) => boolean;
  recover: (runId: string, text: string, guidance: string) => DictationWarning | undefined;
};
type TrackedDictation = PendingDictation | (Pick<PendingDictation, "matches"> & DictationWarning);
const tracked = new WeakMap<object, Map<string, TrackedDictation>>();

function retireStaleWarnings(turns: Map<string, TrackedDictation>, next?: DictationWarning) {
  for (const [runId, turn] of turns) {
    if ("replace" in turn && ((next && turn.queueId === next.queueId) || !turn.current())) {
      turns.delete(runId);
    }
  }
}

export function hasPendingDictationTurn(host: object, runId?: string): boolean {
  const turns = tracked.get(host);
  if (!turns?.size) {
    return false;
  }
  if (runId) {
    const turn = turns.get(runId);
    return Boolean(turn && "text" in turn);
  }
  for (const turn of turns.values()) {
    if ("text" in turn) {
      return true;
    }
  }
  return false;
}

export function registerDictationTurn(host: object, runId: string, turn: PendingDictation) {
  const turns = tracked.get(host) ?? new Map<string, TrackedDictation>();
  tracked.set(host, turns);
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

export function settleDictationHistory(
  host: { sessionKey: string },
  { scope, entries }: SessionProjectionState,
  event: Extract<SessionProjectionEvent, { type: "snapshotLoaded" | "messagePersisted" }>,
) {
  const turns = tracked.get(host);
  if (!turns?.size) {
    return;
  }
  if (event.type === "messagePersisted") {
    const message = asOptionalRecord(event.message);
    if (
      !message?.openclawRunError &&
      asOptionalRecord(message?.["__openclaw"])?.dictationAudioSent !== true
    ) {
      return;
    }
  }
  retireStaleWarnings(turns);
  for (const { identity, message, pending } of entries) {
    if (!turns.size) {
      break;
    }
    if (
      !identity ||
      pending ||
      identity.isImported ||
      (!identity.id && identity.sequence === null)
    ) {
      continue;
    }
    const runId = identity.role === "user" ? identity.sendId : identity.runId;
    if (!runId || !turns.has(runId)) {
      continue;
    }
    const record = asOptionalRecord(message);
    const receipt =
      identity.role === "user" &&
      asOptionalRecord(record?.["__openclaw"])?.dictationAudioSent === true;
    const failure =
      identity.role === "custom" && record?.customType === "run-failed-before-reply"
        ? readRunFailureNotice(message)
        : undefined;
    if (!receipt && failure?.runId !== runId) {
      continue;
    }
    settleDictationTurn(
      host,
      {
        runId,
        sessionKey: scope.sessionKey ?? host.sessionKey,
        sessionId: scope.sessionId,
        agentId: scope.agentId,
        outcome: receipt ? "done" : "interrupted",
      },
      dictationSizeGuidance(failure?.cause?.providerRuntimeFailureKind),
    );
  }
}

export function settleDictationTurn(
  owner: object,
  event:
    | (Parameters<typeof reduceSessionProjectionRunEvent>[1] & {
        sessionKey: string;
        sessionId?: string;
        agentId?: string;
        runId?: string;
      })
    | {
        runId: string;
        sessionKey: string;
        sessionId?: string;
        agentId?: string;
        outcome: "done" | "interrupted";
      },
  guidance?: string,
) {
  const { runId } = event;
  const turns = tracked.get(owner);
  const turn = runId && turns?.get(runId);
  if (!turns || !turn || !turn.matches(event.sessionKey, event.agentId, event.sessionId)) {
    return;
  }
  if ("replace" in turn) {
    if (guidance) {
      turns.delete(runId);
      if (turn.current()) {
        turn.replace(guidance);
      }
    }
    return;
  }
  const status =
    "outcome" in event
      ? event.outcome
      : reduceSessionProjectionRunEvent(createSessionProjection(), event)?.currentRun?.status;
  if (!status || status === "streaming" || status === "yielded") {
    return;
  }
  turns.delete(runId);
  if (status === "done" || status === "completed") {
    return;
  }
  const warning = turn.recover(runId, turn.text, guidance ?? t("chat.sendErrors.dictationResend"));
  if (!guidance && warning) {
    retireStaleWarnings(turns, warning);
    turns.set(runId, { matches: turn.matches, ...warning });
  }
}
