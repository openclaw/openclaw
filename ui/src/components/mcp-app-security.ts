import type { ContentBlock } from "@modelcontextprotocol/client";
import type { AppBridge } from "@modelcontextprotocol/ext-apps/app-bridge";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { pruneMapToMaxSize } from "../../../src/infra/map-size.ts";
import { registerMcpAppEnglish } from "../i18n/locales/en-mcp-app.ts";
import { mcpAppMessageText } from "../lib/mcp-app-message-content.ts";
import {
  MCP_APP_MESSAGE_EVENT,
  WIDGET_PROMPT_EVENT,
  type McpAppMessageEventDetail,
  type WidgetPromptEventDetail,
} from "./mcp-app-pane-events.ts";

export {
  MCP_APP_CONTEXT_EVENT,
  MCP_APP_FILE_OPEN_EVENT,
  MCP_APP_MESSAGE_EVENT,
  WIDGET_PROMPT_EVENT,
  type McpAppContextEventDetail,
  type McpAppContextState,
  type McpAppFileOpenEventDetail,
  type McpAppMessageEventDetail,
  type WidgetPromptEventDetail,
} from "./mcp-app-pane-events.ts";

type McpAppHostCapabilities = ConstructorParameters<typeof AppBridge>[2];
registerMcpAppEnglish();

export type McpAppHostSandboxCsp = NonNullable<
  NonNullable<McpAppHostCapabilities["sandbox"]>["csp"]
>;

export const MCP_APP_VIEW_EXPIRED_EVENT = "openclaw-mcp-app-view-expired";

const WIDGET_PROMPT_MAX_CHARS = 4_000;
const WIDGET_PROMPT_RATE_WINDOW_MS = 60_000;
const WIDGET_PROMPT_RATE_MAX = 10;
const WIDGET_PROMPT_RATE_KEYS_MAX = 100;
const widgetPromptTimestampsByKey = new Map<string, number[]>();

// Mirrors the Gateway's chat-input sanitizer (src/gateway/chat-input-sanitize.ts):
// the same C0 controls it strips server-side (NUL is rejected outright there).
// Stripping them here before the command heuristic keeps client and server in
// agreement about what the first character is, and cannot remove meaningful
// content the server would preserve. Tab/LF/CR survive, as on the server.
// Built at runtime for the same reason as the server's copy: the source stays
// free of literal control characters and the no-control-regex rule, which
// guards against accidental control matching, cannot statically detect them.
const WIDGET_DISALLOWED_CONTROL_RANGE = `${String.fromCharCode(0x00)}-${String.fromCharCode(0x08)}${String.fromCharCode(0x0b)}${String.fromCharCode(0x0c)}${String.fromCharCode(0x0e)}-${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}`;
const WIDGET_DISALLOWED_CONTROL_RE = new RegExp(`[${WIDGET_DISALLOWED_CONTROL_RANGE}]`, "gu");

/** Normalize agent-authored prompt text with the server's control-character rules. */
function normalizeWidgetPromptText(raw: string): string {
  return raw.replace(WIDGET_DISALLOWED_CONTROL_RE, "").trim();
}

// Conversational text only: neither a leading slash or bang, nor any line that
// starts with one, may pass. Checking every line (not only the first character)
// matches how the server parses directives out of multi-line command input.
function hasWidgetCommandHeuristic(text: string): boolean {
  return text
    .split("\n")
    .some((line) => line.trimStart().startsWith("/") || line.trimStart().startsWith("!"));
}

export function allowWidgetPrompt(key: string, nowMs: number): boolean {
  const cutoff = nowMs - WIDGET_PROMPT_RATE_WINDOW_MS;
  const timestamps = (widgetPromptTimestampsByKey.get(key) ?? []).filter((ts) => ts > cutoff);
  if (!widgetPromptTimestampsByKey.has(key)) {
    pruneMapToMaxSize(widgetPromptTimestampsByKey, WIDGET_PROMPT_RATE_KEYS_MAX - 1);
  }
  if (timestamps.length >= WIDGET_PROMPT_RATE_MAX) {
    widgetPromptTimestampsByKey.set(key, timestamps);
    return false;
  }
  timestamps.push(nowMs);
  widgetPromptTimestampsByKey.set(key, timestamps);
  return true;
}

export function isWidgetFrameInteractable(frame: HTMLIFrameElement): boolean {
  if (!frame.isConnected) {
    return false;
  }
  const visible =
    typeof frame.checkVisibility === "function"
      ? frame.checkVisibility()
      : frame.getClientRects().length > 0;
  if (!visible) {
    return false;
  }
  let active: Element | null = frame.ownerDocument.activeElement;
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  return active === frame;
}

/**
 * Agent-authored frames may submit only user-focused conversational text.
 * The shared event preserves pane routing and prevents privileged shortcuts.
 */
export async function dispatchWidgetPrompt(
  frame: HTMLIFrameElement,
  raw: unknown,
  rateKey: string,
  confirmPrompt?: (text: string) => boolean | Promise<boolean>,
  isCurrent?: () => boolean,
): Promise<boolean> {
  const text = typeof raw === "string" ? normalizeWidgetPromptText(raw) : "";
  if (
    !text ||
    text.length > WIDGET_PROMPT_MAX_CHARS ||
    hasWidgetCommandHeuristic(text) ||
    !isWidgetFrameInteractable(frame) ||
    !allowWidgetPrompt(rateKey, Date.now())
  ) {
    return false;
  }
  if (
    (confirmPrompt && !(await confirmPrompt(text))) ||
    isCurrent?.() === false ||
    !isWidgetFrameInteractable(frame)
  ) {
    return false;
  }
  frame.dispatchEvent(
    new CustomEvent<WidgetPromptEventDetail>(WIDGET_PROMPT_EVENT, {
      bubbles: true,
      composed: true,
      detail: { text, widgetPrompt: true },
    }),
  );
  return true;
}

export function buildMcpAppHostCapabilities(
  csp?: McpAppHostSandboxCsp,
  supportsMessage = false,
  supportsUpdateModelContext = false,
  extensions: {
    richModelContext?: boolean;
    fileResources?: boolean;
    openFiles?: boolean;
  } = {},
): McpAppHostCapabilities {
  return {
    openLinks: {},
    serverTools: {},
    sandbox: { csp: csp ?? {} },
    ...(supportsMessage
      ? {
          serverResources: {},
          message: { text: {}, image: {}, resource: {}, resourceLink: {} },
        }
      : {}),
    ...(supportsUpdateModelContext
      ? {
          updateModelContext: {
            text: {},
            ...(extensions.richModelContext
              ? { image: {}, resource: {}, resourceLink: {}, structuredContent: {} }
              : {}),
          },
        }
      : {}),
    experimental: {
      ...(extensions.richModelContext ? { "openai/modelContext": {} } : {}),
      ...(supportsMessage ? { "openai/message": {} } : {}),
      ...(extensions.fileResources ? { "openai/resource": {} } : {}),
      ...(extensions.openFiles ? { "openai/files": {} } : {}),
    },
  };
}

function isSupportedMcpAppContent(block: ContentBlock): boolean {
  // AppBridge validates wire shapes; this filter selects the advertised modalities.
  switch (block.type) {
    case "text":
      return block.text.trim().length > 0;
    case "image":
      return Boolean(block.mimeType);
    case "resource_link":
      return Boolean(block.uri) && Boolean(block.name);
    case "resource":
      return true;
    default:
      return false;
  }
}

export async function dispatchMcpAppMessage(
  frame: HTMLIFrameElement,
  binding: { sessionKey: string; viewId: string },
  params: { role: string; content: ContentBlock[]; _meta?: Record<string, unknown> },
  confirm: (preview: string) => boolean | Promise<boolean>,
  isCurrent?: () => boolean,
): Promise<boolean> {
  const options = params._meta?.["openai/message"];
  const messageOptions = asOptionalRecord(options);
  if (options !== undefined && !messageOptions) {
    return false;
  }
  if (
    params.role !== "user" ||
    !params.content.length ||
    params.content.some((block) => !isSupportedMcpAppContent(block)) ||
    (messageOptions?.target !== undefined &&
      messageOptions.target !== "active" &&
      messageOptions.target !== "new") ||
    (messageOptions?.send !== undefined && messageOptions.send !== true) ||
    JSON.stringify(params.content).length > 8 * 1024 * 1024 ||
    !isWidgetFrameInteractable(frame) ||
    !allowWidgetPrompt(binding.sessionKey + "\0" + binding.viewId, Date.now())
  ) {
    return false;
  }
  // Commands are host actions, never an untrusted App's conversational shortcut.
  // Normalize with the server's control rules first: an invisible control character
  // must not hide a directive from this check (or from the confirmation preview).
  if (hasWidgetCommandHeuristic(normalizeWidgetPromptText(mcpAppMessageText(params.content)))) {
    return false;
  }
  const preview = params.content
    .map((block) => {
      const title = block._meta?.["openai/title"];
      if (typeof title === "string" && title.trim()) {
        return title;
      }
      if (block.type === "text") {
        return block.text;
      }
      if (block.type === "resource_link") {
        return block.title ?? block.name;
      }
      if (block.type === "resource") {
        return block.resource.uri;
      }
      return block.type;
    })
    .join("\n\n");
  if (!(await confirm(preview)) || isCurrent?.() === false || !isWidgetFrameInteractable(frame)) {
    return false;
  }
  return new Promise<boolean>((respond) => {
    const claimed = !frame.dispatchEvent(
      new CustomEvent<McpAppMessageEventDetail>(MCP_APP_MESSAGE_EVENT, {
        bubbles: true,
        composed: true,
        cancelable: true,
        detail: {
          ...binding,
          content: params.content,
          target: messageOptions?.target === "new" ? "new" : "active",
          respond,
        },
      }),
    );
    if (!claimed) {
      respond(false);
    }
  });
}

export function negotiateMcpAppDisplayModes(
  resource:
    | {
        availableDisplayModes?: Array<"inline" | "fullscreen">;
        preferredDisplayMode?: "inline" | "fullscreen";
      }
    | undefined,
  appModes?: readonly string[],
): { available: Array<"inline" | "fullscreen">; initial: "inline" | "fullscreen" } {
  const hints =
    resource?.availableDisplayModes ??
    (resource?.preferredDisplayMode ? [resource.preferredDisplayMode] : appModes);
  const available = (["inline", "fullscreen"] as const).filter(
    (mode) => (!hints || hints.includes(mode)) && (!appModes || appModes.includes(mode)),
  );
  if (!available.length) {
    throw new Error("MCP App supports no available host display mode");
  }
  return {
    available,
    initial:
      resource?.preferredDisplayMode && available.includes(resource.preferredDisplayMode)
        ? resource.preferredDisplayMode
        : available[0]!,
  };
}
