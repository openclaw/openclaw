import { toStringifiedError } from "openclaw/plugin-sdk/error-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { readStringField as readString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { isTerminalTurnStatus, readCodexNotificationItem } from "./attempt-notifications.js";
import type { CodexAppServerClient } from "./client.js";
import { CodexUsageProjection } from "./event-projector-usage.js";
import { isJsonObject, type CodexThreadItem, type CodexTurn, type JsonObject } from "./protocol.js";
import { getCodexAppServerTurnRouter, type CodexThreadRouteReservation } from "./turn-router.js";

type RouteHandlers = Parameters<CodexThreadRouteReservation["activate"]>[0];

function isResponseActivity(method: string, params: JsonObject): boolean {
  if (method === "item/started" || method === "item/completed") {
    return readCodexNotificationItem(params)?.type !== "userMessage";
  }
  if (method === "rawResponseItem/completed") {
    const item = params.item;
    return !(
      isJsonObject(item) &&
      item.type === "message" &&
      (item.role === "user" || item.role === "developer" || item.role === "system")
    );
  }
  return (
    method.startsWith("item/") ||
    method.startsWith("hook/") ||
    method === "rawResponse/completed" ||
    method === "turn/plan/updated" ||
    method === "turn/diff/updated"
  );
}

export class CodexEphemeralTurn {
  readonly route: CodexThreadRouteReservation;
  private readonly completion = createDeferred<void>();
  private readonly usage = new CodexUsageProjection();
  private readonly items = new Map<string, CodexThreadItem>();
  private readonly assistantItems = new Map<string, string>();
  private assistantText = "";
  private responseActivity = false;
  private turn: CodexTurn | undefined;
  private error: JsonObject | undefined;

  constructor(
    client: CodexAppServerClient,
    threadId: string,
    private readonly options: RouteHandlers & {
      textMode: "last" | "all";
      onAssistantMessageStart?: () => Promise<void> | void;
      waitForTerminalOnError?: (notification: JsonObject) => boolean;
    },
  ) {
    this.route = getCodexAppServerTurnRouter(client).reserveThread({
      threadId,
      ...options,
      onNotification: async (notification, scope) => {
        const params = isJsonObject(notification.params) ? notification.params : undefined;
        if (params && scope.turnId) {
          this.responseActivity ||= isResponseActivity(notification.method, params);
          if (notification.method === "item/completed" && options.textMode === "all") {
            const item = readCodexNotificationItem(params);
            if (item) {
              this.items.set(item.id, item);
              if (item.type === "agentMessage" && item.text) {
                this.assistantItems.set(item.id, item.text);
              }
            }
          } else if (notification.method === "item/agentMessage/delta") {
            const delta = readString(params, "delta") ?? "";
            const itemId = readString(params, "itemId") ?? readString(params, "id") ?? "assistant";
            const firstDelta = !this.assistantText && Boolean(delta);
            this.assistantText += delta;
            if (delta && options.textMode === "all") {
              this.assistantItems.set(itemId, `${this.assistantItems.get(itemId) ?? ""}${delta}`);
            }
            if (firstDelta) {
              await options.onAssistantMessageStart?.();
            }
          } else if (notification.method === "rawResponse/completed") {
            this.usage.record(params);
          } else if (notification.method === "thread/tokenUsage/updated") {
            this.usage.recordThread(params);
          } else if (notification.method === "turn/completed") {
            if (notification.completedTurn) {
              this.turn = notification.completedTurn;
              this.completion.resolve();
            }
          } else if (notification.method === "error") {
            this.usage.invalidateContext();
            if (params.willRetry !== true) {
              this.error = params;
              if (!options.waitForTerminalOnError?.(params)) {
                this.completion.resolve();
              }
            }
          }
        }
        await options.onNotification?.(notification, scope);
      },
    });
    this.route.armTurn();
  }

  get completed(): boolean {
    return this.turn !== undefined;
  }

  async wait(
    turn: CodexTurn,
    options: {
      signal: AbortSignal;
      abortError: () => Error;
      timeout?: { ms: number; error: Error };
    },
  ) {
    if (isTerminalTurnStatus(turn.status)) {
      this.turn = turn;
      this.completion.resolve();
    }
    const completion = this.route
      .bindTurn(turn.id, { completed: isTerminalTurnStatus(turn.status) })
      .then(() => this.completion.promise);
    const signals = [this.route.signal, options.signal];
    const abortError = () =>
      options.signal.aborted ? options.abortError() : toStringifiedError(this.route.signal.reason);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort = () => {};
    try {
      await Promise.race([
        completion,
        new Promise<never>((_resolve, reject) => {
          abort = () => {
            if (options.signal.aborted || !this.route.completed) {
              reject(abortError());
            }
          };
          for (const signal of signals) {
            signal.addEventListener("abort", abort, { once: true });
            if (signal.aborted) {
              abort();
            }
          }
          const timeout = options.timeout;
          if (timeout) {
            timer = setTimeout(() => reject(timeout.error), timeout.ms);
            timer.unref?.();
          }
        }),
      ]);
    } finally {
      clearTimeout(timer);
      for (const signal of signals) {
        signal.removeEventListener("abort", abort);
      }
    }
    const items = new Map(this.items);
    for (const item of this.turn?.items ?? []) {
      items.set(item.id, item);
    }
    const messages = (
      this.options.textMode === "last" ? (this.turn?.items ?? []) : [...items.values()]
    )
      .filter((item) => item.type === "agentMessage")
      .map((item) => item.text.trim())
      .filter(Boolean);
    const text =
      this.options.textMode === "last"
        ? messages.at(-1) || this.assistantText
        : messages.join("\n\n") ||
          [...this.assistantItems.values()]
            .map((message) => message.trim())
            .filter(Boolean)
            .join("\n\n");
    return {
      turn: this.turn,
      error: this.error,
      responseActivity:
        this.responseActivity ||
        turn.items.some((item) => item.type !== "userMessage") ||
        Boolean(this.turn?.items.some((item) => item.type !== "userMessage")),
      items: [...items.values()],
      text: text.trim(),
      usage: this.usage.usage,
    };
  }
}
