import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { hasNativeExternalLink, postNativeExternalLink } from "../../app/native-link-routing.ts";
import { dispatchWidgetPrompt } from "../../components/mcp-app-security.ts";
import { openExternalUrlSafe } from "../open-external-url.ts";

type BoardWidgetBridgeRequest = {
  type: "openclaw:widget-bridge-request";
  id: string;
  method: string;
  params: unknown;
  ticket: string;
};

export type BoardWidgetBridgeGatewayClient = {
  request: (method: string, params: Record<string, unknown>) => Promise<unknown>;
};

const STATE_PAYLOAD_MAX_BYTES = 8 * 1024;
const STATE_COALESCE_WINDOW_MS = 5_000;
const STATE_RATE_WINDOW_MS = 60_000;
const STATE_RATE_MAX_ATTEMPTS = 12;

function consumeUserActivation(): boolean {
  try {
    document.createElement("input").showPicker();
  } catch {
    return false;
  }
  return !navigator.userActivation.isActive;
}

export function isBoardWidgetBridgeRequest(value: unknown): value is BoardWidgetBridgeRequest {
  if (!value || typeof value !== "object") {
    return false;
  }
  const request = value as Partial<BoardWidgetBridgeRequest>;
  return (
    request.type === "openclaw:widget-bridge-request" &&
    typeof request.id === "string" &&
    request.id.length > 0 &&
    request.id.length <= 128 &&
    typeof request.method === "string" &&
    typeof request.ticket === "string"
  );
}

function requiredString(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`widget host request ${key} is required`);
  }
  return value;
}

export class BoardWidgetBridgeOwner {
  private readonly recentStatePayloads = new Map<string, number>();
  private readonly pendingStates = new Map<string, Promise<unknown>>();
  private stateAttemptTimes: number[] = [];

  constructor(
    private readonly options: {
      frame: HTMLIFrameElement;
      ticket: string;
      client: BoardWidgetBridgeGatewayClient;
      rateKey: string;
      confirmPrompt: (text: string) => boolean | Promise<boolean>;
      widgetActivated: () => Promise<boolean>;
    },
  ) {
    this.options = { ...options };
  }

  updateIdentity(frame: HTMLIFrameElement, ticket: string): void {
    this.options.frame = frame;
    this.options.ticket = ticket;
  }

  private async emitState(payload: unknown): Promise<unknown> {
    const serialized = JSON.stringify(payload);
    if (serialized === undefined) {
      throw new Error("widget state payload must be JSON");
    }
    const bytes = new TextEncoder().encode(serialized).byteLength;
    if (bytes > STATE_PAYLOAD_MAX_BYTES) {
      throw new Error(`widget state payload exceeds ${STATE_PAYLOAD_MAX_BYTES} UTF-8 bytes`);
    }
    const nowMs = Date.now();
    for (const [recentPayload, emittedAtMs] of this.recentStatePayloads) {
      if (nowMs - emittedAtMs >= STATE_COALESCE_WINDOW_MS) {
        this.recentStatePayloads.delete(recentPayload);
      }
    }
    if (this.recentStatePayloads.has(serialized)) {
      return { ok: true, appended: false, coalesced: true };
    }
    const pendingState = this.pendingStates.get(serialized);
    if (pendingState) {
      return await pendingState;
    }
    this.stateAttemptTimes = this.stateAttemptTimes.filter(
      (attemptAtMs) => nowMs - attemptAtMs < STATE_RATE_WINDOW_MS,
    );
    if (this.stateAttemptTimes.length >= STATE_RATE_MAX_ATTEMPTS) {
      throw new Error("widget state emission rate limit exceeded");
    }
    this.stateAttemptTimes.push(nowMs);
    const { client, ticket } = this.options;
    const request = client.request("board.event", { ticket, payload });
    this.pendingStates.set(serialized, request);
    try {
      const result = await request;
      this.recentStatePayloads.set(serialized, Date.now());
      return result;
    } finally {
      if (this.pendingStates.get(serialized) === request) {
        this.pendingStates.delete(serialized);
      }
    }
  }

  async handle(
    request: BoardWidgetBridgeRequest,
    options: { promptUserActivated?: boolean; isCurrent?: () => boolean } = {},
  ): Promise<unknown> {
    if (request.ticket !== this.options.ticket) {
      throw new Error("widget view ticket does not match the active frame");
    }
    const params = request.params;
    if (!isRecord(params)) {
      throw new Error("widget host request params are invalid");
    }
    switch (request.method) {
      case "host.open": {
        const url = requiredString(params, "url");
        if (!/^https?:\/\//i.test(url) || !URL.canParse(url)) {
          throw new Error("widget link url is invalid");
        }
        if (hasNativeExternalLink()) {
          const activated =
            navigator.userActivation?.isActive && (await this.options.widgetActivated());
          if (options.isCurrent?.() === false) {
            throw new Error("widget link request is no longer current");
          }
          if (!activated || !consumeUserActivation() || !postNativeExternalLink(url)) {
            throw new Error("widget link could not be opened");
          }
        } else {
          openExternalUrlSafe(url);
        }
        return { ok: true };
      }
      case "prompt.send": {
        if (options.promptUserActivated !== true) {
          throw new Error("widget prompt requires active user interaction");
        }
        const text = requiredString(params, "text");
        const authorization = (await this.options.client.request("board.prompt.authorize", {
          ticket: this.options.ticket,
        })) as { confirmationRequired?: boolean };
        if (options.isCurrent?.() === false) {
          throw new Error("widget prompt request is no longer current");
        }
        const accepted = await dispatchWidgetPrompt(
          this.options.frame,
          text,
          this.options.rateKey,
          authorization.confirmationRequired === false ? undefined : this.options.confirmPrompt,
          options.isCurrent,
        );
        if (!accepted) {
          throw new Error("widget prompt was not accepted");
        }
        return { ok: true };
      }
      case "state.emit":
        return await this.emitState(params.payload);
      case "data.query":
      case "data.read":
      case "action.run": {
        const read = request.method !== "action.run";
        const key = request.method === "data.query" ? "queryName" : read ? "bindingId" : "action";
        const target = requiredString(params, key);
        const callParams = key === "queryName" ? undefined : params.params;
        if (callParams !== undefined && !isRecord(callParams)) {
          throw new Error(
            read ? "widget data binding params are invalid" : "widget action params are invalid",
          );
        }
        return await this.options.client.request(read ? "board.data.read" : "board.action", {
          ticket: this.options.ticket,
          [key]: target,
          ...(read && callParams === undefined ? {} : { params: callParams ?? {} }),
        });
      }
      case "cron.trigger":
        return await this.options.client.request("board.action", {
          ticket: this.options.ticket,
          action: "cron.trigger",
          jobId: requiredString(params, "jobId"),
        });
      default:
        throw new Error(`widget host method is not supported: ${request.method}`);
    }
  }
}
