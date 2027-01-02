import { asProtocolRecord } from "./protocol-value-normalization.js";

export const FIRST_REPLY_TIMEOUT_MS = 60_000;

export function isLongOperationRequest(method: string, params: unknown): boolean {
  switch (method) {
    case "agents.avatar.generate":
    case "device.scopes.waitUpgrade":
    case "environments.adoptSuggestedProfile":
    case "exec.approval.waitDecision":
    case "ollama.pull.start":
    case "openclaw.chat":
    case "openclawId.enrollment.approve":
    case "openclaw.setup.activate":
    case "openclaw.setup.auto":
    case "openclaw.setup.verify":
    case "openclaw.setup.welcome.start":
    case "plugin.approval.waitDecision":
    case "plugins.install":
    case "sessions.companion.ask":
    case "sessions.dispatch":
    case "sessions.move":
    case "sessions.reclaim":
    case "skills.install":
    case "terminal.upload":
    case "web.login.wait":
    case "wizard.next":
    case "worktrees.restore":
      return true;
    case "web.login.start": {
      const request = asProtocolRecord(params);
      return request?.channel === "whatsapp" && request.timeoutMs === undefined;
    }
    case "agent.wait":
    case "question.waitAnswer": {
      const timeout = asProtocolRecord(params)?.timeoutMs;
      return typeof timeout === "number"
        ? timeout >= FIRST_REPLY_TIMEOUT_MS
        : method === "question.waitAnswer";
    }
    case "sessions.compact":
      return asProtocolRecord(params)?.maxLines === undefined;
    case "update.report":
      return asProtocolRecord(params)?.action === "submit";
    case "projects.add":
      return typeof asProtocolRecord(params)?.gitUrl === "string";
    case "talk.session.close": {
      const close = asProtocolRecord(params);
      return close?.discard !== true && close?.disposition === undefined;
    }
    case "browser.request":
    case "browser.dashboard.request": {
      const request = asProtocolRecord(params);
      return (
        request?.path === "/download" ||
        (request?.path === "/dashboard" && request.method === "POST")
      );
    }
    default:
      return false;
  }
}
