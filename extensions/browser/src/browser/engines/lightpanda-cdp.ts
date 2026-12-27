import { asOptionalRecord, readStringField } from "openclaw/plugin-sdk/string-coerce-runtime";

const MAX_PENDING_TARGET_COMMANDS = 4096;
const MAX_ATTACHED_PAGE_SESSIONS = 4096;
const ROOT_REPLIES = new Set([
  "Target.getTargetInfo",
  "Target.getTargets",
  "Target.getBrowserContexts",
]);

const NAVIGATION_EVENT_DOMAINS = new Map([
  ["Page.frameNavigated", "Page"],
  ["Network.requestWillBeSent", "Network"],
  ["Network.loadingFinished", "Network"],
  ["Network.loadingFailed", "Network"],
]);

export function createLightpandaCdpNormalizer() {
  const pendingSessions = new Map<number, string>();
  const targetBySession = new Map<string, { targetId: string; domains: Set<string> }>();

  return {
    send(message: object): object {
      const command = asOptionalRecord(message);
      const method = readStringField(command, "method");
      const sessionId = readStringField(command, "sessionId");
      const attached = sessionId ? targetBySession.get(sessionId) : undefined;
      if (attached && method) {
        if (method === "Page.enable" || method === "Network.enable") {
          attached.domains.add(method.slice(0, method.indexOf(".")));
        } else if (method === "Page.disable" || method === "Network.disable") {
          attached.domains.delete(method.slice(0, method.indexOf(".")));
        }
      }
      if (!command || !sessionId || !ROOT_REPLIES.has(method ?? "")) {
        return message;
      }
      if (typeof command.id === "number") {
        if (pendingSessions.size >= MAX_PENDING_TARGET_COMMANDS) {
          throw new Error("Lightpanda has too many unanswered target commands; reconnect.");
        }
        pendingSessions.set(command.id, sessionId);
      }
      const params = asOptionalRecord(command.params);
      const targetId = attached?.targetId;
      if (method === "Target.getTargetInfo" && !readStringField(params, "targetId") && targetId) {
        return { ...command, params: { ...params, targetId } };
      }
      return message;
    },
    receive(message: Record<string, unknown>): Record<string, unknown>[] {
      const params = asOptionalRecord(message.params);
      const sessionId = readStringField(params, "sessionId");
      if (message.method === "Target.attachedToTarget" && sessionId) {
        const target = asOptionalRecord(params?.targetInfo);
        const targetId = readStringField(target, "targetId");
        if (
          sessionId === "STARTUP" &&
          targetId === "TID-STARTUP" &&
          readStringField(target, "browserContextId") === "BID-STARTUP"
        ) {
          return [];
        }
        if (readStringField(target, "type") === "page" && targetId) {
          if (targetBySession.size >= MAX_ATTACHED_PAGE_SESSIONS) {
            throw new Error("Lightpanda has too many attached page sessions; reconnect.");
          }
          targetBySession.set(sessionId, { targetId, domains: new Set() });
        }
      } else if (message.method === "Target.detachedFromTarget" && sessionId) {
        targetBySession.delete(sessionId);
      }
      if (typeof message.id === "number") {
        const expectedSessionId = pendingSessions.get(message.id);
        pendingSessions.delete(message.id);
        if (expectedSessionId && !readStringField(message, "sessionId")) {
          return [{ ...message, sessionId: expectedSessionId }];
        }
      }
      const messages = [message];
      const domain = NAVIGATION_EVENT_DOMAINS.get(readStringField(message, "method") ?? "");
      const sourceSession = readStringField(message, "sessionId");
      const source = sourceSession ? targetBySession.get(sourceSession) : undefined;
      if (domain && source) {
        for (const [recipient, target] of targetBySession) {
          if (target.targetId !== source.targetId) {
            continue;
          }
          if (recipient !== sourceSession && target.domains.has(domain)) {
            messages.push({ ...message, sessionId: recipient });
          }
        }
      }
      return messages;
    },
    clear() {
      pendingSessions.clear();
      targetBySession.clear();
    },
  };
}
