import { untrack } from "solid-js";
import { listen } from "../../../lib/reactive/listener.ts";
import { assistantGroupCanOwnActiveRunStatus } from "../chat-assistant-reply.ts";
import { persistedMessageEntryId } from "../chat-thread-items.ts";
import type { buildCachedChatItems } from "../chat-thread.ts";
import { steerTargetRunId } from "../stream-causal-boundary.ts";

export class ChatMessageEntryAnimations {
  private input: ReturnType<typeof buildCachedChatItems> | null = null;
  private projected: ReadonlyMap<string, string | null> = new Map();
  private committed: ReadonlyMap<string, string | null> = new Map();
  private readonly refs = new Map<string, (element?: Element) => void>();
  private readonly seen = new Set<string>();
  private readonly pending = new Set<string>();
  private readonly active = new Map<HTMLElement, () => void>();
  private enabled = false;

  get projectedKeys(): ReadonlyMap<string, string | null> {
    return this.projected;
  }

  // A message that replaces a live Talk caption was already on screen, so it does not enter.
  project(
    items: ReturnType<typeof buildCachedChatItems>,
    readCaptionIds?: () => ReadonlySet<string>,
  ): ReadonlyMap<string, string | null> {
    if (this.input === items) {
      return this.projected;
    }
    // Read untracked: a replacing message changes the items, which already reruns this.
    const captionIds = readCaptionIds && untrack(readCaptionIds);
    const entries = new Map<string, string | null>();
    for (const item of items) {
      if (
        item.kind === "group" &&
        (item.role === "user" || assistantGroupCanOwnActiveRunStatus(item))
      ) {
        for (const source of item.messages) {
          entries.set(
            source.key,
            item.role === "user" &&
              !steerTargetRunId(source.message) &&
              !(captionIds?.size && captionIds.has(persistedMessageEntryId(source.message) ?? ""))
              ? source.key
              : null,
          );
        }
      } else if (item.kind === "stream") {
        entries.set(item.key, null);
      }
    }
    this.input = items;
    this.projected = entries;
    return entries;
  }

  sync(entries: ReadonlyMap<string, string | null>, enabled: boolean): void {
    if (entries === this.committed && enabled === this.enabled) {
      return;
    }
    const keys = [...entries.keys()];
    const previousHead = keys.findIndex((key) => this.committed.has(key));
    this.pending.clear();
    for (const [index, key] of keys.entries()) {
      const identity = entries.get(key);
      if (identity == null) {
        continue;
      }
      if (
        enabled &&
        this.enabled &&
        (this.committed.size === 0 || (previousHead >= 0 && index >= previousHead)) &&
        !this.seen.has(identity)
      ) {
        this.pending.add(identity);
      }
      if (!this.refs.has(key)) {
        let current: HTMLElement | undefined;
        this.refs.set(key, (element) => {
          if (current !== element) {
            if (current) {
              this.active.get(current)?.();
            }
            current = element instanceof HTMLElement ? element : undefined;
          }
          if (current && this.pending.delete(identity)) {
            const arriving = current;
            this.active.get(arriving)?.();
            if (globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
              return;
            }
            const finish = () => {
              if (this.active.get(arriving) !== finish) {
                return;
              }
              this.active.delete(arriving);
              stopEnd();
              stopCancel();
              arriving.classList.remove("chat-bubble--enter");
            };
            const settled = (event: AnimationEvent) => {
              if (event.target === arriving && event.animationName === "chat-message-enter") {
                finish();
              }
            };
            this.active.set(arriving, finish);
            const stopEnd = listen(arriving, "animationend", settled);
            const stopCancel = listen(arriving, "animationcancel", settled);
            arriving.classList.add("chat-bubble--enter");
          }
        });
      }
    }
    for (const key of this.refs.keys()) {
      if (!entries.has(key)) {
        this.refs.get(key)?.(undefined);
        this.refs.delete(key);
      }
    }
    for (const identity of entries.values()) {
      if (identity !== null) {
        this.seen.add(identity);
      }
    }
    this.committed = entries;
    this.enabled = enabled;
  }

  refFor = (key: string): ((element?: Element) => void) | undefined => this.refs.get(key);
  didCommit(): void {
    this.pending.clear();
  }
  disconnect(): void {
    this.enabled = false;
    this.pending.clear();
    for (const finish of this.active.values()) {
      finish();
    }
  }
}
