import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";

const CHANNEL_AUTH_STATUS_KEYS = [
  "tokenStatus",
  "botTokenStatus",
  "appTokenStatus",
  "signingSecretStatus",
  "userTokenStatus",
] as const;

export function channelHealthAccounts(channel: Record<string, unknown>) {
  const accounts = asRecord(channel.accounts);
  const accountCandidates = accounts
    ? Object.values(accounts)
        .map(asRecord)
        .filter((value) => value !== null)
    : [];
  return accountCandidates.length > 0 ? accountCandidates : [channel];
}

export function channelCredentialsUnavailable(account: Record<string, unknown>): boolean {
  return (
    CHANNEL_AUTH_STATUS_KEYS.some((key) => account[key] === "configured_unavailable") ||
    account.apiCredentialStatus === "configured_unavailable"
  );
}

export function channelStopped(account: Record<string, unknown>): boolean {
  return (
    account.running === false &&
    account.restartPending === false &&
    !(typeof account.reconnectAttempts === "number" && account.reconnectAttempts >= 10) &&
    (account.lifecycle === "stopped" ||
      (typeof account.lastStopAt === "number" &&
        (typeof account.lastStartAt !== "number" || account.lastStopAt >= account.lastStartAt)))
  );
}

export function channelHealthIssue(account: Record<string, unknown>) {
  const state = account.healthState;
  if (
    account.enabled === false ||
    account.configured === false ||
    account.restartPending === true ||
    account.lifecycle === "recovering" ||
    account.lifecycle === "starting" ||
    state === "reconnect-grace" ||
    state === "startup-connect-grace" ||
    state === "plugin-trust-refused"
  ) {
    return null;
  }
  const exhausted =
    state === "not-running" &&
    account.running === false &&
    account.restartPending === false &&
    typeof account.reconnectAttempts === "number" &&
    account.reconnectAttempts >= 10;
  const terminal = state === "terminal-disconnect" || account.terminalDisconnect === true;
  if (!terminal && (channelStopped(account) || (account.lifecycle === "stopped" && !exhausted))) {
    return null;
  }
  if (channelCredentialsUnavailable(account)) {
    return "channelAuth";
  }
  if (state === "ingress-unavailable" || account.ingressUnavailable === true) {
    return "channelIngress";
  }
  if (terminal || exhausted) {
    return "channelRecovery";
  }
  return null;
}
