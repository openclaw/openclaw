import { resolveCodexChatgptLoginIdentity } from "./auth-bridge.js";
import type { CodexAppServerPreparedAuth } from "./auth-types.js";
import { readCodexAppServerAuthHandoff } from "./client-runtime.js";
import type { CodexAppServerClient } from "./client.js";
import type { CodexGetAccountResponse } from "./protocol.js";

export async function verifyCodexRecordingAccount(params: {
  client: CodexAppServerClient;
  preparedAuth?: CodexAppServerPreparedAuth;
  readAccount: () => Promise<CodexGetAccountResponse | undefined>;
}) {
  const { client, preparedAuth, readAccount } = params;
  const login = preparedAuth?.kind === "profile" ? preparedAuth.snapshot?.loginParams : undefined;
  const expected = !preparedAuth
    ? readCodexAppServerAuthHandoff(client)
    : login?.type === "chatgptAuthTokens"
      ? resolveCodexChatgptLoginIdentity(login)
      : undefined;
  if (!expected?.chatgptUserId || !expected.chatgptAccountId) {
    throw new Error(
      "The recording destination cannot be verified on this shared Codex server. Use a local Codex process or select a verifiable ChatGPT account.",
    );
  }
  let revision = client.getModelCatalogRevision();
  let account = await readAccount();
  if (revision !== client.getModelCatalogRevision()) {
    revision = client.getModelCatalogRevision();
    account = await readAccount();
  }
  const assertCurrent = () => {
    if (
      !account?.requiresOpenaiAuth ||
      account.account?.type !== "chatgpt" ||
      account.userId !== expected.chatgptUserId ||
      account.workspaceRouting?.chatgptAccountId !== expected.chatgptAccountId ||
      client.getModelCatalogRevision() !== revision
    ) {
      throw new Error(
        "The recording destination changed or could not be verified. Check your Codex account and send the recording again.",
      );
    }
  };
  assertCurrent();
  return { account, assertCurrent };
}
