import { createStaleWhileRevalidateCache } from "openclaw/plugin-sdk/collection-runtime";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveMattermostAccount } from "./accounts.js";
import {
  createMattermostClient,
  fetchMattermostChannel,
  fetchMattermostUser,
  normalizeMattermostBaseUrl,
  parseMattermostApiStatus,
  type MattermostClient,
} from "./client.js";
import { resolveMattermostTrustedChatKind } from "./monitor-auth.js";
import type { OpenClawConfig } from "./runtime-api.js";

type MattermostOpaqueTargetResolution = {
  kind: "user" | "channel" | "group";
  to: string;
};

export type MattermostTarget =
  | { kind: "channel"; id: string }
  | { kind: "channel-name"; name: string }
  | { kind: "user"; id?: string; username?: string };

const mattermostOpaqueTargetCache = createStaleWhileRevalidateCache<
  MattermostOpaqueTargetResolution["kind"] | undefined
>({
  maxEntries: 1024,
  maxPending: Number.POSITIVE_INFINITY,
  ttlMs: 5 * 60 * 1000,
  cacheable: (kind) => kind !== undefined,
});

function cacheKey(baseUrl: string, token: string, id: string): string {
  return `${baseUrl}::${token}::${id}`;
}

function isMattermostId(value: string): boolean {
  return /^[a-z0-9]{26}$/.test(value);
}

/**
 * Classify a Mattermost id as `group` (private channel, type P) or `channel`
 * (public channel, type O) via channel metadata. Returns `undefined` when the
 * channel lookup cannot reach a definitive answer (so the result is not
 * cached and a later retry can succeed).
 */
async function classifyChannelById(
  client: MattermostClient,
  id: string,
): Promise<"group" | "channel" | undefined> {
  try {
    const channel = await fetchMattermostChannel(client, id);
    return resolveMattermostTrustedChatKind({ channelType: channel.type }) === "group"
      ? "group"
      : "channel";
  } catch {
    return undefined;
  }
}

export function parseMattermostTarget(raw: string): MattermostTarget {
  let trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Recipient is required for Mattermost sends");
  }
  const lower = normalizeLowercaseStringOrEmpty(trimmed);
  if (lower.startsWith("channel:")) {
    trimmed = trimmed.slice("channel:".length).trim();
    if (!trimmed) {
      throw new Error("Channel id is required for Mattermost sends");
    }
  } else if (lower.startsWith("user:") || lower.startsWith("mattermost:")) {
    const id = trimmed.slice(trimmed.indexOf(":") + 1).trim();
    if (!id) {
      throw new Error("User id is required for Mattermost sends");
    }
    return { kind: "user", id };
  } else if (trimmed.startsWith("@")) {
    const username = trimmed.slice(1).trim();
    if (!username) {
      throw new Error("Username is required for Mattermost sends");
    }
    return { kind: "user", username };
  }
  if (trimmed.startsWith("#")) {
    const name = trimmed.slice(1).trim();
    if (!name) {
      throw new Error("Channel name is required for Mattermost sends");
    }
    return { kind: "channel-name", name };
  }
  if (!isMattermostId(trimmed)) {
    return { kind: "channel-name", name: trimmed };
  }
  return { kind: "channel", id: trimmed };
}

export async function resolveMattermostOpaqueTarget(
  params: { input: string } & (
    | { cfg: OpenClawConfig; accountId?: string | null }
    | { client: MattermostClient }
  ),
): Promise<MattermostOpaqueTargetResolution | null> {
  const input = params.input.trim();
  const lower = normalizeLowercaseStringOrEmpty(input);

  // Explicit `channel:<id>` / `group:<id>` targets carry a kind prefix only to
  // shape the send address; the underlying id is a bare Mattermost id whose
  // transcript kind must be classified via channel metadata. `user:<id>` is
  // authoritative and must not be reinterpreted as a channel.
  const explicitChannelMatch = /^(?:channel|group):/i.exec(input);
  const explicitUser = lower.startsWith("user:");
  const bareId = input.replace(/^(?:channel|group|user):/i, "").trim();

  if (explicitUser) {
    if (!isMattermostId(bareId)) {
      return null;
    }
    return { kind: "user", to: `user:${bareId}` };
  }

  if (explicitChannelMatch) {
    if (!isMattermostId(bareId)) {
      return null;
    }
  } else if (!isMattermostId(input)) {
    return null;
  }

  const lookupId = explicitChannelMatch ? bareId : input;

  let client: MattermostClient;
  if ("client" in params) {
    client = params.client;
  } else {
    const account = resolveMattermostAccount({ cfg: params.cfg, accountId: params.accountId });
    if (!account.enabled) {
      throw new Error(`Mattermost account "${account.accountId}" is disabled`);
    }
    const token = normalizeOptionalString(account.botToken);
    const baseUrl = normalizeMattermostBaseUrl(account.baseUrl);
    if (!token || !baseUrl) {
      return null;
    }
    client = createMattermostClient({
      baseUrl,
      botToken: token,
      allowPrivateNetwork: account.config.network?.dangerouslyAllowPrivateNetwork === true,
    });
  }

  const key = cacheKey(client.baseUrl, client.token, lookupId);
  const { value } = await mattermostOpaqueTargetCache.read(
    key,
    async () => {
      // Explicit `channel:<id>` / `group:<id>` targets skip user-first
      // discovery: the prefix already declares a channel recipient, so probe
      // channel metadata directly (a 503 from the user endpoint must not block
      // classification when the channel endpoint can answer).
      if (explicitChannelMatch) {
        return classifyChannelById(client, lookupId);
      }
      try {
        await fetchMattermostUser(client, lookupId);
        return "user";
      } catch (err) {
        if (parseMattermostApiStatus(err) !== 404) {
          return undefined;
        }
      }
      return classifyChannelById(client, lookupId);
    },
    { allowStale: false },
  );
  const kind = value ?? "channel";
  return { kind, to: `${kind === "user" ? "user" : "channel"}:${lookupId}` };
}
