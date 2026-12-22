import {
  createChannelReplayGuard,
  runClaimableDedupeClaimLoop,
  type ChannelReplayClaimHandle,
} from "openclaw/plugin-sdk/persistent-dedupe";

const SLACK_MESSAGE_DISPATCH_DEDUPE_TTL_MS = 24 * 60 * 60 * 1000;
const SLACK_MESSAGE_DISPATCH_DEDUPE_MEMORY_MAX_ENTRIES = 20_000;
const SLACK_MESSAGE_DISPATCH_DEDUPE_STATE_MAX_ENTRIES = 20_000;
const SLACK_MESSAGE_DISPATCH_DEDUPE_NAMESPACE = "global";
const SLACK_MESSAGE_DISPATCH_DEDUPE_NAMESPACE_PREFIX = "slack.message-dispatch-dedupe";
const SLACK_MESSAGE_DISPATCH_DEDUPE_STATE_PLUGIN_ID = "slack-message-dispatch-dedupe";

export type SlackMessageDispatchReplayClaim = ChannelReplayClaimHandle;

export class SlackMessageDispatchRetryError extends Error {
  constructor(cause: unknown) {
    super("Slack dispatch owner released while its twin was waiting", { cause });
  }
}

export function buildSlackMessageDispatchReplayKey(params: {
  accountId: string;
  channelId: string | undefined;
  ts: string | undefined;
  teamId?: string | undefined;
}): string | null {
  const channelId = params.channelId?.trim();
  const ts = params.ts?.trim();
  if (!channelId || !ts) {
    return null;
  }
  const teamId = params.teamId?.trim();
  return JSON.stringify(["message", params.accountId, teamId ?? "", channelId, ts]);
}

export function createSlackMessageDispatchReplayGuard(
  params: {
    onDiskError?: (error: unknown) => void;
  } = {},
) {
  return createChannelReplayGuard<{ keys: readonly string[] }>({
    dedupe: {
      ttlMs: SLACK_MESSAGE_DISPATCH_DEDUPE_TTL_MS,
      memoryMaxSize: SLACK_MESSAGE_DISPATCH_DEDUPE_MEMORY_MAX_ENTRIES,
      pluginId: SLACK_MESSAGE_DISPATCH_DEDUPE_STATE_PLUGIN_ID,
      namespacePrefix: SLACK_MESSAGE_DISPATCH_DEDUPE_NAMESPACE_PREFIX,
      stateMaxEntries: SLACK_MESSAGE_DISPATCH_DEDUPE_STATE_MAX_ENTRIES,
      ...(params.onDiskError ? { onDiskError: params.onDiskError } : {}),
    },
    buildReplayKey: (event) => event.keys,
    namespace: () => SLACK_MESSAGE_DISPATCH_DEDUPE_NAMESPACE,
  });
}

export type SlackMessageDispatchReplayGuard = ReturnType<
  typeof createSlackMessageDispatchReplayGuard
>;

export async function claimSlackMessageDispatchReplay(params: {
  guard: SlackMessageDispatchReplayGuard;
  key: string;
  onWaiting: () => void;
}): Promise<{ kind: "claimed"; handle: SlackMessageDispatchReplayClaim } | { kind: "duplicate" }> {
  const claim = await runClaimableDedupeClaimLoop(
    async () => {
      const next = await params.guard.claim({ keys: [params.key] });
      if (next.kind === "inflight") {
        params.onWaiting();
      }
      return next;
    },
    (error) => {
      throw new SlackMessageDispatchRetryError(error);
    },
  );
  return claim.kind === "claimed"
    ? { kind: "claimed", handle: claim.handle }
    : { kind: "duplicate" };
}
