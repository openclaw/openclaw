// Serves channel-owned conversation images without exposing media-store paths.
import type { IncomingMessage, ServerResponse } from "node:http";
import { err, ok, type Result } from "@openclaw/normalization-core/result";
import { getRuntimeConfig } from "../config/io.js";
import {
  captureSessionEntryMetadataRead,
  captureSessionEntrySourceAssertion,
} from "../config/sessions/session-entry-source-authority.js";
import { createHttpRequestAbortSignal } from "../infra/http-request-lifecycle.js";
import { LruCache } from "../infra/lru-cache.js";
import { resolveInboundMediaReference } from "../media/media-reference.js";
import { readMediaBuffer } from "../media/store.js";
import { normalizeSessionKeyPreservingOpaquePeerIds } from "../sessions/session-key-utils.js";
import { getOrCreatePromise } from "../shared/lazy-promise.js";
import { createLazyRuntimeModule } from "../shared/lazy-runtime.js";
import { sessionDeliveryOrigin } from "../utils/delivery-context.read.js";
import { matchesChannelAvatarSender } from "./channel-avatar-reference.js";
import { parseControlUiResourcePath } from "./control-ui-contract.js";
import { respondNotFound } from "./control-ui-http-utils.js";
import { sendMethodNotAllowed, sendSessionReadForbidden } from "./http-common.js";
import {
  HTTP_IMAGE_MAX_BYTES,
  resolveHttpImageRepresentation,
  sendHttpImageResponse,
  type HttpImageRepresentation,
} from "./http-image-response.js";
import type { GatewayHttpRequestAuthOptions } from "./http-request-authority.js";
import { authorizeControlUiSessionOwnerReadRequestOrReply } from "./http-utils.js";
import { prepareTelegramSessionEntryRead } from "./session-channel-read.js";
import { prepareSessionCreatorProfile } from "./session-creator.js";
import {
  prepareSessionMutationFacts,
  type PreparedSessionSourceFacts,
  type SessionFactsRead,
} from "./session-sharing-preparation.js";
import { canReadChannelSession } from "./session-sharing-read.js";
import { resolveSessionStoreIdentity } from "./session-store-key.js";

const CHANNEL_AVATAR_CACHE_MAX_ENTRIES = 128;

type ChannelAvatarCacheEntry = {
  reference: string;
  image: HttpImageRepresentation;
};

const channelAvatarCache = new LruCache<ChannelAvatarCacheEntry>(CHANNEL_AVATAR_CACHE_MAX_ENTRIES);
const channelAvatarLoads = new Map<string, Promise<HttpImageRepresentation | undefined>>();

const getSessionStoreModule = createLazyRuntimeModule(
  () => import("./session-utils-store-worker.js"),
);

async function loadChannelAvatar(
  sessionKey: string,
  reference: string,
): Promise<HttpImageRepresentation | undefined> {
  const cached = channelAvatarCache.get(sessionKey);
  if (cached?.reference === reference) {
    return cached.image;
  }
  const loadKey = JSON.stringify([sessionKey, reference]);
  return getOrCreatePromise(
    channelAvatarLoads,
    loadKey,
    async () => {
      const resolved = await resolveInboundMediaReference(reference);
      if (!resolved) {
        return undefined;
      }
      const stored = await readMediaBuffer(resolved.id, "inbound", HTTP_IMAGE_MAX_BYTES);
      const image = await resolveHttpImageRepresentation(resolved.id, stored.buffer);
      // A late older load can cause one cache miss, never return bytes for a different reference.
      if (image) {
        channelAvatarCache.set(sessionKey, { reference, image });
      }
      return image;
    },
    { evictOnSettled: true },
  );
}

/** Serves the current channel-avatar snapshot for an owner-visible session. */
export async function handleChannelAvatarHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: GatewayHttpRequestAuthOptions & {
    basePath?: string;
  },
): Promise<boolean> {
  const requestUrl = new URL(req.url ?? "/", "http://localhost");
  const pathname = requestUrl.pathname;
  const parsed = parseControlUiResourcePath("channelAvatar", pathname, opts.basePath);
  if (!parsed.matched) {
    return false;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    sendMethodNotAllowed(res, "GET, HEAD");
    return true;
  }
  const requestedKey = parsed.value;
  const sessionKey = requestedKey
    ? normalizeSessionKeyPreservingOpaquePeerIds(requestedKey)
    : undefined;
  let selected: Result<ReturnType<typeof captureSessionEntryMetadataRead>, unknown>;
  try {
    selected = ok(
      sessionKey ? captureSessionEntryMetadataRead({ sessionKey }, () => {}) : undefined,
    );
  } catch (error) {
    selected = err(error);
  }
  const requestAuth = await authorizeControlUiSessionOwnerReadRequestOrReply({
    ...opts,
    req,
    res,
  });
  if (!requestAuth) {
    return true;
  }
  if (!selected.ok) {
    throw selected.error;
  }
  const source = selected.value;
  if (!requestedKey || !sessionKey) {
    res.setHeader("cache-control", "no-store");
    respondNotFound(res);
    return true;
  }
  const requestAbort = createHttpRequestAbortSignal(req, res);
  using _ = { [Symbol.dispose]: requestAbort.cleanup };

  const getConfig = opts.getRuntimeConfig ?? getRuntimeConfig;
  const profileId = requestAuth.authenticatedUserProfile?.profileId;
  let channelRead: Parameters<typeof canReadChannelSession>[0]["channelRead"] | undefined;
  const prepareChannelRead = async (
    entry: NonNullable<ReturnType<NonNullable<typeof source>["readCurrent"]>>,
  ) => {
    if (!profileId || requestAuth.canReadSession(sessionKey, entry)) {
      return;
    }
    const cfg = getConfig();
    channelRead = await prepareTelegramSessionEntryRead({
      cfg,
      getConfig,
      profileId,
      key: sessionKey,
      entry,
      signal: requestAbort.signal,
    });
    requestAbort.signal.throwIfAborted();
    requestAuth.assertCurrent();
  };
  const canReadEntry = (
    entry: NonNullable<ReturnType<NonNullable<typeof source>["readCurrent"]>>,
    membership?: ReadonlySet<string>,
  ) =>
    requestAuth.canReadSession(sessionKey, entry, membership) ||
    Boolean(
      profileId &&
      channelRead &&
      canReadChannelSession({
        cfg: getConfig(),
        key: sessionKey,
        entry,
        isCreator: prepareSessionCreatorProfile(
          profileId,
          requestAuth.preparedSessionProfile?.aliases,
        ),
        scopes: requestAuth.operatorScopes,
        channelRead,
      }),
    );

  const serve = async (
    reference: string | undefined,
    assertCurrent: () => void,
    canRead: () => boolean = () => true,
  ) => {
    assertCurrent();
    if (!canRead()) {
      sendSessionReadForbidden(res);
      return true;
    }
    if (!reference) {
      res.setHeader("cache-control", "no-store");
      respondNotFound(res);
      return true;
    }

    let image: HttpImageRepresentation | undefined;
    try {
      image = await loadChannelAvatar(sessionKey, reference);
    } catch {
      // The media may have expired or been pruned after the session row was written.
    }
    assertCurrent();
    if (!canRead()) {
      sendSessionReadForbidden(res);
      return true;
    }
    if (!image) {
      res.setHeader("cache-control", "no-store");
      respondNotFound(res);
      return true;
    }
    sendHttpImageResponse({ req, res, image, filename: "channel-avatar" });
    return true;
  };
  if (source) {
    const preparedEntry = source.readCurrent();
    if (preparedEntry) {
      await prepareChannelRead(preparedEntry);
    }
    const entry = source.readCurrent();
    if (entry && !canReadEntry(entry)) {
      sendSessionReadForbidden(res);
      return true;
    }
    const origin = sessionDeliveryOrigin(entry);
    const reference = origin?.avatar;
    const assertCurrent = () => {
      requestAuth.assertCurrent();
      const current = source.readCurrent();
      if (
        current?.sessionId !== entry?.sessionId ||
        current?.lifecycleRevision !== entry?.lifecycleRevision ||
        sessionDeliveryOrigin(current)?.avatar !== reference
      ) {
        throw new Error("Channel avatar session changed. Retry the request.");
      }
    };
    return serve(
      matchesChannelAvatarSender(requestUrl.searchParams, origin) ? reference : undefined,
      assertCurrent,
      () => {
        const current = source.readCurrent();
        return !current || canReadEntry(current);
      },
    );
  }
  let sharing: SessionFactsRead<PreparedSessionSourceFacts>;
  try {
    const cfg = getConfig();
    sharing = await prepareSessionMutationFacts({
      cfg,
      agentId: resolveSessionStoreIdentity({ cfg, sessionKey }).agentId,
      sessionKey,
      allowMissing: true,
    });
  } catch {
    return serve(undefined, requestAuth.assertCurrent);
  }
  try {
    const loaded = await getSessionStoreModule()
      .then((store) =>
        store.loadGatewaySessionEntryReadOnlyInWorker({
          cfg: getConfig(),
          key: requestedKey,
          assertActive: requestAuth.assertCurrent,
        }),
      )
      .catch(() => undefined);
    requestAuth.assertCurrent();
    const entry = loaded?.entry;
    if (entry) {
      await prepareChannelRead(entry);
    }
    const admitted = sharing.readCurrent(getConfig());
    if (admitted.target && !canReadEntry(admitted.target.entry, admitted.membership)) {
      sendSessionReadForbidden(res);
      return true;
    }
    if (!loaded || !entry) {
      return await serve(undefined, requestAuth.assertCurrent);
    }
    // Sharing projections deliberately omit avatar/display fields. Retain a full-entry
    // predicate at the selected physical source instead of comparing projected delivery.
    const avatarSource = await captureSessionEntrySourceAssertion({
      scope: {
        agentId: loaded.agentId,
        sessionKey: loaded.canonicalKey,
        storePath: loaded.storePath,
      },
      readSource: admitted.readSource,
      expected: entry,
      fields: ["sessionId", "lifecycleRevision", "delivery"],
      assertCurrent: requestAuth.assertCurrent,
      refuse: () => {
        throw new Error("Channel avatar session authority changed");
      },
    }).prepareSessionSource();
    try {
      const origin = sessionDeliveryOrigin(entry);
      const expectedAvatar = origin?.avatar;
      const reference = matchesChannelAvatarSender(requestUrl.searchParams, origin)
        ? expectedAvatar
        : undefined;
      const assertCurrent = () => {
        requestAuth.assertCurrent();
        avatarSource.assertCurrent();
        const current = sharing.readCurrent(getConfig()).target?.entry;
        if (
          current?.sessionId !== entry.sessionId ||
          current?.lifecycleRevision !== entry.lifecycleRevision
        ) {
          throw new Error("Channel avatar session authority changed");
        }
      };
      return await serve(reference, assertCurrent, () => {
        const current = sharing.readCurrent(getConfig());
        return Boolean(current.target && canReadEntry(current.target.entry, current.membership));
      });
    } finally {
      await avatarSource.release?.();
    }
  } finally {
    sharing.release();
  }
}
