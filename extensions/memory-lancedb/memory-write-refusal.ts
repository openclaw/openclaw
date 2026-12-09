import { isIncognitoSessionKey } from "openclaw/plugin-sdk/routing";
import { textResult } from "openclaw/plugin-sdk/tool-results";

export const PRIVATE_SESSION_REFUSAL =
  "Memory saving is off in this private session (/private off)";

export function isMemoryWriteBlocked(ctx: { sessionKey?: string; privateSession?: boolean }) {
  return ctx.privateSession === true || isIncognitoSessionKey(ctx.sessionKey);
}

export function resolveMemoryStoreRefusal(ctx: { sessionKey?: string; privateSession?: boolean }) {
  if (ctx.privateSession) {
    return textResult(PRIVATE_SESSION_REFUSAL, {
      action: "rejected",
      reason: "private_session",
      status: "blocked",
    });
  }
  if (isIncognitoSessionKey(ctx.sessionKey)) {
    return textResult("Memory was not stored because this is an incognito session.", {
      action: "rejected",
      reason: "incognito_session",
      status: "blocked",
    });
  }
  return undefined;
}
