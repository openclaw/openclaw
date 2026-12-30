export function browserSignOutUrl(issuer: string, returnTo: string): string {
  const origin = new URL(issuer);
  if (origin.protocol !== "https:" || origin.username || origin.password) {
    throw new Error("OpenClaw ID sign-out is unavailable: invalid issuer.");
  }
  const target = new URL(returnTo);
  target.search = "openclaw_id_signed_out=1";
  target.hash = "";
  const url = new URL("/logout", origin);
  url.searchParams.set("return_to", target.href);
  return url.href;
}

export function signedInIssuer(idToken: string): string {
  const payload = idToken.split(".")[1];
  if (!payload) {
    throw new Error("OpenClaw ID sign-out is unavailable: no issuer.");
  }
  const decoded: unknown = JSON.parse(atob(payload.replaceAll("-", "+").replaceAll("_", "/")));
  if (
    !decoded ||
    typeof decoded !== "object" ||
    !("iss" in decoded) ||
    typeof decoded.iss !== "string"
  ) {
    throw new Error("OpenClaw ID sign-out is unavailable: no issuer.");
  }
  return decoded.iss;
}
