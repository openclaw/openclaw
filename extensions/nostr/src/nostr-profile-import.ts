import { SimplePool, type Event } from "nostr-tools";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import { type NostrProfile, NostrProfileSchema } from "./config-schema.js";
import { contentToProfile, type ProfileContent } from "./nostr-profile-core.js";
import { validateUrlSafety } from "./nostr-profile-url-safety.js";

export async function importProfileFromRelays(opts: {
  pubkey: string;
  relays: string[];
  cfg?: OpenClawConfig;
}) {
  const { pubkey, relays } = opts;

  if (!pubkey || !/^[0-9a-fA-F]{64}$/.test(pubkey)) {
    return {
      ok: false as const,
      error: "Invalid pubkey format (must be 64 hex characters)",
      relaysQueried: [],
    };
  }

  if (relays.length === 0) {
    return {
      ok: false as const,
      error: "No relays configured",
      relaysQueried: [],
    };
  }

  const queryMs = resolveTimeoutMs("plugin.nostr.profile-import", 10_000, opts.cfg);
  const connectMs = resolveTimeoutMs("plugin.nostr.profile-import", 3_000, opts.cfg);
  const pool = new SimplePool();
  pool.maxWaitForConnection = connectMs;
  const relaysQueried = relays;
  const subscriptions: Array<ReturnType<typeof pool.subscribeMany>> = [];

  try {
    const events: Array<{ event: Event; relay: string }> = [];
    await raceWithTimeout(
      () =>
        Promise.all(
          relays.map(
            (relay) =>
              new Promise<void>((resolve) => {
                const subscription = pool.subscribeMany(
                  [relay],
                  { kinds: [0], authors: [pubkey], limit: 1 },
                  {
                    ...(queryMs === connectMs ? { maxWait: queryMs } : {}),
                    onevent(event) {
                      events.push({ event, relay });
                    },
                    oneose() {
                      resolve();
                    },
                    onclose() {
                      resolve();
                    },
                  },
                );
                subscriptions.push(subscription);
              }),
          ),
        ),
      queryMs,
      () => undefined,
      { ref: false },
    );

    if (events.length === 0) {
      return {
        ok: false as const,
        error: "No profile found on any relay",
        relaysQueried,
      };
    }

    const bestEvent = events.reduce((current, candidate) => {
      const candidateIsNewer = candidate.event.created_at > current.event.created_at;
      const candidateWinsTie =
        candidate.event.created_at === current.event.created_at &&
        candidate.event.id < current.event.id;
      return candidateIsNewer || candidateWinsTie ? candidate : current;
    });

    let parsedContent: unknown;
    try {
      parsedContent = JSON.parse(bestEvent.event.content);
    } catch {
      return {
        ok: false as const,
        error: "Profile event has invalid JSON content",
        relaysQueried,
        sourceRelay: bestEvent.relay,
      };
    }
    if (
      typeof parsedContent !== "object" ||
      parsedContent === null ||
      Array.isArray(parsedContent)
    ) {
      return {
        ok: false as const,
        error: "Profile event content must be a JSON object",
        relaysQueried,
        sourceRelay: bestEvent.relay,
      };
    }
    const content = parsedContent as ProfileContent;

    const profile = contentToProfile(content);

    for (const field of ["picture", "banner", "website"] as const) {
      const value = profile[field];
      if (value && typeof value === "string") {
        const validation = validateUrlSafety(value);
        if (!validation.ok) {
          delete profile[field];
        }
      }
    }
    const validatedProfile = NostrProfileSchema.safeParse(profile);
    if (!validatedProfile.success) {
      return {
        ok: false as const,
        error: "Profile event content has invalid fields",
        relaysQueried,
        sourceRelay: bestEvent.relay,
      };
    }

    return {
      ok: true as const,
      profile: validatedProfile.data,
      event: {
        id: bestEvent.event.id,
        pubkey: bestEvent.event.pubkey,
        created_at: bestEvent.event.created_at,
      },
      relaysQueried,
      sourceRelay: bestEvent.relay,
    };
  } finally {
    for (const subscription of subscriptions) {
      subscription.close();
    }
    pool.close(relays);
  }
}

export function mergeProfiles(
  local: NostrProfile | undefined,
  imported: NostrProfile | undefined,
): NostrProfile {
  if (!imported) {
    return local ?? {};
  }
  if (!local) {
    return imported;
  }

  return {
    name: local.name ?? imported.name,
    displayName: local.displayName ?? imported.displayName,
    about: local.about ?? imported.about,
    picture: local.picture ?? imported.picture,
    banner: local.banner ?? imported.banner,
    website: local.website ?? imported.website,
    nip05: local.nip05 ?? imported.nip05,
    lud16: local.lud16 ?? imported.lud16,
  };
}
