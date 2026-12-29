import { AgentHarnessPreflightError } from "openclaw/plugin-sdk/agent-harness-runtime";
import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import { resolveCodexChatgptLoginIdentity } from "./auth-handoff.js";
import type { CodexAppServerPreparedAuth } from "./auth-types.js";
import { readCodexAppServerAuthHandoff } from "./client-runtime.js";
import type { CodexAppServerClient } from "./client.js";
import type { CodexGetAccountResponse } from "./protocol.js";

export function codexRecordingRefusal(message: string) {
  return new AgentHarnessPreflightError(message, { userMessage: message });
}

export function recordingAccountChanged() {
  return codexRecordingRefusal(
    "The recording destination changed or could not be verified. Check your Codex account and send the recording again.",
  );
}

export function assertCodexRecordingLogin(client: CodexAppServerClient, expected: string) {
  const login = readCodexAppServerAuthHandoff(client);
  if (
    !login?.chatgptUserId ||
    sha256Hex(JSON.stringify([login.chatgptUserId, login.chatgptAccountId])) !== expected
  ) {
    throw recordingAccountChanged();
  }
}

export function resolveCodexRecordingIdentity(
  client: CodexAppServerClient,
  preparedAuth?: CodexAppServerPreparedAuth,
) {
  const login = preparedAuth?.kind === "profile" ? preparedAuth.snapshot?.loginParams : undefined;
  const expected = !preparedAuth
    ? readCodexAppServerAuthHandoff(client)
    : login?.type === "chatgptAuthTokens"
      ? resolveCodexChatgptLoginIdentity(login)
      : undefined;
  return expected?.chatgptUserId && expected.chatgptAccountId ? expected : undefined;
}

export function matchesCodexRecordingAccount(
  account: CodexGetAccountResponse | undefined,
  expected: ReturnType<typeof resolveCodexRecordingIdentity>,
  nativeLogin?: boolean,
): boolean {
  return Boolean(
    account?.requiresOpenaiAuth &&
    account.account?.type === "chatgpt" &&
    account.userId?.trim() &&
    account.workspaceRouting?.chatgptAccountId?.trim() &&
    (expected
      ? account.userId === expected.chatgptUserId &&
        account.workspaceRouting.chatgptAccountId === expected.chatgptAccountId
      : nativeLogin),
  );
}

export async function verifyCodexRecordingAccount(params: {
  client: CodexAppServerClient;
  expected: ReturnType<typeof resolveCodexRecordingIdentity>;
  nativeLogin?: boolean;
  readAccount: () => Promise<CodexGetAccountResponse | undefined>;
}) {
  const { client, expected, readAccount } = params;
  if (!expected && !params.nativeLogin) {
    throw codexRecordingRefusal(
      "The recording destination cannot be verified on this shared Codex server. Use a local Codex process or select a verifiable ChatGPT account.",
    );
  }
  let revision = client.getModelCatalogRevision();
  let account = await readAccount();
  let identity = expected;
  if (params.nativeLogin) {
    const chatgptUserId = account?.userId;
    const chatgptAccountId = account?.workspaceRouting?.chatgptAccountId;
    if (
      !chatgptUserId ||
      !chatgptAccountId ||
      !matchesCodexRecordingAccount(account, expected, true)
    ) {
      throw recordingAccountChanged();
    }
    identity = { chatgptUserId, chatgptAccountId };
  }
  if (revision !== client.getModelCatalogRevision()) {
    revision = client.getModelCatalogRevision();
    account = await readAccount();
  }
  const assertCurrent = () => {
    if (
      !matchesCodexRecordingAccount(account, identity) ||
      client.getModelCatalogRevision() !== revision
    ) {
      throw recordingAccountChanged();
    }
  };
  assertCurrent();
  return { account, identity, assertCurrent };
}
