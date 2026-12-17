import { hasExactKeys } from "../../../chrome-extension/modules/strict-json.js";

export type RelayTabInfo = {
  tabId: number;
  url: string;
  title: string;
  active: boolean;
};

export type ExtensionToRelayMessage =
  | {
      type: "hello";
      userAgent: string;
      browserVersion: string;
      extensionVersion: string;
      tabs: RelayTabInfo[];
    }
  | { type: "tabs"; tabs: RelayTabInfo[] }
  | {
      type: "cdpEvent";
      tabId: number;
      sessionId?: string;
      method: string;
      params?: unknown;
    }
  | { type: "result"; seq: number; result?: unknown }
  | { type: "error"; seq: number; message: string }
  | { type: "detached"; tabId: number; reason: string }
  | { type: "pong" };

export type RelayCommandBody =
  | { type: "cdp"; tabId: number; sessionId?: string; method: string; params?: unknown }
  | { type: "attach"; tabId: number }
  | { type: "detach"; tabId: number }
  | { type: "createTab"; url: string; background?: boolean; focus?: boolean }
  | { type: "closeTab"; tabId: number }
  | { type: "activateTab"; tabId: number };

export type RelayToExtensionMessage = (RelayCommandBody & { seq: number }) | { type: "ping" };

function isRelayTabInfo(tab: unknown): tab is RelayTabInfo {
  if (!hasExactKeys(tab, ["tabId", "url", "title", "active"])) {
    return false;
  }
  return (
    isNonNegativeSafeInteger(tab.tabId) &&
    typeof tab.url === "string" &&
    tab.url.length <= 16_384 &&
    typeof tab.title === "string" &&
    tab.title.length <= 4_096 &&
    typeof tab.active === "boolean"
  );
}

function isRelayTabInfoArray(value: unknown): value is RelayTabInfo[] {
  if (!Array.isArray(value) || value.length > 1_000 || !value.every(isRelayTabInfo)) {
    return false;
  }
  const tabIds = new Set(value.map((tab) => tab.tabId));
  return tabIds.size === value.length;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isExtensionMessage(value: unknown): value is ExtensionToRelayMessage {
  if (!value || typeof value !== "object") {
    return false;
  }
  const msg = value as Record<string, unknown>;
  switch (msg.type) {
    case "hello":
      return (
        hasExactKeys(msg, ["type", "userAgent", "browserVersion", "extensionVersion", "tabs"]) &&
        typeof msg.userAgent === "string" &&
        msg.userAgent.length > 0 &&
        msg.userAgent.length <= 2_048 &&
        typeof msg.browserVersion === "string" &&
        msg.browserVersion.length > 0 &&
        msg.browserVersion.length <= 512 &&
        typeof msg.extensionVersion === "string" &&
        msg.extensionVersion.length > 0 &&
        msg.extensionVersion.length <= 128 &&
        isRelayTabInfoArray(msg.tabs)
      );
    case "tabs":
      return isRelayTabInfoArray(msg.tabs);
    case "cdpEvent":
      return (
        isNonNegativeSafeInteger(msg.tabId) &&
        (msg.sessionId === undefined || typeof msg.sessionId === "string") &&
        typeof msg.method === "string"
      );
    case "result":
      return isNonNegativeSafeInteger(msg.seq);
    case "error":
      return isNonNegativeSafeInteger(msg.seq) && typeof msg.message === "string";
    case "detached":
      return isNonNegativeSafeInteger(msg.tabId) && typeof msg.reason === "string";
    case "pong":
      return true;
    default:
      return false;
  }
}

export function parseExtensionMessage(raw: string): ExtensionToRelayMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return isExtensionMessage(parsed) ? parsed : null;
}

export function toErrorPayload(
  id: number | null,
  sessionId: string | undefined,
  message: string,
  code = -32000,
): string {
  return JSON.stringify({ id, ...(sessionId ? { sessionId } : {}), error: { code, message } });
}
