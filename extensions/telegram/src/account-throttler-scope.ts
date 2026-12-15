import { AsyncLocalStorage } from "node:async_hooks";
import { parseStrictInteger } from "openclaw/plugin-sdk/number-runtime";

export type TelegramApiPayload = {
  chat_id?: unknown;
  direct_messages_topic_id?: unknown;
  message_id?: unknown;
  message_thread_id?: unknown;
};

export function resolveForumLaneKey(payload: TelegramApiPayload): string {
  for (const [field, prefix] of [
    ["message_thread_id", "topic"],
    ["direct_messages_topic_id", "direct-topic"],
    ["message_id", "message"],
  ] as const) {
    const id = parseStrictInteger(payload[field]);
    if (id !== undefined) {
      return `${prefix}:${id}`;
    }
  }
  return "main";
}

export class TelegramPreviewTurn {
  readonly #holds = new Set<() => void>();

  hold(release: () => void): () => void {
    this.#holds.add(release);
    return () => {
      this.#holds.delete(release);
    };
  }

  release(): void {
    const holds = [...this.#holds];
    this.#holds.clear();
    for (const release of holds) {
      release();
    }
  }
}

type TelegramPreviewScope = {
  lane: string | undefined;
  turn: TelegramPreviewTurn | undefined;
  dispatched: boolean;
};
export type TelegramRequestScope = {
  replaceable?: true;
  preview?: TelegramPreviewScope;
  assertCurrent?: () => void;
};
export const requestScopes = new AsyncLocalStorage<TelegramRequestScope>();

/** Runs Telegram calls whose content the next update supersedes, such as stream previews. */
export function runReplaceableTelegramRequest<T>(
  run: () => Promise<T>,
  thread?: Pick<TelegramApiPayload, "direct_messages_topic_id" | "message_thread_id">,
  turn?: TelegramPreviewTurn,
): Promise<T> {
  return requestScopes.run(
    {
      ...requestScopes.getStore(),
      replaceable: true,
      preview: { lane: thread ? resolveForumLaneKey(thread) : undefined, turn, dispatched: false },
    },
    run,
  );
}

/**
 * Runs Telegram calls whose caller checked send authority before entering the
 * API. A flood wait happens inside that call, so the limiter re-runs the check
 * after every wait and before the next attempt reaches Telegram.
 */
export function runAuthorizedTelegramRequest<T>(
  assertCurrent: (() => void) | undefined,
  run: () => Promise<T>,
): Promise<T> {
  if (!assertCurrent) {
    return run();
  }
  const outer = requestScopes.getStore();
  const outerAssert = outer?.assertCurrent;
  return requestScopes.run(
    {
      ...outer,
      assertCurrent: outerAssert
        ? () => {
            outerAssert();
            assertCurrent();
          }
        : assertCurrent,
    },
    run,
  );
}
