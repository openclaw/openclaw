import { readResponseWithLimit } from "../../infra/http-response-body.js";

async function issuerJson(url: string, init: RequestInit, signal: AbortSignal) {
  signal.throwIfAborted();
  const response = await fetch(url, { ...init, redirect: "error", signal });
  if (!response.ok) {
    await response.body?.cancel();
    return undefined;
  }
  const bytes = await readResponseWithLimit(response, 16 * 1024, { signal });
  const json: unknown = JSON.parse(bytes.toString("utf8"));
  return json && typeof json === "object" ? json : undefined;
}

export async function requestInviteComparison(
  issuer: string | undefined,
  email: string,
  expiresAt: number,
  lifecycle: AbortSignal,
  canDisclose: () => boolean,
): Promise<string | undefined> {
  if (!issuer) {
    return undefined;
  }
  try {
    const url = new URL(issuer);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (
      (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      return undefined;
    }
    const base = issuer.replace(/\/+$/, "");
    const endpoint = base + "/invite-comparison";
    const signal = AbortSignal.any([lifecycle, AbortSignal.timeout(5_000)]);
    const metadata = await issuerJson(base + "/.well-known/openid-configuration", {}, signal);
    if (
      !metadata ||
      !("issuer" in metadata) ||
      typeof metadata.issuer !== "string" ||
      metadata.issuer.replace(/\/+$/, "") !== base ||
      !("openclaw_invite_comparison_endpoint" in metadata) ||
      typeof metadata.openclaw_invite_comparison_endpoint !== "string" ||
      new URL(metadata.openclaw_invite_comparison_endpoint).href !== new URL(endpoint).href ||
      !canDisclose()
    ) {
      return undefined;
    }
    const result = await issuerJson(
      endpoint,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, expiresAt }),
      },
      signal,
    );
    return result &&
      "token" in result &&
      typeof result.token === "string" &&
      /^[A-Za-z0-9._-]{1,1024}$/.test(result.token)
      ? result.token
      : undefined;
  } catch {
    return undefined;
  }
}
