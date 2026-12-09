import type { AuthProfileStore } from "openclaw/plugin-sdk/agent-runtime";
import type { CodexLoginAccountParams } from "./protocol.js";

export type CodexAppServerPreparedAuthProfileSnapshot = {
  inferenceAuth?: "host-oauth";
  loginParams: CodexLoginAccountParams;
  secretFreeCacheKey: string;
  /** Genuine ChatGPT principal id; email/profile fallbacks are not authorization identity. */
  chatgptAccountId?: string;
};

export type CodexAppServerPreparedAuth =
  | { kind: "api-key"; apiKey: string }
  | {
      kind: "profile";
      profileId: string;
      store: AuthProfileStore;
      snapshot?: CodexAppServerPreparedAuthProfileSnapshot;
    };

export type CodexAppServerResolvedPreparedAuth =
  | Extract<CodexAppServerPreparedAuth, { kind: "api-key" }>
  | (Extract<CodexAppServerPreparedAuth, { kind: "profile" }> & {
      snapshot: CodexAppServerPreparedAuthProfileSnapshot;
    });

/** Inference auth only: the hosted OAuth relay's native API key is a local placeholder. */
export type CodexPreparedInferenceAuthKind = CodexLoginAccountParams["type"] | "host-oauth";

export function codexPreparedInferenceAuthKind(
  prepared: CodexAppServerPreparedAuth | undefined,
): CodexPreparedInferenceAuthKind | undefined {
  return prepared?.kind === "api-key"
    ? "apiKey"
    : (prepared?.snapshot?.inferenceAuth ?? prepared?.snapshot?.loginParams.type);
}

/** Inference api id for subscription logins; the structural model api otherwise. */
export function codexPreparedInferenceApi(
  prepared: CodexAppServerPreparedAuth | undefined,
  modelApi: string,
): string {
  const kind = codexPreparedInferenceAuthKind(prepared);
  return kind === "chatgptAuthTokens" || kind === "host-oauth"
    ? "openai-chatgpt-responses"
    : modelApi;
}

export type CodexAppServerAuthRequirement =
  | "api-key"
  | "environment-api-key"
  | "subscription"
  | "native-command";
export type CodexAppServerAuthHandoff = Readonly<{
  accessFingerprint: string;
  chatgptAccountId: string;
}>;
