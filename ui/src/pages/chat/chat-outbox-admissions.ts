import {
  type StoredChatOutboxScope,
  storedChatOutboxScopeKey,
} from "../../lib/chat/outbox-store-scope.ts";
import type { ChatComposerScope as Composer } from "../../lib/chat/outbox-store.ts";
import { listen } from "../../lib/reactive/listener.ts";
import type { DictationAudio } from "./chat-dictation.ts";

export class ChatOutboxAdmissions {
  private readonly recordings = new Map<
    string,
    {
      host: Composer;
      scopeKey: string;
      runId: string;
      clip: DictationAudio;
      resume?: () => void;
      stop: () => void;
    }
  >();
  private readonly requests = new Set<{
    host: Composer;
    client: Composer["client"];
    scopeKey: string;
    runId: string;
    controller: AbortController;
  }>();

  private readonly pending = new Map<string, Set<string>>();
  private readonly settled = new Map<string, Set<() => void>>();

  constructor(private readonly onRequestReleased: () => void) {}

  get hasRequests(): boolean {
    return this.requests.size > 0;
  }

  beginRequest(host: Composer, scope: StoredChatOutboxScope, runId: string) {
    const request = {
      host,
      client: host.client,
      scopeKey: storedChatOutboxScopeKey(scope),
      runId,
      controller: new AbortController(),
    };
    this.requests.add(request);
    return {
      signal: request.controller.signal,
      release: () => {
        this.requests.delete(request);
        this.onRequestReleased();
      },
    };
  }
  cancelRequests(host: Composer, scope?: StoredChatOutboxScope, runId?: string): void {
    const scopeKey = scope ? storedChatOutboxScopeKey(scope) : undefined;
    for (const [id, recording] of this.recordings) {
      const matches = scope
        ? recording.host.client === host.client && recording.scopeKey === scopeKey
        : recording.host === host;
      if (matches && (!runId || recording.runId === runId)) {
        this.discardRecording(id);
      }
    }
    for (const request of this.requests) {
      const matches = scope
        ? request.client === host.client && request.scopeKey === scopeKey
        : request.host === host;
      if (matches && (!runId || request.runId === runId)) {
        request.controller.abort();
      }
    }
  }

  holdRecording(
    host: Composer,
    scope: StoredChatOutboxScope,
    id: string,
    runId: string,
    clip: DictationAudio,
  ) {
    this.hold(scope, [id]);
    const stop = listen(clip.consent, "abort", () => this.discardRecording(id), { once: true });
    this.recordings.set(id, { host, scopeKey: storedChatOutboxScopeKey(scope), runId, clip, stop });
    if (clip.consent.aborted) {
      this.discardRecording(id);
    }
  }

  waitForRecordingEdit(id: string) {
    const recording = this.recordings.get(id);
    if (!recording) {
      return undefined;
    }
    return new Promise<void>((resolve) => {
      recording.resume = resolve;
    });
  }

  resumeRecording(id: string) {
    const recording = this.recordings.get(id);
    recording?.resume?.();
    if (recording) {
      delete recording.resume;
    }
  }

  discardRecording(id: string) {
    const recording = this.recordings.get(id);
    if (recording) {
      recording.clip.wavBase64 = "";
      recording.stop();
      this.recordings.delete(id);
      recording.resume?.();
    }
  }

  hold(scope: StoredChatOutboxScope, ids: readonly string[], onSettled?: () => void): void {
    const key = storedChatOutboxScopeKey(scope);
    const pending = this.pending.get(key) ?? new Set<string>();
    ids.forEach((id) => pending.add(id));
    if (pending.size) {
      this.pending.set(key, pending);
      if (onSettled) {
        const callbacks = this.settled.get(key) ?? new Set<() => void>();
        callbacks.add(onSettled);
        this.settled.set(key, callbacks);
      }
    } else {
      onSettled?.();
    }
  }

  has(scope: StoredChatOutboxScope, exceptId?: string): boolean {
    const pending = this.pending.get(storedChatOutboxScopeKey(scope));
    return pending !== undefined && (pending.size > 1 || !exceptId || !pending.has(exceptId));
  }

  release(id: string): void {
    this.discardRecording(id);
    for (const [key, pending] of this.pending) {
      pending.delete(id);
      if (!pending.size) {
        this.pending.delete(key);
        const callbacks = this.settled.get(key);
        this.settled.delete(key);
        for (const callback of callbacks ?? []) {
          callback();
        }
      }
    }
  }
}
