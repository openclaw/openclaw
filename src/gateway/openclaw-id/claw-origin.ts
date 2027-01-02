import type { StoredClaw } from "./claw-store.js";
import type { ClientTrust } from "./client-trust.js";

export type OpenClawIdClawOriginResolver = () => string | undefined;

let resolver: OpenClawIdClawOriginResolver | undefined;
let linkResolver: OpenClawIdClawOriginResolver | undefined;

export function setOpenClawIdLinkOriginResolver(next: OpenClawIdClawOriginResolver | undefined) {
  linkResolver = next;
}

export function setOpenClawIdClawOriginResolver(
  next: OpenClawIdClawOriginResolver | undefined,
): void {
  resolver = next;
}

/** Membership can be ahead of Discovery; a route or binding that differs from the accepted one cannot. */
function servesAcceptedAddress(trust: ClientTrust): boolean {
  const { bindingDigest } = trust.binding;
  const accepted = trust.delivery?.accepted;
  const next = trust.delivery?.pending?.target;
  return Boolean(
    accepted &&
    !trust.pendingReset &&
    accepted.checkpoint.bindingDigest === bindingDigest &&
    accepted.route.bindingDigest === bindingDigest &&
    accepted.checkpoint.membershipRevision <= trust.revision &&
    (!next ||
      (next.checkpoint.bindingDigest === bindingDigest &&
        next.serverKey === accepted.serverKey &&
        next.route.bindingDigest === bindingDigest &&
        next.route.revision === accepted.route.revision &&
        next.route.routeDigest === accepted.route.routeDigest)),
  );
}

export function clawOriginOfRecord(
  record:
    | (Pick<StoredClaw, "authority" | "client_trust"> & {
        binding: { body: { hostname: string } } | null;
      })
    | undefined,
): string | undefined {
  const trust = record?.client_trust;
  if (trust) {
    const binding = trust.publicBinding;
    return !record?.authority && !record?.binding && binding && servesAcceptedAddress(trust)
      ? `https://${binding.hostname}`
      : undefined;
  }
  const hostname = record?.authority ? record.binding?.body.hostname : undefined;
  return hostname ? `https://${hostname}` : undefined;
}

function normalizedOrigin(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  try {
    const origin = new URL(value.trim()).origin;
    return origin === "null" ? undefined : origin.toLowerCase();
  } catch {
    return undefined;
  }
}

export function resolveOpenClawIdClawOrigin(): string | undefined {
  return normalizedOrigin(resolver?.());
}

export function resolveOpenClawIdLinkOrigin(): string | undefined {
  return normalizedOrigin(linkResolver?.());
}

export function isOpenClawIdClawOrigin(origin: string | undefined): boolean {
  const claw = resolveOpenClawIdClawOrigin();
  return claw !== undefined && normalizedOrigin(origin) === claw;
}
