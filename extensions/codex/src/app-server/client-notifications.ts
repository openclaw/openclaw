import { embeddedAgentLog } from "openclaw/plugin-sdk/agent-harness-runtime";
import { readStringField } from "openclaw/plugin-sdk/string-coerce-runtime";
import { isJsonObject, type CodexServerNotification, type JsonObject } from "./protocol.js";
import { redactAudioText } from "./voice-privacy.js";

const CODEX_APP_SERVER_PENDING_STARTUP_WARNINGS_MAX = 32;

export type CodexServerNotificationHandler = (
  notification: CodexServerNotification,
) => Promise<void> | void;

const LOG_ONLY_CODEX_WARNING_PATTERNS = [
  /^Configured service tier `[^`\r\n]+` is not advertised as supported for model `[^`\r\n]+` and will be omitted from requests\.$/,
  /^Code Mode is enabled in configuration, but model `[^`\r\n]+` does not advertise Code Mode support\. This may degrade model performance\. Disable `features\.code_mode` and `features\.code_mode_only`, or select a model whose metadata enables Code Mode\.$/,
];
// Codex v2 WarningNotification has no reason code; match the exact turn_context.rs template.
const CODEX_MODEL_METADATA_FALLBACK_WARNING =
  /^Model metadata for `[^`\s]+` not found\. Defaulting to fallback metadata; this can degrade performance and cause issues\.$/;
// Match the exact responses_retry.rs lead, including the separator before the error.
const CODEX_TRANSPORT_FALLBACK_LEAD = "Falling back from WebSockets to HTTPS transport. ";
const CODEX_LOG_WRITE_WARNINGS = new Set([
  "Codex couldn't save diagnostic logs to its local database. Use /feedback with logs included before closing Codex, or run `codex doctor` for diagnostics.",
  "Codex couldn't save diagnostic logs to its local database. Run `codex doctor` for diagnostics.",
]);

export function readCodexAppServerWarningMessage(params: JsonObject): string {
  const summary = readStringField(params, "summary") ?? readStringField(params, "message");
  const details = readStringField(params, "details");
  return redactAudioText([summary, details].filter(Boolean).join("\n"));
}

function logCodexAppServerManagedWarning(notification: CodexServerNotification): boolean {
  const { method, params } = notification;
  if ((method !== "warning" && method !== "configWarning") || !isJsonObject(params)) {
    return false;
  }
  const message = readCodexAppServerWarningMessage(params);
  const logWriteFailure =
    method === "warning" && params.threadId === null && CODEX_LOG_WRITE_WARNINGS.has(message);
  const nativeThreadMessage =
    method === "warning" &&
    typeof params.threadId === "string" &&
    params.threadId.length > 0 &&
    params.summary === undefined &&
    params.details === undefined &&
    typeof params.message === "string"
      ? params.message
      : undefined;
  const modelMetadataFallback =
    nativeThreadMessage !== undefined &&
    CODEX_MODEL_METADATA_FALLBACK_WARNING.test(nativeThreadMessage);
  const transportFallback =
    nativeThreadMessage?.startsWith(CODEX_TRANSPORT_FALLBACK_LEAD) &&
    nativeThreadMessage.length > CODEX_TRANSPORT_FALLBACK_LEAD.length;
  if (
    !logWriteFailure &&
    !modelMetadataFallback &&
    !transportFallback &&
    !LOG_ONLY_CODEX_WARNING_PATTERNS.some((pattern) => pattern.test(message))
  ) {
    return false;
  }
  try {
    embeddedAgentLog.warn(
      transportFallback ? "Codex switched from WebSockets to HTTPS transport." : message,
    );
  } catch {}
  return true;
}

export class CodexAppServerNotifications {
  private readonly handlers = new Set<CodexServerNotificationHandler>();
  private readonly pendingStartupWarnings: CodexServerNotification[] = [];

  addHandler(handler: CodexServerNotificationHandler): () => void {
    this.handlers.add(handler);
    for (const notification of this.pendingStartupWarnings.splice(0)) {
      this.dispatch(notification);
    }
    return () => this.handlers.delete(handler);
  }

  dispatch(notification: CodexServerNotification): void {
    if (logCodexAppServerManagedWarning(notification)) {
      return;
    }
    if (this.handlers.size === 0 && notification.method === "configWarning") {
      if (this.pendingStartupWarnings.length === CODEX_APP_SERVER_PENDING_STARTUP_WARNINGS_MAX) {
        this.pendingStartupWarnings.shift();
      }
      this.pendingStartupWarnings.push(notification);
      return;
    }
    for (const handler of this.handlers) {
      try {
        Promise.resolve(handler(notification)).catch((error: unknown) => {
          embeddedAgentLog.warn("codex app-server notification handler failed", { error });
        });
      } catch (error) {
        embeddedAgentLog.warn("codex app-server notification handler failed", { error });
      }
    }
  }
}
