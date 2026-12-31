import { resolveCodexChatgptUserId } from "openclaw/plugin-sdk/provider-oauth-runtime";
import { fingerprintTokenAuthProfileCacheKey } from "./auth-cache-key.js";
import type { CodexAppServerAuthHandoff } from "./auth-types.js";
import type { CodexChatgptAuthTokensRefreshResponse } from "./protocol.js";

type ChatgptLogin = Pick<CodexChatgptAuthTokensRefreshResponse, "accessToken" | "chatgptAccountId">;

export function resolveCodexChatgptLoginIdentity(login: ChatgptLogin) {
  const userId = resolveCodexChatgptUserId(login.accessToken);
  return {
    chatgptAccountId: login.chatgptAccountId,
    ...(userId ? { chatgptUserId: userId } : {}),
  };
}

export function createCodexChatgptAuthHandoff(login: ChatgptLogin): CodexAppServerAuthHandoff {
  return {
    accessFingerprint: fingerprintTokenAuthProfileCacheKey(login.accessToken),
    ...resolveCodexChatgptLoginIdentity(login),
  };
}
