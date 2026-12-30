import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  buildPublicSessionPlayerAssetPath,
  type PublicSessionPlayerAsset,
} from "@openclaw/session-url-contract/public-share";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getGlobalHookRunner } from "../plugins/hook-runner-global.js";
import { withHookTimeout } from "../plugins/hook-timeout.js";
import { escapeHtml } from "../shared/html-escape.js";
import type { ControlUiPublicSessionRequestGate } from "./control-ui-public-session-admission.js";
import {
  publicSessionCardPublicationId,
  publicSessionTitle,
} from "./control-ui-public-session-card-input.js";
import {
  PUBLIC_SESSION_PREVIEW_START_SCRIPT,
  publicSessionPreviewPath,
} from "./control-ui-public-session-preview.js";
import {
  isPublicSessionShareActive,
  readPublicSessionShareTitle,
} from "./control-ui-public-session-read.js";
import type { PublicSessionShareLocator } from "./control-ui-public-session-token.js";
import { resolveByteResponse, writeByteHeaders } from "./http-byte-range.js";
import { withReadySessionRows } from "./session-row-prepared-read.js";
import type { SessionRowProjection } from "./session-row-projection.js";

const START_SCRIPT_HASH = createHash("sha256")
  .update(PUBLIC_SESSION_PREVIEW_START_SCRIPT)
  .digest("base64");
const PLAYER_CSP = `default-src 'none'; img-src 'self'; media-src 'self'; script-src 'sha256-${START_SCRIPT_HASH}'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors https://x.com https://*.x.com https://twitter.com https://*.twitter.com`;
const PNG_HEADER = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

export async function getPublicSessionCardMedia(
  locator: PublicSessionShareLocator,
  title: string,
  revision?: string,
) {
  const hooks = getGlobalHookRunner();
  if (!hooks?.hasHooks("public_session_card_media")) {
    return undefined;
  }
  const media = await withHookTimeout(
    hooks.runPublicSessionCardMedia(
      {
        publicationId: publicSessionCardPublicationId(locator.agentId, locator.shareId),
        title: publicSessionTitle(title),
        ...(revision && { revision }),
      },
      { agentId: locator.agentId },
    ),
    resolveTimeoutMs("hooks.public-session-card-media", 100),
  ).catch(() => null);
  if (!media) {
    return null;
  }
  if (
    !(media.video instanceof Uint8Array) ||
    media.video.byteLength < 12 ||
    media.video.byteLength > 4 * 1024 * 1024 ||
    !(media.poster instanceof Uint8Array) ||
    media.poster.byteLength < 24 ||
    media.poster.byteLength > 2 * 1024 * 1024 ||
    !Number.isInteger(media.width) ||
    media.width < 1 ||
    media.width > 4096 ||
    !Number.isInteger(media.height) ||
    media.height < 1 ||
    media.height > 4096 ||
    (revision !== undefined && media.revision !== revision)
  ) {
    return null;
  }
  const video = Buffer.from(media.video.buffer, media.video.byteOffset, media.video.byteLength);
  const poster = Buffer.from(media.poster.buffer, media.poster.byteOffset, media.poster.byteLength);
  if (
    video.toString("ascii", 4, 8) !== "ftyp" ||
    !poster.subarray(0, 16).equals(PNG_HEADER) ||
    poster.readUInt32BE(16) !== media.width ||
    poster.readUInt32BE(20) !== media.height ||
    createHash("sha256").update(video).digest("hex") !== media.revision
  ) {
    return null;
  }
  const site =
    typeof media.site === "string" && /^@[a-zA-Z0-9_]{1,15}$/u.test(media.site)
      ? media.site
      : undefined;
  return {
    revision: media.revision,
    width: media.width,
    height: media.height,
    video,
    poster,
    site,
    pending: media.pending === true,
    title:
      typeof media.title === "string" ? publicSessionTitle(media.title) : publicSessionTitle(title),
  };
}

export function publicSessionCardMediaMaxAge(
  media: Awaited<ReturnType<typeof getPublicSessionCardMedia>>,
) {
  return media === undefined ? undefined : !media || media.pending ? 1_000 : 300_000;
}

export async function readPublicSessionCardMedia(params: {
  locator: PublicSessionShareLocator;
  config: OpenClawConfig;
  projection: SessionRowProjection;
  revision?: string;
}) {
  if (!getGlobalHookRunner()?.hasHooks("public_session_card_media")) {
    return undefined;
  }
  const { locator, projection, config } = params;
  const title = await withReadySessionRows(
    projection,
    () => [{ key: locator.sessionKey, agentId: locator.agentId }],
    () => readPublicSessionShareTitle(config, locator, projection),
  );
  return title ? getPublicSessionCardMedia(locator, title, params.revision) : undefined;
}

function mediaAssetRequestKey(
  locator: PublicSessionShareLocator,
  asset: PublicSessionPlayerAsset,
  revision?: string,
) {
  return JSON.stringify([asset, locator.agentId, locator.shareId, revision]);
}

export function publicSessionPlayerUrls(
  {
    origin,
    basePath,
    token,
    gate,
    config,
    locator,
  }: {
    origin: string;
    basePath?: string;
    token: string;
    config: OpenClawConfig;
    gate: ControlUiPublicSessionRequestGate;
    locator: PublicSessionShareLocator;
  },
  media: NonNullable<Awaited<ReturnType<typeof getPublicSessionCardMedia>>>,
) {
  for (const asset of ["clip.mp4", "poster.png"] as const) {
    gate.retainCardAsset(
      config,
      locator.sessionKey,
      mediaAssetRequestKey(locator, asset, media.revision),
      asset === "clip.mp4" ? media.video : media.poster,
    );
  }
  const url = (asset: PublicSessionPlayerAsset) =>
    origin +
    buildPublicSessionPlayerAssetPath({ basePath, token, revision: media.revision, asset });
  return {
    playerUrl: url("player.html"),
    videoUrl: url("clip.mp4"),
    posterUrl: url("poster.png"),
    width: media.width,
    height: media.height,
    site: media.site,
    title: media.title,
  };
}

export async function servePublicSessionPlayerAsset(params: {
  req: IncomingMessage;
  res: ServerResponse;
  locator: PublicSessionShareLocator;
  config: OpenClawConfig;
  projection: SessionRowProjection;
  gate: ControlUiPublicSessionRequestGate;
  origin: string;
  basePath: string;
  token: string;
  revision?: string;
  asset: PublicSessionPlayerAsset;
  unavailable: (status: 404 | 429 | 503, retryAfterSeconds?: number) => Promise<true> | true;
}): Promise<true> {
  const { req, res, config, projection, locator, asset, gate, unavailable } = params;
  const queries = () => [{ key: locator.sessionKey, agentId: locator.agentId }];
  const result = await gate.run({
    kind: "card",
    cacheMaxAgeMs: () => (asset === "player.html" ? 1_000 : undefined),
    publicationKey: locator.shareId,
    sessionKey: locator.sessionKey,
    config,
    requestKey:
      asset !== "player.html"
        ? mediaAssetRequestKey(locator, asset, params.revision)
        : JSON.stringify([
            asset,
            createHash("sha256").update(params.token).digest("base64url"),
            params.revision,
            params.origin,
            params.basePath,
          ]),
    work: async () => {
      const media = await readPublicSessionCardMedia(params);
      if (!media) {
        return null;
      }
      if (asset !== "player.html") {
        return Buffer.from(asset === "clip.mp4" ? media.video : media.poster);
      }
      const urls = publicSessionPlayerUrls(params, media);
      return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>${escapeHtml(media.title)}</title><style>html,body,video{width:100%;height:100%;margin:0;background:black}video{display:block;object-fit:contain}</style></head><body><video controls playsinline muted preload="none" data-public-preview aria-label="${escapeHtml(media.title)}" poster="${publicSessionPreviewPath(urls.posterUrl)}" src="${publicSessionPreviewPath(urls.videoUrl)}"></video><script>${PUBLIC_SESSION_PREVIEW_START_SCRIPT}</script></body></html>`;
    },
    consume: (representation) =>
      withReadySessionRows(projection, queries, () => {
        if (!representation || !isPublicSessionShareActive(config, locator, projection)) {
          return 404 as const;
        }
        if (!representation.isCurrent()) {
          return false as const;
        }
        const { body } = representation;
        res.setHeader("Referrer-Policy", "no-referrer");
        res.setHeader("X-Content-Type-Options", "nosniff");
        if (asset === "player.html" && typeof body === "string") {
          res.setHeader("Content-Security-Policy", PLAYER_CSP);
          res.removeHeader("X-Frame-Options");
          res.statusCode = 200;
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.setHeader("Content-Length", Buffer.byteLength(body));
          res.end(req.method === "HEAD" ? undefined : body);
          return undefined;
        }
        if (!Buffer.isBuffer(body)) {
          return 503 as const;
        }
        const plan = resolveByteResponse({
          file: { size: body.length },
          validators: { etag: representation.etag },
          method: req.method,
          request: req,
        });
        res.setHeader("Content-Type", asset === "clip.mp4" ? "video/mp4" : "image/png");
        writeByteHeaders(res, plan);
        res.end(
          req.method === "HEAD" || plan.kind === "unsatisfiable" || plan.kind === "not-modified"
            ? undefined
            : plan.kind === "partial"
              ? body.subarray(plan.range.start, plan.range.end + 1)
              : body,
        );
        return undefined;
      }),
  });
  if (result.kind === "rate-limited") {
    return unavailable(429, result.retryAfterSeconds);
  }
  if (result.kind !== "ok") {
    return unavailable(503);
  }
  return result.value === undefined ? true : unavailable(result.value);
}
