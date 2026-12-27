import { finalizeEvent, SimplePool, utils } from "nostr-tools";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { withTimeout } from "openclaw/plugin-sdk/time-runtime";
import type { NostrProfile } from "./config-schema.js";
import { profileToContent } from "./nostr-profile-core.js";
import { publishWithAckTimeout } from "./nostr-relay-publish.js";

export type ProfilePublishResult = Awaited<ReturnType<typeof publishProfile>>;

const RELAY_PUBLISH_TIMEOUT_MS = 5000;

export async function publishProfile(
  pool: SimplePool,
  sk: Uint8Array,
  relays: string[],
  profile: NostrProfile,
  lastPublishedAt?: number,
  cfg?: OpenClawConfig,
) {
  const content = JSON.stringify(profileToContent(profile));
  const now = Math.floor(Date.now() / 1000);
  const event = finalizeEvent(
    {
      kind: 0,
      content,
      tags: [],
      created_at: lastPublishedAt !== undefined ? Math.max(now, lastPublishedAt + 1) : now,
    },
    sk,
  );
  const successes: string[] = [];
  const failures: Array<{ relay: string; error: string }> = [];

  const budget = (fallback: number) =>
    resolveTimeoutMs("plugin.nostr.profile-publish", fallback, cfg);
  const publishToRelay = async (relayUrl: string) => {
    const url = utils.normalizeURL(relayUrl);
    if (pool.allowConnectingToRelay?.(url, ["write", event]) === false) {
      throw new Error("connection skipped by allowConnectingToRelay");
    }
    const relay = await pool
      .ensureRelay(url, { connectionTimeout: budget(pool.maxWaitForConnection) })
      .catch((error: unknown) => {
        pool.onRelayConnectionFailure?.(url);
        throw new Error(`connection failure: ${String(error)}`, { cause: error });
      });
    await publishWithAckTimeout(relay, event, budget(relay.publishTimeout));
    if (pool.trackRelays) {
      const seen = pool.seenOn.get(event.id) ?? new Set();
      seen.add(relay);
      pool.seenOn.set(event.id, seen);
    }
  };
  const publishPromises = relays.map(async (relay) => {
    try {
      await withTimeout(publishToRelay(relay), budget(RELAY_PUBLISH_TIMEOUT_MS), {
        message: "timeout",
      });
      successes.push(relay);
    } catch (err) {
      failures.push({ relay, error: formatErrorMessage(err) });
    }
  });

  await Promise.all(publishPromises);

  return {
    eventId: event.id,
    successes,
    failures,
    createdAt: event.created_at,
  };
}
