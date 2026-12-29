import { parseCanonicalIpAddress } from "@openclaw/net-policy/ip";
import type { ControlUiLinkReaderPreview } from "../../../src/shared/control-ui-link-reader.js";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import {
  linkReaderTargetKey,
  resolveLinkReaderTarget,
  type LinkReaderTarget,
} from "./link-reader-target.ts";

export function linkReaderResponseMatchesTarget(target: LinkReaderTarget, value: unknown): boolean {
  const returned =
    typeof value === "string" ? resolveLinkReaderTarget(value, [target.reader]) : null;
  return returned !== null && linkReaderTargetKey(returned) === linkReaderTargetKey(target);
}

export function linkReaderAuthorHref(value: unknown, source: string): string | undefined {
  if (typeof value !== "string" || !value.trim()) {
    return undefined;
  }
  const url = URL.parse(value, source);
  return url?.protocol === "https:" &&
    !url.username &&
    !url.password &&
    url.origin === URL.parse(source)?.origin
    ? url.href
    : undefined;
}

export function safePreviewImage(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  if (/^data:image\/(?:gif|jpeg|png|webp);base64,/u.test(value)) {
    return value;
  }
  const url = URL.parse(value);
  const host = url?.hostname.replace(/\.+$/u, "") ?? "";
  return url?.protocol === "https:" &&
    !url.username &&
    !url.password &&
    url.origin !== window.location.origin &&
    host.includes(".") &&
    !/(?:^|\.)(?:localhost|local|internal|localdomain)$/u.test(host) &&
    !parseCanonicalIpAddress(host)
    ? url.href
    : undefined;
}

export const LINK_READER_METADATA_UPDATED_EVENT = "openclaw:link-reader-metadata-updated";
export const LINK_READER_METADATA_REQUEST_EVENT = "openclaw:link-reader-metadata-request";
export type LinkReaderMetadataUpdate = {
  client: GatewayBrowserClient;
  agentId: string | undefined;
  sessionKey: string | undefined;
  target: LinkReaderTarget;
  preview: ControlUiLinkReaderPreview;
};
declare global {
  interface WindowEventMap {
    "openclaw:link-reader-metadata-updated": CustomEvent<LinkReaderMetadataUpdate>;
  }
}
