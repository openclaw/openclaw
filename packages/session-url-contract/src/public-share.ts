import { normalizeControlUiBasePath } from "./grammar.js";

export const CONTROL_UI_PUBLIC_SESSION_SHARE_TOKEN_MAX_LENGTH = 7_000;

export type ControlUiPublicSessionShare = {
  token: string;
};

function isSyntacticallyValidPublicSessionToken(token: string): boolean {
  const encoded = token.startsWith("v1.") ? token.slice(3) : "";
  return (
    token.length <= CONTROL_UI_PUBLIC_SESSION_SHARE_TOKEN_MAX_LENGTH &&
    encoded.length > 0 &&
    encoded.length % 4 !== 1 &&
    /^[A-Za-z0-9_-]+$/u.test(encoded)
  );
}

export function buildControlUiPublicSessionSharePath(
  params: ControlUiPublicSessionShare & { basePath?: string },
): string {
  if (!isSyntacticallyValidPublicSessionToken(params.token)) {
    throw new Error("invalid public session token");
  }
  return `${normalizeControlUiBasePath(params.basePath)}/share/session?${new URLSearchParams({ token: params.token })}`;
}

export function buildControlUiPublicSessionCardPath(
  params: ControlUiPublicSessionShare & { basePath?: string },
): string {
  return buildControlUiPublicSessionSharePath(params).replace(
    "/share/session?",
    "/share/session/card.png?",
  );
}

export function parseControlUiPublicSessionCardUrl(
  url: URL,
  basePath?: string,
): ControlUiPublicSessionShare | null {
  if (
    url.pathname !== `${normalizeControlUiBasePath(basePath)}/share/session/card.png` ||
    [...url.searchParams.keys()].some((key) => key !== "token")
  ) {
    return null;
  }
  const shareUrl = new URL(url);
  shareUrl.pathname = `${normalizeControlUiBasePath(basePath)}/share/session`;
  return parseControlUiPublicSessionShareUrl(shareUrl, basePath);
}

export function parseControlUiPublicSessionShareUrl(
  url: URL,
  basePath?: string,
): ControlUiPublicSessionShare | null {
  if (
    url.href.length > 8192 ||
    url.pathname !== `${normalizeControlUiBasePath(basePath)}/share/session` ||
    url.searchParams.getAll("token").length !== 1 ||
    [...url.searchParams.keys()].some((key) => key !== "token" && key !== "offset")
  ) {
    return null;
  }
  const token = url.searchParams.get("token") ?? "";
  return isSyntacticallyValidPublicSessionToken(token) ? { token } : null;
}

const playerAssets = ["player.html", "clip.mp4", "poster.png"] as const;
export type PublicSessionPlayerAsset = (typeof playerAssets)[number];

export function buildPublicSessionPlayerAssetPath(params: {
  basePath?: string;
  token: string;
  asset: PublicSessionPlayerAsset;
  revision?: string;
}): string {
  if (
    (params.asset !== "player.html" && !/^[a-f0-9]{64}$/u.test(params.revision ?? "")) ||
    !isSyntacticallyValidPublicSessionToken(params.token)
  ) {
    throw new Error("invalid public session media locator");
  }
  const query = new URLSearchParams({ token: params.token });
  if (params.asset !== "player.html" && params.revision) {
    query.set("revision", params.revision);
  }
  return `${normalizeControlUiBasePath(params.basePath)}/share/session/${params.asset}?${query}`;
}

export function publicSessionPlayerAsset(
  pathname: string,
  basePath?: string,
): PublicSessionPlayerAsset | undefined {
  return playerAssets.find(
    (asset) => pathname === `${normalizeControlUiBasePath(basePath)}/share/session/${asset}`,
  );
}

export function parsePublicSessionPlayerAssetUrl(url: URL, basePath?: string) {
  const asset = publicSessionPlayerAsset(url.pathname, basePath);
  const token = url.searchParams.get("token") ?? "";
  const revision = url.searchParams.get("revision") ?? "";
  if (
    !asset ||
    url.href.length > 8192 ||
    url.searchParams.size !== (asset === "player.html" ? 1 : 2) ||
    !isSyntacticallyValidPublicSessionToken(token) ||
    (asset !== "player.html" && !/^[a-f0-9]{64}$/u.test(revision))
  ) {
    return null;
  }
  return { asset, token, revision: asset === "player.html" ? undefined : revision };
}
