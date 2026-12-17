import {
  createSessionProjection,
  reduceSessionProjectionRunEvent,
} from "@openclaw/gateway-client/browser";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { dictationAudioConsent } from "../../app/settings.ts";
import { t } from "../../i18n/index.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { generateUUID } from "../../lib/uuid.ts";

export function recoveredDictationDelivery() {
  return {
    sendRunId: generateUUID(),
    sendAttempts: 0,
    sendRequestStartedAtMs: undefined,
    sendState: "failed" as const,
    sendError: t("chat.sendErrors.dictationResend"),
  };
}

export type DictationAudio = {
  readonly consent: AbortSignal;
  readonly available: boolean;
  discard(): void;
  take(): { wavBase64: string } | undefined;
};

export class DictationSubmission {
  private phase: "pending" | "interrupted" | "audio" | "text" = "pending";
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
    return this.phase === "interrupted" || (this.phase === "pending" && !this.ownsDraft());
  }
  get sentAudio() {
    return this.phase === "audio";
  }
  get pending() {
    return this.phase === "pending";
  }
  private get eligible() {
    return (
      this.clip.available &&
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
    host: { client?: Pick<GatewayBrowserClient, "request"> | null },
    sessionKey: string,
    agentId: string | undefined,
  ) {
    if (!this.eligible || !host.client || this.interrupted) {
      return false;
    }
    try {
      const result = await host.client.request<{ supported: unknown }>("chat.dictationSupport", {
        sessionKey,
        ...(agentId ? { agentId } : {}),
      });
      if (result?.supported !== true) {
        this.discard();
        return false;
      }
    } catch {
      this.discard();
      return false;
    }
    return this.eligible && !this.interrupted;
  }

  async awaitHandoff() {
    while (this.eligible && !this.interrupted && this.editing()) {
      await new Promise<void>((resolve) => {
        this.resume = resolve;
      });
    }
    return !this.interrupted && !this.editing();
  }

  start() {
    if (!this.pending || this.interrupted) {
      this.interrupt();
      throw new Error(t("chat.sendErrors.dictationResend"));
    }
    const audio = this.eligible ? this.clip.take() : undefined;
    this.phase = audio ? "audio" : "text";
    this.discard();
    return audio;
  }
}

type PendingDictation = {
  matches: (key: string, agent?: string) => boolean;
  recover: (runId: string) => void;
};
const pending = new WeakMap<object, Map<string, PendingDictation>>();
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
) {
  const { runId } = event;
  const turns = pending.get(owner);
  const turn = runId && turns?.get(runId);
  if (!turn) {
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
  turn.recover(runId);
}
