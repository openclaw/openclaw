import type { StoredClaw } from "./claw-store.js";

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
    const accepted = trust.delivery?.accepted;
    return !record?.authority &&
      !record?.binding &&
      binding &&
      accepted &&
      !trust.pendingReset &&
      !trust.delivery?.pending &&
      accepted.checkpoint.membershipRevision === trust.revision &&
      accepted.checkpoint.bindingDigest === trust.binding.bindingDigest &&
      accepted.route.bindingDigest === trust.binding.bindingDigest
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
