import { AsyncContext } from "../shared/async-context.js";

export type ProviderRequestCredentialCheck = { secret: string | undefined; sent?: boolean };

const credentialCheck = new AsyncContext<ProviderRequestCredentialCheck>(
  Symbol.for("openclaw.providerRequestCredentialCheck"),
);

export function withProviderRequestCredentialCheck<T>(
  check: ProviderRequestCredentialCheck | undefined,
  run: () => T,
): T {
  return credentialCheck.run(check, run);
}

export function hasProviderRequestCredentialCheck(): boolean {
  return credentialCheck.getStore() !== undefined;
}

export function reportProviderRequestCredential(
  headers: HeadersInit | undefined,
  credentialHeader: string | undefined,
): void {
  const check = credentialCheck.getStore();
  if (!check) {
    return;
  }
  if (!headers || !credentialHeader) {
    check.sent = undefined;
    return;
  }
  const secret = check.secret?.trim();
  const used = new Headers(headers).get(credentialHeader);
  const sent = /authorization$/iu.test(credentialHeader)
    ? used?.match(/^bearer\s+(.*)$/iu)?.[1]
    : used;
  check.sent = Boolean(secret) && sent === secret;
}
