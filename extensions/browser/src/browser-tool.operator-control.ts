import type { AgentToolResult } from "openclaw/plugin-sdk/agent-core";
import { jsonResult } from "openclaw/plugin-sdk/channel-actions";
import { resolveProfile } from "./browser/config.js";
import {
  BROWSER_OPERATOR_CONTROL_MESSAGE,
  BROWSER_OPERATOR_INTERRUPTED_MESSAGE,
  readBrowserOperatorControl,
} from "./browser/operator-control.js";

export function userHasControlResult(error: unknown): AgentToolResult<unknown> {
  if (String(error).includes(BROWSER_OPERATOR_INTERRUPTED_MESSAGE)) {
    return jsonResult({ status: "interrupted", message: BROWSER_OPERATOR_INTERRUPTED_MESSAGE });
  }
  if (!String(error).includes(BROWSER_OPERATOR_CONTROL_MESSAGE)) {
    throw error;
  }
  return jsonResult({
    status: "user_has_control",
    message:
      "The user has taken over this browser in the Browser panel, so this action was not run. Continue with other work or tell the user what you still need in the browser. You can try again once they release control; it is released automatically after 5 minutes without input.",
  });
}

export async function isBrowserInputPaused(profile: string): Promise<boolean> {
  const { getBrowserControlState } = await import("./browser-control-state.js");
  const state = getBrowserControlState();
  const resolved = state ? resolveProfile(state.resolved, profile) : null;
  return Boolean(
    state && resolved && readBrowserOperatorControl(state, resolved, undefined).controlled,
  );
}

export async function withOperatorControlNote(
  result: AgentToolResult<unknown>,
  profile: string,
): Promise<AgentToolResult<unknown>> {
  if (!(await isBrowserInputPaused(profile))) {
    return result;
  }
  const note =
    "Note: the user has taken over this browser in the Browser panel. You can look, but actions wait until they release control.";
  return { ...result, content: [...result.content, { type: "text", text: note }] };
}
