import { normalizeReefTarget } from "./config-schema.js";
import type { ReefFriendManager } from "./friends.js";
import { ReefRelayError } from "./transport.js";

export async function createInvite(
  friends: ReefFriendManager,
  target: unknown,
  signal?: AbortSignal,
) {
  const to = typeof target === "string" ? normalizeReefTarget(target) : undefined;
  const { handle, relayUrl } = friends.transport;
  if (!to || to === handle) {
    return { error: "handle" };
  }
  try {
    const { invite, expires } = await friends.transport.mintInvite(to, signal);
    if (!/^[a-f0-9]{64}$/.test(invite) || !Number.isSafeInteger(expires)) {
      return { error: "upgrade" };
    }
    const link = new URL("/invite", relayUrl);
    link.hash = new URLSearchParams({
      from: handle,
      to,
      invite,
      expires: String(expires),
    }).toString();
    return { link: link.href, expires, to };
  } catch (error) {
    if (error instanceof ReefRelayError && error.status === 404) {
      return { error: "upgrade" };
    }
    throw error;
  }
}

export async function acceptInvite(
  friends: ReefFriendManager,
  link: unknown,
  signal?: AbortSignal,
) {
  const url = typeof link === "string" && link.length <= 2048 ? URL.parse(link) : null;
  if (
    !url ||
    url.origin !== friends.transport.relayUrl ||
    url.pathname !== "/invite" ||
    url.username ||
    url.password ||
    url.search
  ) {
    return { error: "relay" };
  }
  const fields = new URLSearchParams(url.hash.slice(1));
  const from = fields.get("from");
  const invite = fields.get("invite");
  const expires = Number(fields.get("expires"));
  if (
    fields.size !== 4 ||
    !from ||
    normalizeReefTarget(from) !== from ||
    from === friends.transport.handle ||
    !invite ||
    !/^[a-f0-9]{64}$/.test(invite) ||
    !Number.isSafeInteger(expires) ||
    expires * 1000 <= Date.now()
  ) {
    return { error: "invalid" };
  }
  if (fields.get("to") !== friends.transport.handle) {
    return { error: "recipient" };
  }
  try {
    await friends.request(from, { invite }, () => signal?.throwIfAborted());
    return { peer: from };
  } catch (error) {
    if (error instanceof ReefRelayError) {
      if (error.code === "invalid_request" || error.status === 404) {
        return { error: "upgrade" };
      }
      if (error.code === "invalid_invite") {
        return { error: "invalid" };
      }
    }
    throw error;
  }
}
